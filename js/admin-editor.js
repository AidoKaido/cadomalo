/* Cadomalo visual editor — round 1: every text and image on every page.
 *
 * How it works
 * - /api/admin?action=content returns each editable content file twice:
 *   `live` (what this deployment was built from, i.e. what the pages show) and
 *   `draft` (the staging branch, i.e. saved edits that may not be live yet).
 * - A page is fetched, its <script>s removed, and shown in an iframe via srcdoc
 *   (same origin, so we can read and mark it up; no pixels or banners run).
 * - Text on the page is matched back to the JSON field it came from by value
 *   ("reverse lookup" against `live`). Matched elements become click-to-edit.
 * - Edits change a local copy of `draft`; Save commits the changed files to
 *   staging through the API (which re-validates: text only, same shape).
 */

const API = '/api/admin'
const $ = (s, el = document) => el.querySelector(s)
const $$ = (s, el = document) => [...el.querySelectorAll(s)]
const clone = (o) => JSON.parse(JSON.stringify(o))
const IMG_RE = /^(\/|img\/)[^\s]+\.(webp|png|jpe?g|gif|svg)$/i
const UPLOAD_RE = /^\/images\/uploads\//

const S = {
  head: null, files: {}, local: {}, locked: new Set(), uiFiles: new Set(),
  index: new Map(), templates: [], images: new Map(),
  pages: [], url: '/', lang: 'en', mode: 'edit', groups: new Map(), uploads: new Map(),
  liveImages: new Set(),
}

/* ---------- small helpers ---------------------------------------------- */
const get = (o, path) => path.reduce((x, k) => (x == null ? undefined : x[k]), o)
const set = (o, path, v) => { get(o, path.slice(0, -1))[path[path.length - 1]] = v }
const norm = (s) => String(s ?? '').replace(/\*\*/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim()
const hasMarkup = (s) => /\*\*|\]\(/.test(s)
const hasVars = (s) => /\{\w+\}/.test(s)
const keyOf = (e) => `${e.file}|${e.path.join('.')}`
const escHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]))
const human = (k) => String(k).replace(/([a-z])([A-Z0-9])/g, '$1 $2').replace(/[-_]/g, ' ').toLowerCase()

function isLocked(file, path) {
  if (path.some((k) => typeof k === 'string' && (k.startsWith('_') || k === 'files' || k === 'links'))) return true
  if (S.uiFiles.has(file)) return false
  const named = path.filter((k) => typeof k === 'string' && k !== 'en' && k !== 'fr')
  return S.locked.has(named[named.length - 1])
}

function status(msg, kind = '') {
  const el = $('#ce-status')
  el.textContent = msg
  el.className = `ce-status${kind ? ` is-${kind}` : ''}`
}

