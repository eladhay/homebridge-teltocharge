'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE||join(__dirname,'..')
const {Station,homeValue}=require(join(root,'lib/station'))
const {diagnostics}=require(join(root,'lib/diagnostics'))

// Reproduce a wallbox that accepts a status trigger but omits its actual
// report. Neither that acknowledgement nor a repeat can renew the display.
function gap(status,dated=true) {
  let ms=0,seq=0
  const frames=[],log=[]
  const station=new Station({manual:true,serial:'SAMPLE',allowedTags:['CAR'],
    makeTransaction:()=>7,clock:()=>ms,now:()=>Date.UTC(2026,11,1)+ms})
  station.attach(()=>assert.fail('unexpected action'))
  const poll=diagnostics({},station,frame=>frames.push([ms,frame]),{info:s=>log.push(s)})
  function call(name,payload){
    const frame=[2,'test-'+(++seq),name,payload]
    const reply=station.receive(frame)
    assert.equal(reply[0],3)
    poll.receive(frame)
    return reply[2]
  }
  const report=(name=status,at=station.iso(),connectorId=1)=>call('StatusNotification',{connectorId,status:name,
    errorCode:'NoError',...(dated?{timestamp:at}:{})})
  call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',chargePointSerialNumber:'SAMPLE'})
  if(['Charging','SuspendedEV','SuspendedEVSE'].includes(status)){
    report('Preparing')
    assert.equal(call('StartTransaction',{connectorId:1,idTag:'CAR',timestamp:station.iso(),meterStart:1})
      .idTagInfo.status,'Accepted')
  }
  report()
  poll.boot()
  const tick=(at,flags={})=>{ms=at;station.tick();poll.tick(flags)}
  const times=()=>frames.map(([time,frame])=>{
    assert.deepEqual(frame.slice(2),['TriggerMessage',{requestedMessage:'StatusNotification',connectorId:1}])
    return time
  })
  const ack=()=>poll.receive([3,frames.at(-1)[1][1],{status:'Accepted'}])
  const on=()=>homeValue(station.read(),'on')
  return {tick,times,ack,report,on,station,log}
}

test('A missed routine status gets one bounded read without moving the 55s cadence or 120s expiry',()=>{
  for(const status of ['Preparing','Finishing','Charging','SuspendedEV','SuspendedEVSE']){
    const f=gap(status)
    const before=f.on()
    assert.equal(typeof before,'boolean')
    f.tick(55000);f.ack()
    f.tick(69999)
    assert.deepEqual(f.times(),[55000])
    f.tick(70000)
    assert.deepEqual(f.times(),[55000,70000],status)
    f.ack()
    for(const ms of [71000,75000,88000,109999,110000,119999])f.tick(ms)
    assert.equal(f.on(),before)
    f.tick(120000)
    assert.equal(f.on(),null)
    assert.equal(f.station.read().canStart,false)
    assert.equal(f.station.read().canStop,false)
    assert.deepEqual(f.times(),[55000,70000,110000],status)
  }
})

test('A newer connector observation keeps Home current and old responses cannot undo it',()=>{
  const f=gap('Preparing')
  f.tick(55000);f.tick(70000);f.tick(72000)
  f.report()
  f.tick(110000);f.tick(120001)
  assert.equal(f.on(),false)
  assert.deepEqual(f.times(),[55000,70000,110000])
  f.report('Faulted')
  f.ack()
  f.report('Preparing',new Date(Date.UTC(2026,11,1)+72000).toISOString())
  f.tick(151000)
  assert.equal(f.on(),null)
  assert.equal(f.station.read().canStart,false)
  assert.equal(f.station.read().status,'Faulted')
})

test('A delayed poll with the same timestamp cannot clear a charger or connector fault',()=>{
  for(const connectorId of [0,1]){
    const f=gap('Preparing')
    f.tick(55000);f.tick(70000)
    const t=f.station.iso()
    f.report('Faulted',t,connectorId)
    f.ack()
    if(!connectorId)f.report('Available',t,0)
    f.report('Preparing',t)
    assert.equal(f.station.read().status,'Faulted')
    assert.equal(f.station.read().canStart,false)
    f.tick(71000)
    if(!connectorId)f.report('Available',f.station.iso(),0)
    f.report('Preparing')
    assert.equal(f.station.read().canStart,true)
  }
})

test('No supplemental refresh during a command, reconnect, configuration or timely status',()=>{
  for(const kind of ['busy','meterBusy','waitingForCable','pending','fresh','uncertain','detached','untimed','expired']){
    const f=gap('Preparing',kind!=='untimed')
    f.tick(55000)
    if(kind==='fresh')f.report()
    if(kind==='pending')f.station.pending={type:'stop',deadline:90000}
    if(kind==='uncertain')f.station.suspendWrites()
    if(kind==='detached')f.station.detach()
    if(kind==='waitingForCable')f.tick(56000,{waitingForCable:true})
    const before=f.times()
    f.tick(kind==='expired'?90000:70000,{[kind]:true})
    assert.deepEqual(f.times(),before,kind)
  }
})

test('Two lost active reports get one last spaced read. No trigger or pong extends the 120 s cutoff',()=>{
  for(const status of ['SuspendedEV','Charging','SuspendedEVSE']){
    const f=gap(status)
    for(const at of [55000,70000]){f.tick(at);f.ack()}
    f.tick(94999)
    f.tick(95000,{meterBusy:true})
    assert.deepEqual(f.times(),[55000,70000])
    f.tick(96000);f.ack()
    for(let ms=97000;ms<=120000;ms+=1000)f.tick(ms)
    assert.deepEqual(f.times(),[55000,70000,96000,110000])
    assert.equal(f.on(),null)
    assert.equal(f.station.read().canStop,false)
    assert.deepEqual(f.log,[])
  }
})
test('A later status rescues a waiting session without an early retry during a heartbeat delay',()=>{
  const f=gap('SuspendedEV')
  f.tick(55000);f.tick(70000)
  f.station.suspendWrites()
  f.tick(95000)
  assert.deepEqual(f.times(),[55000,70000])
  f.station.transportUncertain=false
  f.tick(97000);f.report()
  f.tick(110000);f.tick(120100)
  assert.deepEqual(f.times(),[55000,70000,97000,110000])
  assert.equal(f.on(),true)
  assert.equal(f.station.read().canStop,true)
})
