'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {setImmediate:turn}=require('node:timers/promises')
const {fixture}=require('./paused-lab.cjs')
const {runtime}=require('./host.cjs')
const {fixture:matterHost}=require('./matter-host.cjs')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {homeValue}=require(join(root,'lib/station'))
const {createMonitor}=require(join(root,'lib/monitor'))

// Time, transport and storage are synthetic. The old Stop remains in
// history, while Available → Preparing ends its same-cable association.
function returning(change) {
  const f=fixture(undefined,{stoppedOnly:true}),s=f.s
  f.tick();f.status('Available');f.tick();f.status('Preparing')
  assert.equal(f.saved.stoppedAt,null)
  assert.ok(s.history.stop)
  s.enrolled=()=>true
  s.recovery.load=()=>f.saved
  if(change)s.change=change
  f.connect();s.beginConnection(true,true);f.tick()
  return f
}

for(const status of ['SuspendedEV','SuspendedEVSE'])for(const first of [true,false])
  test('Paused display before control · '+status+' before meters '+first,async()=>{
    const f=returning(),s=f.s
    if(first)f.status(status)
    f.tick();f.sample()
    assert.equal(homeValue(s.read(),'on'),null)
    f.tick(15000);f.sample()
    if(!first){f.tick();f.status(status)}
    const current=s.read()
    assert.equal(current.on,null)
    assert.equal(current.uncertain,true)
    assert.equal(homeValue(current,'on'),true)
    assert.equal(homeValue(current,'inUse'),false)
    assert.equal(current.canStart,false)
    assert.equal(current.canStop,false)
    for(const value of [true,false])await assert.rejects(s.write(value),/unconfirmed/)
    assert.equal(f.saved.issued,null)
    assert.deepEqual(f.sent,[])
    f.tick(first?29999:28999)
    assert.equal(homeValue(s.read(),'on'),true)
    f.tick(1)
    assert.equal(homeValue(s.read(),'on'),null)
  })

test('A provisional pause loses its display on conflicting data or lost eligibility',()=>{
  for(const invalidate of [
    f=>f.sample(303), f=>f.sample(302,'100'), f=>f.sample(302,'0','121'),
    f=>f.stop(), f=>f.status('Faulted'), f=>f.revoke(), f=>{f.s.enrolled=()=>false},
    f=>{f.s.plugAndCharge=false}, f=>f.s.suspendWrites(), f=>f.s.detach(),
    f=>{f.s.lastDenial={id:302}}, f=>{f.s.history.ended.push(302)},
    f=>{f.s.history.refused={id:302}}, f=>{f.s.historyFailed=true},
    f=>{f.s.grantEpoch++}, f=>{f.s.last.disputed=true}
  ]){
    const f=returning()
    f.status();f.tick();f.sample();f.tick(15000);f.sample()
    assert.equal(homeValue(f.s.read(),'on'),true)
    f.tick();invalidate(f)
    assert.equal(homeValue(f.s.read(),'on'),null,String(invalidate))
    assert.equal(f.s.read().canStop,false)
    assert.deepEqual(f.sent,[])
  }
})

// Keep both platform handlers and real Homebridge characteristics. Replace
// only the socket server with the in-memory Station above.
async function bridge() {
  const file=require.resolve(join(root,'lib/server')),previous=require.cache[file]
  try {
    require.cache[file]={loaded:true,exports:{
      readBinding:()=>({serial:'SAMPLE',bindingCurrent:()=>true}),
      openServer(binding,change){
        const f=returning(change)
        return {f,station:f.s,ready:Promise.resolve(),close:()=>f.s.detach()}
      }
    }}
    return await runtime(root)
  } finally {
    if(previous)require.cache[file]=previous
    else delete require.cache[file]
  }
}

async function outlets(t){
  const host=await bridge(),{api}=host
  api.user={storagePath:()=>__dirname}
  const matter=api.versionGreaterOrEqual('2.5.1')?await matterHost(t,host):null
  if(!matter)t.after(host.close)
  const {connection:{f},matter:outlet}=host.launch({mode:'manual',matterOutlet:true})
  assert.equal(await outlet.ready,!!matter)
  const hap=host.home(host.accessories[0]),H=api.hap.HAPStatus
  const device=matter?.server.accessories.values().next().value
  const cluster=name=>api.matter.getAccessoryState(device.UUID,name)
  return {f,hap,H,api,matter,device,cluster,outlet}
}

