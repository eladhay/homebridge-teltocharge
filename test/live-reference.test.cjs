'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {fixture}=require('./paused-lab.cjs')
function observed(){
  const f=fixture(undefined,{stoppedOnly:true})
  f.s.recovery.load=()=>f.saved
  f.s.enrolled=()=>true
  f.tick()
  assert.deepEqual(f.sent.at(-1)?.[3]?.key,['PlugAndChargeNoAuth'])
  return f
}
function asked(){
  const f=observed()
  f.cfg()
  f.tick()
  assert.equal(f.sent.at(-1)?.[2],'TriggerMessage')
  assert.deepEqual(f.sent.at(-1)?.[3],{connectorId:1,requestedMessage:'MeterValues'})
  assert.equal(f.s.read().canStop,false)
  return f
}
function response(f,id=302,power='0',energy='120',context='Trigger',when=f.s.iso()){
  f.call('MeterValues',{connectorId:1,transactionId:id,meterValue:[{timestamp:when,sampledValue:[
    {context,measurand:'Power.Active.Import',unit:'W',value:power},
    {context,measurand:'Energy.Active.Import.Register',unit:'Wh',value:energy}]}]})
}
test('A verified wallbox can identify its current pause without an original Start receipt',async()=>{
  const f=asked()
  f.ack()
  assert.equal(f.s.transaction,null)
  f.tick()
  response(f)
  assert.equal(f.s.transaction?.id,302)
  assert.equal(f.s.transaction?.recovered,true)
  assert.equal(f.s.read().canStop,true)
  assert.equal(f.s.read().canStart,false)
  assert.equal(f.s.read().on,true)
  assert.equal(f.saved.issued?.receipt,undefined)
  assert.deepEqual(f.actions(),[])
  f.stop(301)
  assert.equal(f.s.transaction.id,302)
  const result=f.s.write(false)
  assert.deepEqual(f.actions().map(x=>[x[2],x[3].transactionId]),[['RemoteStopTransaction',302]])
  f.ack();f.tick();f.stop(302);f.tick();f.status('Finishing')
  await result
  assert.equal(f.s.read().on,false)
  assert.equal(f.saved.issued,null)
})
for(const why of ['mode','rejected','only ack','no ack','other','ended','energy','power','old','expired','fault','detached','revoked','boot','unbound','ordinary','damaged','pending','disk']){
  test('No current reference from '+why,()=>{
    const f=why==='mode'?observed():asked()
    const time=f.s.iso()
    if(why==='mode')f.cfg('1')
    else if(why!=='no ack')f.reply({status:why==='rejected'?'Rejected':'Accepted'})
    f.tick(why==='expired'?13000:1000)
    if(why==='fault')f.status('Faulted')
    if(why==='detached'){f.connect();f.boot()}
    if(why==='revoked')f.revoke()
    if(why==='boot')f.boot()
    if(why==='unbound')f.s.enrolled=()=>false
    if(why==='damaged')f.s.historyFailed=true
    if(why==='pending')f.s.waitingRead={}
    if(why==='disk')f.s.recovery.save=()=>{throw Error('offline')}
    if(why!=='only ack')response(f,why==='other'?303:why==='ended'?301:302,
      why==='power'?'500':'0',why==='energy'?'124':'120',
      why==='ordinary'?'Sample.Periodic':'Trigger',why==='old'?new Date(Date.parse(time)-7000).toISOString():f.s.iso())
    assert.equal(f.s.read().canStop,false)
    assert.equal(f.s.transaction,null)
    assert.deepEqual(f.actions(),[])
  })
}

