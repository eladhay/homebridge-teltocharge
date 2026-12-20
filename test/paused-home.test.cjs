'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {setImmediate:turn}=require('node:timers/promises')
const {runtime}=require('./host.cjs')
const {fixture:matterHost}=require('./matter-host.cjs')
const {fixture:pause}=require('./paused-lab.cjs')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {simulate}=require(join(root,'lib/simulator'))

// Load the real platform with a virtual OCPP transport. Both outlets read
// the same Station. No listeners, host storage or pairing are involved.
async function offlineBridge(){
  const path=require.resolve(join(root,'lib/server'))
  const previous=require.cache[path]
  try {
    require.cache[path]={loaded:true,exports:{
      readBinding:()=>({serial:'SAMPLE',bindingCurrent:()=>true}),
      openServer(binding,change,log,onReport){
        const sim=simulate(change)
        return {...sim,ready:Promise.resolve(),report:sample=>onReport(sim.station.read(),sample)}
      }
    }}
    return await runtime(root)
  } finally {
    if(previous)require.cache[path]=previous
    else delete require.cache[path]
  }
}

async function outlets(t){
  const bridge=await offlineBridge()
  const {api}=bridge
  api.user={storagePath:()=>__dirname}
  const matter=api.versionGreaterOrEqual('2.5.1')?await matterHost(t,bridge):null
  if(!matter)t.after(bridge.close)
  const {connection,matter:outlet}=bridge.launch({mode:'manual',matterOutlet:true})
  assert.equal(await outlet.ready,!!matter)
  const hap=bridge.home(bridge.accessories[0])
  const H=api.hap.HAPStatus
  const device=matter?.server.accessories.values().next().value
  const cluster=name=>api.matter.getAccessoryState(device.UUID,name)
  return {api,matter,device,cluster,connection,outlet,hap,H}
}

test('Both Home outlets carry only Off across one missed zero, then expire at the original deadline',async t=>{
  const {api,matter,device,cluster,connection,outlet,hap,H}=await outlets(t)
  // Exercise the platform's report callback and await actual endpoint updates.
  let delivery
  const update=outlet.update
  outlet.update=(...args)=>(delivery=update(...args))
  const sample={at:Date.now(),powerW:3600,currentA:16,voltageV:225,energyWh:1000}
  async function report(){
    connection.report(sample)
    await delivery
  }
  async function check(expectOff){
    await report()
    if(expectOff)assert.deepEqual(await hap.read(),[false,false])
    else await assert.rejects(hap.on.handleGetRequest(),code=>code===H.SERVICE_COMMUNICATION_FAILURE)
    if(!matter)return
    assert.equal((await cluster('bridgedDeviceBasicInformation')).reachable,expectOff)
    if(expectOff)assert.equal((await cluster('onOff')).onOff,false)
    const power=await cluster('electricalPowerMeasurement')
    for(const field of ['activePower','activeCurrent','voltage'])assert.equal(power[field],null)
    assert.equal((await cluster('electricalEnergyMeasurement')).cumulativeEnergyImported,null)
  }

  // A value still fresh by wall time must disappear upon session mismatch.
  connection.scene('charging')
  await report()
  assert.deepEqual(await hap.read(),[true,true])
  if(matter)assert.equal((await cluster('electricalPowerMeasurement')).activePower,3600000)
  const f=pause(connection.station,{legacy:true})
  f.tick(14000);f.sample()
  f.tick(15000);f.sample()
  assert.equal(f.s.read().canStart,true)
  await check(true)
  f.tick(30000)
  await check(true)
  f.sample()
  await check(true)

  // A displayed Off must not grant even the first remote verification read.
  for(const value of [true,false]){
    await assert.rejects(hap.write(value,{isAuthenticated:()=>true}),code=>code===H.NOT_ALLOWED_IN_CURRENT_STATE)
    if(matter)await assert.rejects(matter.invoke(device.endpoint,value?'on':'off'),api.matter.status.InvalidInState)
  }
  await turn()
  await check(true)
  f.tick(14999)
  await check(true)
  f.tick(1)
  await check(false)
  assert.deepEqual(f.sent,[])
  assert.deepEqual(connection.commands,[])
  await outlet.close()
})

