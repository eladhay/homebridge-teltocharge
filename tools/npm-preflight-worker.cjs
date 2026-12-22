'use strict'

// Run only through npm-preflight.cjs in its private, no-network subprocess.
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const fs = require('node:fs')
const {client, bindPublisher, receipt, registry, npmVersion} = require('./npm-client.cjs')
const {userInfo} = require('node:os')
const {dirname, join} = require('node:path')
const {distribution, checkReleaseFiles} = require('./distribution.cjs')
const {assertArchive, assertSafeMetadata} = require('./npm-metadata.cjs')
const releaseFiles = require('./release-files.cjs')

const root = process.cwd()
const dir = join(root, 'package')
const integrity = process.env.REVIEWED_INTEGRITY
const asJSON = value => JSON.parse(JSON.stringify(value))
let phase = 'client'

function extract(tar, file) {
  const modes = new Map()
  let total = 0
  // Inspect every member before extraction. Only the reviewed literal paths
  // are valid, with no aliases, links, duplicate entries or auxiliary files.
  tar.t({file, sync:true, strict:true, onReadEntry(entry) {
    const relative = entry.path.slice('package/'.length)
    assert.ok(entry.type === 'File' && entry.path === 'package/' + relative)
    assert.ok(releaseFiles.includes(relative) && !modes.has(relative))
    assert.ok(entry.mode === 0o644 || entry.mode === 0o755)
    total += entry.size
    assert.ok(total <= 64 * 1024 * 1024)
    modes.set(relative, entry.mode)
  }})
  assert.deepEqual([...modes.keys()].sort(), releaseFiles)
  checkReleaseFiles([...modes].map(([path, mode]) => ({path, mode})))
  fs.mkdirSync(dir, {mode:0o700})
  tar.x({file, sync:true, strict:true, cwd:dir, strip:1, preserveOwner:false})
  return modes
}

function checkTree(modes) {
  const files = []
  for (const path of fs.readdirSync(dir, {recursive:true})) {
    const stat = fs.lstatSync(join(dir, path))
    if (stat.isDirectory()) {
      assert.ok(releaseFiles.some(name => name.startsWith(path + '/')))
      continue
    }
    assert.ok(stat.isFile() && stat.nlink === 1)
    assert.equal(stat.mode & 0o7777, modes.get(path))
    files.push(path)
  }
  assert.deepEqual(files.sort(), releaseFiles)
}

// npm's dry run stops before this builder runs. Intercept its one transport
// import before loading npm libraries. There is no real or fallback transport.
function captureBuilder(npm) {
  const records = []
  const capture = async (route, options) => {
    assert.equal(route, 'homebridge-teltocharge')
    assert.equal(options.method, 'PUT')
    assert.equal(options.registry, registry)
    assert.equal(options.offline, true)
    assert.equal(options.ignoreScripts, true)
    assert.equal(options.provenance, false)
    assert.ok(!options.stage && !options.provenanceFile)
    records.push(asJSON(options.body))
    return {}
  }
  capture.pickRegistry = () => registry
  const build = bindPublisher(npm, capture)
  return async (manifest, bytes, options) => {
    await build(manifest, bytes, options)
    assert.equal(records.length, 1)
    return records[0]
  }
}

async function run() {
  assert.equal(process.versions.node, '26.15.0')
  for (const capability of ['net', 'child', 'worker']) assert.equal(process.permission.has(capability), false)
  assert.equal(process.permission.has('fs.read', dirname(root)), false)
  const npm = client(process.env.npm_execpath)
  const capture = captureBuilder(npm)
  const PackageJson = npm('@npmcli/package-json')
  const pack = npm('libnpmpack')

  phase = 'archive'
  const file = join(root, 'reviewed.tgz')
  const reviewed = fs.readFileSync(file)
  assertArchive(reviewed, reviewed, integrity)
  process.umask(0o022) // The containing directory remains owner-only.
  const modes = extract(npm('tar'), file)
  checkTree(modes)
  process.chdir(dir)

  phase = 'manifest'
  const source = JSON.parse(fs.readFileSync('package.json', 'utf8'))
  const inspect = value => assertSafeMetadata(value, [userInfo().username])
  inspect(source)
  assert.equal(distribution(source), 'release')
  assert.deepEqual(source, require('../package.json'))
  const {name, version, description} = source
  // npm normalizes the parenthesized handle in the existing author name.
  // Pin the reviewed wire form without touching the author in the archive.
  const expected = {...source, author:{name:'Elad Hayun', url:'eladhay'}, _id:name + '@' + version,
    readmeFilename:'README.md', readme:fs.readFileSync('README.md', 'utf8')}
  const spec = npm('npm-package-arg')('.')
  assert.equal(spec.type, 'directory')
  assert.equal(spec.fetchSpec, dir)
  const options = {offline:true, ignoreScripts:true, dryRun:true, cache:join(root, 'cache'),
    prefix:dir, registry, npmVersion, access:'public', defaultTag:'latest', provenance:false}

  // Match the directory branch of npm CLI's getManifest on both sides of pack.
  async function prepare() {
    const pkg = await PackageJson.fix(spec.fetchSpec, {changes:[]})
    const {content} = await pkg.prepare()
    inspect(content)
    assert.deepEqual(asJSON(content), expected)
    return content
  }
  await prepare()
  phase = 'repack'
  const packed = await pack(spec, options)
  assertArchive(reviewed, packed, integrity)
  phase = 'manifest'
  const prepared = await prepare()
  checkTree(modes)

  phase = 'payload'
  const body = await capture(prepared, packed, options)
  const filename = name + '-' + version + '.tgz'
  const {_attachments, ...metadata} = body
  inspect(metadata)
  assert.deepEqual(metadata, {_id:name, name, description, access:'public',
    'dist-tags':{latest:version}, versions:{[version]:{...expected,
      _nodeVersion:process.versions.node, _npmVersion:npmVersion, dist:{
        tarball:'http://registry.npmjs.org/' + name + '/-/' + filename, integrity,
        shasum:createHash('sha1').update(reviewed).digest('hex')
      }}}})
  // Compare the actual encoded attachment, including its length and file name.
  assert.deepEqual(_attachments, {[filename]:{content_type:'application/octet-stream',
    length:reviewed.length, data:reviewed.toString('base64')}})
  process.stdout.write(receipt(body))
}

run().catch(() => {
  // Raw exceptions can contain filesystem locations or confidential metadata.
  process.stdout.write(phase)
  process.exitCode = 1
})
