'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {pathToFileURL}=require('node:url')
const {fixture}=require('./matter-host.cjs')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {createMatter}=require(join(root,'lib/matter'))
const {simulate}=require(join(root,'lib/simulator'))

test('Homebridge Matter endpoint reports measured SI units and refuses local commands offline',async t=>{
  const built=await fixture(t)
  if (!built) return
  const {server,bridge:{api}}=built
  let last,outlet
  const demo=simulate(state=>{ last=outlet?.update(state,null) })
  const {station}=demo
  const config={mode:'manual',matterOutlet:true}
  const messages=[]
  const log={warn:value=>messages.push(value)}
  outlet=createMatter({api,config,log,station,name:'EV Charger Demo',uid:'test'})
  const meter={at:Date.now(),energyWh:1234567.5,voltageV:229.8,currentA:15.67,powerW:3600.04}
  outlet.update(station.read(),meter)
  assert.equal(await outlet.ready,true,messages.join('\n'))
  assert.equal(server.accessories.size,1)
  const [device]=server.accessories.values()
  const {endpoint,UUID}=device
  const read=cluster=>api.matter.getAccessoryState(UUID,cluster)
  const power=()=>read('electricalPowerMeasurement')
  const energy=()=>read('electricalEnergyMeasurement')
  const reachable=async()=>(await read('bridgedDeviceBasicInformation')).reachable
  assert.equal(device.deviceType.deviceType,0x10a)
  const types=endpoint.state.descriptor.deviceTypeList.map(t=>t.deviceType)
  for (const code of [0x10a,0x13,0x510]) assert.ok(types.includes(code))
  assert.equal(await reachable(),true)
  assert.equal((await read('onOff')).onOff,false)
  assert.equal((await power()).activePower,3600040)
  assert.equal((await power()).voltage,229800)
  assert.equal((await power()).activeCurrent,15670)
  assert.equal((await energy()).cumulativeEnergyImported.energy,1234567500)
  for (const name of ['on','off','toggle','onWithTimedOff','offWithEffect','onWithRecallGlobalScene'])
    await assert.rejects(async()=>endpoint.commandsOf('onOff')[name]({}),/commissioned controller|explicit On or Off/)
  await assert.rejects(async()=>endpoint.commandsOf('scenesManagement').recallScene({groupId:0,sceneId:0}),/explicit On or Off/)
  assert.deepEqual(demo.commands,[])
  demo.scene('charging')
  await outlet.update(station.read(),{...meter,powerW:0,energyWh:null})
  assert.equal((await read('onOff')).onOff,true)
  assert.equal((await power()).activePower,0)
  assert.equal((await energy()).cumulativeEnergyImported,null)
  await outlet.update(station.read(),{...meter,at:Date.now()-45001})
  assert.equal(await reachable(),true)
  assert.equal((await power()).activePower,null)
  demo.scene('lost')
  await outlet.update(station.read(),meter)
  assert.equal(await reachable(),false)
  assert.equal((await energy()).cumulativeEnergyImported,null)
  assert.equal((await power()).activePower,null)
  assert.deepEqual(demo.commands,[])
  demo.scene('ready')
  await last
  await built.invoke(endpoint,'on')
  await last
  assert.equal((await read('onOff')).onOff,true)
  await built.invoke(endpoint,'off')
  await last
  assert.equal((await read('onOff')).onOff,false)
  await outlet.close()
  await assert.rejects(async()=>built.invoke(endpoint,'on'),/commissioned controller/)
  assert.deepEqual(demo.commands,['RemoteStartTransaction','RemoteStopTransaction'])
  assert.deepEqual(messages,[])
})

test('Homebridge cache restore replaces the base outlet with live guarded behavior and clears stale data',async t=>{
  const built=await fixture(t)
  if (!built) return
  const {server,bridge:{api}}=built
  const fs=require('node:fs')
  const {tmpdir}=require('node:os')
  const storage=fs.mkdtempSync(join(tmpdir(),'telto-matter-cache-'))
  const host=process.env.HOMEBRIDGE_ROOT || '/usr/local/lib/node_modules/homebridge'
  const {MatterAccessoryCache}=await import(pathToFileURL(join(host,'dist/matter/accessoryCache.js')))
  t.after(()=>{
    server.accessoryCache?.cancelPendingSave()
    fs.rmSync(storage,{recursive:true,force:true})
  })
  const demo=simulate()
  const {station}=demo
  const config={mode:'manual',matterOutlet:true}
  const messages=[]
  const log={warn:value=>messages.push(value)}
  const create=cached=>createMatter({api,config,log,station,name:'EV Charger Demo',uid:'test',cached})
  const first=create([])
  demo.scene('charging')
  first.update(station.read(),{at:Date.now(),powerW:7000,energyWh:120000})
  assert.equal(await first.ready,true,messages.join('\n'))
  const [device]=server.accessories.values()
  const {UUID}=device
  const read=cluster=>api.matter.getAccessoryState(UUID,cluster)
  const identity=(await read('bridgedDeviceBasicInformation')).uniqueId
  assert.ok(identity)
  // Save a charging snapshot as if the process had been interrupted.
  await new MatterAccessoryCache(storage,'bridge').save(server.accessories)
  await first.close()
  await built.restart()
  server.accessoryCache=new MatterAccessoryCache(storage,'bridge')
  await server.getLifecycleDeps().restoreAccessoriesFromCache()
  assert.equal((await read('electricalPowerMeasurement')).activePower,7000000)
  const restored=server.accessories.get(UUID)
  const restoredIdentity=(await read('bridgedDeviceBasicInformation')).uniqueId
  assert.equal(restored._restoredFromCache,true)
  demo.scene('lost')
  const next=create([{UUID}])
  assert.equal(await next.ready,true,messages.join('\n'))
  assert.equal(server.accessories.size,1)
  const live=server.accessories.get(UUID)
  assert.notEqual(live.endpoint,restored.endpoint)
  const info=await read('bridgedDeviceBasicInformation')
  assert.ok(restoredIdentity===info.uniqueId,'live re-registration changed the host-restored identity')
  assert.ok(identity===restoredIdentity,'in-process host reconstruction changed the immediately prior identity')
  assert.equal(info.reachable,false)
  assert.equal((await read('electricalPowerMeasurement')).activePower,null)
  assert.equal((await read('electricalEnergyMeasurement')).cumulativeEnergyImported,null)
  demo.scene('ready')
  await next.update(station.read(),null)
  assert.equal((await read('bridgedDeviceBasicInformation')).reachable,true)
  assert.equal((await read('onOff')).onOff,false)
  await assert.rejects(live.endpoint.commandsOf('onOff').on(),/commissioned controller/)
  await next.close()
  assert.deepEqual(demo.commands,[])
  assert.deepEqual(messages,[])
})
