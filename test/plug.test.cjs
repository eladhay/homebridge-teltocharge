'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {Station}=require(join(process.env.TELTO_PACKAGE || join(__dirname,'..'),'lib','station.js'))

function wallbox(t,options={}) {
  const epoch=Date.parse('2026-12-18T00:59:00Z')
  let ms=0, seq=0, nextId=200
  const sent=[]
  const s=new Station({serial:'LAB', manual:true, plugAndCharge:true, ...options,
    now:()=>epoch+ms,clock:()=>ms,makeTransaction:()=>++nextId,makeTag:()=>'HOME-1'})
  t.after(()=>s.detach())
  const attach=()=>s.attach(frame=>sent.push(frame))
  const at=time=>{ms=time;s.tick()}
  const stamp=(time=ms)=>new Date(epoch+time).toISOString()
  const call=(name,payload,id='c'+(++seq))=>s.receive([2,id,name,payload])[2]
  const boot=(serial='LAB')=>call('BootNotification',{chargePointVendor:'Teltonika Energy',
    chargePointModel:'TeltoCharge_EVC121',chargePointSerialNumber:serial}).status
  const status=(status,time,connectorId=1)=>call('StatusNotification',{
    connectorId,status,errorCode:'NoError',timestamp:stamp(time)})
  const auth=(idTag='',id)=>call('Authorize',{idTag},id).idTagInfo?.status
  const start=(idTag='',time,props={})=>call('StartTransaction',{
    connectorId:1,idTag,meterStart:30,timestamp:stamp(time),...props})
  const stop=transactionId=>call('StopTransaction',{transactionId,meterStop:32,timestamp:stamp()})
  const ack=()=>s.receive([3,sent.at(-1)[1],{status:'Accepted'}])
  attach()
  return {s,sent,attach,at,stamp,call,boot,status,auth,start,stop,ack}
}

for(const reconnect of [false,true]) {
  test('An unidentified Start cannot become a new session after boot, reconnect='+reconnect,t=>{
    const {s,attach,at,boot,start,status,sent,call,stamp}=wallbox(t)
    const queued={connectorId:1,idTag:'LOCAL',meterStart:30,timestamp:stamp()}
    assert.equal(call('StartTransaction',queued,'early'),'SecurityError')
    if (reconnect) attach()
    at(3000)
    assert.equal(boot(),'Accepted')
    assert.equal(call('StartTransaction',queued,'early'),'SecurityError')
    assert.equal(start('LOCAL',0),'SecurityError')
    assert.equal(start('local',0),'SecurityError')
    assert.equal(s.issued,null)
    assert.equal(s.transaction,null)
    assert.equal(s.read().canStop,false)
    assert.deepEqual(sent,[])
    at(3500)
    status('Preparing')
    assert.equal(start('LOCAL',0),'SecurityError')
    assert.equal(start('LOCAL',3500).idTagInfo.status,'Accepted')
    assert.equal(s.read().canStop,true)
  })
}

test('An empty native tag requires a verified boot and explicit manual no-auth mode',t=>{
  for (const opts of [{manual:false},{plugAndCharge:undefined},{plugAndCharge:'true'},{allowedTags:['CARD']}]) {
    const {s,sent,boot,status,auth,start}=wallbox(t,opts)
    boot()
    status('Preparing')
    assert.notEqual(auth('LOCAL'),'Accepted')
    assert.notEqual(auth(''),'Accepted')
    assert.equal(start('LOCAL').idTagInfo.status,'Invalid')
    assert.equal(start(''),'FormationViolation')
    assert.equal(s.read().canStop,false)
    assert.deepEqual(sent,[])
  }
  const {s,boot,call,auth,start,status}=wallbox(t,{plugAndCharge:false})
  assert.equal(boot('OTHER'),'Rejected')
  s.plugAndCharge=true
  assert.equal(call('Authorize',{idTag:''}),'SecurityError')
  assert.equal(start(''),'SecurityError')
  s.plugAndCharge=false
  assert.equal(boot(),'Accepted')
  status('Preparing')
  assert.equal(auth('LOCAL'),'Invalid')
  s.plugAndCharge=true
  assert.equal(auth('LOCAL'),'Accepted')
  assert.equal(auth(''),'Accepted')
  assert.equal(call('Authorize',{}),'FormationViolation')
  for (const idTag of [undefined,null,42,'x'.repeat(21)]) {
    assert.equal(start('',0,{idTag}),'FormationViolation')
  }
  assert.equal(s.read().canStop,false)
})