async function api(action, opts = {}) {
  const r = await fetch(`${API}?action=${action}${opts.query || ''}`, {
    method: opts.method || 'GET', credentials: 'same-origin',
    headers: opts.body ? {'Content-Type': 'application/json'} : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) {
    const err = new Error(data.error || (r.status === 401 ? 'Please log in (reload the page)' : `Error ${r.status}`))
    err.status = r.status
    throw err
  }
  return data
}

/* ---------- labels ------------------------------------------------------ */
function labelFor(file, path) {
  const lang = path.find((k) => k === 'en' || k === 'fr')
  const L = lang ? ` (${lang.toUpperCase()})` : ''
  const rest = (from) => path.slice(from).filter((k) => k !== 'en' && k !== 'fr')
    .map((k) => (typeof k === 'number' ? `#${k + 1}` : human(k))).join(' › ')
  const item = Array.isArray(S.local[file]) ? S.local[file][path[0]] : null
  const name = item && norm((file === 'categories.json' ? item.label?.en : item.title?.en) || item.label?.en || item.id)
  if (file === 'catalog.json') return `Product “${name}” › ${rest(1)}${L}`
  if (file === 'posts.json') return `Blog “${name}” › ${rest(1)}${L}`
  if (file === 'categories.json') return `Category “${name}” › ${rest(1)}${L}`
  if (file === 'legal.json') return `Legal “${name}” › ${rest(1)}${L}`
  return `${rest(0)}${L}`
}

/* ---------- index: value -> fields -------------------------------------- */
function walk(file, v, path, fn) {
  if (Array.isArray(v)) v.forEach((x, i) => walk(file, x, [...path, i], fn))
  else if (v && typeof v === 'object') for (const k of Object.keys(v)) walk(file, v[k], [...path, k], fn)
  else if (typeof v === 'string' && !isLocked(file, path)) fn({file, path, value: v})
}

function buildIndex() {
  S.index.clear(); S.templates = []; S.images.clear(); S.liveImages.clear()
  for (const [file, {live}] of Object.entries(S.files)) {
    if (!live) continue
    walk(file, live, [], (e) => {
      if (IMG_RE.test(e.value)) {
        S.liveImages.add(e.value)
        const src = e.value.startsWith('img/') ? `/assets/${e.value.slice(4)}` : e.value
        ;(S.images.get(src) || S.images.set(src, []).get(src)).push(e)
        return
      }
      const n = norm(e.value)
      if (n.length < 2) return
      if (hasVars(n)) {
        const re = new RegExp('^' + n.split(/\{\w+\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+?') + '$')
        S.templates.push({re, e})
      }
      ;(S.index.get(n) || S.index.set(n, []).get(n)).push(e)
    })
  }
}

/* local (draft-with-edits) value of a field, falling back to live */
const localValue = (e) => { const v = get(S.local[e.file], e.path); return typeof v === 'string' ? v : e.value }
const draftValue = (e) => get(S.files[e.file].draft, e.path)
const stateOf = (e) => {
  const lv = localValue(e)
  if (lv !== draftValue(e)) return 'unsaved'
  if (lv !== e.value) return 'staged'
  return ''
}

/* ---------- page list ----------------------------------------------------- */
async function loadPages() {
  const xml = await (await fetch('/sitemap.xml')).text()
  const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname)
  const extra = ['/free-mini-discovery-kit', '/thank-you-sample', '/offer/medical-heroes', '/review', '/cart', '/order-confirmation', '/fr/panier', '/fr/confirmation', '/404']
  const all = [...new Set([...urls, ...extra])]
  const group = (u) => {
    const p = u.replace(/^\/fr(\/|$)/, '/')
    if (/^\/products\/|^\/produits\//.test(p)) return 'Products'
    if (/^\/blog\/./.test(p)) return 'Blog articles'
    if (['/free-mini-discovery-kit', '/thank-you-sample', '/offer/medical-heroes', '/review'].includes(p)) return 'Funnel (English only)'
    if (/legal|terms|privacy|returns|cookie|mentions|conditions|confidentialite|remboursements|cookies/.test(p)) return 'Legal'
    return 'Main pages'
  }
  S.pages = all.map((u) => ({url: u, lang: /^\/fr(\/|$)/.test(u) ? 'fr' : 'en', group: group(u)}))
}

const PAGE_NAMES = {'/': 'Home', '/fr': 'Accueil (home)', '/404': 'Page not found (404)', '/free-mini-discovery-kit': 'Free Mini Kit sign-up',
  '/thank-you-sample': 'After sign-up: Discovery Lab offer', '/offer/medical-heroes': 'After purchase: Medical Heroes offer',
  '/review': 'Write a review', '/order-confirmation': 'Order confirmation', '/fr/confirmation': 'Confirmation de commande'}
function pageName(url) {
  if (PAGE_NAMES[url]) return PAGE_NAMES[url]
  const last = url.split('/').filter(Boolean).pop() || url
  const t = last.replace(/-/g, ' ')
  return t.charAt(0).toUpperCase() + t.slice(1)
}

function renderPagePicker() {
  const sel = $('#ce-page')
  const order = ['Main pages', 'Funnel (English only)', 'Products', 'Blog articles', 'Legal']
  const pages = S.pages.filter((p) => p.lang === S.lang || p.group.startsWith('Funnel') || p.url === '/404')
  sel.innerHTML = order.map((g) => {
    const items = pages.filter((p) => p.group === g)
    return items.length ? `<optgroup label="${g}">${items.map((p) => `<option value="${escHtml(p.url)}">${escHtml(pageName(p.url))}</option>`).join('')}</optgroup>` : ''
  }).join('')
  sel.value = S.url
}

/* ---------- loading a page into the frame -------------------------------- */
const frame = () => $('#ce-frame')
const doc = () => frame().contentDocument

async function openPage(url) {
  S.url = url
  S.lang = /^\/fr(\/|$)/.test(url) ? 'fr' : 'en'
  $$('[data-lang]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lang === S.lang)))
  renderPagePicker()
  history.replaceState(null, '', `#${url}`)
  status('Loading page…')
  const r = await fetch(url, {credentials: 'same-origin'})
  let html = await r.text()
  html = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<head>/i, `<head><base href="${location.origin}${url.endsWith('/') ? url : `${url}/`}">`)
  await new Promise((resolve) => {
    frame().onload = resolve
    frame().srcdoc = html
  })
  annotate()
  renderPanels()
  status(dirtyCount() ? `${dirtyCount()} unsaved change(s)` : 'Click any outlined text or image to edit it.')
}

/* ---------- marking up the page ----------------------------------------- */
const FRAME_CSS = `
[data-ce]{outline:2px dashed transparent;outline-offset:3px;border-radius:4px;transition:outline-color .12s}
html.ce-edit [data-ce]:hover{outline-color:#F06B4F;cursor:text}
html.ce-edit img[data-ce]:hover{cursor:pointer}
[data-ce].ce-unsaved{outline:2px solid #F06B4F}
[data-ce].ce-staged{outline:2px solid #65B9D1}
[data-ce][contenteditable]{outline:3px solid #2F5E8C!important;background:rgba(255,255,255,.85)}
.ce-flash{animation:ceflash 1.2s ease 2}
@keyframes ceflash{50%{outline:3px solid #F06B4F;outline-offset:6px}}
.cookie-banner,[data-cookie-banner]{display:none!important}`

function annotate() {
  const d = doc()
  if (!d || !d.body) return
  S.groups.clear()
  const style = d.createElement('style')
  style.textContent = FRAME_CSS
  d.head.append(style)
  d.documentElement.classList.toggle('ce-edit', S.mode === 'edit')
  let n = 0
  const mark = (el, entries, kind) => {
    const id = String(++n)
    el.dataset.ce = id
    S.groups.set(id, {el, entries, kind})
  }
  const skip = (el) => el.closest('script,style,noscript,svg,select,option,[data-ce]')

  /* 1. elements whose whole text is one field (deepest such element wins) */
  const all = $$('body *', d).filter((el) => !['SCRIPT', 'STYLE', 'SVG', 'NOSCRIPT', 'IMG', 'BR', 'SELECT', 'OPTION'].includes(el.tagName.toUpperCase()))
  const textOf = new Map(all.map((el) => [el, norm(el.textContent)]))
  const hits = all.filter((el) => S.index.has(textOf.get(el)))
  const hitSet = new Set(hits)
  for (const el of hits) {
    if (el.closest('svg,select,option,noscript')) continue
    const inner = $$('*', el).some((c) => hitSet.has(c) && textOf.get(c) === textOf.get(el))
    if (inner || el.closest('[data-ce]')) continue
    mark(el, S.index.get(textOf.get(el)), 'text')
  }
  /* 2. text with {placeholders} (prices…): matched by pattern, edited in the panel */
  for (const el of all) {
    if (el.closest('[data-ce]') || $$('[data-ce]', el).length) continue
    const t = textOf.get(el)
    if (!t || t.length > 300) continue
    const tpl = S.templates.filter((x) => x.re.test(t))
    if (tpl.length && !$$('*', el).some((c) => tpl.some((x) => x.re.test(textOf.get(c) || '')))) mark(el, tpl.map((x) => x.e), 'template')
  }
  /* 3. bare text next to other elements, e.g. "Text <a>link</a>" */
  const tw = d.createTreeWalker(d.body, NodeFilter.SHOW_TEXT)
  const texts = []
  while (tw.nextNode()) texts.push(tw.currentNode)
  for (const tn of texts) {
    const t = norm(tn.nodeValue)
    if (!t || !S.index.has(t) || !tn.parentElement || skip(tn.parentElement)) continue
    const span = d.createElement('span')
    tn.replaceWith(span)
    span.append(tn)
    mark(span, S.index.get(t), 'text')
  }
  /* 4. images whose src comes from a content field */
  for (const img of $$('img', d)) {
    const src = img.getAttribute('src')
    if (S.images.has(src)) mark(img, S.images.get(src), 'image')
  }
  refreshPage()
}

/* show local values on the page, and the unsaved/staged outlines */
function refreshPage() {
  for (const g of S.groups.values()) {
    const e = g.entries[0]
    const st = g.entries.map(stateOf).find(Boolean) || ''
    g.el.classList.toggle('ce-unsaved', st === 'unsaved')
    g.el.classList.toggle('ce-staged', st === 'staged')
    if (g.kind === 'image') {
      g.el.src = imgUrl(localValue(e))
      g.el.removeAttribute('srcset')
    } else if (g.kind === 'text' && !g.el.isContentEditable && localValue(e) !== e.value) {
      setText(g.el, norm(localValue(e)))
    }
  }
  const count = dirtyCount()
  $('#ce-save').disabled = !count
  $('#ce-discard').disabled = !count
}

/* replace the words but keep icons/markup around them */
function setText(el, text) {
  const tw = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  const nodes = []
  while (tw.nextNode()) if (tw.currentNode.nodeValue.trim()) nodes.push(tw.currentNode)
  if (nodes.length === 1) {
    const [, lead, , trail] = nodes[0].nodeValue.match(/^(\s*)([\s\S]*?)(\s*)$/)
    nodes[0].nodeValue = lead + text + trail
  } else el.textContent = text
}

function imgUrl(v) {
  if (S.uploads.has(v)) return S.uploads.get(v).url
  const src = v.startsWith('img/') ? `/assets/${v.slice(4)}` : v
  if (UPLOAD_RE.test(src) && !S.liveImages.has(v)) return `${API}?action=asset&path=${encodeURIComponent(src.slice(1))}`
  return src
}

/* ---------- editing ------------------------------------------------------ */
function dirtyCount() {
  let n = 0
  for (const [file, {draft}] of Object.entries(S.files)) {
    walk(file, S.local[file], [], (e) => { if (get(draft, e.path) !== e.value) n++ })
  }
  return n
}

function setField(e, value) {
  set(S.local[e.file], e.path, value)
}

async function chooseFields(entries, text) {
  const uniq = [...new Map(entries.map((e) => [keyOf(e), e])).values()]
  if (uniq.length === 1) return uniq
  const form = $('#ce-dialog .ce-dialog-body')
  form.innerHTML = `<h2>This text is used in ${uniq.length} places</h2>
    <p>Change “${escHtml(text.slice(0, 80))}” in:</p>
    ${uniq.map((e, i) => `<label class="ce-check"><input type="checkbox" name="f" value="${i}" checked> <span>${escHtml(labelFor(e.file, e.path))}</span></label>`).join('')}
    <div class="ce-actions"><button class="ce-btn ce-btn-quiet" value="cancel">Cancel</button><button class="ce-btn ce-btn-primary" value="ok">Apply</button></div>`
  const dlg = $('#ce-dialog')
  dlg.showModal()
  const v = await new Promise((r) => dlg.addEventListener('close', () => r(dlg.returnValue), {once: true}))
  if (v !== 'ok') return []
  return $$('input[name="f"]:checked', form).map((c) => uniq[Number(c.value)])
}

async function commitEdit(entries, newValue) {
  const chosen = await chooseFields(entries, newValue)
  for (const e of chosen) setField(e, newValue)
  refreshPage()
  renderPanels()
  if (chosen.length) status(`${dirtyCount()} unsaved change(s) — press “Save to staging” when you’re done.`)
  return chosen.length > 0
}

function startInlineEdit(g) {
  const el = g.el
  const e = g.entries[0]
  const before = norm(localValue(e))
  try { el.contentEditable = 'plaintext-only' } catch { el.contentEditable = 'true' }
  if (el.contentEditable !== 'plaintext-only') el.contentEditable = 'true'
  el.focus()
  const sel = doc().getSelection()
  sel.selectAllChildren(el)
  sel.collapseToEnd()
  const finish = async (save) => {
    el.removeEventListener('keydown', onKey)
    el.removeEventListener('blur', onBlur)
    el.removeAttribute('contenteditable')
    const text = el.textContent.replace(/\s+/g, ' ').trim()
    if (!save || text === before || !text) { el.textContent = before; return }
    const ok = await commitEdit(g.entries, text)
    if (!ok) el.textContent = before
  }
  const onKey = (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); el.blur() }
    if (ev.key === 'Escape') { ev.preventDefault(); finish(false) }
  }
  const onBlur = () => finish(true)
  el.addEventListener('keydown', onKey)
  el.addEventListener('blur', onBlur)
}

function focusField(g) {
  selectTab('page')
  const row = $(`.ce-row[data-group="${g.el.dataset.ce}"]`)
  if (row) { row.scrollIntoView({block: 'center'}); $('textarea', row)?.focus() }
}

function onFrameClick(ev) {
  const a = ev.target.closest('a[href]')
  if (S.mode === 'browse') {
    if (!a) return
    const u = new URL(a.getAttribute('href'), doc().baseURI)
    ev.preventDefault()
    if (u.origin === location.origin && !u.pathname.startsWith('/api/')) openPage(u.pathname.replace(/\/$/, '') || '/')
    return
  }
  const el = ev.target.closest('[data-ce]')
  if (a || el || ev.target.closest('button,form')) ev.preventDefault()
  if (!el) return
  ev.stopPropagation()
  const g = S.groups.get(el.dataset.ce)
  if (!g || el.isContentEditable) return
  if (g.kind === 'image') return imageDialog(g)
  const v = localValue(g.entries[0])
  if (g.kind === 'template' || hasMarkup(v)) return focusField(g)
  startInlineEdit(g)
}

/* ---------- images ------------------------------------------------------- */
const slug = (s) => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\.[a-z0-9]+$/, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'image'

async function toWebp(file) {
  const bmp = await createImageBitmap(file)
  for (const [max, q] of [[1600, 0.82], [1600, 0.7], [1200, 0.72], [1000, 0.65]]) {
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height))
    const c = Object.assign(document.createElement('canvas'), {width: Math.round(bmp.width * k), height: Math.round(bmp.height * k)})
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height)
    const blob = await new Promise((r) => c.toBlob(r, 'image/webp', q))
    if (blob && blob.type === 'image/webp' && blob.size <= 650 * 1024) return blob
  }
  throw new Error('This image is too large even after shrinking — try a smaller one.')
}

