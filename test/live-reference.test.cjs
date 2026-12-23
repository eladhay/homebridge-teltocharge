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

function established(watts='0'){
  const f=quiet()
  series(f,302,watts)
  assert.equal(f.s.read().meterBacked,true)
  const before=f.s.now()
  return {...f,before,periodic:(offset,energy='120',power=watts,id=302)=>
    response(f,id,power,energy,'Sample.Periodic',new Date(before+offset).toISOString())}
}
for(const power of ['0','7200']){
  test('Delayed '+power+' W and a fresh successor retain only an existing session',()=>{
    const f=established(power),old=f.s.stream
    f.tick(33000)
    f.periodic(15000,power==='0'?'120':'145')
    assert.equal(f.s.read().canStop,true)
    assert.equal(f.s.read().meterAt,f.before)
    assert.equal(f.s.stream.count,4)
    f.tick(3000)
    f.periodic(30000,power==='0'?'120':'155')
    assert.equal(f.s.read().canStop,true)
    assert.equal(f.s.read().meterAt,f.before+30000)
    assert.equal(f.s.stream.count,5)
    assert.equal(f.s.transaction.id,old.ref)
    assert.deepEqual(f.actions(),[])
  })
  test('Replay and delayed '+power+' W samples cannot extend meter-backed Stop',async()=>{
    const f=established(power)
    f.tick(3000)
    f.periodic(0)
    assert.equal(f.s.read().canStop,true)
    f.tick(29000)
    f.periodic(15000)
    f.tick(12999)
    f.periodic(30000)
    assert.equal(f.s.read().canStop,true)
    assert.equal(f.s.read().meterAt,f.before)
    f.tick(1)
    assert.equal(f.s.read().canStop,false)
    await assert.rejects(f.s.write(false))
    assert.deepEqual(f.actions(),[])
  })
}
for(const gap of [34999,35000,44999,45000])test('Current meter Stop, fresh successor at '+gap+' ms',()=>{
  const f=established()
  f.tick(gap)
  f.periodic(gap)
  assert.equal(f.s.read().canStop,gap<45000)
  assert.equal(f.s.read().canStart,false)
  assert.deepEqual(f.actions(),[])
})
for(const variant of ['reset','same time changed','different ID','future','regressed time','changed state','energy at rest','revoked','transport','detached','lost journal','downgrade'])
  test('A delayed series cannot conceal '+variant,async()=>{
    const f=established(variant==='reset'?'7000':'0')
    f.tick(30000)
    if(variant==='revoked')f.revoke()
    if(variant==='transport')f.s.suspendWrites()
    if(variant==='detached')f.connect()
    if(variant==='lost journal')f.s.recovery.load=()=>null
    if(variant==='downgrade')f.s.plugAndCharge=false
    if(variant==='reset'){
      f.periodic(15000,'150')
      f.tick(2000)
      f.periodic(30000,'140')
    }else if(variant==='same time changed')f.periodic(0,'121')
    else if(variant==='different ID')f.periodic(15000,'120','0',303)
    else if(variant==='future')f.periodic(31000)
    else if(variant==='regressed time')f.periodic(-1)
    else if(variant==='changed state')f.periodic(15000,'121','900')
    else if(variant==='energy at rest')f.periodic(15000,'121')
    else f.periodic(15000)
    assert.equal(f.s.read().canStop,false)
    await assert.rejects(f.s.write(false))
    assert.deepEqual(f.actions(),[])
  })