for (const early of [true,false]) {
  test('Fresh native start with four seconds of clock skew '+(early?'before':'after')+' first status',async t=>{
    const {s,sent,at,boot,status,start,auth}=wallbox(t)
    boot()
    if (!early) status('Preparing')
    const tag=early?'':'LOCAL'
    assert.equal(auth(tag),'Accepted')
    assert.equal(start(tag,-6000).idTagInfo.status,'Invalid')
    assert.equal(start(tag,6000).idTagInfo.status,'Invalid')
    const tx=start(tag,-4000)
    assert.equal(tx.idTagInfo.status,'Accepted')
    assert.deepEqual(start(tag,-4000),tx)
    if (early) {
      assert.equal(s.read().on,null)
      await assert.rejects(s.write(false))
    }
    at(2000)
    status('SuspendedEV')
    assert.equal(s.read().on,true)
    assert.equal(s.read().inUse,false)
    assert.equal(s.read().canStop,true)
    status('Charging')
    assert.equal(s.read().inUse,true)
    assert.deepEqual(sent,[])
  })
}

test('Stale, faulted and unknown sessions cannot authorize a native start or a guessed stop',async t=>{
  const {s,sent,at,boot,status,start,auth,call}=wallbox(t)
  boot()
  at(31000)
  assert.equal(auth(),'Invalid')
  assert.equal(start().idTagInfo.status,'Invalid')
  at(32000)
  status('Preparing')
  assert.equal(start('LOCAL',0).idTagInfo.status,'Invalid')
  for (const state of ['Faulted','Reserved','Unavailable','Available','Finishing']) {
    status(state)
    assert.equal(auth(),'Invalid')
  }
  status('Faulted',32000,0)
  assert.equal(auth(),'Invalid')
  status('Available',32000,0)
  assert.equal(auth(),'Invalid')
  status('Charging')
  call('MeterValues',{connectorId:1,transactionId:409,meterValue:[]})
  await assert.rejects(s.write(false))
  at(155000)
  assert.equal(auth(),'Invalid')
  assert.equal(start().idTagInfo.status,'Invalid')
  assert.deepEqual(sent,[])
})

test('Stop survives reconnect and requires a fresh Available then Preparing before another native session',async t=>{
  const {s,sent,at,stamp,boot,attach,status,start,stop,auth,ack}=wallbox(t)
  boot()
  status('Preparing')
  assert.equal(auth('','grant'),'Accepted')
  const tx=start()
  status('Charging')
  const request=s.write(false)
  assert.deepEqual(sent[0].slice(2),['RemoteStopTransaction',{transactionId:tx.transactionId}])
  ack()
  at(1000)
  stop(tx.transactionId)
  status('Finishing')
  await request
  assert.equal(auth('','grant'),'Invalid')
  at(2000)
  status('Preparing')
  assert.equal(auth(),'Invalid')
  assert.equal(start().idTagInfo.status,'Invalid')
  attach()
  boot()
  assert.equal(auth(),'Invalid')
  status('Preparing')
  assert.equal(start('',0,{timestamp:stamp(0).replace('.000Z','+00:00')}).idTagInfo.status,'Invalid')
  status('Available',500)
  at(3000)
  status('Preparing')
  assert.equal(auth(),'Invalid')
  at(4000)
  status('Available')
  assert.equal(auth(),'Invalid')
  at(5000)
  status('Preparing')
  assert.equal(auth(),'Accepted')
  assert.equal(start('',4500).idTagInfo.status,'Invalid')
  assert.equal(start().idTagInfo.status,'Accepted')
  assert.equal(sent.length,1)
})

