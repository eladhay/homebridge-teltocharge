'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {join}=require('node:path')
const vm=require('node:vm')

// Test the shipped HTML, including its embedded station logic. Only provide
// the DOM operations it uses. This is supplementary to visual WebKit checks.
test('Standalone demo follows car-side waiting, manual control and errors offline',async()=>{
  const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
  const html=fs.readFileSync(join(root,'demo/TeltoCharge.html'),'utf8')
  assert.ok(html.includes("default-src 'none'") && html.includes("connect-src 'none'"))
  assert.doesNotMatch(html,/<(script|iframe|img|link)\b[^>]*(src|href)=/i)
  const elements=new Map()
  function button(scene) {
    return {dataset:{scene},classList:{toggle(){}},setAttribute(key,value){ this[key]=value }}
  }
  for (const [,id] of html.matchAll(/\bid="(\w+)"/g)) elements.set(id,button())
  const scenes=[...html.matchAll(/\bdata-scene="(\w+)"/g)].map(([,key])=>button(key))
  assert.equal(scenes.length,6)
  const el=id=>elements.get(id)
  const choose=key=>scenes.find(item=>item.dataset.scene===key).onclick()
  const session=()=>el('action').onclick()
  const values=()=>['power','use','count'].map(id=>String(el(id).textContent))
  const document={getElementById:el,querySelectorAll:()=>scenes}
  let pulse
  const script=html.match(/<script>([\s\S]+)<\/script>/)[1]
  vm.runInNewContext(script,{document,performance,setTimeout,clearTimeout,setInterval:f=>{pulse=f}},{timeout:3000})
  assert.deepEqual(values(),['On','No','0'])
  choose('charging')
  pulse()
  assert.deepEqual(values(),['On','Yes','0'])
  await session()
  assert.deepEqual(values(),['Off','No','1'])
  await session()
  assert.deepEqual(values(),['On','Yes','2'])
  choose('unplugged')
  assert.deepEqual(values(),['Off','No','2'])
  assert.ok(el('action').disabled)
  for (const key of ['fault','lost']) {
    choose(key)
    assert.deepEqual(values(),['Unknown','Unknown','2'])
    assert.ok(el('action').disabled)
  }
  el('reset').onclick()
  await session(); await session()
  assert.deepEqual(values(),['On','No','2'])
  choose('ready')
  await session()
  assert.deepEqual(values(),['On','Yes','3'])
})
