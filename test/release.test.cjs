'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {distribution}=require('../tools/distribution.cjs')
const current=require('../package.json')
const preview={...current,version:'0.1.0-preview.10',private:true}
delete preview.publishConfig
const first={...preview,version:'0.1.0',publishConfig:{access:'public',registry:'https://registry.npmjs.org/'}}
delete first.private

test('Preview archives stay private and require an explicit reviewed version transition',()=>{
  assert.equal(distribution(preview),'preview')
  assert.equal(distribution(first),'release')
  for(const manifest of [{...preview,private:false},{...preview,private:undefined},{...preview,version:'0.1.0'},
    {...preview,publishConfig:first.publishConfig},{...first,version:'0.1.1'},{...first,version:'0.1.0-beta'},
    {...first,private:true},{...first,publishConfig:undefined},
    {...first,publishConfig:{...first.publishConfig,registry:'https://example.invalid/'}},
    {...first,publishConfig:{...first.publishConfig,tag:'next'}}]) assert.throws(()=>distribution(manifest))
})
test('Both builds require the intended repo, Homebridge discovery metadata and no lifecycle hooks',()=>{
  for (const valid of [first,preview]) {
    for (const change of [{name:'other'},{keywords:['homebridge-plugin']},{keywords:['supports-hap']},
      {repository:{url:'https://example.invalid/'}},{license:'UNLICENSED'},{main:'different.js'},
      {scripts:{...valid.scripts,prepare:'other'}},{scripts:{...valid.scripts,postinstall:'other'}}])
      assert.throws(()=>distribution({...valid,...change}))
  }
})
test('A release cannot silently drop a tested bridge line or admit an older runtime',()=>{
  for(const build of [first,preview]) {
    for(const engines of [undefined,{...build.engines,homebridge:'^2.0.0'},
      {...build.engines,homebridge:'>=1.8.4'},{...build.engines,node:'>=18'}]) {
      assert.throws(()=>distribution({...build,engines}))
    }
  }
})