test('A 35 s gap during initial recovery still breaks the sequence',()=>{
  const f=quiet()
  for(const ms of [0,15000,35000,15000]){
    f.tick(ms)
    f.sample(302)
  }
  assert.equal(f.s.read().canStop,false)
  assert.equal(f.s.stream.count,2)
  assert.deepEqual(f.actions(),[])
})
for(const issue of ['storage','expired while reading'])test('A fresh continuation cannot bypass '+issue,async()=>{
  const f=established()
  f.tick(38000)
  if(issue==='storage')f.s.recovery.load=()=>null
  else {
    const clock=f.s.clock
    f.s.recovery.load=()=>{f.s.clock=()=>clock()+7000;return f.saved}
  }
  f.periodic(36000)
  assert.equal(f.s.read().canStop,false)
  await assert.rejects(f.s.write(false))
  assert.deepEqual(f.actions(),[])
})
for(const conflict of [false,true])test('Owner Stop waiting for a read with a '+(conflict?'conflict':'duplicate'),async()=>{
  const f=established()
  f.s.sentRead('read')
  const result=f.s.write(false)
  f.periodic(0,conflict?'121':'120')
  assert.deepEqual(f.actions(),[])
  f.s.finishRead(true)
  if(conflict){
    await assert.rejects(result)
    assert.deepEqual(f.actions(),[])
  }else{
    await Promise.resolve()
    assert.deepEqual(f.actions().map(x=>[x[2],x[3].transactionId]),[['RemoteStopTransaction',302]])
    f.ack();f.tick();f.stop(302);f.tick();f.status('Finishing')
    await result
    assert.equal(f.s.read().on,false)
  }
})
for(const watts of ['0','7200'])for(const suspended of [false,true])
test('Keep the original '+watts+' W deadline across '+(suspended?'an unanswered ping':'a delayed reading'),t=>{
  const f=established(watts)
  t.mock.method(Date,'now',()=>f.s.now())
  const {join}=require('node:path')
  const {createMonitor}=require(join(process.env.TELTO_PACKAGE||join(__dirname,'..'),'lib/monitor'))
  const sent=[]
  const meterStore={beginMeter(){},takeMeterRequest:()=>assert.fail('Unexpected write'),
    loadMeterRecord:()=>({list:'Energy.Active.Import.Register',interval:'3600',stage:'enabled'})}
  const monitor=createMonitor({manual:true,meterStore,bindingCurrent:f.s.bindingCurrent},f.s,row=>sent.push(row))
  monitor.boot()
  monitor.tick(false)
  assert.deepEqual(sent.map(row=>row[2]),['GetConfiguration'])
  monitor.receive([3,sent[0][1],{configurationKey:[
    {key:'MeterValueSampleInterval',readonly:false,value:'15'},
    {key:'MeterValuesSampledData',readonly:false,value:'Energy.Active.Import.Register,Current.Import,Current.Offered,Temperature,Voltage,Power.Active.Import'}
  ]}])
  function observe(offset,power){
    const frame=[2,'sample-'+offset,'MeterValues',{connectorId:1,transactionId:302,meterValue:[{
      timestamp:new Date(f.before+offset).toISOString(),sampledValue:[
        {measurand:'Power.Active.Import',unit:'W',value:power},
        {measurand:'Energy.Active.Import.Register',unit:'Wh',value:'120'}]}]}]
    monitor.receive(frame,f.s.receive(frame))
    return monitor.read().meter
  }
  f.tick(15000)
  const first=observe(15000,watts)
  assert.equal(first.powerW,Number(watts))
  f.tick(18000)
  if(suspended){
    f.s.suspendWrites()
    assert.deepEqual(observe(33000,watts==='0'?'0':'6500'),first)
    assert.equal(f.s.read().canStop,false)
    f.s.resumeWrites()
    assert.equal(f.s.read().canStop,true)
    assert.deepEqual(monitor.read().meter,first)
  }else assert.deepEqual(observe(20000,watts==='0'?'0':'6500'),first)
  f.tick(27000)
  assert.equal(monitor.read().meter,null)
  assert.equal(f.s.read().canStop,false)
  assert.deepEqual(f.actions(),[])
})

for(const watts of ['0','7200'])for(const elapsed of [0,1,14999])
  test('Pong after '+elapsed+' ms of suspension keeps the '+watts+' W session and original expiry',async()=>{
    const f=established(watts),tx=f.s.transaction
    f.tick(15000)
    f.s.suspendWrites()
    if(elapsed)f.tick(elapsed)
    assert.equal(f.s.read().on,true)
    assert.equal(f.s.read().canStart,false)
    assert.equal(f.s.read().canStop,false)
    await assert.rejects(f.s.write(false))
    await f.s.write(true) // already On, no command
    f.s.resumeWrites()
    assert.equal(f.s.transaction,tx)
    assert.equal(f.s.read().canStop,true)
    assert.equal(f.s.read().meterAt,f.before)
    f.tick(29999-elapsed)
    assert.equal(f.s.read().canStop,true)
    f.tick(1)
    assert.equal(f.s.read().on,null)
    assert.equal(f.s.read().canStop,false)
    assert.deepEqual(f.actions(),[])
  })

