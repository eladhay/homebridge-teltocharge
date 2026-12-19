'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {Station}=require(join(root,'lib','station.js'))
const {nativeMode}=require(join(root,'lib','native.js'))

// Exercise the same deferred mode read as the listener, with an in-memory
// recovery record from a previous Stop and an unplug before this connection.
const base=1800000000000
const stoppedAt=base-600000
const boot={chargePointSerialNumber:'TEST',chargePointVendor:'Teltonika',chargePointModel:'EVC121'}
function fixture(t,{stopped=true,mode='2',optIn=true,beforeBoot,failSave=false}={}) {
  let ms=0,seq=0,tx=0,current=true
  let saved=stopped?{issued:null,stoppedAt,availableAt:base-590000,hold:false,homeTags:['HOME']}:null
  const recovery={load:()=>saved,save:value=>{
    if(failSave)throw Error('Storage unavailable')
    saved=value
  }}
  const binding={manual:true,nativeNoAuth:true,allowDefaultId:optIn,serial:'TEST',recovery,
    now:()=>base+ms,clock:()=>ms,bindingCurrent:()=>current,makeTransaction:()=>++tx}
  const station=new Station(binding)
  const sent=[], send=f=>sent.push(f)
  const native=nativeMode(binding,station,send,{info(){},warn(){}})
  t.after(()=>{native.down();station.detach()})
  function route(frame) {
    if(native.defer(frame))return
    const reply=station.receive(frame)
    if(reply)send(reply)
    native.receive(frame)
    if(frame[0]===2 && frame[2]==='BootNotification' && station.verified)native.boot()
  }
  const call=(action,data,id='ev-'+(++seq))=>{route([2,id,action,data]);return id}
  const result=id=>sent.findLast(f=>f[0]!==2 && f[1]===id)
  const tick=(n=1000)=>{ms+=n;station.tick();native.tick()}
  function answer(value=mode) {
    const request=sent.findLast(f=>f[0]===2)
    assert.equal(request[2],'GetConfiguration')
    route([3,request[1],{configurationKey:[{key:'PlugAndChargeNoAuth',readonly:false,value}]}])
  }
  function connect() {
    station.attach(send)
    if(beforeBoot)assert.equal(result(call('StartTransaction',beforeBoot))[2],'SecurityError')
    assert.equal(result(call('BootNotification',boot))[2].status,'Accepted')
    tick();answer()
  }
  const stamp=(offset=0)=>new Date(base+ms+offset).toISOString()
  const report=(status,offset=0)=>call('StatusNotification',{connectorId:1,status,errorCode:'NoError',
    timestamp:offset===null?undefined:stamp(offset)})
  const sample=(extra={})=>({connectorId:1,idTag:'DEFAULT',meterStart:100,timestamp:stamp(),...extra})
  const start=(data,id)=>call('StartTransaction',sample(data),id)
  connect()
  return {station,tick,call,result,report,answer,connect,stamp,sample,start,sent,
    revoke:()=>{current=false},saved:()=>saved}
}

for(const refresh of [false,true]) {
  test('A fresh Default ID start after Available then SuspendedEV can replace a persisted Stop'+
      (refresh?' after rechecking mode':' with the current mode'),t=>{
    const f=fixture(t)
    f.report('Available')
    if(refresh)for(let i=0;i<4;i++){f.tick(10000);f.report('Available')}
    f.tick();f.report('SuspendedEV')
    assert.equal(f.saved().stoppedAt,stoppedAt)
    assert.equal(f.station.transaction,null)
    assert.equal(f.station.read().canStart,false)
    assert.equal(f.station.read().canStop,false)
    const payload=f.sample()
    const id=f.start(payload)
    if(refresh) {
      assert.equal(f.result(id),undefined)
      assert.equal(f.saved().stoppedAt,stoppedAt)
      f.tick(250);f.answer()
    }
    const accepted=f.result(id)[2]
    assert.equal(accepted.idTagInfo.status,'Accepted')
    assert.equal(f.saved().stoppedAt,null)
    assert.equal(f.saved().issued.id,accepted.transactionId)
    assert.equal(f.station.read().canStop,true)
    assert.equal(f.station.read().inUse,false)
    assert.deepEqual(f.result(f.start(payload,id))[2],accepted)
    assert.deepEqual(f.result(f.start(payload))[2],accepted)
    assert.ok(f.sent.every(f=>f[0]!==2 || f[2]==='GetConfiguration'))
  })
}

test('The ordinary Preparing sequence and a direct insertion without a prior Stop remain valid',t=>{
  for(const stopped of [false,true]) {
    const f=fixture(t,{stopped})
    f.report('Available')
    if(stopped){f.tick();f.report('Preparing')}
    f.tick();f.report('SuspendedEV')
    assert.equal(f.result(f.start())[2].idTagInfo.status,'Accepted')
  }
})

