// Looks (humanitylabs-org/wizard-ux#3044): the owner's and his agent's whole-window Looks, one folder each in Files:
//
//     <files root>/Look/looks/<id>/look.json, index.html, its own js/css/images, preview.png, RECIPE.md
//
// The shell (wizard-ux core/looks.js, switch wizard/looks) lists them with GET /wizard/v1/looks and loads a picked one
// into an iframe with sandbox="allow-scripts" only, from GET /wizard/v1/looks/<id>/<file>. Every file is served
// read-only, to the owner only, with the Look CSP below (no network, no frames) and its own MIME type, so a Look can
// load nothing but its own files. Each listed Look carries `hash`: one SHA-256 over every file in its folder (paths and
// contents). The shell runs an owner's Look only after his Turn on tap for that exact hash on that device.
// Look/LOOKS.md is the agent's guide to the Look API this box runs: written from the shell's generated copy
// (wizard-ux docs/LOOKS.md, vendored here as looks-guide.md) when it is missing or differs.
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const LOOK_FOLDER = 'Look'
export const LOOK_API = 'wizard.look/1'
// `sandbox allow-scripts` keeps a Look an opaque origin even when its page is opened directly, outside the shell's frame.
export const LOOK_CSP = "default-src 'self' data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts"
const ID = /^[a-z0-9][a-z0-9-]{0,47}$/u
const PART = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/u
const LIMITS = { looks: 60, files: 300, depth: 6, file: 8 * 1024 * 1024, total: 40 * 1024 * 1024, manifest: 64 * 1024 }
export const LOOK_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.webm': 'video/webm',
})
const GUIDE = join(dirname(fileURLToPath(import.meta.url)), 'looks-guide.md')

/** GET/HEAD of one Look file (never the list): the only Look request an opaque-origin document may make. */
export function lookFileRequest(method, pathname) {
  return (method === 'GET' || method === 'HEAD') && /^\/wizard\/v1\/looks\/[a-z0-9][a-z0-9-]{0,47}\/[^/]/u.test(String(pathname || ''))
}

/** A relative file path inside a Look folder: plain names only (no dot files, no `..`, no empty parts). */
export function lookFileValid(rel) {
  const parts = String(rel || '').split('/')
  return parts.length >= 1 && parts.length <= LIMITS.depth && parts.every(p => PART.test(p))
}