/* the same image field in the other language (ui files: en.x.y <-> fr.x.y) */
function twin(e) {
  if (!S.uiFiles.has(e.file) || !['en', 'fr'].includes(e.path[0])) return null
  const p = [e.path[0] === 'en' ? 'fr' : 'en', ...e.path.slice(1)]
  return typeof get(S.local[e.file], p) === 'string' ? {file: e.file, path: p, value: get(S.files[e.file].live, p)} : null
}

async function imageDialog(g) {
  const e = g.entries[0]
  const tw = twin(e)
  const form = $('#ce-dialog .ce-dialog-body')
  form.innerHTML = `<h2>Replace image</h2>
    <img id="ce-img-prev" src="${escHtml(imgUrl(localValue(e)))}" alt="">
    <p class="ce-hint">${escHtml(labelFor(e.file, e.path))}</p>
    <label class="ce-field"><span>New image (JPG, PNG or WebP — it’s resized automatically)</span><input type="file" id="ce-img-file" accept="image/*"></label>
    ${tw && get(S.local[tw.file], tw.path) === localValue(e) ? `<label class="ce-check"><input type="checkbox" id="ce-img-twin" checked> Use it on the ${tw.path[0] === 'fr' ? 'French' : 'English'} page too</label>` : ''}
    <p class="ce-hint" id="ce-img-msg"></p>
    <div class="ce-actions"><button class="ce-btn ce-btn-quiet" value="cancel">Cancel</button><button class="ce-btn ce-btn-primary" value="ok" id="ce-img-ok" disabled>Use this image</button></div>`
  let path = null
  $('#ce-img-file', form).addEventListener('change', async (ev) => {
    const file = ev.target.files[0]
    if (!file) return
    $('#ce-img-msg', form).textContent = 'Preparing…'
    try {
      const blob = await toWebp(file)
      const d = new Date()
      path = `/images/uploads/${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}/${slug(file.name)}-${Math.random().toString(36).slice(2, 7)}.webp`
      S.uploads.set(path, {blob, url: URL.createObjectURL(blob)})
      $('#ce-img-prev', form).src = S.uploads.get(path).url
      $('#ce-img-msg', form).textContent = `Ready · ${Math.round(blob.size / 1024)} KB`
      $('#ce-img-ok', form).disabled = false
    } catch (err) {
      $('#ce-img-msg', form).textContent = err.message
    }
  })
  const dlg = $('#ce-dialog')
  dlg.showModal()
  const v = await new Promise((r) => dlg.addEventListener('close', () => r(dlg.returnValue), {once: true}))
  if (v !== 'ok' || !path) return
  const targets = [...g.entries]
  if (tw && $('#ce-img-twin', form)?.checked) targets.push(tw)
  for (const t of new Map(targets.map((x) => [keyOf(x), x])).values()) setField(t, path)
  refreshPage()
  renderPanels()
  status(`${dirtyCount()} unsaved change(s) — press “Save to staging” when you’re done.`)
}