test('Only adjacent, fresh, ordered connector 1 reports on this connection qualify',t=>{
  for(const problem of ['no unplug','missing idle time','missing active time','tied','future idle',
      'future active','expired idle','expired pair','fault','interrupted','reboot','meter',
      'Charging','SuspendedEVSE','mode 1','no consent','revoked','save failed']) {
    const f=fixture(t,{mode:problem==='mode 1'?'1':'2',optIn:problem!=='no consent',
      failSave:problem==='save failed'})
    if(problem!=='no unplug')f.report('Available',problem==='missing idle time'?null:problem==='future idle'?500:0)
    if(problem==='reboot')f.connect()
    if(problem==='interrupted')f.report('Finishing')
    if(problem==='fault')f.report('Faulted')
    f.tick(problem==='expired idle'?15001:1000)
    const state=['SuspendedEVSE','Charging'].includes(problem)?problem:'SuspendedEV'
    f.report(state,problem==='missing active time'?null:problem==='tied'?-1000:problem==='future active'?500:0)
    if(problem==='future active')f.tick()
    if(problem==='expired pair')f.tick(15001)
    if(problem==='revoked')f.revoke()
    if(problem==='meter')f.call('MeterValues',{connectorId:1,transactionId:77,meterValue:[]})
    const reply=f.result(f.start())
    assert.equal(reply[2].idTagInfo.status,'Invalid',problem)
    assert.equal(f.saved().stoppedAt,stoppedAt,problem)
    assert.equal(f.station.read().canStop,false,problem)
  }
})

test('The cable pair alone cannot authorize an identifier, earlier event, Home tag or reservation',t=>{
  for(const problem of ['authorize','blank','empty','home','reservation','older','future','missing time']) {
    const f=fixture(t)
    f.report('Available');f.tick();f.report('SuspendedEV')
    const changes={blank:{idTag:' '},empty:{idTag:''},home:{idTag:'HOME'},reservation:{reservationId:7},
      older:{timestamp:f.stamp(-1)},future:{timestamp:f.stamp(1)},'missing time':{timestamp:undefined}}
    const id=problem==='authorize'?f.call('Authorize',{idTag:'DEFAULT'}):f.start(changes[problem])
    const reply=f.result(id)
    if(problem==='missing time')assert.equal(reply[2],'FormationViolation')
    else assert.equal(reply[2].idTagInfo.status,'Invalid',problem)
    assert.equal(f.saved().stoppedAt,stoppedAt,problem)
    assert.equal(f.station.transaction,null,problem)
  }
})

test('A Start already waiting at Available cannot borrow a later SuspendedEV',t=>{
  const f=fixture(t)
  f.report('Available')
  const id=f.start()
  assert.equal(f.result(id),undefined)
  f.tick();f.report('SuspendedEV')
  assert.equal(f.result(id)[2].idTagInfo.status,'Invalid')
  assert.equal(f.saved().stoppedAt,stoppedAt)
})

test('A deferred direct Start still needs mode 2, permission and fresh evidence at release',t=>{
  for(const problem of ['mode changed','revoked','expired','unplugged']) {
    const f=fixture(t)
    f.tick(31000);f.report('Available')
    f.tick(10000);f.report('SuspendedEV')
    const id=f.start()
    assert.equal(f.result(id),undefined)
    if(problem==='expired')f.tick(5001)
    if(problem==='revoked')f.revoke()
    if(problem==='unplugged'){f.tick();f.report('Available')}
    f.answer(problem==='mode changed'?'1':'2')
    const reply=f.result(id)
    if(problem==='unplugged')assert.equal(reply[2],'SecurityError')
    else assert.equal(reply[2].idTagInfo.status,'Invalid',problem)
    assert.equal(f.saved().stoppedAt,stoppedAt,problem)
    assert.equal(f.station.transaction,null,problem)
  }
})

test('A replay refused before identification remains refused even with matching connector times',t=>{
  const beforeBoot={connectorId:1,idTag:'DEFAULT',meterStart:100,timestamp:new Date(base+2000).toISOString()}
  const f=fixture(t,{beforeBoot})
  f.report('Available');f.tick();f.report('SuspendedEV')
  assert.equal(f.result(f.start(beforeBoot))[2],'SecurityError')
  assert.equal(f.saved().stoppedAt,stoppedAt)
  assert.equal(f.station.transaction,null)
})

test('Stop and Available in the same second still require Preparing',t=>{
  const f=fixture(t,{stopped:false})
  f.report('Preparing')
  const {transactionId}=f.result(f.start())[2]
  f.tick()
  f.call('StopTransaction',{transactionId,meterStop:105,timestamp:f.stamp()})
  f.report('Available')
  f.tick();f.report('SuspendedEV')
  assert.equal(f.result(f.start())[2].idTagInfo.status,'Invalid')
  assert.equal(f.saved().stoppedAt,base+2000)
  assert.equal(f.station.transaction,null)
})

test('No same-cable restart or replay after a second Stop, even across another Boot',t=>{
  const f=fixture(t)
  f.report('Available');f.tick();f.report('SuspendedEV')
  const payload=f.sample()
  const result=f.result(f.start(payload))[2]
  assert.equal(result.idTagInfo.status,'Accepted')
  f.tick()
  f.call('StopTransaction',{transactionId:result.transactionId,meterStop:105,timestamp:f.stamp()})
  f.connect()
  f.report('SuspendedEV')
  assert.equal(f.result(f.start(payload))[2].idTagInfo.status,'Invalid')
  assert.equal(f.result(f.start())[2].idTagInfo.status,'Invalid')
  assert.equal(f.station.transaction,null)
})

test('A pending Home Stop excludes direct insertion until the old request has ended',async t=>{
  const f=fixture(t,{stopped:false})
  f.report('Preparing')
  const {transactionId}=f.result(f.start())[2]
  f.report('Charging')
  const request=f.station.write(false)
  f.tick()
  f.call('StopTransaction',{transactionId,meterStop:105,timestamp:f.stamp()})
  f.tick();f.report('Available');f.tick();f.report('SuspendedEV')
  assert.equal(f.station.read().pending,'stop')
  assert.equal(f.result(f.start())[2].idTagInfo.status,'Invalid')
  f.station.detach()
  await assert.rejects(request,/unknown/)
})
