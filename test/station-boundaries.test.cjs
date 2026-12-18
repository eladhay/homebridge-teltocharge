'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {join,resolve}=require('node:path')
const root=resolve(process.env.TELTO_PACKAGE || join(__dirname,'..'))
const {Station}=require(join(root,'lib/station.js'))

function fixture(t) {
  let ms=0, id=70, seq=0, saved=null, station
  const sent=[]
  const now=()=>Date.parse('2026-12-19T12:00:00.000Z')+ms
  const timestamp=()=>new Date(now()).toISOString()
  const tick=(n=1000)=>{ms+=n;station.tick()}
  function call(action,payload,heldAt){return station.receive([2,String(++seq),action,payload],heldAt)[2]}
  function boot() {
    station?.detach()
    station=new Station({
      now, clock:()=>ms, manual:true, serial:'LAB', plugAndCharge:true,
      makeTransaction:()=>++id, makeTag:()=>'DUMMY',
      recovery:{load:()=>structuredClone(saved),save:s=>{saved=structuredClone(s)}}
    })
    station.attach(f=>sent.push(f))
    call('BootNotification',{chargePointSerialNumber:'LAB',chargePointVendor:'Teltonika',chargePointModel:'EVC121'})
  }
  function status(name){return call('StatusNotification',{connectorId:1,status:name,errorCode:'NoError',timestamp:timestamp()})}
  const meter=()=>call('MeterValues',{connectorId:1,transactionId:71,
    meterValue:[{timestamp:timestamp(),sampledValue:[{value:'5',context:'Trigger'}]}]})
  const auth=()=>call('Authorize',{idTag:'DUMMY'}).idTagInfo.status
  const close=()=>call('StopTransaction',{transactionId:71,meterStop:50,timestamp:timestamp()})
  const start=()=>call('StartTransaction',{connectorId:1,meterStart:0,idTag:'DUMMY',timestamp:timestamp()})
  function offCheck() {
    const p=station.write(false)
    station.detach()
    return p.then(()=>'reported success',()=> 'refused')
  }
  boot()
  t.after(()=>station.detach())
  tick();status('Preparing')
  assert.equal(start().idTagInfo.status,'Accepted')
  tick();status('Charging')
  assert.equal(station.read().canStop,true)
  return {boot,auth,tick,status,close,sent,meter,start,offCheck,read:()=>station.read(),call,now,timestamp,
    get station(){return station}}
}

test('Recovered session loses Stop authority after Finishing until revalidated',async t=>{
  const x=fixture(t)
  x.tick(); x.boot(); x.tick(); x.status('Charging'); x.meter()
  assert.equal(x.read().canStop,true)
  x.tick(); x.status('Finishing'); x.tick(); x.status('Charging')
  const mayStop=x.read().canStop
  const outcome=await x.offCheck()
  assert.deepEqual([mayStop,outcome,x.sent.filter(f=>f[2]==='RemoteStopTransaction').length],[false,'refused',0])
})

test('Tied Available and Charging cannot make Off a silent success for a live transaction',async t=>{
  const x=fixture(t)
  x.status('Available')
  const current=x.read()
  assert.notEqual(current.on,false)
  assert.equal(current.canStart,false)
  assert.equal(await x.offCheck(),'refused')
  assert.equal(x.sent.length,0)
})

test('A matching Stop can legitimately precede Available at the same timestamp',t=>{
  const x=fixture(t)
  x.tick(); x.close(); x.status('Available')
  assert.equal(x.read().on,false)
  x.tick(); x.status('Preparing')
  assert.equal(x.auth(),'Accepted')
  assert.equal(x.sent.length,0)
})

test('A subsequent distinct Preparing confirms reinsertion after tied Available and Preparing',t=>{
  const x=fixture(t)
  x.tick(); x.close(); x.status('Finishing')
  x.tick(); x.status('Available'); x.status('Preparing')
  assert.equal(x.auth(),'Invalid')
  assert.equal(x.station.needsStatusRefresh,true)
  x.tick(); x.status('Preparing')
  assert.equal(x.station.needsStatusRefresh,false)
  assert.equal(x.auth(),'Accepted')
  assert.equal(x.sent.length,0)
})

