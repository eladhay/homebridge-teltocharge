'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {nativeMode}=require(join(process.env.TELTO_PACKAGE || join(__dirname,'..'),'lib','native.js'))
const key='PlugAndChargeNoAuth'
const read=(value,readonly=false)=>({configurationKey:[{key,readonly,value}]})
function fixture(params={},status='Preparing'){
  const frames=[],logs=[]
  let now=0
  let consumed=0
  const s={verified:true,clock:()=>now,read:()=>({status})}
  const state=nativeMode({manual:true,nativeNoAuth:true,consumeNativePermit:original=>{
    assert.equal(original,'0')
    return ++consumed===1
  },...params},s,f=>frames.push(f),{info:m=>logs.push(m),warn:m=>logs.push(m)})
  const tick=(n=1000)=>{now+=n;state.tick()}
  const answer=payload=>state.receive([3,frames.at(-1)[1],payload])
  const boot=()=>{state.boot();tick()}
  boot()
  return {s,frames,logs,tick,answer,state,boot}
}
test('Only the approved key is written once and activation needs readback',()=>{
  const {s,frames,tick,answer,state,boot}=fixture()
  assert.deepEqual(frames[0].slice(2),['GetConfiguration',{key:[key]}])
  state.receive([3,'unrelated',read('1')])
  assert.equal(s.plugAndCharge,false)
  answer(read('0'));tick()
  assert.deepEqual(frames[1].slice(2),['ChangeConfiguration',{key,value:'1'}])
  tick()
  answer({status:'Accepted'})
  assert.equal(s.plugAndCharge,false)
  assert.deepEqual(frames[2].slice(2),frames[0].slice(2))
  answer(read('1'))
  assert.equal(s.plugAndCharge,true)
  state.down()
  assert.equal(s.plugAndCharge,false)
  boot();answer(read('0'));tick()
  assert.equal(frames.filter(f=>f[2]==='ChangeConfiguration').length,1)
})
test('Only a confirmed writable zero with scope and a valid permit is eligible',()=>{
  for(const changes of [{manual:false},{nativeNoAuth:false}])assert.equal(fixture(changes).frames.length,0)
  for(const result of [read('0',true),read('2'),read('false'),read('0','false'),{unknownKey:[key]},null,
    {configurationKey:[{key,readonly:false,value:'0'}],unknownKey:[key]}]){
    const {s,answer,tick,frames}=fixture()
    answer(result);tick()
    assert.equal(frames.length,1)
    assert.equal(s.plugAndCharge,false)
  }
  const observed=fixture()
  observed.answer(read('1'));observed.tick()
  assert.equal(observed.frames.length,1)
  assert.equal(observed.s.plugAndCharge,true)
  for(const st of ['Unknown','Charging','Faulted','SuspendedEV','SuspendedEVSE','Finishing']){
    const {answer,tick,frames}=fixture({},st)
    answer(read('0'));tick();assert.equal(frames.length,1)
  }
  const noPermit=fixture({consumeNativePermit:()=>false})
  noPermit.answer(read('0'));noPermit.tick()
  assert.equal(noPermit.frames.length,1)
})
test('A lost reply, reboot request or rejection never causes a reset or another write',()=>{
  for(const result of ['RebootRequired','Rejected','lost']){
    const {s,frames,tick,answer}=fixture()
    answer(read('0'));tick()
    if(result==='lost')tick(13000)
    else answer({status:result})
    answer(read('0'));tick();tick()
    assert.equal(s.plugAndCharge,false)
    assert.deepEqual(frames.map(x=>x[2]),['GetConfiguration','ChangeConfiguration','GetConfiguration'])
  }
})
