'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE||join(__dirname,'..')
const {nativeMode}=require(join(root,'lib/native'))
const {pausedRecovery}=require(join(root,'lib/paused'))
const {fixture}=require('./paused-lab.cjs')
const key='PlugAndChargeNoAuth',ok={configurationKey:[{key,value:'2',readonly:false}]}
const guard={from:'1',to:'2',token:'1'.repeat(32)}

// Simulate a returning socket with a real accepted Start and an in-memory
// journal. No native-mode result, session grant or status crosses the gap.
function returning(t,variant) {
  const f=fixture(undefined,{stoppedOnly:true}),s=f.s
  f.connect();s.beginConnection(true,true);f.tick(2000)
  s.enrolled=()=>true;s.recovery.load=()=>f.saved
  f.status('Available');f.tick();f.status('Preparing');f.tick()
  const start=f.start(),id=start.transactionId
  assert.equal(start.idTagInfo.status,'Accepted')
  f.tick(2000);s.detach()
  const saved=structuredClone(f.saved),requests=[],settings={guard:null,staged:false,lookups:0},attempts=[]
  let seq=0,ms=0
  const clock=s.clock(),wall=s.now()
  s.clock=()=>clock+ms;s.now=()=>wall+ms
  const send=frame=>{if(frame[0]===2){requests.push(frame);s.sentRead(frame[1])}}
  const binding={manual:true,nativeNoAuth:true,allowDefaultId:true,readNativeMode:true,
    hasNativeRequest:()=>settings.staged,readNativeGuard:()=>settings.guard,
    nextNativeMode:()=>{settings.lookups++;return null},
    writeNativeGuard:()=>attempts.push('write'),consumeNativePermit:()=>attempts.push('permit')}
  const log={info(){},debug(){},warn(){}}
  if(variant==='guard')settings.guard=guard
  if(variant==='permit')settings.staged=true
  if(variant==='generic')binding.chargerProfile='ocpp16j'
  if(variant==='no receipt')delete s.issued.receipt
  if(variant==='inferred')s.issued.inferred=true
  s.attach(send)
  s.transportReady=()=>!s.transportUncertain
  s.beginConnection(true,variant!=='boot')
  const mode=nativeMode(binding,s,send,log)
  s.paused=pausedRecovery(binding,s,send,log,mode)
  mode.boot()
  function tick(n=1000){ms+=n;s.tick();mode.tick();if(!s.readBusy)mode.refreshIdle()}
  function route(frame){
    if(mode.defer(frame))return
    const duplicate=frame[0]===2 && s.replies.has(frame[1])
    const reply=s.receive(frame)
    mode.receive(frame,duplicate || (frame[0]===2 && reply?.[0]!==3))
    s.paused.receive(frame,reply,duplicate)
    return frame
  }
  const call=(action,payload)=>route([2,'sample-'+(++seq),action,payload])
  const sample=(ref=id,age=0)=>call('MeterValues',{connectorId:1,transactionId:ref,
    meterValue:[{timestamp:new Date(s.now()-age).toISOString(),sampledValue:[
      {measurand:'Power.Active.Import',unit:'W',value:'0'},
      {measurand:'Energy.Active.Import.Register',unit:'Wh',value:'120'}]}]})
  const status=(label='SuspendedEV')=>call('StatusNotification',{connectorId:1,status:label,errorCode:'NoError',timestamp:s.iso()})
  const reply=(i=0,data=ok)=>route([3,requests[i][1],data])
  t.after(()=>{
    mode.down();s.detach()
    assert.deepEqual(attempts,[])
    for(const frame of requests)assert.deepEqual(frame.slice(2),['GetConfiguration',{key:[key]}])
  })
  tick()
  assert.equal(requests.length,1)
  return {s,settings,requests,mode,id,reply,route,call,tick,sample,status,saved,f}
}

for(const corroborated of [false,true])test('One read-only retry after return timeout, corroborated='+corroborated,t=>{
  const {s,requests,mode,id,tick,sample,status,reply,saved,f}=returning(t)
  tick(12000)
  assert.equal(mode.snapshot().state,'failed')
  reply()
  assert.equal(mode.snapshot().verified,false)
  tick(11999);sample()
  if(corroborated)status()
  assert.equal(s.read().canStop,corroborated)
  assert.equal(requests.length,1)
  tick(1)
  assert.equal(requests.length,2)
  assert.notEqual(requests[1][1],requests[0][1])
  assert.equal(mode.snapshot().state,'failed')
  assert.equal(s.read().canStop,corroborated)
  reply()
  assert.equal(mode.snapshot().verified,false)
  reply(1)
  assert.equal(mode.snapshot().verified,true)
  assert.equal(mode.snapshot().value,'2')
  assert.equal(s.read().canStop,corroborated)
  assert.equal(s.read().canStart,false)
  assert.equal(s.issued.id,id)
  assert.deepEqual(f.saved,saved)
})

test('Suspension and other reads postpone a retry until a fresh healthy sample',t=>{
  const {s,requests,tick,sample}=returning(t)
  s.suspendWrites();tick(12000);tick(12000);sample();tick()
  assert.equal(requests.length,1)
  s.resumeWrites();tick()
  assert.equal(requests.length,1)
  sample();s.sentRead('other');tick(499)
  assert.equal(requests.length,1)
  s.finishRead(true);tick()
  assert.equal(requests.length,2)
})