for(const reason of ['expired','late tick','clock jump','conflict','ended','fault','binding','disk','mode','enrollment',
  'clock rollback','detach','boot','lost history','read delay','reversal'])
  test('A pong cannot restore meter evidence after '+reason,async()=>{
    const f=established()
    f.tick(30000)
    f.s.suspendWrites()
    if(reason==='expired')f.tick(15000)
    if(reason==='late tick'){const at=f.s.clock();f.s.clock=()=>at+15000}
    if(reason==='clock jump')f.s.now=()=>f.before+45000
    if(reason==='clock rollback')f.s.now=()=>f.before-1
    if(reason==='conflict')f.sample(303)
    if(reason==='ended')f.stop(302)
    if(reason==='fault')f.status('Faulted')
    if(reason==='binding')f.revoke()
    if(reason==='disk')f.s.recovery.load=()=>null
    if(reason==='mode')f.s.plugAndCharge=false
    if(reason==='enrollment')f.s.enrolled=()=>false
    if(reason==='detach')f.connect()
    if(reason==='boot')f.boot()
    if(reason==='lost history')f.s.recovery.readHistory=()=>null
    if(reason==='read delay')f.s.recovery.load=()=>{f.s.now=()=>f.before+45000;return f.saved}
    if(reason==='reversal')f.sample(302,'0','90')
    f.s.resumeWrites()
    assert.equal(f.s.read().canStop,false)
    await assert.rejects(f.s.write(false))
    assert.deepEqual(f.actions(),[])
  })

test('An existing stream cannot be renewed or replaced by in-flight readings during a delayed pong',()=>{
  const f=established('7200')
  f.tick(15000)
  f.s.suspendWrites()
  f.periodic(15000,'125','6000')
  f.tick(3000)
  f.periodic(18000,'130','6500')
  assert.equal(f.s.read().canStop,false)
  f.s.resumeWrites()
  assert.equal(f.s.read().canStop,true)
  assert.equal(f.s.read().meterAt,f.before)
  assert.equal(f.s.stream.count,4)
  assert.equal(f.s.stream.power,7200)
  f.tick(1000)
  f.periodic(19000,'128')
  assert.equal(f.s.read().canStop,false)
  assert.deepEqual(f.actions(),[])
})

test('A pending meter sequence cannot complete during a delayed pong',()=>{
  const f=quiet()
  for(let i=0;i<3;i++){if(i)f.tick(10000);f.sample()}
  f.tick(10000)
  f.s.suspendWrites()
  f.sample()
  f.s.resumeWrites()
  assert.equal(f.s.read().canStop,false)
  f.tick()
  f.sample()
  assert.equal(f.s.stream.count,1)
  assert.deepEqual(f.actions(),[])
})

for(const intent of ['Start','Stop'])for(const stage of ['before intent','before send','during read','closed before send'])
  test('The heartbeat guard can reject '+intent+' '+stage+' without recording an interrupted command',async()=>{
    const start=intent==='Start',f=start?quiet():established(),s=f.s
    if(start){f.status('Available');f.tick();f.status('Preparing');f.tick()}
    const permission=start?'canStart':'canStop'
    assert.equal(s.read()[permission],true)
    let checked=false
    if(stage==='during read')s.sentRead('slow-read')
    s.transportReady=()=>{
      if(stage==='before intent')assert.ok(!s.pending)
      if((stage==='before send' || stage==='closed before send') && !s.pending)return true
      if(stage==='during read' && s.readSlot)return true
      assert.ok(!s.pending?.attempted)
      checked=true
      if(stage==='closed before send')s.detach()
      else s.suspendWrites()
      return false
    }
    const result=assert.rejects(s.write(start))
    if(stage==='during read')s.finishRead(true)
    await result
    assert.ok(checked)
    assert.equal(s.read().pending,null)
    assert.equal(s.read().canStart,false)
    assert.equal(s.read().canStop,false)
    assert.equal(s.read().unconfirmed,undefined)
    assert.ok(!s.blocked)
    if(stage!=='closed before send'){
      s.resumeWrites()
      f.tick()
      assert.equal(s.read()[permission],true)
    }
    assert.deepEqual(f.actions(),[])
  })