/* ---------- side panel --------------------------------------------------- */
function fieldRow(entries, {group, preview} = {}) {
  const e = entries[0]
  const v = localValue(e)
  const st = entries.map(stateOf).find(Boolean) || ''
  const isImg = IMG_RE.test(e.value)
  const labels = [...new Set(entries.map((x) => labelFor(x.file, x.path)))]
  const hint = [
    hasVars(v) ? 'Keep the {words in braces} — the site fills them in (prices, titles).' : '',
    hasMarkup(v) ? '**bold** and [link text](/page) are kept as formatting.' : '',
    labels.length > 1 ? `Also used in: ${labels.slice(1).join(' · ')}` : '',
  ].filter(Boolean).join(' ')
  return `<div class="ce-row${st ? ` is-${st}` : ''}" ${group ? `data-group="${group}"` : ''} data-keys="${escHtml(entries.map(keyOf).join(' '))}">
    <div class="ce-row-head">${st ? `<span class="ce-dot ce-dot-${st}" title="${st === 'unsaved' ? 'not saved yet' : 'saved, not live yet'}"></span>` : ''}
      <span class="ce-row-label">${group ? `<button type="button" data-show="${group}">${escHtml(labels[0])}</button>` : escHtml(labels[0])}</span></div>
    ${isImg ? `<img src="${escHtml(imgUrl(v))}" alt="">${group ? `<button type="button" class="ce-btn ce-btn-quiet ce-btn-sm" data-replace="${group}">Replace image</button>` : `<p class="ce-hint">${escHtml(v)}</p>`}`
      : `<textarea rows="${Math.min(8, Math.max(1, Math.ceil(v.length / 42)))}">${escHtml(v)}</textarea>`}
    ${hint ? `<p class="ce-hint">${escHtml(hint)}</p>` : ''}${preview ? `<p class="ce-hint">${escHtml(preview)}</p>` : ''}
  </div>`
}

