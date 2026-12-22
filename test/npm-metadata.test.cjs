'use strict'

const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {test} = require('node:test')
const {assertSafeMetadata, assertArchive} = require('../tools/npm-metadata.cjs')

const sri = bytes => 'sha512-' + createHash('sha512').update(bytes).digest('base64')
const manifest = {
  name: 'example-pkg', version: '1.2.3', _id: 'example-pkg@1.2.3',
  repository: {type: 'git', url: 'git+https://example.invalid/team/example-pkg.git'},
  homepage: 'https://example.invalid/team/example-pkg#readme',
  dist: {tarball: 'https://registry.npmjs.org/example-pkg/-/example-pkg-1.2.3.tgz',
    integrity: sri('fixture')},
  scripts: {test: 'node --test test/*.test.cjs', check: 'node tools/foo.cjs'},
  dependencies: {'@example/ui': '1.0.0'},
  files: ['index.js', 'lib/', 'docs/setup.md'],
  readme: '[Setup](./docs/setup.md)\n![Demo](images/demo.png)\n<details>On / Off</details>'
}

function rejectsPrivately(fn) {
  assert.throws(fn, error => error instanceof Error && !error.message.includes('PRIVATE_MARKER'))
}

test('npm metadata accepts public URLs, scoped names, scripts and relative Markdown links', () => {
  assertSafeMetadata(manifest)
  assertSafeMetadata({...manifest, readme:'Use `wss://<bridge-ip>:<port>/ocpp/`.'})
})

test('npm metadata forbids either tarball field even if empty or relative', () => {
  for (const key of ['_resolved', '_from']) {
    for (const value of ['', null, 'fixture.tgz', 'file:./fixture.tgz']) {
      rejectsPrivately(() => assertSafeMetadata({...manifest, [key]: value}))
    }
    rejectsPrivately(() => assertSafeMetadata({...manifest, nested: [{[key]: 'PRIVATE_MARKER'}]}))
  }
})

test('npm metadata checks nested keys and values without printing the path or field name', () => {
  for (const value of [
    '/Users/PRIVATE_MARKER/src/app',
    'built in /opt/PRIVATE_MARKER/review',
    'C:\\work\\PRIVATE_MARKER\\pkg.tgz',
    'D:/PRIVATE_MARKER/pkg.tgz',
    '\\\\server\\PRIVATE_MARKER\\pkg.tgz',
    'file:///tmp/PRIVATE_MARKER/package.tgz',
    'FILE:./PRIVATE_MARKER/package.tgz',
    'Read more\n[Local](/workspace/PRIVATE_MARKER/guide.md)',
    '<code>/opt/PRIVATE_MARKER/pkg</code>',
    '[README](</private/tmp/PRIVATE_MARKER/pkg>)',
    '“/Users/PRIVATE_MARKER/work”',
    '**/opt/PRIVATE_MARKER/pkg**',
    'out >/tmp/PRIVATE_MARKER/file',
    'Documents/Codex/PRIVATE_MARKER/work',
    '.codex/PRIVATE_MARKER',
    '~someone/PRIVATE_MARKER/pkg',
    '%EF%BC%8Fopt/PRIVATE_MARKER/file',
    '%252Fopt%252FPRIVATE_MARKER%252Ffile',
    'file%3A%2F%2F%2Ftmp%2FPRIVATE_MARKER%2Fpackage.tgz'
  ]) {
    rejectsPrivately(() => assertSafeMetadata({...manifest, future: [{source: value}]}))
  }
  rejectsPrivately(() => assertSafeMetadata({...manifest, future: {'/opt/PRIVATE_MARKER/pkg': true}}))
})

test('local account names, disguised fields and unverifiable values fail closed', () => {
  rejectsPrivately(() => assertSafeMetadata({...manifest, name:'PRIVATE_MARKER'}, ['private_marker']))
  rejectsPrivately(() => assertSafeMetadata({...manifest, '%5ffrom':'PRIVATE_MARKER'}))
  for (const value of [undefined, {}, null, [], {...manifest, extra:Infinity}]) {
    rejectsPrivately(() => assertSafeMetadata(value))
  }
})

test('archive verification binds both buffers to one reviewed SHA-512', () => {
  const reviewed = Buffer.from('PRIVATE_MARKER original')
  const changed = Buffer.from('PRIVATE_MARKER modified')
  const digest = sri(reviewed)
  assertArchive(reviewed, Buffer.from(reviewed), digest)
  for (const inputs of [
    [reviewed, changed, digest],
    [reviewed, changed, sri(changed)],
    [changed, changed, digest],
    [Buffer.alloc(0), Buffer.alloc(0), sri('')],
    [reviewed, reviewed, undefined],
    [reviewed, reviewed, 'PRIVATE_MARKER'],
    [reviewed, reviewed, digest.replace('sha512-', 'sha256-')],
    [reviewed, reviewed, digest + ' ' + sri(changed)]
  ]) rejectsPrivately(() => assertArchive(...inputs))
})
