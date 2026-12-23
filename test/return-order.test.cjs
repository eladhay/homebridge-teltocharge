'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {fixture}=require('./paused-lab.cjs')
const {diagnostics}=require(join(process.env.TELTO_PACKAGE||join(__dirname,'..'),'lib/diagnostics'))

function waiting(t){
  const f=fixture(undefined,{stoppedOnly:true})
  const {s}=f
  s.recovery.load=()=>f.saved
  s.enrolled=()=>true
  f.connect();s.beginConnection(true,true);f.tick(2000)
  f.status('Available');f.tick();f.status('Preparing');f.tick()
  const start=f.start()
  assert.equal(start.idTagInfo.status,'Accepted')
  const id=start.transactionId
  f.tick(20000)
  f.connect();s.beginConnection(true,true);f.tick(4000)
  const sample=(time,wh='123',context='Sample.Periodic',ref=id,power='0')=>
    f.call('MeterValues',{connectorId:1,transactionId:ref,meterValue:[{
      timestamp:new Date(time).toISOString(),sampledValue:[
        {measurand:'Energy.Active.Import.Register',unit:'Wh',value:wh,context},
        {measurand:'Power.Active.Import',unit:'W',value:power,context}]}]})
  const old=s.bootWall-12000
  t.after(()=>assert.deepEqual(f.actions(),[]))
  return {...f,id,sample,old}
}

for(const order of ['fresh then queued','queued then fresh','fresh only','queued only','charging']){
  test('Current status reconciles only the current meter observation, '+order,t=>{
    const f=waiting(t),s=f.s
    if(order.startsWith('queued'))f.sample(f.old,'121')
    const stamp=s.now()
    if(order!=='queued only')f.sample(stamp,'123',undefined,f.id,order==='charging'?'7200':'0')
    const proof=s.meterProof
    f.tick(300)
    if(order==='fresh then queued'||order==='charging'){
      f.sample(f.old,'121')
      assert.equal(s.meterProof?.timestamp,stamp)
      assert.equal(s.meterProof?.at,proof.at)
      assert.equal(s.meterProof?.received,proof.received)
    }
    assert.equal(s.read().canStop,false)
    f.tick(3000)
    f.status(order==='charging'?'Charging':'SuspendedEV')
    const actual=order!=='queued only'
    assert.equal(s.read().canStop,actual)
    if(actual)assert.equal(s.transaction?.id,f.id)
  })
}
for(const variant of ['register reversal','no reference','wrong current','other profile','held end',
  'intervening Stop','detached','two reordered','expired','boundary','no enrollment','bad receipt',
  'unverified mode','fault','unsupported','inferred','old context','expired on arrival']){
  test('Reordered observation cannot grant control after '+variant,t=>{
    const f=waiting(t),s=f.s
    f.sample(s.now())
    f.tick(500)
    if(variant==='other profile')s.expectedModel.chargerProfile='ocpp16j'
    if(variant==='held end')s.hold=true
    if(variant==='inferred')s.issued.inferred=true
    if(variant==='unsupported')s.issued.unsupportedStop=true
    if(variant==='expired on arrival')f.tick(30000)
    if(variant==='no reference')f.call('MeterValues',{connectorId:1,meterValue:[]})
    if(variant==='wrong current')f.sample(s.now(),'123',undefined,f.id+1)
    f.sample(f.old,variant==='register reversal'?'150':'120',variant==='old context'?'Transaction.End':undefined)
    if(variant==='two reordered')f.sample(f.old+100,'120')
    if(variant==='no enrollment')s.enrolled=()=>false
    if(variant==='unverified mode')s.paused.modeVerified=()=>false
    if(variant==='bad receipt')s.referenceStored=()=>false
    if(variant==='intervening Stop')f.stop(f.id)
    if(variant==='detached'){f.connect();s.beginConnection(true,true)}
    if(variant==='fault')f.status('Faulted')
    if(variant==='boundary')f.status('Available')
    f.tick(variant==='expired'?29500:3500);f.status('SuspendedEV')
    assert.equal(s.read().canStop,false)
  })
}