function quiet(){
  const f=fixture(undefined,{stoppedOnly:true})
  f.s.recovery.load=()=>f.saved
  f.s.enrolled=()=>true
  f.connect()
  f.s.beginConnection(true,true)
  f.tick(2000)
  return f
}
function series(f,id=302,watts='0'){
  for(let i=0;i<4;i++){
    if(i)f.tick(15000)
    f.sample(id,watts)
    if(i<3)assert.equal(f.s.read().canStop,false)
  }
}
for(const watts of ['0','2340'])test('Current meter stream is independent of connector status at '+watts+' W',async()=>{
  const f=quiet()
  series(f,302,watts)
  const v=f.s.read()
  assert.equal(v.status,'Unknown')
  assert.equal(v.meterBacked,true)
  assert.equal(v.canStop,true)
  assert.equal(v.canStart,false)
  assert.equal(v.inUse,watts!=='0')
  assert.equal(v.on,true)
  assert.deepEqual(f.actions(),[])
  f.stop(301)
  assert.equal(f.s.read().canStop,true)
  f.tick(45000)
  assert.equal(f.s.read().canStop,false)
  assert.equal(f.s.read().on,null)
  await assert.rejects(f.s.write(false))
  assert.deepEqual(f.actions(),[])
})
for(const why of ['late','same timestamp','batched','wrong id','same meter reset','fault','revoked','unrecognized',
  'expired','wrong power','pending','mode','detached','home tag','ended','missing register','future','disk','unplugged']){
  test('No meter-only session on '+why,()=>{
    const f=quiet()
    const id=why==='ended'?301:302
    const original=f.s.iso()
    for(let i=0;i<4;i++){
      if(i)f.tick(15000)
      if(i!==3){f.sample(id);continue}
      if(why==='fault')f.status('Faulted')
      if(why==='revoked')f.revoke()
      if(why==='unrecognized')f.s.enrolled=()=>false
      if(why==='expired')f.tick(45000)
      if(why==='mode')f.s.plugAndCharge=false
      if(why==='pending')f.s.waitingRead={}
      if(why==='detached'){f.connect();f.s.beginConnection(true,true)}
      if(why==='home tag')f.s.late={until:Infinity}
      if(why==='disk')f.s.recovery.save=()=>{throw Error('disk')}
      if(why==='unplugged')f.status('Available')
      if(why==='late')f.tick(30000)
      const row={timestamp:why==='same timestamp'?original:why==='future'?new Date(f.s.now()+1000).toISOString():f.s.iso(),
        sampledValue:[{measurand:'Power.Active.Import',unit:'W',value:why==='wrong power'?'x':'0'}]}
      if(why!=='missing register')row.sampledValue.push({value:why==='same meter reset'?'10':'120'})
      f.call('MeterValues',{connectorId:1,transactionId:why==='wrong id'?303:id,meterValue:why==='batched'?[row,row]:[row]})
    }
    assert.equal(f.s.read().canStop,false)
    assert.equal(f.s.transaction,null)
    assert.deepEqual(f.actions(),[])
  })
}
for(const index of [0,3])test('A current End before sample '+(index+1)+' excludes that ID',()=>{
  const f=quiet()
  for(let i=0;i<8;i++){
    if(i)f.tick(15000)
    if(i===index)f.stop(302)
    f.sample(302)
  }
  assert.equal(f.s.transaction,null)
  assert.equal(f.s.read().canStop,false)
})
test('A delayed Available cannot erase a later live stream, but a fault still blocks',()=>{
  const f=quiet(),time=f.s.iso()
  series(f)
  assert.equal(f.saved.issued.verifyAfter,f.s.now())
  const old=status=>f.call('StatusNotification',{connectorId:1,status,errorCode:'NoError',timestamp:time})
  old('Available')
  assert.equal(f.s.read().canStop,true)
  assert.equal(f.s.read().canStart,false)
  old('Faulted')
  assert.equal(f.s.read().canStop,false)
})
for(const issue of ['enrollment','stale'])test('A status alone cannot revive a stream after '+issue,()=>{
  const f=quiet()
  series(f)
  if(issue==='enrollment')f.s.enrolled=()=>false
  else f.tick(45000)
  f.status()
  assert.equal(f.s.read().canStop,false)
  assert.equal(f.s.transaction,null)
})
for(const issue of ['binding','journal'])test('Recheck '+issue+' before invoking a stream-backed Stop',async()=>{
  const f=quiet()
  series(f)
  f.s.change=()=>{
    if(!f.s.pending)return
    if(issue==='binding')f.revoke()
    else f.s.recovery.load=()=>({...f.saved,hold:true})
  }
  await assert.rejects(f.s.write(false))
  assert.deepEqual(f.actions(),[])
})
for(const issue of ['pre-request','malformed'])test('Reject '+issue+' challenge data',()=>{
  const f=asked()
  f.ack()
  f.tick()
  if(issue==='pre-request')response(f,302,'0','120','Trigger',new Date(f.s.now()-3000).toISOString())
  else f.call('MeterValues',{connectorId:1,transactionId:302,meterValue:[{timestamp:f.s.iso(),sampledValue:[
    {context:'Trigger',measurand:'Power.Active.Import',unit:'W',value:'0'},
    {context:'Trigger',measurand:'Energy.Active.Import.Register',unit:'Wh',value:'120'},
    {context:'Trigger',measurand:'Voltage',unit:'K',value:'bogus'}]}]})
  assert.equal(f.s.read().canStop,false)
  assert.equal(f.s.transaction,null)
})
test('A subsecond sample from before a Trigger remains stale',()=>{
  const f=observed()
  f.cfg()
  f.tick(1220-f.s.now()%1000)
  assert.equal(f.sent.at(-1)?.[2],'TriggerMessage')
  const sent=f.s.now()
  f.ack()
  f.tick()
  response(f,302,'0','120','Trigger',new Date(sent-1).toISOString())
  assert.equal(f.s.transaction,null)
  assert.equal(f.s.read().canStop,false)
})