for (const phase of ['Finishing','SuspendedEVSE']) {
  test('Only an explicit Home Start resumes the stopped cable from '+phase,async t=>{
    const {s,sent,at,boot,status,start,stop,auth,ack}=wallbox(t)
    boot()
    status('Preparing')
    const tx=start()
    status('Charging')
    at(1000)
    stop(tx.transactionId)
    status(phase)
    assert.equal(s.read().on,false)
    assert.equal(s.read().canStart,true)
    assert.equal(auth(),'Invalid')
    assert.equal(start().idTagInfo.status,'Invalid')
    assert.deepEqual(sent,[])
    const request=s.write(true)
    assert.deepEqual(sent[0].slice(2),['RemoteStartTransaction',{connectorId:1,idTag:'HOME-1'}])
    ack()
    at(2000)
    assert.equal(auth(),'Invalid')
    assert.equal(auth('HOME-1'),'Accepted')
    assert.equal(start('HOME-1').idTagInfo.status,'Accepted')
    status('SuspendedEV')
    await request
    assert.equal(s.read().canStop,true)
    assert.equal(sent.length,1)
  })
}

test('Unsupported Start while Finishing leaves fresh status readable and cannot replay',async t=>{
  const {s,at,boot,status,sent,start,auth,attach}=wallbox(t)
  boot()
  status('Finishing')
  const attempt=assert.rejects(s.write(true),e=>e.message==='unsupported' && e.reason==='NotSupported')
  s.receive([4,sent[0][1],'NotSupported','private reason',{}])
  await attempt
  assert.equal(s.read().on,false)
  assert.equal(s.read().inUse,false)
  assert.equal(s.read().uncertain,false)
  status('Finishing')
  assert.equal(s.read().canStart,false)
  await assert.rejects(s.write(true),/unconfirmed/)
  assert.equal(auth('HOME-1'),'Invalid')
  assert.equal(sent.length,1)
  attach()
  assert.equal(s.read().on,null)
  boot()
  status('Finishing')
  await assert.rejects(s.write(true),/unconfirmed/)
  at(121000)
  assert.equal(s.read().on,null)
  status('Available')
  at(122000)
  status('Preparing')
  assert.equal(s.read().canStart,true)
  assert.equal(start().idTagInfo.status,'Accepted')
  status('SuspendedEV')
  assert.equal(s.read().on,true)
  assert.equal(s.read().canStop,true)
  assert.equal(sent.length,1)
})

test('Unsupported Stop preserves an active transaction without repeating Stop',async t=>{
  const {s,boot,status,start,sent,stop}=wallbox(t)
  boot()
  status('Preparing')
  const tx=start()
  status('Charging')
  const request=assert.rejects(s.write(false),/unsupported/)
  s.receive([4,sent[0][1],'NotSupported','',{}])
  await request
  assert.equal(s.read().on,true)
  assert.equal(s.read().inUse,true)
  assert.equal(s.read().canStop,false)
  await assert.rejects(s.write(false),/unconfirmed/)
  assert.equal(sent.length,1)
  stop(tx.transactionId)
  status('Finishing')
  assert.equal(s.read().on,false)
  assert.equal(s.read().canStart,true)
})

test('An observed transaction wins over a contradicting protocol error',async t=>{
  const {s,boot,status,start,sent}=wallbox(t)
  boot()
  status('Preparing')
  const request=assert.rejects(s.write(true),/unknown/)
  assert.equal(start('HOME-1').idTagInfo.status,'Accepted')
  status('Charging')
  s.receive([4,sent[0][1],'NotSupported','',{}])
  await request
  assert.equal(s.read().on,true)
  assert.equal(s.read().canStop,true)
})