/** root: the owner's Files root. Null when there is none. */
export function createLooks({ root = '' } = {}) {
  if (!root) return null
  const top = resolve(String(root)), looksDir = join(top, LOOK_FOLDER, 'looks')
  // Confined to the Files root after resolving links, so a linked folder can never serve files from elsewhere.
  const inside = (path, base = top) => {
    try { const real = realpathSync(path), b = realpathSync(base); return real === b || real.startsWith(b + sep) ? real : null } catch { return null }
  }
  function walk(dir, rel = '', out = []) {
    if (out.length > LIMITS.files) return out
    let names = []
    try { names = readdirSync(dir).sort() } catch { return out }
    for (const name of names) {
      if (!PART.test(name)) continue
      const path = join(dir, name), r = rel ? `${rel}/${name}` : name
      let st; try { st = lstatSync(path) } catch { continue }
      if (st.isDirectory() && r.split('/').length < LIMITS.depth) walk(path, r, out)
      else if (st.isFile()) out.push({ rel: r, path, size: st.size, mtimeMs: st.mtimeMs })
      if (out.length > LIMITS.files) break
    }
    return out
  }
  // The list is read whenever a shell opens Settings › Look: a folder's hash is kept until a file's name, size or time
  // changes, so an unchanged Look is never read again.
  const hashes = new Map()
  function hashOf(dir) {
    const files = walk(dir), sig = JSON.stringify(files.map(f => [f.rel, f.size, f.mtimeMs]))
    const kept = hashes.get(dir)
    if (kept?.sig === sig) return kept.hash
    const hash = hashFiles(files)
    if (hashes.size > 200) hashes.clear()
    hashes.set(dir, { sig, hash })
    return hash
  }
  function hashFiles(files) {
    const h = createHash('sha256')
    let total = 0
    for (const f of files) {
      total += f.size
      if (total > LIMITS.total || f.size > LIMITS.file) return ''
      let body; try { body = readFileSync(f.path) } catch { return '' }
      h.update(f.rel).update('\0').update(createHash('sha256').update(body).digest()).update('\0')
    }
    return files.length && files.length <= LIMITS.files ? 'sha256-' + h.digest('hex') : ''
  }
  function read(id) {
    if (!ID.test(id) || id === 'classic') return null
    const dir = join(looksDir, id)
    try { if (!lstatSync(dir).isDirectory() || !inside(looksDir) || !inside(dir, looksDir) || !inside(dir)) return null } catch { return null }
    let j
    try {
      const st = lstatSync(join(dir, 'look.json'))
      if (!st.isFile() || st.size > LIMITS.manifest) return null
      j = JSON.parse(readFileSync(join(dir, 'look.json'), 'utf8'))
    } catch { return null }
    if (!j || typeof j !== 'object' || j.look !== 1 || j.api !== LOOK_API || j.id !== id) return null
    const entry = j.entry === undefined ? 'index.html' : j.entry
    if (!lookFileValid(entry) || (j.preview !== undefined && !lookFileValid(j.preview))) return null
    const hash = hashOf(dir)
    if (!hash) return null
    const pick = ['look', 'id', 'name', 'author', 'description', 'api', 'entry', 'preview', 'shells', 'permissions', 'options']
    return { ...Object.fromEntries(pick.filter(k => j[k] !== undefined).map(k => [k, j[k]])), entry, hash }
  }
  return {
    get dir() { return looksDir },
    /** Every valid Look folder, A to Z. A broken one is left out (it can't be picked), never an error. */
    list() {
      let names = []
      try { if (!inside(looksDir)) return []; names = readdirSync(looksDir).sort() } catch { return [] }
      return names.filter(n => ID.test(n)).slice(0, LIMITS.looks).map(read).filter(Boolean)
    },
    /** One file of one Look, or null: { path, size, type }. */
    file(id, rel) {
      if (!ID.test(String(id || '')) || !lookFileValid(rel)) return null
      // The Look folder is a real folder (never a link) inside Look/looks/, inside the Files root; the file resolves
      // inside that folder and inside the Files root.
      const dir = join(looksDir, id)
      try { if (!lstatSync(dir).isDirectory()) return null } catch { return null }
      if (!inside(looksDir) || !inside(dir, looksDir) || !inside(dir)) return null
      // No link anywhere on the way: the file is exactly <real folder>/<rel>, so what is served is what the hash covers.
      const realDir = inside(dir), real = inside(join(dir, ...rel.split('/')), dir)
      if (!real || !realDir || !inside(real) || real !== join(realDir, ...rel.split('/'))) return null
      let st; try { st = statSync(real) } catch { return null }
      if (!st.isFile() || st.size > LIMITS.file) return null
      return { path: real, size: st.size, type: LOOK_TYPES[extname(real).toLowerCase()] || 'application/octet-stream', mtimeMs: st.mtimeMs, ino: st.ino }
    },
    /** Look/LOOKS.md = this box's guide (best effort; never creates the Files root itself). */
    ensureGuide(text = (() => { try { return readFileSync(GUIDE, 'utf8') } catch { return '' } })()) {
      try {
        if (!text) return false
        lstatSync(top)
        const file = join(top, LOOK_FOLDER, 'LOOKS.md')
        try { if (readFileSync(file, 'utf8') === text) return true } catch { /* missing: write it */ }
        const made = mkdirSync(join(top, LOOK_FOLDER, 'looks'), { recursive: true })
        if (made) { try { chmodSync(join(top, LOOK_FOLDER), 0o775); chmodSync(join(top, LOOK_FOLDER, 'looks'), 0o775) } catch { /* best effort */ } }
        if (!inside(join(top, LOOK_FOLDER))) return false
        const tmp = join(top, LOOK_FOLDER, `.looks-${process.pid}-${Date.now()}.tmp`)
        try { writeFileSync(tmp, text, { mode: 0o664 }); renameSync(tmp, file) } catch { try { rmSync(tmp, { force: true }) } catch { /* nothing */ } return false }
        return true
      } catch { return false }
    },
  }
}
