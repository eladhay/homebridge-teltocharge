'use strict'
const assert=require('node:assert/strict')
const {test}=require('node:test')
const {join}=require('node:path')
const {Station}=require(join(process.env.TELTO_PACKAGE || join(__dirname,'..'),'lib','station.js'))

// Keep arrival time and the timestamp supplied by the charger independent.
// Every test uses a single fake clock and sends frames only to an array.
function fixture(t) {
  const origin=Date.parse('2026-12-18T00:59:00Z')
  let ms=0, seq=0, tx=100, tags=0
  const sent=[]
  const s=new Station({
    serial:'TEST',manual:true,allowedTags:['LOCAL'],now:()=>origin+ms,clock:()=>ms,
    makeTransaction:()=>++tx,makeTag:()=> 'HOME'+(++tags)
  })
  t.after(()=>s.detach())
  const stamp=(at=ms)=>new Date(origin+at).toISOString()
  function at(next) {
    assert.ok(next>=ms)
    ms=next
    s.tick()
  }
  function call(action,payload) {
    const id='c'+(++seq)
    const reply=s.receive([2,id,action,payload])
    assert.deepEqual(reply.slice(0,2),[3,id])
    return reply[2]
  }
  function boot() {
    s.attach(frame=>sent.push(frame))
    assert.equal(call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',
      chargePointSerialNumber:'TEST'}).status,'Accepted')
  }
  const ack=()=>s.receive([3,sent.at(-1)[1],{status:'Accepted'}])
  const status=(value,at)=>call('StatusNotification',{connectorId:1,errorCode:'NoError',status:value,timestamp:stamp(at)})
  const authorize=idTag=>call('Authorize',{idTag}).idTagInfo.status
  const start=(idTag='LOCAL',at)=>call('StartTransaction',{connectorId:1,idTag,meterStart:500,timestamp:stamp(at)})
  const stop=transactionId=>call('StopTransaction',{transactionId,meterStop:510,timestamp:stamp()})
  async function timeout(value) {
    const outcome=assert.rejects(s.write(value),/unknown/)
    ack()
    at(ms+6501)
    await outcome
    return sent.at(-1)[3]
  }
  boot()
  status('Preparing')
  return {s,sent,call,at,boot,ack,status,authorize,start,stop,timeout}
}

test('An older unplug and replug cannot erase an already confirmed transaction',async t=>{
  const {s,sent,at,status,start}=fixture(t)
  at(20000)
  assert.equal(start().idTagInfo.status,'Accepted')
  status('Available',5000)
  status('Preparing',8000)
  assert.equal(s.read().on,true)
  assert.equal(s.read().canStart,false)
  assert.equal(s.read().canStop,true)
  await s.write(true)
  assert.deepEqual(sent,[])
})

for (const boundary of ['unplug','reconnect']) {
  test('A delayed transaction from before '+boundary+' cannot authorize this session',t=>{
    const {s,sent,at,boot,status,start}=fixture(t)
    at(50000)
    if (boundary==='unplug') status('Available')
    else { s.detach(); boot() }
    status('Preparing',5000)
    assert.equal(s.read().canStart,false)
    at(51000)
    status('Preparing')
    assert.equal(start('LOCAL',10000).idTagInfo.status,'Invalid')
    assert.equal(s.read().canStop,false)
    assert.equal(start().idTagInfo.status,'Accepted')
    assert.equal(s.read().canStop,true)
    assert.deepEqual(sent,[])
  })
}