for(const variant of ['guard','permit','boot','generic','no receipt','inferred','late guard','late permit',
  'revoked','switched','disk','bad reply','error','wrong sample','old sample','no sample','expired','interrupted',
  'delayed','fault','not ready','waiting'])test('Return timeout excludes '+variant,t=>{
  const {s,settings,tick,requests,sample,id,reply,route}=returning(t,variant)
  if(variant==='bad reply')reply(0,{configurationKey:[]})
  if(variant==='error')route([4,requests[0][1],'NotSupported','',{}])
  tick(12000);tick(variant==='expired'?120000:12000)
  if(variant==='late guard')settings.guard=guard
  if(variant==='late permit')settings.staged=true
  if(variant==='revoked')s.enrolled=()=>false
  if(variant==='switched')s.bindingCurrent=()=>false
  if(variant==='disk')s.recovery.load=()=>null
  if(variant==='interrupted')s.interrupted={type:'stop',tx:id}
  if(variant==='delayed')s.suspendWrites()
  if(variant==='fault')s.stationFault=true
  if(variant==='not ready')s.transportReady=()=>false
  if(variant==='waiting')s.waitingRead={}
  if(variant!=='no sample')sample(variant==='wrong sample'?id+1:id,variant==='old sample'?11000:0)
  tick()
  assert.equal(requests.length,1)
})

for(const variant of ['timeout','rejected','malformed','guard','permit','uncertain','revoked','storage'])
  test('Recovery read cannot authorize or repeat after '+variant,t=>{
    const {s,settings,mode,tick,requests,sample,reply,route}=returning(t)
    tick(12000);tick(12000);sample();tick()
    assert.equal(requests.length,2)
    if(variant==='guard')settings.guard=guard
    if(variant==='permit')settings.staged=true
    if(variant==='uncertain')s.suspendWrites()
    if(variant==='revoked')s.enrolled=()=>false
    if(variant==='storage')s.recovery.load=()=>null
    if(variant==='timeout')tick(12000)
    if(variant==='rejected')route([4,requests[1][1],'NotSupported','',{}])
    else reply(1,variant==='malformed'?{configurationKey:[]}:ok)
    s.resumeWrites()
    tick(20000);sample();tick()
    assert.equal(requests.length,2)
    assert.equal(mode.snapshot().state,'failed')
    assert.equal(s.read().canStart,false)
  })

test('A replay after the pong cannot turn a suspended reading into healthy traffic',t=>{
  const {s,mode,tick,requests,sample,route}=returning(t)
  tick(12000);tick(12000)
  s.suspendWrites();mode.cancelDeferred()
  const suspended=sample()
  s.resumeWrites();route(suspended);tick()
  assert.equal(requests.length,1)
  sample();tick()
  assert.equal(requests.length,2)
})

for(const during of [false,true])test('A new heartbeat delay invalidates outstanding evidence, in flight='+during,t=>{
  const {s,mode,tick,requests,sample,reply}=returning(t)
  tick(12000);tick(12000);sample()
  if(during)tick()
  s.suspendWrites();mode.cancelDeferred()
  s.resumeWrites();tick()
  if(during)reply(1)
  assert.equal(requests.length,during?2:1)
  assert.equal(mode.snapshot().state,'failed')
})

for(const value of ['1','2'])test('Recovery in mode '+value+' requires a separate deliberate read to change settings',t=>{
  const {s,settings,mode,tick,requests,sample,reply,call,status,id}=returning(t)
  tick(12000);tick(12000);sample();status();tick();reply(1,{configurationKey:[{key,value,readonly:false}]})
  assert.equal(s.read().canStop,true)
  tick();call('StopTransaction',{transactionId:id,meterStop:120,timestamp:s.iso()})
  tick();status('Available')
  assert.equal(s.issued,null)
  tick();tick()
  assert.equal(mode.snapshot().state,'verified')
  assert.equal(requests.length,2)
  settings.staged=true
  tick()
  assert.equal(mode.snapshot().state,'checking')
  assert.equal(requests.length,3)
  assert.equal(settings.lookups,0)
  settings.staged=value==='2'
  reply(2);tick()
  assert.equal(settings.lookups,settings.staged?1:0)
  assert.equal(requests.length,3)
})

test('A late retry cannot follow the session across teardown or an independent Stop',t=>{
  for(const down of [false,true]){
    const {s,mode,tick,requests,sample,reply,call,status,id}=returning(t)
    tick(12000);tick(12000);sample();status();tick()
    assert.equal(requests.length,2)
    if(down)mode.down()
    else call('StopTransaction',{transactionId:id,meterStop:120,timestamp:s.iso()})
    reply(1)
    assert.equal(mode.snapshot().verified,false)
    assert.equal(mode.busy,false)
  }
})

for(const condition of ['read-only','stale','guard'])test('No settings refresh after recovery with '+condition,t=>{
  const {s,mode,tick,sample,reply,status,call,requests,settings,id}=returning(t)
  tick(12000);tick(12000);sample();status();tick()
  reply(1,{configurationKey:[{key,value:'2',readonly:condition==='read-only'}]})
  assert.equal(mode.snapshot().verified,true)
  tick();call('StopTransaction',{transactionId:id,meterStop:120,timestamp:s.iso()})
  tick();status('Available')
  if(condition==='guard')settings.guard=guard
  settings.staged=true
  tick(condition==='stale'?15001:1000)
  assert.equal(settings.lookups,0)
  assert.equal(requests.length,2)
})