function directStream(){
  const f=quiet()
  f.status('Available');f.tick();f.status('Preparing');f.tick()
  const start=f.start()
  assert.equal(start.idTagInfo.status,'Accepted')
  f.tick();f.status('SuspendedEV')
  for(let n=0;n<10;n++){
    f.tick(15000)
    f.sample(start.transactionId)
  }
  assert.ok(!f.s.transaction.inferred)
  assert.equal(f.s.read().meterBacked,true)
  assert.equal(f.s.read().canStop,true)
  return {...f,id:start.transactionId}
}

for(const change of ['none','conflict','disk','expired','before dispatch','during dispatch'])
  test('A confirmed Start with only its meter stream current across a late pong · '+change,async()=>{
    const f=directStream(),s=f.s,at=s.read().meterAt
    f.tick(15000)
    s.suspendWrites()
    f.tick(1000)
    f.sample(change==='conflict'?f.id+1:f.id)
    assert.equal(s.read().canStop,false)
    if(change==='disk')s.recovery.load=()=>null
    if(change==='expired')f.tick(29000)
    s.resumeWrites()
    const recovered=['none','before dispatch','during dispatch'].includes(change)
    assert.equal(s.read().canStop,recovered)
    if(recovered)assert.equal(s.read().meterAt,at)
    if(change==='before dispatch')s.recovery.load=()=>null
    if(change==='during dispatch')s.change=()=>{if(s.pending)s.recovery.load=()=>null}
    const result=s.write(false)
    if(change==='none'){
      assert.deepEqual(f.actions().map(x=>x[3].transactionId),[f.id])
      f.ack();f.tick();f.stop(f.id);f.tick();f.status('Finishing')
      await result
    }else{
      await assert.rejects(result)
      assert.deepEqual(f.actions(),[])
    }
  })

// Reconnect after an actual simulated Start. No status or Start is sent on
// the replacement socket. Only its own periodic samples can confirm the ID.
function returningSeries(watts='0'){
  const f=quiet(),s=f.s
  f.status('Available');f.tick();f.status('Preparing');f.tick()
  const started=f.start()
  assert.equal(started.idTagInfo.status,'Accepted')
  const id=started.transactionId
  f.tick(5000)
  f.connect();s.beginConnection(true,true);f.tick(2000)
  for(let i=0;i<3;i++){
    if(i)f.tick(16000)
    f.sample(id,watts,watts==='0'?'120':String(120+i))
  }
  assert.equal(s.stream.count,3)
  assert.equal(s.read().canStop,false)
  const origin=s.now()
  const point=(offset,energy='120',power=watts,ref=id,context='Sample.Periodic')=>
    response(f,ref,power,energy,context,new Date(origin+offset).toISOString())
  return {...f,id,point,origin}
}

for(const watts of ['0','7200'])test('One delayed reading between fresh recovery samples at '+watts+' W',async()=>{
  const f=returningSeries(watts),s=f.s
  const original=structuredClone(s.stream),proof=structuredClone(s.meterProof)
  f.tick(27000)
  f.point(16000,watts==='0'?'120':'123')
  assert.equal(s.streamDecision,'stale')
  assert.equal(s.stream?.count,3)
  assert.equal(s.stream.t,original.t)
  assert.equal(s.stream.at,original.at)
  assert.equal(s.stream.wall,original.wall)
  assert.deepEqual(s.meterProof,proof)
  assert.equal(s.read().canStop,false)
  assert.equal(s.read().on,null)
  assert.equal(s.transaction,null)
  assert.deepEqual(f.actions(),[])
  f.tick(5000)
  f.point(32000,watts==='0'?'120':'124')
  assert.equal(s.stream?.count,4)
  assert.equal(s.stream?.delayed,undefined)
  assert.equal(s.read().meterAt,f.origin+32000)
  assert.equal(s.transaction?.id,f.id)
  assert.equal(s.read().canStop,true)
  assert.equal(s.read().canStart,false)
  assert.deepEqual(f.actions(),[])
  const result=s.write(false)
  assert.deepEqual(f.actions().map(row=>[row[2],row[3].transactionId]),[['RemoteStopTransaction',f.id]])
  f.ack();f.tick();f.stop(f.id);f.tick();f.status('Finishing')
  await result
})