test('HAP and Matter show a pause, reject both writes and clear stale watts before recovery',async t=>{
  const {f,hap,H,api,matter,device,cluster,outlet}=await outlets(t)
  const sample={at:Date.now(),powerW:7000,currentA:30,voltageV:234,energyWh:120}
  f.status('Charging')
  await outlet.update(f.s.read(),sample)
  assert.deepEqual(await hap.read(),[true,true])
  if(matter)assert.equal((await cluster('electricalPowerMeasurement')).activePower,7000000)
  f.tick();f.status();f.tick();f.sample();f.tick(15000);f.sample()
  const observed=f.s.read()
  await outlet.update(observed,sample)
  assert.deepEqual(await hap.read(),[true,false])
  for(const value of [true,false]){
    await assert.rejects(hap.write(value,{isAuthenticated:()=>true}),code=>code===H.NOT_ALLOWED_IN_CURRENT_STATE)
    if(matter)await assert.rejects(matter.invoke(device.endpoint,value?'on':'off'),api.matter.status.InvalidInState)
  }
  await turn()
  await outlet.update(f.s.read(),sample)
  assert.deepEqual(await hap.read(),[true,false])
  if(matter){
    assert.equal((await cluster('bridgedDeviceBasicInformation')).reachable,true)
    assert.equal((await cluster('onOff')).onOff,true)
    const power=await cluster('electricalPowerMeasurement')
    for(const field of ['activePower','activeCurrent','voltage'])assert.equal(power[field],null)
    assert.equal((await cluster('electricalEnergyMeasurement')).cumulativeEnergyImported,null)
  }
  // A delivery queued before expiration must not reassert reachability.
  f.tick(30000)
  await outlet.update(observed,sample)
  await assert.rejects(hap.on.handleGetRequest(),code=>code===H.SERVICE_COMMUNICATION_FAILURE)
  if(matter)assert.equal((await cluster('bridgedDeviceBasicInformation')).reachable,false)
  assert.deepEqual(f.sent,[])
  await outlet.close()
})

function observer(f,enabled=true){
  const energy='Energy.Active.Import.Register',s=f.s
  const list=energy+',Current.Import,Current.Offered,Temperature,Voltage,Power.Active.Import'
  const sent=[],store={
    record:enabled?{stage:'enabled',interval:'3600',list:energy}:null,
    beginMeter(){},loadMeterRecord(){return structuredClone(this.record)},
    saveMeterRecord(){assert.fail('unexpected save')},takeMeterRequest(){return null}}
  const monitor=createMonitor({manual:true,meterStore:store,bindingCurrent:s.bindingCurrent},
    s,frame=>sent.push(frame))
  monitor.boot()
  const read=()=>monitor.observedPower(s.read())
  const sample=(watts,wh,transactionId=302)=>{
    const frame=[2,'reading-'+s.clock(),'MeterValues',{connectorId:1,transactionId,
      meterValue:[{timestamp:s.iso(),sampledValue:[
        {measurand:'Power.Active.Import',unit:'W',value:String(watts)},
        {measurand:energy,unit:'Wh',value:String(wh)}
      ]}]}]
    monitor.receive(frame,s.receive(frame))
  }
  function verify(interval='15'){
    monitor.tick(true)
    assert.deepEqual(sent,[])
    monitor.tick(false)
    assert.deepEqual(sent.map(x=>x[2]),['GetConfiguration'])
    assert.equal(read(),null)
    monitor.receive([3,sent[0][1],{configurationKey:[
      {key:'MeterValueSampleInterval',readonly:false,value:interval},
      {key:'MeterValuesSampledData',readonly:false,value:list}]}])
  }
  f.status('Charging')
  f.tick();sample(7000,150)
  assert.equal(read(),null)
  f.tick(15000);sample(7200,180)
  return {sample,verify,monitor,read,sent,store}
}