// Each paused-lab fixture loads Station and pausedRecovery from TELTO_PACKAGE
// when the package check runs against the offline npm installation.
function repeated(f,why){
  f.status()
  const charging=why==='charge'
  if(charging){f.tick();f.status('Charging')}
  const emit=i=>f.sample(why==='mixed' && i===3?303:302,charging?'2340':'0',charging?String(120+i):'120')
  f.tick(6500)
  emit(0)
  f.tick(16000);emit(1)
  f.tick(16000);emit(2)
  f.tick(9000)
  if(why==='stop')f.stop(302)
  if(why==='last refusal')f.s.lastDenial={id:302,t:f.s.now()}
  if(why==='binding')f.revoke()
  if(why==='history')f.lose()
  if(why==='enrollment')f.s.enrolled=()=>false
  if(why==='disk')f.s.recovery.load=()=>({...f.saved,hold:true})
  if(why!=='no bracket')f.status(charging?'Charging':why==='fault'?'Faulted':'SuspendedEVSE')
  f.tick(7000)
  assert.equal(f.s.read().canStop,false)
  emit(3)
}
for(const phase of ['pause','charge'])test('Same connector and recurring ID confirm '+phase+' despite missing Start and Trigger',async()=>{
  const f=quiet()
  repeated(f,phase)
  assert.equal(f.saved.issued.id,302)
  assert.equal(f.saved.issued.verifyAfter,f.s.now())
  assert.equal(f.saved.issued.receipt,undefined)
  assert.equal(f.s.read().on,true)
  assert.equal(f.s.read().canStart,false)
  assert.equal(f.s.read().canStop,true)
  assert.equal(f.s.read().inUse,phase==='charge')
  for(let i=1;i<=10;i++){
    f.tick(16000)
    f.sample(302,phase==='charge'?'2340':'0',String(phase==='charge'?123+i:120))
    assert.equal(f.s.read().canStop,true)
    assert.equal(f.s.read().on,true)
  }
  assert.equal(f.s.read().meterBacked,true)
  assert.equal(f.s.read().status,'Unknown')
  assert.deepEqual(f.actions(),[])
  f.tick();f.status('SuspendedEVSE')
  assert.equal(f.s.read().canStop,true)
  const result=f.s.write(false)
  assert.deepEqual(f.actions().map(x=>[x[2],x[3].transactionId]),[['RemoteStopTransaction',302]])
  f.ack();f.tick();f.stop(302);f.tick();f.status('Finishing')
  await result
  assert.equal(f.s.read().on,false)
  assert.equal(f.saved.issued,null)
})
for(const why of ['stop','last refusal','binding','history','enrollment','disk','fault','mixed','no bracket']){
  test('Recurring meters cannot supply a Stop target with '+why,()=>{
    const f=quiet()
    repeated(f,why)
    assert.equal(f.s.transaction,null)
    assert.equal(f.s.read().canStop,false)
    assert.deepEqual(f.actions(),[])
  })
}

for(const kind of ['one','repeat','mixed','different','rejected','too old','rising'])
  test('A slightly backdated meter probe cannot count as a periodic sample · '+kind,()=>{
    const f=quiet()
    f.status()
    f.tick(6000);f.sample()
    f.tick(16000);f.sample()
    f.tick(4000);f.status()
    f.tick(12000);f.sample()
    const prev=f.s.stream,proof=f.s.pauseEvidence
    assert.equal(prev.count,3)
    assert.equal(proof.flat,true)
    f.tick();f.cfg();f.tick(3000)
    assert.equal(f.sent.at(-1)[2],'TriggerMessage')
    f.reply({status:kind==='rejected'?'Rejected':'Accepted'})
    f.tick(500)
    const when=new Date(Math.floor(f.s.now()/1000)*1000-(kind==='too old'?4500:2000)).toISOString()
    const sample=()=>f.call('MeterValues',{connectorId:1,transactionId:kind==='different'?504:302,
      meterValue:[{timestamp:when,sampledValue:[
        {context:'Trigger',measurand:'Power.Active.Import',unit:'W',value:'0'},
        {context:'Trigger',measurand:'Current.Import',phase:'L1',unit:'A',value:'0.1'},
        {context:kind==='mixed'?'Sample.Periodic':'Trigger',unit:'Wh',value:kind==='rising'?'122':'120'}]}]})
    sample()
    if(kind==='repeat')sample()
    assert.equal(f.s.read().canStop,false)
    if(kind==='one'){
      assert.equal(f.s.stream,prev)
      assert.equal(f.s.pauseEvidence,proof)
    }else assert.equal(f.s.stream,undefined)
    f.tick(11500);f.sample()
    assert.equal(f.s.read().canStop,kind==='one')
    assert.deepEqual(f.actions(),[])
  })
