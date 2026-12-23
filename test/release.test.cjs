'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {readFileSync}=require('node:fs')
const {join}=require('node:path')
const {distribution,checkReleaseFiles}=require('../tools/distribution.cjs')
const current=require('../package.json')
const preview={...current,version:'0.3.5-preview.9',private:true}
delete preview.publishConfig
const release={...preview,version:'0.3.5',publishConfig:{access:'public',registry:'https://registry.npmjs.org/'}}
delete release.private

test('Public instructions and the newest changelog entry match the release version',()=>{
  const read=path=>readFileSync(join(__dirname,'..',path),'utf8')
  const version=current.version
  assert.equal(read('CHANGELOG.md').match(/^## (\S+)/m)?.[1],version)
  assert.ok(read('README.md').includes(`**${version}** · [Release notes]`))
  const install=read('docs/INSTALL.md')
  assert.ok(install.includes(`Version ${version} `))
  assert.deepEqual([...install.matchAll(/homebridge-teltocharge@(\S+)/g)].map(m=>m[1]),[version])
  const generic=read('docs/GENERIC.md')
  assert.deepEqual([...generic.matchAll(/\bversion (\d+\.\d+\.\d+)\b/gi)].map(m=>m[1]),[version,version])
  assert.ok(read('DEVELOPMENT.md').includes('release at exactly `'+version+'`'))
})

test('Release checks catch owner-only bundled files even when the builder can load them',()=>{
  const item=(mode)=>({path:'node_modules/ws/index.js',mode})
  checkReleaseFiles([item(0o644),item(0o755)])
  for (const mode of [0o600,0o700,0o640,0o750,undefined]) {
    assert.throws(()=>checkReleaseFiles([item(0o644),item(mode)]),/node_modules\/ws\/index\.js/)
  }
})

test('Preview archives stay private and require an explicit reviewed version transition',()=>{
  assert.equal(distribution(preview),'preview')
  assert.equal(distribution(release),'release')
  assert.equal(distribution(current),'release')
  assert.throws(()=>distribution({...preview,version:'0.3.3-preview.2'}))
  assert.throws(()=>distribution({...preview,version:'0.3.4-preview.1'}))
  for (const version of ['0.2.0','0.2.1','0.2.2','0.2.3','0.2.1-preview.13','0.3.0','0.3.1','0.3.2','0.3.3','0.3.4']) assert.throws(()=>distribution({...release,version}))
  assert.throws(()=>distribution({...preview,version:'0.2.2-preview.1'}))
  for(const manifest of [{...preview,private:false},{...preview,private:undefined},{...preview,version:'0.1.0'},
    {...preview,publishConfig:release.publishConfig},{...release,version:'0.1.0'},
    {...release,version:'0.1.2'},{...release,version:'0.1.0-beta'},
    {...release,private:true},{...release,publishConfig:undefined},
    {...release,publishConfig:{...release.publishConfig,registry:'https://example.invalid/'}},
    {...release,publishConfig:{...release.publishConfig,tag:'next'}}]) assert.throws(()=>distribution(manifest))
})
test('The public card can load its npm author and retains the three verified funding links',()=>{
  // The installed Homebridge UI skips the registry lookup on private previews.
  // Keep this guard on the public package, never override private to change a label.
  assert.equal(Object.hasOwn(current,'private'),false)
  assert.equal(current.publishConfig.access,'public')
  assert.deepEqual(current.author,{name:'Elad Hayun (eladhay)',url:'https://github.com/eladhay'})
  assert.deepEqual(current.funding,[
    {type:'paypal',url:'https://paypal.me/eladhay'},
    {type:'github',url:'https://github.com/sponsors/eladhay'},
    {type:'kofi',url:'https://ko-fi.com/eladhay'}
  ])
})
test('Both builds require the intended repo, Homebridge discovery metadata and no lifecycle hooks',()=>{
  for (const valid of [release,preview]) {
    for (const change of [{name:'other'},{displayName:'other'},{keywords:['homebridge-plugin']},{keywords:['supports-hap']},{keywords:['homebridge-plugin','supports-hap']},
      {repository:{url:'https://example.invalid/'}},{license:'UNLICENSED'},{main:'different.js'},
      {scripts:{...valid.scripts,prepare:'other'}},{scripts:{...valid.scripts,postinstall:'other'}}])
      assert.throws(()=>distribution({...valid,...change}))
  }
})
test('A release cannot silently drop a tested bridge line or admit an older runtime',()=>{
  for(const build of [release,preview]) {
    for(const engines of [undefined,{...build.engines,homebridge:'^2.0.0'},
      {...build.engines,homebridge:'>=1.8.4'},{...build.engines,node:'>=18'}]) {
      assert.throws(()=>distribution({...build,engines}))
    }
  }
})