test('Positive watts require a current verified opt-in, never an editor write or a transaction grant',()=>{
  for(const kind of ['off','wrong profile','stale','revoked','different ID','zero','no rise','ended','offline']){
    const f=returning(),s=f.s,g=observer(f,kind!=='off')
    assert.equal(g.read(),null)
    if(kind==='off'){
      g.monitor.tick(false)
      assert.deepEqual(g.sent,[])
    }else{
      g.verify(kind==='wrong profile'?'60':'15')
      if(kind!=='wrong profile')assert.deepEqual(g.read(),{at:s.now(),powerW:7200,observed:true})
      f.tick()
      if(kind==='stale')f.tick(29000)
      if(kind==='revoked')g.store.record=null
      if(kind==='different ID')g.sample(7300,181,303)
      if(kind==='zero')g.sample(0,181)
      if(kind==='no rise')g.sample(7300,180)
      if(kind==='ended')f.stop()
      if(kind==='offline')s.detach()
    }
    assert.equal(g.read(),null,kind)
    assert.equal(g.monitor.read().meter,null)
    assert.equal(s.read().canStop,false)
    assert.deepEqual(f.sent,[])
  }
})

test('HAP and Matter remain On under load before control and through a failed Stop',async t=>{
  const {f,hap,H,matter,device,cluster,outlet}=await outlets(t)
  const s=f.s
  t.mock.method(Date,'now',()=>s.now())
  const powers=[],switches=[]
  if(matter){
    device.endpoint.eventsOf('electricalPowerMeasurement').activePower$Changed.on(value=>{powers.push(value)})
    device.endpoint.eventsOf('onOff').onOff$Changed.on(value=>{switches.push(value)})
  }
  const g=observer(f)
  g.verify()
  const publish=()=>outlet.update(s.read(),g.monitor.read().meter??g.read())
  async function check(watts,energy=null){
    await publish()
    assert.deepEqual(await hap.read(),[true,true])
    if(!matter)return
    assert.equal((await cluster('bridgedDeviceBasicInformation')).reachable,true)
    assert.equal((await cluster('onOff')).onOff,true)
    const power=await cluster('electricalPowerMeasurement')
    assert.equal(power.activePower,watts===null?null:watts*1000)
    assert.equal(power.activeCurrent,null)
    assert.equal(power.voltage,null)
    assert.equal((await cluster('electricalEnergyMeasurement')).cumulativeEnergyImported?.energy??null,
      energy===null?null:energy*1000)
  }
  const old=s.read(),sample=g.read()
  assert.equal(old.canStop,false)
  await check(7200)
  await assert.rejects(hap.write(false,{isAuthenticated:()=>true}),code=>code===H.NOT_ALLOWED_IN_CURRENT_STATE)
  await turn()
  assert.deepEqual(f.sent,[])
  f.tick(15000);g.sample(7250,210)
  await check(7250)
  f.tick(15000);g.sample(7300,240)
  assert.equal(s.read().canStop,true)
  await check(7300,240)
  const stop=assert.rejects(hap.write(false,{isAuthenticated:()=>true}),code=>code===H.SERVICE_COMMUNICATION_FAILURE)
  t.after(async()=>{s.detach();await stop})
  await turn()
  assert.equal(s.read().pending,'stop')
  f.tick();g.sample(7350,242)
  await check(7350,242)
  s.receive([4,f.sent.at(-1)[1],'InternalError','',{}])
  await stop
  await turn()
  assert.equal(hap.on.statusCode,H.SUCCESS)
  assert.equal(hap.on.value,true)
  await check(null)
  f.tick();g.sample(7300,244)
  f.tick(15000);g.sample(7400,275)
  assert.equal(s.read().canStop,false)
  await check(7400)
  f.tick(30000)
  await outlet.update(old,sample)
  if(matter)assert.equal((await cluster('electricalPowerMeasurement')).activePower,null)
  await check(null)
  assert.deepEqual(f.sent.map(x=>x[2]),['RemoteStopTransaction'])
  if(matter){
    assert.deepEqual(switches,[true])
    assert.deepEqual(powers,[7200000,7250000,7300000,7350000,null,7400000,null])
  }
  await outlet.close()
})