// On a choppy link, the periodic reading and the heartbeat can arrive
// together. Run dispatch before diagnostics, in the same order as the server.
function crossed(t,kind='fragments'){
  const f=waiting(t),s=f.s,sent=[],events=[]
  const poll=diagnostics({nativeNoAuth:true,allowDefaultId:true},s,frame=>sent.push(frame),undefined,
    {silentReturn:kind==='silence',interruptedFragments:kind==='fragments',trace:event=>events.push(event)})
  const tick=(delta,options={})=>{f.tick(delta);poll.tick(options)}
  function incoming(frame){
    const duplicate=frame[0]===2 && s.replies.has(frame[1])
    const reply=s.receive(frame)
    poll.receive(frame,reply,duplicate)
  }
  const answer=status=>incoming([3,sent.at(-1)[1],{status}])
  const heartbeat=()=>incoming([2,'pulse','Heartbeat',{}])
  let seq=0
  function periodic({age=0,id=f.id,watts='0',wh='120',context='Sample.Periodic'}={}){
    const frame=[2,'point'+(++seq),'MeterValues',{connectorId:1,transactionId:id,meterValue:[{
      timestamp:new Date(s.now()-age).toISOString(),sampledValue:[
        {measurand:'Energy.Active.Import.Register',unit:'Wh',value:wh,context},
        {measurand:'Power.Active.Import',unit:'W',value:watts,context}]}]}]
    incoming(frame)
    return frame
  }
  poll.boot()
  for(const delta of [5000,12000,12000,12000]){tick(delta);answer('Rejected')}
  tick(23000)
  assert.equal(sent.length,4)
  assert.equal(sent.at(-1)[3].requestedMessage,'MeterValues')
  t.after(()=>assert.ok(sent.every(frame=>frame[2]==='TriggerMessage'||frame[2]==='ExtendedTriggerMessage')))
  return {...f,tick,sent,events,poll,answer,heartbeat,periodic,incoming}
}
for(const kind of ['fragments','silence'])for(const first of ['heartbeat','meter'])
  for(const watts of ['0','7200']){
    test('Matching periodic sample preserves one early read after '+kind+' / '+first+' first / '+watts,t=>{
      const f=crossed(t,kind)
      if(first==='heartbeat')f.heartbeat()
      f.periodic({watts})
      if(first==='meter')f.heartbeat()
      f.tick(2999)
      assert.equal(f.sent.length,4)
      f.tick(1)
      assert.equal(f.sent.length,5)
      assert.equal(f.sent.at(-1)[3].requestedMessage,'StatusNotification')
      f.answer('Accepted')
      f.tick(1000)
      assert.equal(f.s.read().canStop,false)
      assert.equal(f.s.read().canStart,false)
      f.status(watts==='0'?'SuspendedEV':'Charging')
      assert.equal(f.s.transaction?.id,f.id)
      assert.equal(f.s.read().canStop,true)
      f.tick(64000)
      assert.deepEqual(f.events,['returnMeterSent','returnStatusEarly'])
    })
  }

for(const reason of ['wrong ID','queued','invalid','old','future','duplicate','stale on tick','meter conflict',
  'billing','ordinary socket','pending pong','draining','missing journal','fault','other call','lost enrollment']){
  test('An ineligible reading cannot advance a connector check / '+reason,t=>{
    const f=crossed(t,reason==='ordinary socket'?'ordinary':'fragments')
    f.heartbeat()
    const frame=f.periodic({id:reason==='wrong ID'?f.id+1:f.id,watts:reason==='invalid'?'NaN':'0',
      age:reason==='queued'?80000:reason==='old'?12000:reason==='future'?-1000:reason==='stale on tick'?7000:0,
      context:reason==='billing'?'Transaction.End':'Sample.Periodic'})
    if(reason==='duplicate')f.incoming(frame)
    if(reason==='meter conflict')f.periodic({wh:'100'})
    if(reason==='missing journal')f.s.recovery.load=()=>null
    if(reason==='fault')f.s.stationFault=true
    if(reason==='other call')f.incoming([2,'other','MeterValues',{connectorId:0,meterValue:[]}])
    if(reason==='lost enrollment')f.s.enrolled=()=>false
    f.tick(3000,{pendingPong:reason==='pending pong',draining:reason==='draining'})
    assert.equal(f.sent.length,4)
    assert.equal(f.s.read().canStop,false)
  })
}