function hiddenEntries() {
  /* text that isn't visible: page title, description, alt text, placeholders… */
  const d = doc()
  if (!d) return []
  const found = new Map()
  const add = (val) => {
    const n = norm(val)
    for (const e of S.index.get(n) || []) found.set(keyOf(e), e)
  }
  add((d.title || '').replace(/ \| Cadomalo$/, ''))
  add($('meta[name="description"]', d)?.content || '')
  for (const el of $$('[alt],[placeholder],[aria-label],[title],[data-ok],[data-err],[data-missing],[data-unpaid],[data-none]', d)) {
    for (const a of ['alt', 'placeholder', 'aria-label', 'title', 'data-ok', 'data-err', 'data-missing', 'data-unpaid', 'data-none']) {
      if (el.hasAttribute(a)) add(el.getAttribute(a))
    }
  }
  const visible = new Set([...S.groups.values()].flatMap((g) => g.entries.map(keyOf)))
  return [...found.values()].filter((e) => !visible.has(keyOf(e)))
}

function renderPanels() {
  const page = $('[data-panel="page"]')
  /* the page's own content first; header, menus, basket and footer after */
  const chrome = (g) => !!g.el.closest('header, footer, .site-header, .site-footer, .announce, .mobile-menu, [class*="drawer"], [class*="cookie"], .skip-link, a[href="#main"]')
  const groups = [...S.groups.entries()]
  const main = groups.filter(([, g]) => !chrome(g))
  const rest = groups.filter(([, g]) => chrome(g))
  page.innerHTML = groups.length
    ? main.map(([id, g]) => fieldRow(g.entries, {group: id})).join('') +
      (rest.length ? `<h3 class="ce-subhead">Header, menu, basket &amp; footer (every page)</h3>${rest.map(([id, g]) => fieldRow(g.entries, {group: id})).join('')}` : '')
    : '<p class="ce-empty">No editable text found on this page.</p>'
  const hidden = hiddenEntries()
  $('[data-panel="hidden"]').innerHTML = hidden.length
    ? `<p class="ce-hint">Search engines, screen readers and form messages use these.</p>${hidden.map((e) => fieldRow([e])).join('')}`
    : '<p class="ce-empty">Nothing else on this page.</p>'
  renderSearch()
}