test('Home keeps a matched Stop visible while the connector catches up, without retaining watts or granting Start',async t=>{
  const {api,matter,device,cluster,connection,outlet,hap}=await outlets(t)
  const sample={at:Date.now(),powerW:7200,currentA:30,voltageV:240,energyWh:222}
  const f=pause(connection.station,{legacy:true})
  const publish=meter=>outlet.update(f.s.read(),meter)
  f.tick();f.status('Available');f.tick();f.status('Preparing');f.tick()
  const tx=f.start()
  assert.equal(tx.idTagInfo.status,'Accepted')
  f.status('Charging')
  await publish(sample)
  assert.deepEqual(await hap.read(),[true,true])
  if(matter)assert.equal((await cluster('electricalPowerMeasurement')).activePower,7200000)

  let completed=false
  const stop=f.s.write(false).then(()=>{completed=true},error=>error)
  // If an assertion interrupts the sequence, retire the in-flight Stop
  // and handle its expected disconnect rejection before the fixture exits.
  t.after(async()=>{f.s.detach();await stop})
  f.ack()
  await publish(sample)
  assert.deepEqual(await hap.read(),[true,true])
  f.tick()
  f.call('StopTransaction',{transactionId:tx.transactionId,meterStop:222,reason:'Remote',timestamp:f.s.iso()})
  // Even if the old meter passes a wall-clock age test it is no longer
  // applicable, and the Stop promise still needs a connector status.
  await publish(sample)
  assert.equal(f.s.read().status,'Unknown')
  assert.equal(f.s.read().on,null)
  assert.equal(completed,false)
  assert.deepEqual(await hap.read(),[false,false])
  assert.equal(hap.on.value,false)
  assert.equal(hap.use.value,false)
  if(matter){
    assert.equal((await cluster('bridgedDeviceBasicInformation')).reachable,true)
    assert.equal((await cluster('onOff')).onOff,false)
    assert.equal((await cluster('electricalPowerMeasurement')).activePower,null)
    assert.equal((await cluster('electricalEnergyMeasurement')).cumulativeEnergyImported,null)
    await assert.rejects(matter.invoke(device.endpoint,'on'),api.matter.status.Busy)
  }
  await assert.rejects(hap.write(true,{isAuthenticated:()=>true}),code=>code===api.hap.HAPStatus.RESOURCE_BUSY)
  f.tick();f.status('Finishing')
  assert.equal(await stop,undefined)
  await publish(null)
  assert.equal(completed,true)
  assert.deepEqual(await hap.read(),[false,false])
  assert.deepEqual(f.actions().map(frame=>frame[2]),['RemoteStopTransaction'])
  assert.deepEqual(connection.commands,[])
  await outlet.close()
})

test('A heartbeat gap preserves fresh Off, a new connection requires identification and a new report',async t=>{
  const {api,matter,device,cluster,connection,outlet,hap,H}=await outlets(t)
  const f=pause(connection.station,{legacy:true})
  f.tick(14000);f.sample()
  f.tick(15000);f.sample()
  async function verify(available){
    await outlet.update(f.s.read(),null)
    if(available)assert.deepEqual(await hap.read(),[false,false])
    else await assert.rejects(hap.on.handleGetRequest(),code=>code===H.SERVICE_COMMUNICATION_FAILURE)
    if(!matter)return
    assert.equal((await cluster('bridgedDeviceBasicInformation')).reachable,available)
    if(available)assert.equal((await cluster('onOff')).onOff,false)
    assert.equal((await cluster('electricalPowerMeasurement')).activePower,null)
  }
  assert.equal(f.s.read().canStart,true)
  await verify(true)
  f.s.suspendWrites()
  await verify(true)
  assert.equal(f.s.read().canStart,false)
  if(matter)await assert.rejects(matter.invoke(device.endpoint,'on'),api.matter.status.InvalidInState)
  await turn()
  f.s.detach()
  await verify(false)
  f.s.attach(frame=>f.sent.push(frame))
  await verify(false)
  f.boot()
  await verify(false)
  f.tick();f.status('Preparing')
  await verify(true)
  assert.deepEqual(f.sent,[])
  assert.deepEqual(connection.commands,[])
  await outlet.close()
})