// A transport close before any application message. On the next recognized
// connection, all three status triggers fail. Meter and clock can cross.
function retry({hint=true,generic=false}={}) {
  let ms=0
  const sent=[],events=[]
  const station={resumed:true,verified:true,manual:true,needsRecovery:true,clock:()=>ms,
    read:()=>({status:'Unknown'}),streamEligible:()=>true,referenceStored:()=>true,
    issued:{id:11,receipt:'receipt'},bindingCurrent:()=>true}
  const poll=diagnostics({nativeNoAuth:true,allowDefaultId:true,...(generic?{chargerProfile:'ocpp16j'}:{})},
    station,frame=>sent.push(frame),undefined,{silentReturn:hint,trace:e=>events.push(e)})
  const tick=(t,options={})=>{ms=t;poll.tick(options)}
  const heartbeat=(t,duplicate=false)=>{ms=t;poll.receive([2,'beat','Heartbeat',{}],[3,'beat',{}],duplicate)}
  const answer=(t,status)=>{ms=t;poll.receive([3,sent[3][1],{status}])}
  poll.boot()
  for(const n of [5000,17000,29000,41000]){
    tick(n)
    if(n<41000)poll.receive([3,sent.at(-1)[1],{status:'Rejected'}])
  }
  if(!generic)assert.deepEqual(sent.map(f=>f[3].requestedMessage),['StatusNotification','StatusNotification','StatusNotification','MeterValues'])
  return {station,poll,sent,tick,heartbeat,answer,events}
}
for(const kind of ['refused','silent','beat during read']){
  test('Early status opportunity retains the normal fallback for a slow return, '+kind,()=>{
    const f=retry()
    if(kind==='refused')f.answer(42500,'Rejected')
    if(kind==='beat during read')f.heartbeat(51700)
    f.tick(53000)
    if(kind!=='beat during read')f.heartbeat(64000)
    const early=kind==='beat during read'?54700:67000
    f.tick(early-1)
    assert.equal(f.sent.length,4)
    f.tick(early)
    assert.equal(f.sent.length,5)
    assert.equal(f.sent[4][3].requestedMessage,'StatusNotification')
    assert.equal(f.station.last,undefined)
    assert.equal(f.poll.allowUnconfirmedRead,false)
    f.poll.receive([3,f.sent[4][1],{status:'Rejected'}])
    f.heartbeat(72000)
    f.tick(77000);f.tick(130999)
    assert.equal(f.sent.length,5)
    f.tick(131000)
    assert.equal(f.sent.length,6)
    assert.equal(f.sent[5][3].requestedMessage,'StatusNotification')
    assert.ok(f.sent.every(f=>f[3].requestedMessage))
    assert.equal(f.poll.allowUnconfirmedRead,false)
    assert.equal(f.station.needsRecovery,true)
    assert.ok(f.events.includes('returnMeterSent'))
    assert.ok(f.events.includes('returnStatusEarly'))
    assert.ok(f.events.includes('returnStatusDue'))
    assert.equal(f.events.includes('returnMeterTimeout'),kind!=='refused')
  })
}
for(const why of ['old link','ack','late result','unsupported','duplicate','too early','no clock',
  'fault','expired','changed issue','lost store','drain','outstanding ping','other traffic','near fallback']){
  test('Do not accelerate status after '+why,()=>{
    const f=retry({hint:why!=='old link'})
    if(why==='ack')f.answer(43000,'Accepted')
    if(why==='unsupported')f.answer(43000,'NotImplemented')
    if(why==='too early')f.heartbeat(41000)
    f.tick(53000)
    if(why==='late result')f.answer(55000,'Accepted')
    const at=why==='near fallback'?115000:64000
    if(!['too early','no clock'].includes(why))f.heartbeat(at,why==='duplicate')
    if(why==='fault')f.station.stationFault=true
    if(why==='changed issue')f.station.issued={...f.station.issued}
    if(why==='lost store')f.station.referenceStored=()=>false
    if(why==='other traffic')f.poll.receive([2,'other','MeterValues',{connectorId:1}],[3,'other',{}])
    f.tick(at+(why==='expired'?15000:4000),{draining:why==='drain',pendingPong:why==='outstanding ping'})
    assert.equal(f.sent.length,4)
    assert.equal(f.station.last,undefined)
  })
}
test('Generic inspection cannot opt in to a TeltoCharge recovery read',()=>{
  const f=retry({generic:true})
  f.heartbeat(64000);f.tick(68000)
  assert.equal(f.sent.filter(x=>x[2]==='ExtendedTriggerMessage'||x[3].requestedMessage==='MeterValues').length,0)
  assert.deepEqual(f.events,[])
})

test('A rejection after a heartbeat needs another heartbeat before an extra read',()=>{
  const f=retry()
  f.heartbeat(51600)
  f.answer(51800,'Rejected')
  f.tick(53000);f.tick(55000)
  assert.equal(f.sent.length,4)
  f.heartbeat(58000);f.tick(61000)
  assert.equal(f.sent.length,5)
  assert.equal(f.sent[4][3].requestedMessage,'StatusNotification')
})
test('A late response before the next timer cancels the unanswered hint',()=>{
  const f=retry()
  f.heartbeat(51700)
  f.answer(53100,'Accepted')
  f.tick(53900);f.tick(56000)
  assert.equal(f.sent.length,4)
  assert.equal(f.events.includes('returnMeterTimeout'),false)
})
test('A connector report replaces the fallback after an early read',()=>{
  const f=retry()
  f.heartbeat(51500);f.tick(53000);f.tick(55000)
  assert.equal(f.sent.length,5)
  f.station.last={status:'SuspendedEV',timestamp:56000,at:56000}
  f.poll.receive([2,'st','StatusNotification',{connectorId:1}],[3,'st',{}])
  assert.equal(f.poll.reconnect,undefined)
  assert.equal(f.poll.allowUnconfirmedRead,false)
  assert.equal(f.station.needsRecovery,true)
})
for(const position of ['before queued','after queued']){
  for(const event of position==='before queued'?['undated','old']:['undated','old','earlier','warning']){
    test('A '+event+' connector report '+position+' meter breaks the pair',t=>{
      const f=waiting(t),s=f.s
      f.sample(s.now())
      const timestamp=event==='old'?f.old:event==='earlier'?s.now()-1000:s.now()
      const intervening=()=>f.call('StatusNotification',{connectorId:1,status:'SuspendedEV',
        errorCode:event==='warning'?'EVCommunicationError':'NoError',
        ...(event==='undated'?{}:{timestamp:new Date(timestamp).toISOString()})})
      f.tick(300)
      if(position==='before queued')intervening()
      f.sample(f.old,'121')
      if(position==='after queued')intervening()
      f.tick(1000);f.status('SuspendedEV')
      assert.equal(s.read().canStop,false)
      f.tick(500);f.sample(s.now())
      assert.ok(s.read().canStop)
    })
  }
}