test('Simulated native station can accept an explicit Home start from a fresh Finishing state',async t=>{
  const {s,at,boot,status,sent,start,ack,auth}=wallbox(t)
  boot()
  at(7000)
  status('Finishing')
  assert.equal(s.read().on,false)
  assert.equal(s.read().canStart,true)
  assert.equal(auth(),'Invalid')
  assert.equal(start().idTagInfo.status,'Invalid')
  assert.deepEqual(sent,[])
  await s.write(false)
  assert.deepEqual(sent,[])
  const pending=s.write(true)
  assert.deepEqual(sent.map(f=>f[2]),['RemoteStartTransaction'])
  ack()
  at(8000)
  assert.equal(auth('HOME-1'),'Accepted')
  assert.equal(start('HOME-1').idTagInfo.status,'Accepted')
  status('SuspendedEV')
  await pending
  assert.equal(s.read().canStop,true)
})
test('A fresh native Finishing report cannot override an open session, aging, faults or missing native permission',async t=>{
  const {s,sent,at,boot,status,start}=wallbox(t)
  boot()
  status('Finishing')
  s.plugAndCharge=false
  await assert.rejects(s.write(true))
  s.plugAndCharge=true
  at(130000)
  await assert.rejects(s.write(true))
  status('Finishing')
  status('Faulted',130000,0)
  await assert.rejects(s.write(true))
  status('Available',130000,0)
  status('Preparing')
  assert.equal(s.read().status,'Faulted')
  await assert.rejects(s.write(true))
  at(131000)
  status('Available',131000,0)
  status('Preparing')
  assert.equal(start().idTagInfo.status,'Accepted')
  status('Finishing')
  await assert.rejects(s.write(true))
  await assert.rejects(s.write(false))
  assert.equal(sent.length,0)
})

for (const boundary of ['unplug','connector fault','station fault','ended session']) {
  test('An old accepted Authorize reply cannot grant a new session after '+boundary,t=>{
    const {boot,at,status,auth,start,stop,sent}=wallbox(t)
    boot();status('Preparing')
    const replay=()=>auth('LOCAL','prior-grant')
    assert.equal(replay(),'Accepted')
    assert.equal(replay(),'Accepted')
    at(1000)
    if (boundary==='station fault') {
      status('Faulted',1000,0)
      status('Available',1000,0)
      assert.equal(auth('LOCAL','tied-report'),'Invalid')
      at(2000)
      status('Available',2000,0)
    }
    else if (boundary==='connector fault') status('Faulted')
    else {
      if (boundary==='ended session') stop(start('LOCAL').transactionId)
      status('Available')
    }
    at(2000);status('Preparing')
    assert.equal(replay(),'Invalid')
    assert.equal(auth('LOCAL','fresh-grant'),'Accepted')
    assert.deepEqual(sent,[])
  })
}

for (const cause of ['unplug','declined','disconnected','fault','cancelled','expired']) {
  test('A Home tag cannot become a native grant after '+cause,async t=>{
    const {s,at,auth,boot,attach,status,sent,ack,start}=wallbox(t)
    boot();status('Preparing')
    const result=assert.rejects(s.write(true))
    const idTag=sent[0][3].idTag
    assert.equal(auth(idTag),'Accepted')
    if (cause==='declined') s.receive([3,sent[0][1],{status:'Rejected'}])
    else {
      ack()
      if(cause==='cancelled') await assert.rejects(s.write(false))
      if(cause==='disconnected') {attach();boot()}
      if(cause==='fault') status('Faulted')
      if(cause==='expired') at(30001)
      if(cause==='unplug') status('Available')
    }
    at(31000);status('Available')
    await result
    at(32000);status('Preparing')
    assert.equal(auth(idTag),'Invalid')
    assert.equal(start(idTag).idTagInfo.status,'Invalid')
    assert.equal(auth('LOCAL'),'Accepted')
    assert.equal(start('LOCAL').idTagInfo.status,'Accepted')
    assert.equal(sent.length,1)
  })
}
