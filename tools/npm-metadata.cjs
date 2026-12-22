'use strict'

const {createHash} = require('node:crypto')

function assertArchive(reviewed, packed, integrity) {
  if (!Buffer.isBuffer(reviewed) || !reviewed.length || !Buffer.isBuffer(packed) ||
      integrity !== 'sha512-' + createHash('sha512').update(reviewed).digest('base64') ||
      !reviewed.equals(packed)) {
    throw new Error('Reviewed npm archive or SHA-512 mismatch')
  }
}

// Check JSON keys as well as values, including npm's README and future fields.
// Never include suspect strings, paths, keys or CLI errors in diagnostics.
function assertSafeMetadata(manifest, localNames = []) {
  const reject = () => { throw new Error('Unsafe or unverifiable npm metadata') }
  const names = localNames.map(name => name.normalize('NFKC').toLowerCase())
  function check(text, key = false) {
    // Keep ordinary web URLs, scoped names, relative links and "On / Off".
    // Inspect encoded separators too, including double-escaped file URLs.
    for (let round = 0; round <= 3; round++) {
      const s = text.normalize('NFKC').toLowerCase()
        .replace(/\\u00(2f|3a|5c)/g, (_, code) => String.fromCharCode(parseInt(code, 16)))
        .replaceAll('\\', '/')
      const paths = s.replace(/\b(?:https?|wss?|git\+ssh):\/\/(?:<bridge-ip>:<port>)?/g, 'URL')
        .replace(/<\/[a-z][a-z0-9-]*>/g, '')
      if ((key && (s === '_resolved' || s === '_from')) ||
          /(?:^|[^a-z0-9_])file\s*:(?=\S|$)/.test(s) ||
          /(?:^|[\s"'“”‘’(`=\[{:|,;<>*])(?:[a-z]:|~[\w.-]*|\$home|\.\.)?\/(?=\S|$)/.test(paths) ||
          /(?:^|[^a-z0-9])(?:\.codex|documents\/codex)(?:[/\s]|$)/.test(s) ||
          names.some(name => name && s.includes(name))) reject()
      if (!/%[a-f0-9]{2}/i.test(text)) return
      try { text = text.replace(/(?:%[a-f0-9]{2})+/gi, decodeURIComponent) }
      catch { reject() }
    }
    reject()
  }
  function walk(value, depth) {
    if (depth > 50) reject()
    if (typeof value === 'string') return check(value)
    if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return
    if (typeof value !== 'object' || (!Array.isArray(value) &&
        ![Object.prototype, null].includes(Object.getPrototypeOf(value)))) reject()
    for (const [key, child] of Object.entries(value)) {
      check(key, true)
      walk(child, depth + 1)
    }
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
      !Object.keys(manifest).length) reject()
  walk(manifest, 0)
}

module.exports = {assertArchive, assertSafeMetadata}
