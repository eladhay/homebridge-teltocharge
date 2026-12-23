'use strict'

// All test data, the npm cache and the installed plugin live in a disposable
// directory. The only network exercise uses a synthetic station on loopback.
const assert = require('node:assert/strict')
const {execFileSync} = require('node:child_process')
const {createHash} = require('node:crypto')
const {mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync} = require('node:fs')
const {tmpdir} = require('node:os')
const {join, resolve} = require('node:path')
const root = join(__dirname, '..')
const manifest = require('../package.json')
const lock = require('../package-lock.json')
const schema = require('../config.schema.json')
const {distribution,checkReleaseFiles}=require('./distribution.cjs')
const host = resolve(process.env.HOMEBRIDGE_ROOT || '/usr/local/lib/node_modules/homebridge')
const releaseFiles = require('./release-files.cjs')
const {assertArchive, assertSafeMetadata} = require('./npm-metadata.cjs')

// Ordinary host checks work across the support matrix. Release verification
// additionally requires the pinned client and an independently reviewed SRI.
const args = process.argv.slice(2)
const release = args.length === 4 && args[0] === '--release'
if (args.length && !release) {
  console.error('Expected --release <npm executable> <reviewed archive> <reviewed SHA-512 SRI>')
  process.exit(1)
}
if (release) {
  try {
    const {preflight} = require('./npm-preflight.cjs')
    console.log(JSON.stringify(preflight(args[1], args[2], args[3])))
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}

function verify(tmp) {
  const env = {PATH:process.env.PATH, HOME:tmp, TMPDIR:tmp, HOMEBRIDGE_ROOT:host,
    npm_config_cache:join(tmp,'cache')}
  const node = (args,extra={})=>execFileSync(process.execPath,args,{
    cwd:root,env:{...env,...extra},timeout:90000,stdio:'inherit'
  })
  const npm = (...cmd)=>execFileSync(release ? process.execPath : 'npm',[
    ...(release ? [realpathSync(args[1])] : []),...cmd,'--offline','--no-audit','--no-fund',
    '--ignore-scripts','--no-update-notifier'],{cwd:tmp,env,encoding:'utf8',timeout:45000})
  const locked = lock.packages['node_modules/ws']
  try {
    assertSafeMetadata(manifest)
    assertSafeMetadata({readme:readFileSync(join(root,'README.md'),'utf8')})
  } catch {
    console.error('Blocked unsafe or unverifiable package metadata or README')
    process.exitCode = 1
    return
  }
  const kind=distribution(manifest)
  assert.equal(lock.name,manifest.name)
  assert.equal(lock.packages[''].name,manifest.name)
  assert.deepEqual(lock.packages[''].engines,manifest.engines)
  assert.equal(manifest.version,lock.version)
  assert.equal(manifest.version,lock.packages[''].version)
  assert.equal(manifest.license,'MIT')
  assert.equal(lock.packages[''].license,manifest.license)
  assert.deepEqual(manifest.author,{name:'Elad Hayun (eladhay)',url:'https://github.com/eladhay'})
  const license=readFileSync(join(root,'LICENSE'),'utf8')
  assert.ok(license.startsWith('MIT License\n\nCopyright (c) 2026 '+manifest.author.name+'\n\n'))
  assert.ok(license.includes('Permission is hereby granted') && license.includes('THE SOFTWARE IS PROVIDED "AS IS"'))
  const ui=lock.packages['node_modules/@homebridge/plugin-ui-utils']
  assert.deepEqual(manifest.dependencies,{ws:locked.version,'@homebridge/plugin-ui-utils':ui.version})
  assert.deepEqual(manifest.bundleDependencies,['@homebridge/plugin-ui-utils','ws'])
  assert.equal(ui.resolved,'https://registry.npmjs.org/@homebridge/plugin-ui-utils/-/plugin-ui-utils-'+ui.version+'.tgz')
  assert.match(ui.integrity,/^sha512-[A-Za-z0-9+/]{86}==$/)
  assert.equal(require('../node_modules/@homebridge/plugin-ui-utils/package.json').version,ui.version)
  assert.equal(locked.resolved,'https://registry.npmjs.org/ws/-/ws-'+locked.version+'.tgz')
  assert.match(locked.integrity,/^sha512-[A-Za-z0-9+/]{86}==$/)
  assert.equal(require('../node_modules/ws/package.json').version,locked.version)
  assert.equal(schema.pluginAlias,'TeltoCharge')
  assert.equal(schema.pluginType,'platform')
  assert.equal(schema.singular,true)
  assert.equal(schema.customUi,true)
  assert.equal(schema.schema.properties.mode.default,'off')
  assert.equal(schema.schema.properties.bindAddress.default,'127.0.0.1')
  // A Homebridge version mismatch can log an error yet still load the plugin.
  // Check both manifests here, before accepting any integration results.
  const bridge=require(join(host,'package.json'))
  assert.equal(bridge.name,'homebridge')
  if(process.env.HOMEBRIDGE_TEST_VERSION)
    assert.equal(bridge.version,process.env.HOMEBRIDGE_TEST_VERSION,'Unexpected test host version')
  const semver=require(require.resolve('semver',{paths:[host]}))
  assert.ok(semver.satisfies(bridge.version,manifest.engines.homebridge),'Unsupported Homebridge test host')
  assert.ok(semver.satisfies(process.version,bridge.engines.node),'Node version outside Homebridge range')
  assert.ok(semver.satisfies(process.version,manifest.engines.node),'Node version outside plugin range')

  const scripts = dir=>readdirSync(join(root,dir)).filter(f=>/\.c?js$/.test(f)).map(f=>join(dir,f))
  const tests = scripts('test').filter(name=>name.endsWith('.test.cjs')).sort()
  // An offloaded file can yield an empty read even when stat reports a
  // size. Node treats an empty test module as a successful file-level test.
  for(const file of [...scripts('lib'),...scripts('test'),...scripts('homebridge-ui/public')]){
    const length=readFileSync(join(root,file)).length
    assert.ok(length>0 && length===statSync(join(root,file)).size,'Incomplete source file: '+file)
  }
  const packedTests = tests.filter(name=>/TELTO_PACKAGE|require\(['"]\.\/host\.cjs['"]\)/
    .test(readFileSync(join(root,name),'utf8')))
  for (const name of ['test/platform.test.cjs','test/loopback.test.cjs','test/host-lifecycle.test.cjs','test/demo-transition.test.cjs','test/hap-authorization.test.cjs',
    'test/hoobs.test.cjs','test/diagnostics.test.cjs','test/quiet-monitor.test.cjs','test/meter-commission.test.cjs','test/meter-wire.test.cjs','test/recovery.test.cjs','test/recovery-wire.test.cjs',
    'test/matter-runtime.test.cjs','test/matter-controller.test.cjs','test/matter.test.cjs','test/meters.test.cjs','test/meters-reporting.test.cjs','test/editor-monitor.test.cjs',
    'test/start-restart-wire.test.cjs','test/native-wire.test.cjs','test/certificate-expiry.test.cjs',
    'test/session-mismatch-wire.test.cjs','test/session-display.test.cjs',
    'test/decision-trace.test.cjs','test/ordered-session-wire.test.cjs',
    'test/stream-order.test.cjs','test/paused-observation.test.cjs','test/paused-return.test.cjs','test/fragment-return.test.cjs','test/return-order.test.cjs',
    'test/paused.test.cjs','test/pause-gaps.test.cjs','test/paused-home.test.cjs',
    'test/audit-telemetry.test.cjs','test/station-binding.test.cjs','test/import-registration.test.cjs','test/one-charger.test.cjs',
    'test/native-permit-fresh.test.cjs','test/socket-frames.test.cjs','test/native-return.test.cjs','test/late-preparing.test.cjs',
    'test/declined-reconnect.test.cjs','test/early-authorization035.test.cjs','test/matter-unplugged.test.cjs',
    'test/decline-order.test.cjs','test/post-charge.test.cjs','test/post-charge-wire.test.cjs','test/live-reference.test.cjs','test/saved-reference.test.cjs',
    'test/generic-setup.test.cjs','test/generic-wire.test.cjs','test/generic-editor.test.cjs','test/generic-accessory.test.cjs',
    'test/paused-wire.test.cjs','test/history.test.cjs','test/refresh-home.test.cjs','test/stop-display.test.cjs']) {
    assert.ok(packedTests.includes(name),name+' missing or no longer exercises the installed package')
  }
  for (const file of ['index.js',...scripts('lib'),...scripts('test'),...scripts('tools'),
    ...scripts('homebridge-ui'),...scripts('homebridge-ui/public')]) {
    node(['--check',file])
  }
  node(['tools/build-demo.cjs','--check'])
  console.log('Source tests')
  node(['--test',...tests])

  const [pack] = JSON.parse(npm('pack',root,'--json'))
  assert.equal(pack.name,manifest.name)
  assert.equal(pack.version,manifest.version)
  assert.deepEqual(pack.bundled.sort(),manifest.bundleDependencies)
  assert.deepEqual(pack.files.map(f=>f.path).sort(),releaseFiles)
  if (kind==='release') checkReleaseFiles(pack.files)
  const tarball = join(tmp,pack.filename)
  const integrity = 'sha512-'+createHash('sha512').update(readFileSync(tarball)).digest('base64')
  assert.equal(integrity,pack.integrity)
  if (release) assertArchive(readFileSync(args[2]), readFileSync(tarball), args[3])
  npm('install','--no-save','--engine-strict','--prefix',tmp,tarball)
  const installed = join(tmp,'node_modules',manifest.name)
  assert.equal(realpathSync(installed),installed)
  assert.equal(distribution(require(join(installed,'package.json'))),kind)
  for (const {path} of pack.files) {
    const file = join(installed,path)
    assert.equal(realpathSync(file),file)
    assert.ok(readFileSync(file).equals(readFileSync(join(root,path))),path+' changed in package')
  }
  assert.equal(require.resolve('ws',{paths:[installed]}),join(installed,'node_modules/ws/index.js'))
  assert.equal(require.resolve('@homebridge/plugin-ui-utils',{paths:[installed]}),
    join(installed,'node_modules/@homebridge/plugin-ui-utils/dist/index.js'))
  console.log('Installed plugin tests via Homebridge PluginManager')
  node(['--test',...packedTests],{TELTO_PACKAGE:installed})
  console.log(JSON.stringify({verified:pack.id,kind,files:pack.files.length,integrity,
    offlineInstall:true,homebridge:require(join(host,'package.json')).version,
    ...(release ? {releaseMetadataVerified:true} : {})}))
}

const tmp = realpathSync(mkdtempSync(join(tmpdir(),'telto-verify-')))
try { verify(tmp) }
finally { rmSync(tmp,{recursive:true,force:true}) }