function renderSearch() {
  const q = norm($('#ce-search').value).toLowerCase()
  const box = $('#ce-search-results')
  if (q.length < 2) { box.innerHTML = '<p class="ce-empty">Type at least 2 letters.</p>'; return }
  const res = []
  for (const file of Object.keys(S.local)) {
    walk(file, S.local[file], [], (e) => {
      if (res.length >= 60 || IMG_RE.test(e.value)) return
      const live = get(S.files[file].live, e.path)
      const entry = {file, path: e.path, value: typeof live === 'string' ? live : e.value}
      if (norm(e.value).toLowerCase().includes(q) || labelFor(file, e.path).toLowerCase().includes(q)) res.push(entry)
    })
  }
  box.innerHTML = res.length ? res.map((e) => fieldRow([e])).join('') + (res.length >= 60 ? '<p class="ce-hint">Showing the first 60 — type more to narrow it down.</p>' : '')
    : '<p class="ce-empty">No matches.</p>'
}

function entriesFromRow(row) {
  return row.dataset.keys.split(' ').map((k) => {
    const [file, p] = k.split('|')
    const path = p.split('.').map((x) => (/^\d+$/.test(x) ? Number(x) : x))
    const live = get(S.files[file].live, path)
    return {file, path, value: typeof live === 'string' ? live : get(S.files[file].draft, path)}
  })
}