for(const boundary of ['Finishing','Available']) {
  test(boundary+' requires a strictly later active status and meter to restore Stop',t=>{
    const f=fixture(t)
    f.boot();f.tick();f.status('SuspendedEV');f.meter()
    assert.equal(f.read().canStop,true)
    if(boundary==='Finishing') f.tick()
    f.status(boundary)
    assert.equal(f.station.needsStatusRefresh,true)
    assert.equal(f.read().on,null)
    assert.equal(f.read().uncertain,true)
    f.status(boundary)
    f.status('Charging');f.meter()
    assert.equal(f.read().canStop,false)
    f.tick();f.status('Charging')
    assert.equal(f.read().canStop,false)
    f.meter()
    assert.equal(f.read().canStop,true)
    assert.equal(f.station.needsStatusRefresh,false)
    assert.deepEqual(f.sent,[])
  })
  test('A matching Stop after disputed '+boundary+' can finish a deliberate Home request',async t=>{
    const f=fixture(t)
    f.boot();f.tick();f.status('Charging');f.meter()
    const request=f.station.write(false)
    assert.equal(f.sent.length,1)
    f.station.receive([3,f.sent[0][1],{status:'Accepted'}])
    f.status(boundary)
    assert.equal(f.read().pending,'stop')
    f.close()
    await request
    assert.equal(f.read().on,false)
    assert.equal(f.sent.length,1)
  })
}

for(const condition of ['normal','tied','older','pre-unplug','no hold','late','revoked','fault','boot','untimestamped']){
  test('A queued native start crossing Available and Preparing requires a verified insertion — '+condition,t=>{
    const f=fixture(t)
    f.tick();f.close();f.status('Finishing');f.tick()
    if(condition==='untimestamped')
      f.call('StatusNotification',{status:'Available',connectorId:1,errorCode:'NoError'})
    else f.status('Available')
    const available=f.now()
    if (condition!=='tied') f.tick(condition==='pre-unplug'?500:1500)
    const heldAt=f.now()
    if(condition==='fault')f.status('Faulted')
    if(condition==='boot')f.boot()
    if(condition!=='tied')f.tick(250)
    f.status('Preparing')
    if(condition==='late')f.tick(12001)
    if(condition==='revoked')f.station.bindingCurrent=()=>false
    const time=condition==='older'?heldAt-1001:condition==='pre-unplug'?available-1:
      condition==='tied'?heldAt:heldAt-500
    const r=f.call('StartTransaction',{idTag:'LOCAL',meterStart:5,connectorId:1,timestamp:new Date(time).toISOString()},
      condition==='no hold'?undefined:heldAt)
    assert.equal(r.idTagInfo.status,condition==='normal'?'Accepted':'Invalid')
    assert.equal(f.read().canStop,condition==='normal')
    assert.equal(f.sent.length,0)
  })
}

test('After a tied insertion, the next distinct Preparing can release an earlier held request',t=>{
  const f=fixture(t)
  f.tick();f.close();f.tick();f.status('Available')
  const heldAt=f.now()
  f.status('Preparing')
  assert.equal(f.station.needsStatusRefresh,true)
  assert.equal(f.read().canStart,false)
  assert.equal(f.call('Authorize',{idTag:'LOCAL'},heldAt).idTagInfo.status,'Invalid')
  f.tick();f.status('Preparing')
  assert.equal(f.station.needsStatusRefresh,false)
  assert.equal(f.call('Authorize',{idTag:'LOCAL'},heldAt).idTagInfo.status,'Accepted')
  const request={idTag:'LOCAL',meterStart:50,connectorId:1,timestamp:new Date(heldAt).toISOString()}
  assert.equal(f.call('StartTransaction',request,heldAt).idTagInfo.status,'Accepted')
  assert.equal(f.read().canStop,true)
  assert.deepEqual(f.sent,[])
})
