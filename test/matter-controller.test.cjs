'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {pathToFileURL}=require('node:url')
const {runtime}=require('./host.cjs')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {createMatter}=require(join(root,'lib/matter'))
const {simulate}=require(join(root,'lib/simulator'))

// The controller and bridge share only a simulated network. Use the host's
// Matter stack, ephemeral setup credentials and memory-only storage.
test('Commission a software controller, report four measurements and control one simulated session',
  {timeout:30000},async t=>{
  let attempts=0
  const deny=()=>{attempts++;throw Error('Host networking prohibited in commissioning fixture')}
  const saved=[]
  function block(module,name){
    saved.push([module,name,module[name]])
    module[name]=deny
  }
  block(require('node:dgram'),'createSocket')
  block(require('node:net').Socket.prototype,'connect')
  block(require('node:net').Server.prototype,'listen')
  block(require('node:os'),'networkInterfaces')
  require('node:module').syncBuiltinESMExports()
  t.after(()=>{
    for(const [module,name,method] of saved)module[name]=method
    require('node:module').syncBuiltinESMExports()
    assert.equal(attempts,0)
  })
  const host=process.env.HOMEBRIDGE_ROOT || '/usr/local/lib/node_modules/homebridge'
  const bridge=await runtime()
  t.after(()=>bridge.close())
  const {api}=bridge
  if (!api.versionGreaterOrEqual('2.5.1')) {
    t.skip('Homebridge 1 has no native Matter API')
    return
  }
  await api.loadMatterAPI()
  const load=path=>import(pathToFileURL(path))
  const {MatterServer}=await load(join(host,'dist/matter/server.js'))
  const resolve=key=>require.resolve(key,{paths:[host]}).replace('/cjs/','/esm/')
  const entry=resolve('@matter/main')
  const {Environment,Entropy,Crypto,Network,NetworkSimulator,MockStorageService,ServerNode,
    Logger,LogLevel,Seconds,FabricId}=await load(entry)
  const level=Logger.level
  Logger.level=LogLevel.ERROR
  t.after(()=>{Logger.level=level})
  const {AggregatorEndpoint}=await load(join(entry,'../forwards/endpoints/aggregator.js'))
  const env=new Environment('offline')
  const network=new NetworkSimulator()
  env.set(Network,network.addHost(128))
  env.set(Crypto,Environment.default.get(Crypto))
  env.set(Entropy,Environment.default.get(Entropy))
  new MockStorageService(env)
  const server=new MatterServer({uniqueId:'testcharger',hideQRCode:true})
  server.serverNode=await ServerNode.create({id:'test',environment:env})
  server.aggregator=await server.serverNode.add(AggregatorEndpoint,{id:'bridge'})
  api._setMatterServer(server)
  api._setMatterManager({
    hasActiveMatter:()=>true,getBridgeStartFailure:()=>undefined,
    hasBridgeServerStopped:()=>false,isBridgeServerStarting:()=>false,getExternalServer:()=>undefined
  })
  api.on('registerMatterPlatformAccessories',(plugin,platform,items,track)=>
    track(server.registerPlatformAccessories(plugin,platform,items)))
  api.on('updateMatterAccessoryState',(id,cluster,fields,part,track)=>
    track(server.updateAccessoryState(id,cluster,fields,part)))
  const {ControllerBehavior}=await load(join(resolve('@matter/node'),'../behavior/system/controller/ControllerBehavior.js'))
  const ctrlEnv=new Environment('ctrl')
  ctrlEnv.set(Network,network.addHost(129))
  ctrlEnv.set(Crypto,Environment.default.get(Crypto))
  ctrlEnv.set(Entropy,Environment.default.get(Entropy))
  new MockStorageService(ctrlEnv)
  const controller=await ServerNode.create(ServerNode.RootEndpoint.with(ControllerBehavior),{id:'controller',environment:ctrlEnv,commissioning:{enabled:false},controller:{adminFabricId:FabricId(1)}})
  for(const obj of [controller,server.serverNode])assert.ok(obj.env.get(Network).constructor.name.includes('Mock'))
  let last,outlet
  const demo=simulate(state=>{last=outlet?.update(state,null)})
  const config={mode:'manual',matterOutlet:true}
  const warnings=[]
  const log={warn:message=>warnings.push(message)}
  outlet=createMatter({api,config,log,station:demo.station,name:'EV Charger Demo',uid:'test'})
  try {
    assert.equal(await outlet.ready,true)
    demo.scene('ready')
    await last
    await server.serverNode.start()
    await controller.start()
    const {passcode,discriminator}=server.serverNode.state.commissioning
    const peer=await controller.peers.commission({passcode,discriminator,timeout:Seconds(10)})
    assert.equal(server.serverNode.lifecycle.isCommissioned,true)
    assert.deepEqual(demo.commands,[])
    const [device]=server.accessories.values()
    const remote=peer.endpoints.for(device.endpoint.number)
    assert.ok(remote)
    await remote.commandsOf('onOff').on()
    await last
    assert.deepEqual(demo.commands,['RemoteStartTransaction'])
    const {SessionManager}=await load(join(resolve('@matter/protocol'),'../session/SessionManager.js'))
    for(const obj of [controller,server.serverNode]){
      const sessions=[...obj.env.get(SessionManager).sessions]
      assert.ok(sessions.some(session=>session.isSecure && !session.isPase && !session.isEstablishing && !session.isClosing && !session.isClosed && session.fabric.fabricIndex>0))
    }
    await assert.rejects(async()=>remote.commandsOf('onOff').toggle())
    assert.deepEqual(demo.commands,['RemoteStartTransaction'])
    await outlet.update(demo.station.read(),{at:Date.now(),powerW:3600.04,voltageV:229.8,currentA:15.67,energyWh:1234567.5})
    for(let i=0;i<60;i++){
      if(Number(remote.state.electricalPowerMeasurement?.activePower)===3600040)break
      await new Promise(r=>setTimeout(r,100))
    }
    assert.equal(Number(remote.state.electricalPowerMeasurement.activePower),3600040)
    assert.equal(Number(remote.state.electricalPowerMeasurement.voltage),229800)
    assert.equal(Number(remote.state.electricalPowerMeasurement.activeCurrent),15670)
    assert.equal(Number(remote.state.electricalEnergyMeasurement.cumulativeEnergyImported.energy),1234567500)
    assert.equal(remote.state.onOff.onOff,true)
    const wait=async fn=>{
      for(let i=0;i<60 && !fn();i++) await new Promise(resolve=>setTimeout(resolve,100))
      assert.equal(fn(),true)
    }
    // A paused EVC121 can report total power and energy, with current
    // and voltage only by phase. Clear previous single-value readings.
    demo.scene('waiting')
    await last
    await outlet.update(demo.station.read(),{at:Date.now(),powerW:0,energyWh:1234600,offeredA:20,temperatureC:24.5,
      phases:{L1:{currentA:0,voltageV:0},L2:{currentA:0,voltageV:0},L3:{currentA:0,voltageV:0},N:{voltageV:0}}})
    await wait(()=>Number(remote.state.electricalEnergyMeasurement.cumulativeEnergyImported?.energy)===1234600000 &&
      remote.state.electricalPowerMeasurement.activePower!=null &&
      Number(remote.state.electricalPowerMeasurement.activePower)===0 &&
      remote.state.electricalPowerMeasurement.voltage===null && remote.state.electricalPowerMeasurement.activeCurrent===null)
    assert.equal(remote.state.onOff.onOff,true)
    assert.deepEqual(demo.commands,['RemoteStartTransaction'])
    await outlet.update(demo.station.read(),{at:Date.now()-45000,powerW:40,energyWh:40000})
    await wait(()=>remote.state.electricalEnergyMeasurement.cumulativeEnergyImported===null && remote.state.electricalPowerMeasurement.activePower===null)
    assert.equal(remote.state.electricalPowerMeasurement.voltage,null)
    assert.equal(remote.state.electricalPowerMeasurement.activeCurrent,null)
    assert.equal(remote.state.bridgedDeviceBasicInformation.reachable,true)
    await outlet.update(demo.station.read(),{at:Date.now(),powerW:0})
    await wait(()=>Number(remote.state.electricalPowerMeasurement.activePower)===0 && remote.state.electricalPowerMeasurement.activePower!==null)
    await remote.commandsOf('onOff').off()
    await last
    assert.deepEqual(demo.commands,['RemoteStartTransaction','RemoteStopTransaction'])
    await wait(()=>remote.state.onOff.onOff===false)
    demo.scene('lost')
    await last
    await wait(()=>remote.state.bridgedDeviceBasicInformation.reachable===false)
    await assert.rejects(async()=>remote.commandsOf('onOff').on())
    assert.deepEqual(demo.commands,['RemoteStartTransaction','RemoteStopTransaction'])
    assert.equal(warnings.some(line=>/state update failed|registration failed/.test(line)),false)
  } finally {
    await outlet.close()
    await controller.close()
    await server.serverNode.close()
    await env.close()
    await ctrlEnv.close()
  }
})
