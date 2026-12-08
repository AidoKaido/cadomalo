// Funnel opt-in: POST {email, consent, eventId, tracking, utm} from
// /free-mini-discovery-kit (and the inline form on the home page).
//
// Single opt-in (since 2026-12): the contact is added straight to the Brevo
// list "Mini Discovery Kit" (env BREVO_LIST_ROUTINE — same list id as the old
// routine sample), which starts the lead automation (email 1 = the kit).
// Because there is no confirmation click, every contact carries a consent
// record: OPTIN_SOURCE, OPTIN_DATE, OPTIN_IP, OPTIN_COUNTRY, CONSENT_TEXT
// (version of the checkbox wording) and UTM_SOURCE / UTM_CAMPAIGN /
// UTM_CONTENT. Create these attributes in Brevo first (scripts/brevo-setup.js)
// — Brevo rejects unknown attributes.
//
// Returns a signed offer token for the one-time Discovery Lab offer shown on
// /thank-you-sample?t=<token>. The token is also stored on the contact
// (OFFER_TOKEN, OFFER_EXP, FUNNEL_EXP) so the email sequence can link to it.
// One offer per email: signing up again returns the original token (so the
// 48-hour deadline is real), it never mints a fresh one.
//
// Lead counting: Meta gets a Lead only when Brevo accepted a NEW contact.
// Someone already on the list gets {ok, t, existing:true} and no Lead (the
// browser skips its Lead too).
//
// Backup: every valid signup is written to the private Blob store
// (leads/YYYY-MM/…json) before Brevo is called, so nothing is lost if Brevo
// fails.
//
// Env: BREVO_API_KEY (or CADOMALO_WEBSITE), BREVO_LIST_ROUTINE,
//      FUNNEL_SECRET (falls back to STRIPE_WEBHOOK_SECRET), BLOB_READ_WRITE_TOKEN.
// Meta CAPI: body.eventId (same as the browser Lead's eventID) and
// body.tracking {fbp, fbc, consent}; sent only with marketing consent.

import {createHash} from 'node:crypto'
import {promises as dns} from 'node:dns'
import {put} from '@vercel/blob'
import {brevoConfigured, listId, getContact, upsertContact, updateContact} from './_brevo.js'
import {readJson, clientIp, makeRateLimiter, isEmail, makeOfferToken, verifyToken, requestBaseUrl} from './_util.js'
import {sendCapiEvent, trackingFromRequest} from './_meta.js'

const limited = makeRateLimiter(5, 10 * 60 * 1000)

// The current lead magnet (catalog id) and its opt-in page.
const MAGNET = 'body-mini-kit'
const OPTIN_PATH = '/free-mini-discovery-kit'
// Bump when the checkbox wording on the opt-in forms changes.
const CONSENT_TEXT = 'v1-2026-12'

const BAD_EMAIL = 'Please check your email address — it looks like it can’t receive email.'

// Throwaway inboxes: the kit would go nowhere and the lead is never real.
const DISPOSABLE = new Set([
  'mailinator.com', 'guerrillamail.com', 'guerrillamail.net', 'sharklasers.com', 'grr.la',
  '10minutemail.com', '10minutemail.net', 'temp-mail.org', 'tempmail.com', 'tempmail.net',
  'tempmailo.com', 'temp-mail.io', 'yopmail.com', 'yopmail.fr', 'trashmail.com', 'trashmail.de',
  'getnada.com', 'nada.email', 'dispostable.com', 'maildrop.cc', 'mailnesia.com', 'mintemail.com',
  'throwawaymail.com', 'fakeinbox.com', 'emailondeck.com', 'mohmal.com', 'moakt.com', 'burnermail.io',
  'spamgourmet.com', 'mailcatch.com', 'mytemp.email', 'tempinbox.com', 'discard.email', 'inboxkitten.com',
])

const fmtDate = (sec) =>
  new Date(sec * 1000).toLocaleString('en-US', {
    month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short',
  })

const clip = (v, n = 100) => String(v ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, n)

// false only when DNS says the domain cannot receive email. Timeouts and
// other DNS trouble count as OK: never lose a real lead to a DNS hiccup.
async function domainReceivesMail(domain) {
  const timeout = new Promise((resolve) => setTimeout(() => resolve('timeout'), 2000))
  const check = dns.resolveMx(domain).then(
    (mx) => (Array.isArray(mx) && mx.length ? true : 'empty'),
    (err) => (err?.code === 'ENOTFOUND' || err?.code === 'ENODATA' ? 'nomx' : true),
  )
  const r = await Promise.race([check, timeout])
  if (r === true || r === 'timeout') return true
  // No MX record: a domain with an A record can still receive mail (RFC 5321).
  try {
    const a = await Promise.race([dns.resolve4(domain), new Promise((_, rej) => setTimeout(() => rej(new Error('t')), 1500))])
    return Array.isArray(a) && a.length > 0
  } catch (err) {
    return !(err?.code === 'ENOTFOUND' || err?.code === 'ENODATA')
  }
}