for(const change of ['other ID','other state','rollback','register moved','repeated','two delays',
  'clock rollback','boundary','disk','binding','mode','enrollment','expired','read','pending','interrupted',
  'stop check','inferred','disputed','suspended','detached','absent','triggered','missing sample','lost proof',
  'time reversal','energy reversal','same stamp','lost journal after delay','expired during disk check',
  'lost receipt','changed ID','changed load','revoked after delay','busy after delay'])
  test('No partial meter recovery through '+change,async()=>{
    const load=change==='energy reversal'
    const f=returningSeries(load?'7200':'0'),s=f.s
    f.tick(27000)
    if(change==='clock rollback'){const at=s.clock();s.clock=()=>at-28000}
    if(change==='disk')s.recovery.load=()=>null
    if(change==='binding')f.revoke()
    if(change==='mode')s.plugAndCharge=false
    if(change==='enrollment')s.enrolled=()=>false
    if(change==='expired')f.tick(8000)
    if(change==='read')s.sentRead('probe')
    if(change==='pending')s.waitingRead={}
    if(change==='interrupted')s.interrupted={type:'stop',tx:f.id,since:f.origin-50000}
    if(change==='stop check')s.stopCheck={tx:f.id,since:f.origin-50000}
    if(change==='inferred')s.issued.inferred=true
    if(change==='lost receipt'){delete s.issued.receipt;delete f.saved.issued.receipt}
    if(change==='disputed')s.issued.verifyAfter=s.issued.t+1
    if(change==='suspended')s.suspendWrites()
    if(change==='detached'){f.connect();s.beginConnection(true,true)}
    if(change==='absent')s.issued=null
    if(change==='missing sample')s.stream.count=2
    if(change==='lost proof')s.historyFailed=true
    if(change==='expired during disk check'){
      const at=s.clock()
      s.recovery.load=()=>{s.clock=()=>at+8000;return f.saved}
    }
    f.point(change==='repeated'?0:16000,
      change==='register moved'?'121':change==='rollback'?'119':load?'128':'120',
      change==='other state'?'7200':undefined,change==='other ID'?f.id+1:f.id,
      change==='triggered'?'Trigger':undefined)
    if(change==='two delays')f.point(17000)
    if(change==='lost journal after delay')s.recovery.load=()=>null
    if(change==='revoked after delay')f.revoke()
    if(change==='pending')s.waitingRead=null
    if(change==='suspended')s.resumeWrites()
    f.tick(change==='boundary'?8000:5000)
    if(change==='busy after delay')s.sentRead('probe')
    f.point(change==='time reversal'?15000:change==='same stamp'?16000:32000,load?'127':'120',
      change==='changed load'?'7200':undefined,change==='changed ID'?f.id+1:f.id)
    assert.equal(s.read().canStop,false)
    assert.equal(s.transaction,null)
    await assert.rejects(s.write(false))
    assert.deepEqual(f.actions(),[])
  })

for(const gap of [34999,35000,35001])test('Delayed meter keeps original continuity at '+gap+' ms',()=>{
  const f=returningSeries()
  f.tick(27000);f.point(16000)
  f.tick(gap-27000);f.point(gap)
  assert.equal(f.s.stream?.count,gap<35000?4:1)
  assert.equal(f.s.read().canStop,gap<35000)
  assert.deepEqual(f.actions(),[])
})

for(const gap of [29000,30000])test('Delayed meter keeps original connector corroboration at '+gap+' ms',()=>{
  const f=returningSeries()
  f.tick(27000);f.point(16000)
  f.tick(gap-27000);f.status('SuspendedEV')
  assert.equal(f.s.read().canStop,gap<30000)
  assert.deepEqual(f.actions(),[])
})
