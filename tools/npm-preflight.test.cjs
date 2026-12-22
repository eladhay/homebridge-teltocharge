'use strict'

// Release client only. No publish command, registry access or lifecycle hooks.
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} = require('node:fs')
const {tmpdir} = require('node:os')
const {join} = require('node:path')
const {test} = require('node:test')
const {assertSafeMetadata, assertArchive} = require('./npm-metadata.cjs')
const {client, bindPublisher, guardedTransport, receipt, registry, npmVersion} = require('./npm-client.cjs')

test('offline manifest and archive controls with the release client', async t => {
  assert.equal(process.version, 'v26.15.0')
  assert.ok(process.permission && !process.permission.has('net') && !process.permission.has('child'))
  const npm = client(realpathSync(process.env.npm_execpath))
  const records = []
  const transport = async (route, options) => {
    records.push(JSON.parse(JSON.stringify(options.body)))
    return {}
  }
  transport.pickRegistry = () => registry
  let send = transport
  const fake = (...args) => send(...args)
  fake.pickRegistry = transport.pickRegistry
  const build = bindPublisher(npm, fake)
  const PackageJson = npm('@npmcli/package-json')
  const pack = npm('libnpmpack')
  const npa = npm('npm-package-arg')
  const pacote = npm('pacote')

  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'release-test-')))
  t.after(() => rmSync(tmp, {recursive: true, force: true}))
  const dir = join(tmp, 'package')
  mkdirSync(dir, {mode: 0o700})
  const write = (name, body) => {
    writeFileSync(join(dir, name), body)
    chmodSync(join(dir, name), 0o644)
  }
  write('package.json', JSON.stringify({name: 'homebridge-teltocharge', version: '1.2.3', license: 'MIT'}))
  write('README.md', '[Source](index.js)')
  write('index.js', 'module.exports = 1')

  const opts = {offline:true, ignoreScripts:true, dryRun:true, cache:join(tmp, 'cache'), prefix:dir,
    npmVersion, registry, provenance:false, access:'public', defaultTag:'latest'}
  const repack = () => pack(npa(dir), opts)
  const prepare = async () => {
    const pkg = await PackageJson.fix(dir, {changes: []})
    return (await pkg.prepare()).content
  }
  const before = await prepare()
  const reviewed = await repack()
  const after = await prepare()
  const integrity = 'sha512-' + createHash('sha512').update(reviewed).digest('base64')
  await t.test('directory input omits both fields and reproduces the reviewed bytes', async () => {
    for (const manifest of [before, after]) {
      assert.equal(manifest.readme, '[Source](index.js)')
      assert.ok(!('_from' in manifest) && !('_resolved' in manifest))
      assertSafeMetadata(manifest)
    }
    const rebuilt = await repack()
    assert.ok(reviewed.equals(rebuilt))
    assertArchive(reviewed, rebuilt, integrity)
    await build(after, rebuilt, opts)
    assert.equal(records.length, 1)
    assertSafeMetadata(records[0].versions['1.2.3'])
  })

  await t.test('only the reviewed payload can reach the in-memory transport', async () => {
    const digest = receipt(records[0])
    send = guardedTransport(transport, digest)
    await build(after, reviewed, opts)
    assert.equal(records.length, 2)
    await assert.rejects(build({...after, _from:'PRIVATE_MARKER'}, reviewed, opts),
      error => !error.message.includes('PRIVATE_MARKER'))
    await assert.rejects(build({...after, description:'changed'}, reviewed, opts))
    await assert.rejects(build(after, Buffer.from('changed'), opts))
    await assert.rejects(build(after, reviewed, {...opts, defaultTag:'next'}))
    await assert.rejects(build(after, reviewed, {...opts, stage:true}))
    // The registry selection can differ from the CLI flag without changing
    // the tarball URL that this npm version embeds in the body.
    transport.pickRegistry = () => 'http://registry.npmjs.org/'
    await assert.rejects(build(after, reviewed, opts))
    transport.pickRegistry = () => registry
    assert.equal(records.length, 2)
    send = transport
  })

  const archive = join(tmp, 'fixture.tgz')
  writeFileSync(archive, reviewed, {mode: 0o600})
  for (const relative of [false, true]) {
    await t.test((relative ? 'relative' : 'absolute') + ' archive input leaks a path', async () => {
      const spec = npa(relative ? './fixture.tgz' : archive, tmp)
      const manifest = await pacote.manifest(spec, {...opts, fullMetadata: true, fullReadJson: true})
      assert.ok(manifest._resolved === archive)
      assert.ok(manifest._from === 'file:' + (relative ? 'fixture.tgz' : archive))
      await build(manifest, reviewed, opts)
      const outgoing = records.at(-1).versions['1.2.3']
      assert.ok(outgoing._resolved === archive && outgoing._from === manifest._from)
      assert.throws(() => assertSafeMetadata(outgoing),
        error => error instanceof Error && !error.message.includes(tmp) && !error.message.includes('fixture.tgz'))
    })
  }

  await t.test('mode, contents and file set changes each invalidate the review', async () => {
    const rejectRepack = async () => {
      const changed = await repack()
      assert.ok(!reviewed.equals(changed))
      assert.throws(() => assertArchive(reviewed, changed, integrity))
    }
    chmodSync(join(dir, 'index.js'), 0o755)
    await rejectRepack()
    write('index.js', 'module.exports = 2')
    await rejectRepack()
    write('index.js', 'module.exports = 1')
    write('extra.js', 'module.exports = 1')
    await rejectRepack()
  })

  await t.test('npm includes README text outside package.json in the manifest', async () => {
    write('README.md', '[Local](/workspace/PRIVATE_MARKER/guide.md)')
    const manifest = await prepare()
    assert.ok(manifest.readme.includes('PRIVATE_MARKER'))
    assert.throws(() => assertSafeMetadata(manifest),
      error => error instanceof Error && !error.message.includes('PRIVATE_MARKER'))
  })
})