test('A late start can reconcile the original Home tag once without a second command',async t=>{
  const {s,sent,at,status,start,stop,authorize,timeout}=fixture(t)
  const {idTag}=await timeout(true)
  at(7000)
  assert.equal(authorize('UNRELATED'),'Invalid')
  assert.equal(authorize(idTag),'Accepted')
  await assert.rejects(s.write(true))
  const tx=start(idTag)
  assert.equal(tx.idTagInfo.status,'Accepted')
  status('SuspendedEV')
  assert.equal(s.read().on,true)
  assert.equal(s.read().inUse,false)
  assert.equal(s.read().canStop,true)
  at(10000)
  stop(tx.transactionId)
  status('Finishing')
  assert.equal(authorize(idTag),'Invalid')
  assert.equal(start(idTag).idTagInfo.status,'Invalid')
  assert.deepEqual(sent.map(frame=>frame[2]),['RemoteStartTransaction'])
})

for (const boundary of ['unplug','reconnect','fault','30 seconds from the tap']) {
  test('An unconfirmed Home start loses its tag after '+boundary,async t=>{
    const {sent,s,at,boot,status,start,authorize,timeout}=fixture(t)
    const {idTag}=await timeout(true)
    at(8000)
    if (boundary==='unplug') status('Available')
    else if (boundary==='reconnect') { s.detach(); boot() }
    else if (boundary==='fault') status('Faulted')
    else at(30001)
    status('Preparing')
    assert.equal(authorize(idTag),'Invalid')
    assert.equal(start(idTag).idTagInfo.status,'Invalid')
    assert.equal(s.read().canStop,false)
    assert.equal(sent.length,1)
  })
}

for (const evidence of ['Charging','SuspendedEV']) {
  test('An uncertain stop requires fresh '+evidence+' and another explicit tap',async t=>{
    const {s,sent,call,at,start,stop,status,ack,timeout}=fixture(t)
    const {transactionId}=start()
    status('Charging')
    const request=await timeout(false)
    assert.deepEqual(request,{transactionId})
    call('Heartbeat',{})
    status(evidence,1000) // Arrived after timeout, measured before it.
    assert.equal(s.read().canStop,false)
    await assert.rejects(s.write(false))
    at(9000)
    status(evidence)
    assert.equal(s.read().canStop,true)
    assert.equal(sent.length,1)
    const result=s.write(false)
    assert.equal(sent.length,2)
    assert.notEqual(sent[0][1],sent[1][1])
    assert.deepEqual(sent[1].slice(2),['RemoteStopTransaction',{transactionId}])
    ack()
    stop(transactionId)
    status('Finishing')
    await result
    assert.equal(s.read().on,false)
  })
}

for(const phase of ['pending','accepted','late']){
  test('Off cancels an unobserved '+phase+' Start and reports that Stop cannot be confirmed',async t=>{
    const {s,sent,at,authorize,start,ack}=fixture(t)
    const original=assert.rejects(s.write(true),/unknown/)
    const {idTag}=sent[0][3]
    if (phase!=='pending') ack()
    if (phase==='late') at(6501)
    assert.equal(authorize(idTag),'Accepted')
    await assert.rejects(s.write(false),/unconfirmed/)
    await original
    assert.equal(s.read().uncertain,true)
    ack()
    assert.equal(authorize(idTag),'Invalid')
    assert.equal(start(idTag).idTagInfo.status,'Invalid')
    assert.equal(s.read().canStop,false)
    assert.deepEqual(sent.map(msg=>msg[2]),['RemoteStartTransaction'])
  })
}

test('A deliberate Off can use an observed session while the Start response is delayed',async t=>{
  const {s,sent,start,stop,status,ack}=fixture(t)
  const original=assert.rejects(s.write(true),/unknown/)
  const {transactionId}=start(sent[0][3].idTag)
  status('Charging')
  const stopping=s.write(false)
  stopping.catch(()=>{})
  assert.deepEqual(sent.map(msg=>msg[2]),['RemoteStartTransaction','RemoteStopTransaction'])
  assert.deepEqual(sent[1][3],{transactionId})
  await original
  s.receive([3,sent[0][1],{status:'Accepted'}])
  assert.equal(s.read().pending,'stop')
  ack();stop(transactionId);status('Finishing')
  await stopping
  assert.equal(s.read().on,false)
})
