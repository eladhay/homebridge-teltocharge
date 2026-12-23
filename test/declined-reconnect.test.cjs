'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE||join(__dirname,'..')
const {Station}=require(join(root,'lib/station'))
const {pausedRecovery}=require(join(root,'lib/paused'))

// Reboot closes a known session. A fresh native Start follows without
// renewed authorization. It is a refusal receipt, never a transaction.
function fixture(){
  let elapsed=0,seq=0,id=100,tag=0,saved=null,history=null,refusal=null
  const sent=[]
  const recovery={load:()=>saved,readHistory:()=>history,loadHistory:t=>history?.stop===t?history:null,
    saveHistory:v=>{history=v},receipt:(id,p)=>id+'-'+p,homeTagKey:t=>t.toUpperCase(),
    readRefusal:()=>refusal,saveRefusal:v=>{refusal=v},save:v=>{saved=v}}
  const s=new Station({serial:'SAMPLE',manual:true,plugAndCharge:true,enrolled:()=>true,
    now:()=>Date.UTC(2026,0,1)+elapsed,clock:()=>elapsed,makeTransaction:()=>++id,makeTag:()=>'HOME'+(++tag),recovery})
  s.defaultIdCurrent=()=>true
  const connect=()=>{
    const send=frame=>sent.push(frame)
    s.attach(send)
    s.paused=pausedRecovery({manual:true,allowDefaultId:true,nativeNoAuth:true},s,send,
      {debug(){},info(){}},{snapshot:()=>({state:'verified',verified:true,value:'2'})})
  }
  const tick=(n=1000)=>{elapsed+=n;s.tick();s.paused?.tick(false)}
  function receive(frame){
    const reply=s.receive(frame)
    s.paused?.receive(frame,reply,false)
    assert.notEqual(reply?.[0],4)
    return reply?.[2]
  }
  const call=(action,p)=>receive([2,'x'+(++seq),action,p])
  const status=(status='Preparing',extra={})=>call('StatusNotification',{connectorId:1,status,errorCode:'NoError',timestamp:s.iso(),...extra})
  const start=(idTag='DEFAULT')=>call('StartTransaction',{connectorId:1,idTag,meterStart:120,timestamp:s.iso()})
  const boot=()=>call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',chargePointSerialNumber:'SAMPLE'})
  const meter=(ref=102,power='0',energy='120',context='Sample.Periodic',current='0')=>call('MeterValues',{connectorId:1,transactionId:ref,
    meterValue:[{timestamp:s.iso(),sampledValue:[
      {measurand:'Current.Import',unit:'A',value:current,context},
      {measurand:'Power.Active.Import',unit:'W',value:power,context},
      {measurand:'Energy.Active.Import.Register',unit:'Wh',value:energy,context}]}]})
  const authorize=(idTag='DEFAULT')=>call('Authorize',{idTag}).idTagInfo.status
  const actions=()=>sent.filter(a=>a[2].startsWith('Remote')).map(a=>a[2])
  const reply=data=>receive([3,sent.at(-1)[1],data])
  const mode=()=>reply({configurationKey:[{key:'PlugAndChargeNoAuth',readonly:false,value:'2'}]})
  const reconnect=()=>{s.detach();tick(45000);connect();s.beginConnection(true,true)}
  const prepare=()=>{tick(5000);status();tick(55000);status()}
  connect();boot();tick();status('Available');tick();status();tick()
  assert.equal(start().idTagInfo.status,'Accepted')
  tick();status('SuspendedEV');tick(10000)
  s.detach();tick(10000);connect();boot();tick()
  call('StopTransaction',{transactionId:101,meterStop:120,timestamp:new Date(s.now()-6000).toISOString(),reason:'Reboot'})
  assert.equal(s.issued,null)
  tick(8000)
  const refused={connectorId:1,idTag:'DEFAULT',meterStart:120,timestamp:s.iso()}
  const denial=call('StartTransaction',refused)
  assert.equal(denial.idTagInfo.status,'Invalid')
  assert.equal(denial.transactionId,102)
  assert.equal(s.accessDecision,'after-stop')
  assert.equal(history.refused,null)
  tick(3000);status('SuspendedEVSE');tick(7000)
  return {s,tick,status,call,start,boot,meter,authorize,actions,sent,reply,mode,reconnect,prepare,refused,denial}
}