function selectTab(name) {
  $$('.ce-tabs [data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)))
  $$('.ce-tabpanel').forEach((p) => { p.hidden = p.dataset.panel !== name })
}

/* ---------- save --------------------------------------------------------- */
const toBase64 = (blob) => new Promise((resolve) => {
  const r = new FileReader()
  r.onload = () => resolve(String(r.result).split(',')[1])
  r.readAsDataURL(blob)
})

async function save() {
  const files = {}
  for (const [name, {draft}] of Object.entries(S.files)) {
    if (JSON.stringify(S.local[name]) !== JSON.stringify(draft)) files[name] = S.local[name]
  }
  const used = new Set()
  for (const f of Object.keys(files)) walk(f, files[f], [], (e) => { if (S.uploads.has(e.value)) used.add(e.value) })
  const images = []
  for (const p of used) images.push({path: p.slice(1), data: await toBase64(S.uploads.get(p).blob)})
  $('#ce-save').disabled = true
  status('Saving…')
  try {
    const r = await api('save', {method: 'POST', body: {base: S.head, files, images}})
    S.head = r.head
    for (const name of Object.keys(files)) S.files[name].draft = clone(S.local[name])
    refreshPage()
    renderPanels()
    status('Saved to staging ✓ The staging site rebuilds in about a minute. Say “push it” to Claude to put it live.', 'ok')
  } catch (err) {
    status(err.message, 'error')
    $('#ce-save').disabled = false
  }
}

function discard() {
  if (!confirm('Undo all changes that are not saved yet?')) return
  for (const [name, {draft}] of Object.entries(S.files)) S.local[name] = clone(draft)
  openPage(S.url)
}

/* ---------- wiring ------------------------------------------------------- */
function wire() {
  $('#ce-page').addEventListener('change', (ev) => openPage(ev.target.value))
  $$('[data-lang]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.lang === S.lang) return
    const alt = doc() && $(`link[rel="alternate"][hreflang="${b.dataset.lang}"]`, doc())
    openPage(alt ? new URL(alt.href).pathname : b.dataset.lang === 'fr' ? '/fr' : '/')
  }))
  $$('[data-mode]').forEach((b) => b.addEventListener('click', () => {
    S.mode = b.dataset.mode
    $$('[data-mode]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)))
    doc()?.documentElement.classList.toggle('ce-edit', S.mode === 'edit')
    status(S.mode === 'edit' ? 'Edit mode: click outlined text or images.' : 'Browse mode: click links to move around the site.')
  }))
  $$('.ce-tabs [data-tab]').forEach((b) => b.addEventListener('click', () => selectTab(b.dataset.tab)))
  $('#ce-search').addEventListener('input', renderSearch)
  $('#ce-save').addEventListener('click', save)
  $('#ce-discard').addEventListener('click', discard)
  frame().addEventListener('load', () => doc()?.addEventListener('click', onFrameClick, true))

  const panel = $('.ce-panel')
  panel.addEventListener('change', async (ev) => {
    const ta = ev.target.closest('textarea')
    if (!ta) return
    const row = ta.closest('.ce-row')
    const entries = entriesFromRow(row)
    const v = ta.value.replace(/\r/g, '')
    const before = localValue(entries[0])
    if (v === before) return
    const vars = (s) => (s.match(/\{\w+\}/g) || []).sort().join()
    if (vars(v) !== vars(before) && !confirm('The {words in braces} changed. The site fills these in automatically (prices, titles). Keep your version anyway?')) {
      ta.value = before
      return
    }
    if (!(await commitEdit(entries, v))) ta.value = before
  })
  panel.addEventListener('click', (ev) => {
    const show = ev.target.closest('[data-show]')
    const rep = ev.target.closest('[data-replace]')
    const g = S.groups.get((show || rep)?.dataset.show || (show || rep)?.dataset.replace)
    if (rep && g) return imageDialog(g)
    if (show && g) {
      g.el.scrollIntoView({block: 'center', behavior: 'smooth'})
      g.el.classList.remove('ce-flash'); void g.el.offsetWidth; g.el.classList.add('ce-flash')
    }
  })
  addEventListener('beforeunload', (ev) => { if (dirtyCount()) { ev.preventDefault(); ev.returnValue = '' } })
}

async function init() {
  wire()
  try {
    const data = await api('content')
    S.head = data.head
    S.files = data.files
    S.locked = new Set(data.lockedKeys)
    S.uiFiles = new Set(data.uiFiles)
    for (const [name, f] of Object.entries(S.files)) S.local[name] = clone(f.draft)
    buildIndex()
    await loadPages()
    const start = decodeURIComponent(location.hash.slice(1)) || '/'
    await openPage(start)
    const staged = dirtyFromLive()
    if (staged) status(`${staged} change(s) are saved on staging but not live yet.`)
  } catch (err) {
    status(err.message, 'error')
  }
}

function dirtyFromLive() {
  let n = 0
  for (const [file, {live, draft}] of Object.entries(S.files)) {
    if (!live) continue
    walk(file, draft, [], (e) => { const lv = get(live, e.path); if (typeof lv === 'string' && lv !== e.value) n++ })
  }
  return n
}

init()
