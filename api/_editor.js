// Visual editor backend (underscore: not an endpoint — served by
// api/admin-orders.js via /api/admin?action=…, see vercel.json rewrite).
//
// Round 1 rules: the editor may only change STRING values in the allow-listed
// content files, never the JSON shape, numbers, ids, slugs or paths. Every
// save is one commit on the `staging` branch; production only changes when
// staging is merged to main ("push it").
//
// Env:
//   GITHUB_CONTENT_TOKEN  fine-grained token, this repo only, Contents: read/write
//   GITHUB_REPO           optional, default AidoKaido/cadomalo
//   EDITOR_BRANCH         optional, default staging

import {readFile} from 'node:fs/promises'
import {join} from 'node:path'

export const EDITABLE_FILES = [
  'ui.json', 'ui-extra.json', 'ui-pages.json', 'catalog.json', 'posts.json', 'categories.json', 'legal.json',
]

/* string values under these keys are identifiers or URLs, not copy (data files) */
const LOCKED_KEYS = new Set([
  'id', 'slug', 'path', 'product', 'products', 'tile', 'featured', 'collection', 'category', 'type',
  'fulfillment', 'links', 'published', 'modified', 'video', 'key', 'includes', 'amazon', 'badgeTone',
  'color', 'reviewType', 'related', 'also', 'how', 'cta', 'gallery', 'options', 'tone',
])
/* the field name that decides: last named key, skipping language keys and list indexes */
const UI_FILES = new Set(['ui.json', 'ui-extra.json', 'ui-pages.json'])
export function isLocked(file, path) {
  if (path.some((k) => typeof k === 'string' && (k.startsWith('_') || k === 'files' || k === 'links'))) return true
  if (UI_FILES.has(file)) return false
  const named = path.filter((k) => typeof k === 'string' && k !== 'en' && k !== 'fr')
  return LOCKED_KEYS.has(named[named.length - 1])
}

const REPO = () => process.env.GITHUB_REPO || 'AidoKaido/cadomalo'
const BRANCH = () => process.env.EDITOR_BRANCH || 'staging'
const IMAGE_PATH = /^images\/uploads\/\d{4}-\d{2}\/[a-z0-9][a-z0-9-]{0,80}\.webp$/
const MAX_IMAGE_BYTES = 700 * 1024
const MAX_IMAGES = 12

export class EditorError extends Error {
  constructor(status, message) { super(message); this.status = status }
}

async function gh(path, {method = 'GET', body, accept} = {}) {
  const token = process.env.GITHUB_CONTENT_TOKEN
  if (!token) throw new EditorError(500, 'The editor is not connected to GitHub yet (GITHUB_CONTENT_TOKEN is missing in Vercel).')
  const r = await fetch(`https://api.github.com/repos/${REPO()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: accept || 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'cadomalo-editor',
      ...(body ? {'Content-Type': 'application/json'} : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!r.ok) {
    const text = await r.text().catch(() => '')
    const err = new EditorError(r.status === 409 || r.status === 422 ? 409 : 502, `GitHub ${r.status}: ${text.slice(0, 200)}`)
    err.github = r.status
    throw err
  }
  return accept && accept.includes('raw') ? r.text() : r.json()
}

const headSha = async () => (await gh(`/git/ref/heads/${BRANCH()}`)).object.sha
const fileAt = async (sha, name) => JSON.parse(await gh(`/contents/content/${name}?ref=${sha}`, {accept: 'application/vnd.github.raw+json'}))

/* what this deployment was built from (bundled with the function, see vercel.json includeFiles) */
async function liveFile(name) {
  return JSON.parse(await readFile(join(process.cwd(), 'content', name), 'utf8'))
}

export async function getContent() {
  const head = await headSha()
  const files = {}
  await Promise.all(EDITABLE_FILES.map(async (name) => {
    const [draft, live] = await Promise.all([fileAt(head, name), liveFile(name).catch(() => null)])
    files[name] = {draft, live}
  }))
  return {
    branch: BRANCH(), head, files,
    deployment: {
      sha: process.env.VERCEL_GIT_COMMIT_SHA || null,
      ref: process.env.VERCEL_GIT_COMMIT_REF || null,
      env: process.env.VERCEL_ENV || 'development',
    },
    lockedKeys: [...LOCKED_KEYS], uiFiles: [...UI_FILES],
  }
}

/* same shape, same non-string values, locked keys untouched; returns changed paths */
export function diffStrings(file, before, after, path = [], out = []) {
  const where = path.join('.') || '(root)'
  if (Array.isArray(before)) {
    if (!Array.isArray(after) || after.length !== before.length) throw new EditorError(400, `List length changed at ${where}`)
    before.forEach((v, i) => diffStrings(file, v, after[i], [...path, i], out))
    return out
  }
  if (before && typeof before === 'object') {
    if (!after || typeof after !== 'object' || Array.isArray(after)) throw new EditorError(400, `Shape changed at ${where}`)
    const a = Object.keys(before), b = Object.keys(after)
    if (a.length !== b.length || a.some((k) => !(k in after))) throw new EditorError(400, `Fields added or removed at ${where}`)
    for (const k of a) diffStrings(file, before[k], after[k], [...path, k], out)
    return out
  }
  if (typeof before === 'string') {
    if (typeof after !== 'string') throw new EditorError(400, `Text expected at ${where}`)
    if (before !== after) {
      if (isLocked(file, path)) {
        throw new EditorError(400, `${where} is an identifier or link and can't be edited here`)
      }
      if (after.length > 20000) throw new EditorError(400, `Text too long at ${where}`)
      out.push(where)
    }
    return out
  }
  if (before !== after) throw new EditorError(400, `Only text can be edited (${where})`)
  return out
}