function overnight(){
  const f=fixture()
  f.meter()
  assert.equal(f.s.streamDecision,'denied')
  f.tick(16000);f.meter()
  f.tick(1800000);f.reconnect();f.boot()
  f.tick(12000);f.status()
  f.tick(3000000);f.s.suspendWrites();f.tick(15000);f.reconnect()
  return f
}

test('After repeated reconnects only a deliberate Home On can start a new transaction on Preparing',async()=>{
  const f=overnight(),{s}=f
  f.tick(5000);f.status()
  assert.equal(s.read().canStart,false)
  f.tick(55000);f.status()
  for(let i=0;i<120;i++){
    assert.equal(s.read().canStart,true)
    assert.equal(s.read().canStop,false)
    f.tick(55000);f.call('Heartbeat',{});f.status()
  }
  assert.equal(s.read().resume,'new')
  assert.deepEqual(f.actions(),[])
  const cmd=s.write(true)
  assert.deepEqual(f.sent.at(-1)?.[3].key,['PlugAndChargeNoAuth'])
  await assert.rejects(s.write(true),/busy/)
  f.mode()
  assert.deepEqual(f.actions(),['RemoteStartTransaction'])
  const tag=f.sent.at(-1)[3].idTag
  f.reply({status:'Accepted'})
  f.tick()
  const tx=f.start(tag)
  assert.equal(tx.idTagInfo.status,'Accepted')
  assert.ok(tx.transactionId>102)
  f.status('SuspendedEV')
  await cmd
  assert.equal(s.read().canStop,true)
  const off=s.write(false)
  assert.equal(f.sent.at(-1)[3].transactionId,tx.transactionId)
  f.reply({status:'Accepted'});f.tick()
  f.call('StopTransaction',{transactionId:tx.transactionId,meterStop:120,timestamp:s.iso(),reason:'Remote'})
  await off
  assert.deepEqual(f.actions(),['RemoteStartTransaction','RemoteStopTransaction'])
  assert.deepEqual(f.call('StartTransaction',f.refused),f.denial)
})

test('Default ID can renew before the first status without targeting the declined transaction',()=>{
  const f=overnight()
  f.tick()
  assert.equal(f.authorize(),'Accepted')
  assert.equal(f.s.read().canStart,false)
  f.tick()
  const result=f.start()
  assert.equal(result.idTagInfo.status,'Accepted')
  assert.ok(result.transactionId>102)
  f.status('SuspendedEV')
  assert.equal(f.s.read().canStop,true)
  assert.deepEqual(f.actions(),[])
})

function replay(f,kind,changed=false){
  if(kind==='Start')return f.call('StartTransaction',{...f.refused,meterStart:changed?121:120})
  return f.call('StopTransaction',{transactionId:101,meterStop:changed?121:120,
    timestamp:new Date(f.s.plugStoppedAt).toISOString(),reason:'Reboot'})
}
for (const event of ['Start','Stop']){
  test('A new message ID on an exact '+event+' replay cannot undo fresh evidence or interrupt mode verification',async()=>{
    const f=overnight(),{s}=f,expected=event==='Start'?f.denial:{}
    assert.deepEqual(replay(f,event),expected)
    f.prepare()
    assert.equal(s.read().canStart,true)
    const done=s.write(true)
    const checked=assert.doesNotReject(done)
    assert.deepEqual(replay(f,event),expected)
    f.mode()
    assert.deepEqual(f.actions(),['RemoteStartTransaction'])
    const tag=f.sent.at(-1)[3].idTag
    assert.deepEqual(replay(f,event),expected)
    f.reply({status:'Accepted'})
    f.tick()
    assert.equal(f.start(tag).idTagInfo.status,'Accepted')
    f.status('SuspendedEV')
    await checked
    assert.equal(s.read().canStop,true)
    assert.deepEqual(f.actions(),['RemoteStartTransaction'])
  })

  test('A changed '+event+' during verification still cancels the request',async()=>{
    const f=overnight()
    f.prepare()
    const done=assert.rejects(f.s.write(true))
    replay(f,event,true)
    f.mode()
    await done
    assert.deepEqual(f.actions(),[])
    assert.equal(f.s.read().canStop,false)
  })
}