// Private backup copy of the signup. Never throws.
async function backupLead(rec) {
  if (!process.env.BLOB_READ_WRITE_TOKEN) return
  try {
    const d = new Date()
    const ym = d.toISOString().slice(0, 7)
    const h = createHash('sha256').update(rec.email).digest('hex').slice(0, 10)
    await put(`leads/${ym}/${d.toISOString().replace(/[:.]/g, '-')}-${h}.json`, JSON.stringify(rec), {
      access: 'private',
      contentType: 'application/json',
      addRandomSuffix: false,
      allowOverwrite: true,
    })
  } catch (err) {
    console.warn('[lead] backup failed:', err?.message)
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST')
    return res.status(405).json({ok: false, error: 'Method not allowed'})
  }
  const list = listId('BREVO_LIST_ROUTINE')
  if (!brevoConfigured() || !list) {
    return res.status(503).json({ok: false, error: 'Sign-ups are opening very soon — please try again in a little while.'})
  }
  if (limited(clientIp(req))) {
    return res.status(429).json({ok: false, error: 'Too many requests — try again in a few minutes'})
  }

  const body = await readJson(req)
  // Honeypot: bots fill the hidden field. No token → the browser never
  // reaches the thank-you page or fires a Lead for this.
  if (body.website) {
    console.log('[lead] refused reason=honeypot')
    return res.status(200).json({ok: true, existing: true})
  }
  const email = String(body.email || '').trim().toLowerCase()
  if (!isEmail(email)) return refuse(res, 'invalid', 'Please enter a valid email address')
  if (body.consent !== true && body.consent !== 'true' && body.consent !== 'on' && body.consent !== 1) {
    return refuse(res, 'no_tick', 'Please tick the box so we can email you the free kit')
  }
  const domain = email.split('@').pop()
  if (DISPOSABLE.has(domain)) {
    return refuse(res, 'disposable', 'Please use your everyday email address — we can’t send the kit to a temporary inbox.')
  }
  if (!(await domainReceivesMail(domain))) return refuse(res, 'no_mx', BAD_EMAIL)

  const utm = body.utm && typeof body.utm === 'object' ? body.utm : {}
  const consent = {
    OPTIN_SOURCE: MAGNET,
    OPTIN_DATE: new Date().toISOString(),
    OPTIN_IP: clip(clientIp(req), 64),
    OPTIN_COUNTRY: clip(req.headers?.['x-vercel-ip-country'], 8),
    CONSENT_TEXT,
    UTM_SOURCE: clip(utm.utm_source),
    UTM_CAMPAIGN: clip(utm.utm_campaign),
    UTM_CONTENT: clip(utm.utm_content),
  }
  const eventId = /^[A-Za-z0-9_-]{8,64}$/.test(String(body.eventId || '')) ? String(body.eventId) : undefined
  await backupLead({email, eventId: eventId || null, ...consent})

  try {
    const existing = await getContact(email)
    const prev = verifyToken(existing?.attributes?.OFFER_TOKEN, 'o')
    const t = prev && prev.email === email ? existing.attributes.OFFER_TOKEN : makeOfferToken(email)
    const payload = verifyToken(t, 'o')
    const offerAttrs = {
      OFFER_TOKEN: t,
      OFFER_EXP: fmtDate(payload.exp),
      FUNNEL_EXP: fmtDate(payload.fx || payload.exp),
      MAGNET: MAGNET,
    }
    const base = requestBaseUrl(req)
    const onList = Array.isArray(existing?.listIds) && existing.listIds.includes(list)

    if (onList) {
      // Already signed up: refresh the offer fields only (keep the original
      // consent record), no new Lead.
      const r = await updateContact(email, {attributes: offerAttrs})
      if (!r.ok && r.status !== 204) console.warn('[lead] Brevo update', r.status, JSON.stringify(r.data).slice(0, 200))
      console.log(`[lead] existing consent=${trackingFromRequest(req, body).mc ? 'yes' : 'no'} capi=skipped event=${eventId || '-'}`)
      return res.status(200).json({ok: true, t, existing: true})
    }

    const r = await upsertContact({email, attributes: {...offerAttrs, ...consent}, listIds: [list]})
    if (r.status !== 201 && r.status !== 204) {
      console.error('[lead] Brevo', r.status, JSON.stringify(r.data).slice(0, 300))
      return res.status(502).json({ok: false, error: 'We could not sign you up right now. Please try again shortly.'})
    }
    const capi = await sendLeadEvent(req, body, email, base, eventId)
    console.log(`[lead] new consent=${capi === 'no_consent' ? 'no' : 'yes'} capi=${capi} event=${eventId || '-'}`)
    return res.status(200).json({ok: true, t})
  } catch (err) {
    console.error('[lead] error:', err.message)
    return res.status(502).json({ok: false, error: 'We could not sign you up right now. Please try again shortly.'})
  }
}

// 400 with a reason class in the log (no email or other personal data).
function refuse(res, reason, error) {
  console.log(`[lead] refused reason=${reason}`)
  return res.status(400).json({ok: false, error})
}

// Server Lead for Meta (consent only). Never throws; capped at 4 s.
// Returns 'sent' | 'rejected' | 'no_consent' | 'skipped_<why>' | 'error' for the outcome log.
async function sendLeadEvent(req, body, email, base, eventId) {
  try {
    const tr = trackingFromRequest(req, body)
    if (!tr.mc) return 'no_consent'
    const r = await sendCapiEvent({
      event_name: 'Lead',
      event_id: eventId,
      event_source_url: `${base}${OPTIN_PATH}`,
      user_data: {em: email, external_id: email, client_ip_address: tr.ip, client_user_agent: tr.ua, fbp: tr.fbp, fbc: tr.fbc},
      custom_data: {content_name: MAGNET, value: 0, currency: 'USD'},
    })
    if (r?.ok) return 'sent'
    if (r?.skipped) return `skipped_${r.skipped}`
    return r?.status ? 'rejected' : 'error'
  } catch (err) {
    console.warn('[lead] meta capi:', err.message)
    return 'error'
  }
}