const isWebp = (buf) => buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP'

/* body: {base, files: {name: object}, images: [{path, data(base64)}], summary} */
export async function saveContent(body) {
  const base = String(body?.base || '')
  const files = body?.files && typeof body.files === 'object' ? body.files : {}
  const images = Array.isArray(body?.images) ? body.images : []
  const names = Object.keys(files)
  if (!/^[0-9a-f]{40}$/.test(base)) throw new EditorError(400, 'Missing base version')
  if (!names.length && !images.length) throw new EditorError(400, 'Nothing to save')
  for (const n of names) if (!EDITABLE_FILES.includes(n)) throw new EditorError(400, `${n} can't be edited`)
  if (images.length > MAX_IMAGES) throw new EditorError(400, 'Too many images in one save')

  const head = await headSha()
  if (head !== base) {
    /* someone (or another tab, or a code push) moved staging: refuse only if the same files changed */
    const cmp = await gh(`/compare/${base}...${head}`)
    const touched = new Set((cmp.files || []).map((f) => f.filename))
    const clash = names.filter((n) => touched.has(`content/${n}`))
    if (clash.length) throw new EditorError(409, `Someone else saved changes to ${clash.join(', ')} — reload the editor to get them, then redo your edit.`)
  }

  const tree = []
  const changed = {}
  for (const n of names) {
    const current = await fileAt(head, n)
    const paths = diffStrings(n, current, files[n])
    if (!paths.length) continue
    changed[n] = paths
    tree.push({path: `content/${n}`, mode: '100644', type: 'blob', content: JSON.stringify(files[n], null, 2) + '\n'})
  }
  for (const img of images) {
    const p = String(img?.path || '')
    if (!IMAGE_PATH.test(p)) throw new EditorError(400, `Bad image name: ${p}`)
    const buf = Buffer.from(String(img.data || ''), 'base64')
    if (!isWebp(buf)) throw new EditorError(400, `${p} is not a WebP image`)
    if (buf.length > MAX_IMAGE_BYTES) throw new EditorError(400, `${p} is too large (max ${MAX_IMAGE_BYTES / 1024} KB)`)
    const blob = await gh('/git/blobs', {method: 'POST', body: {content: buf.toString('base64'), encoding: 'base64'}})
    tree.push({path: p, mode: '100644', type: 'blob', sha: blob.sha})
  }
  if (!tree.length) throw new EditorError(400, 'Nothing changed')

  const headCommit = await gh(`/git/commits/${head}`)
  const newTree = await gh('/git/trees', {method: 'POST', body: {base_tree: headCommit.tree.sha, tree}})
  const count = Object.values(changed).reduce((a, p) => a + p.length, 0)
  const summary = String(body?.summary || '').replace(/[\r\n]+/g, ' ').slice(0, 120)
  const message = `Editor: ${summary || `${count} text change(s)${images.length ? `, ${images.length} image(s)` : ''}`}\n\n` +
    Object.entries(changed).map(([n, p]) => `${n}: ${p.slice(0, 20).join(', ')}${p.length > 20 ? ` (+${p.length - 20} more)` : ''}`).join('\n') +
    (images.length ? `\nimages: ${images.map((i) => i.path).join(', ')}` : '')
  const commit = await gh('/git/commits', {method: 'POST', body: {message, tree: newTree.sha, parents: [head]}})
  try {
    await gh(`/git/refs/heads/${BRANCH()}`, {method: 'PATCH', body: {sha: commit.sha, force: false}})
  } catch (err) {
    if (err.github === 422) throw new EditorError(409, 'Staging moved while saving — reload the editor and try again.')
    throw err
  }
  return {head: commit.sha, changed, images: images.map((i) => i.path)}
}

/* proxy a saved-but-not-yet-deployed image from the branch, so drafts preview correctly */
export async function getAsset(path) {
  const p = String(path || '').replace(/^\//, '')
  if (!IMAGE_PATH.test(p)) throw new EditorError(400, 'Bad path')
  const token = process.env.GITHUB_CONTENT_TOKEN
  if (!token) throw new EditorError(500, 'GitHub not connected')
  const r = await fetch(`https://api.github.com/repos/${REPO()}/contents/${p}?ref=${BRANCH()}`, {
    headers: {Authorization: `Bearer ${token}`, Accept: 'application/vnd.github.raw+json', 'User-Agent': 'cadomalo-editor'},
  })
  if (!r.ok) throw new EditorError(404, 'Not found')
  return Buffer.from(await r.arrayBuffer())
}