for (const [label,inject] of [
  ['different reference',f=>f.meter(999)],
  ['power',f=>f.meter(102,'411')],
  ['increasing register',f=>f.meter(102,'0','121')],
  ['wrong context',f=>f.meter(102,'0','120','Transaction.End')],
  ['site fault',f=>f.status('Faulted',{connectorId:0})],
  ['connector fault',f=>f.status('Faulted')],
  ['active report',f=>f.status('Charging')],
  ['stale refusal',f=>f.tick(48*3600000)],
  ['unverified station',f=>{f.s.enrolled=()=>false}],
  ['unreadable refusal',f=>{f.s.recovery.readRefusal=()=>{throw Error('storage')}}]
]){
  test('A later reconnect cannot rely on a declined sample after '+label,async()=>{
    const f=fixture()
    f.meter();f.tick(10000)
    inject(f)
    f.tick(10000);f.meter()
    f.tick(1800000);f.reconnect()
    f.tick()
    assert.equal(f.authorize(),'Invalid')
    f.prepare()
    assert.equal(f.s.read().canStart,false)
    assert.equal(f.s.read().canStop,false)
    const rejected=assert.rejects(f.s.write(true))
    if(f.sent.at(-1)?.[2]==='GetConfiguration')f.mode()
    await rejected
    assert.deepEqual(f.actions(),[])
  })
}

test('A current native grant prevents a competing Home Start and expires without replay',async()=>{
  const f=overnight()
  f.prepare()
  assert.equal(f.authorize(),'Accepted')
  assert.equal(f.s.read().canStart,false)
  await assert.rejects(f.s.write(true),/busy/)
  assert.deepEqual(f.actions(),[])
  f.tick(30000)
  assert.equal(f.s.read().canStart,true)
  assert.deepEqual(f.actions(),[])
})

test('A changed register on the first reading or current without three flat zeros cannot confirm a refusal',()=>{
  for (const [energy,n,allowed] of [['982',3,false],['120',1,false],['120',2,false],['120',3,true]]){
    const f=fixture()
    for(let i=0;i<n;i++){
      f.meter(102,'0',energy,'Sample.Periodic','30')
      f.tick(15000)
    }
    f.tick(1800000);f.reconnect();f.prepare()
    assert.equal(f.s.read().canStart,allowed)
    assert.equal(f.s.read().canStop,false)
    assert.deepEqual(f.actions(),[])
  }
})

test('A single qualifying report, an old report, or a sample without reconnect cannot authorize a write',async()=>{
  for(const type of ['current','single','expired']){
    const f=fixture()
    f.meter()
    if(type!=='current')f.reconnect()
    f.tick();f.status()
    if(type!=='single'){f.tick(55000);f.status()}
    if(type==='expired')f.tick(90000)
    assert.equal(f.s.read().canStart,false,type)
    await assert.rejects(f.s.write(true))
    assert.deepEqual(f.actions(),[])
  }
})

test('Repeated flat samples cannot turn a Boot on the same socket into a reconnect',async()=>{
  for(const count of [1,2,3]){
    const f=fixture()
    for(let i=0;i<count;i++){f.meter();f.tick(16000)}
    f.boot();f.prepare()
    assert.equal(f.s.read().canStart,false)
    assert.equal(f.authorize(),'Invalid')
    await assert.rejects(f.s.write(true))
    assert.deepEqual(f.actions(),[])
    f.reconnect();f.prepare()
    assert.equal(f.s.read().canStart,true)
    assert.equal(f.s.read().canStop,false)
    assert.deepEqual(f.actions(),[])
  }
})
