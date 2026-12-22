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
test('Commission a software controller, report four measurements and observe the Stop before Finishing',
  {timeout:45000},async t=>{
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
    demo.scene('unplugged')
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
    const wait=async fn=>{
      for(let i=0;i<60 && !fn();i++) await new Promise(resolve=>setTimeout(resolve,100))
      assert.equal(fn(),true)
    }

    // The controller can request On even with no cable. Stay reachable
    // and Off throughout, including between subscription reports.
    const s=demo.station
    await wait(()=>remote.state.bridgedDeviceBasicInformation?.reachable===true &&
      remote.state.onOff?.onOff===false)
    const version=()=>remote.behaviors.versionOf('onOff')
    const unexpected=[]
    const record=value=>{if (value!==false) unexpected.push(value)}
    const changed=device.endpoint.events.onOff.onOff$Changed
    changed.on(record)
    try {
      for(let i=0;i<2;i++){
        assert.equal(s.read().status,'Available')
        assert.equal(s.read().canStart,false)
        const before=version()
        assert.ok(Number.isInteger(before))
        await remote.commandsOf('onOff').on()
        // A successful command alone could leave an optimistic tile On.
        // Verify a new report actually reached the commissioned subscriber.
        await wait(()=>Number.isInteger(version()) && version()!==before)
        await last
        assert.equal(remote.state.bridgedDeviceBasicInformation.reachable,true)
        assert.equal(remote.state.onOff.onOff,false)
        assert.equal(s.read().pending,null)
        assert.equal(s.late,null)
        assert.deepEqual(demo.commands,[])
      }
      // Only a new explicit On after insertion may start this simulator.
      demo.scene('ready')
      await last
      assert.equal(s.read().canStart,true)
      assert.equal(s.read().pending,null)
      assert.deepEqual(demo.commands,[])
      assert.deepEqual(unexpected,[])
    } finally {
      changed.off(record)
    }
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
    // Feed the connection a post-Stop mismatch. Only the local station
    // clock advances. The controller still sees real Matter subscriptions.
    s.tags.clear()
    s.plugAndCharge=true
    let elapsed=0
    const epoch=Date.now(),mono=s.clock()
    s.now=()=>epoch+elapsed
    s.clock=()=>mono+elapsed
    const report=async(status,value='0',extra=[],delay=1000)=>{
      elapsed+=delay
      const base={connectorId:1,timestamp:s.iso()}
      const frame=status?['StatusNotification',{...base,status,errorCode:'NoError'}]:
        ['MeterValues',{connectorId:1,transactionId:90210,meterValue:[{timestamp:s.iso(),
          sampledValue:[{measurand:'Power.Active.Import',unit:'W',value},...extra]}]}]
      assert.equal(s.receive([2,'report-'+elapsed,...frame])[0],3)
      await last
    }
    await report('SuspendedEVSE')
    await report()
    await wait(()=>remote.state.bridgedDeviceBasicInformation.reachable===false)
    await report('SuspendedEVSE')
    await report()
    await wait(()=>remote.state.bridgedDeviceBasicInformation.reachable===true &&
      remote.state.onOff.onOff===false && remote.state.electricalPowerMeasurement.activePower===null)
    for(const verb of ['on','off'])await assert.rejects(async()=>remote.commandsOf('onOff')[verb]())
    assert.equal(s.read().canStart,false)
    assert.equal(s.read().canStop,false)
    assert.deepEqual(demo.commands,['RemoteStartTransaction','RemoteStopTransaction'])
    await report(null,'200')
    await wait(()=>remote.state.bridgedDeviceBasicInformation.reachable===false)
    // Replay the order seen on a paused charger. The amperage is synthetic.
    // The controller must not see watts or regain control from this stream.
    const flat=(wh='12345',delay=16000)=>report(null,'0',[
      {measurand:'Current.Import',phase:'L1',unit:'A',value:'0.12'},
      {measurand:'Energy.Active.Import.Register',unit:'Wh',value:wh}
    ],delay)
    await flat()
    await flat()
    await flat()
    assert.equal(s.read().displayStopped,false)
    assert.equal(remote.state.bridgedDeviceBasicInformation.reachable,false)
    await report('SuspendedEVSE')
    await flat()
    await wait(()=>remote.state.bridgedDeviceBasicInformation.reachable===true &&
      remote.state.onOff.onOff===false && remote.state.electricalPowerMeasurement.activePower===null &&
      remote.state.electricalEnergyMeasurement.cumulativeEnergyImported===null)
    for(const verb of ['on','off'])await assert.rejects(async()=>remote.commandsOf('onOff')[verb]())
    await flat()
    assert.equal(s.read().displayStopped,true)
    assert.equal(remote.state.onOff.onOff,false)
    assert.deepEqual(demo.commands,['RemoteStartTransaction','RemoteStopTransaction'])
    await flat('12346')
    await wait(()=>remote.state.bridgedDeviceBasicInformation.reachable===false)
    await report('Charging')
    await wait(()=>remote.state.bridgedDeviceBasicInformation.reachable===true && remote.state.onOff.onOff===true)
    await report('Available')
    await wait(()=>remote.state.onOff.onOff===false)
    demo.scene('lost')
    await last
    await wait(()=>remote.state.bridgedDeviceBasicInformation.reachable===false)
    await assert.rejects(async()=>remote.commandsOf('onOff').on())
    assert.deepEqual(demo.commands,['RemoteStartTransaction','RemoteStopTransaction'])
    // Exercise the actual commissioned handler. Read-only checks must
    // allow a concurrent controller Off to revoke On before it can act.
    const f=require('./paused-lab.cjs').fixture(s)
    await last
    await wait(()=>remote.state.bridgedDeviceBasicInformation.reachable===true &&
      remote.state.onOff.onOff===false)
    assert.equal(s.read().resume,'matched')
    const first=assert.rejects(async()=>remote.commandsOf('onOff').on())
    await wait(()=>s.read().pending==='start')
    const stale=f.sent.at(-1)
    await assert.rejects(async()=>remote.commandsOf('onOff').off())
    await first
    f.cfg('2',stale)
    assert.equal(s.read().pending,null)
    assert.deepEqual(f.actions(),[])
    await wait(()=>remote.state.onOff.onOff===false)
    const resume=remote.commandsOf('onOff').on()
    resume.catch(()=>{})
    await wait(()=>s.read().pending==='start')
    f.cfg()
    assert.equal(f.actions()[0][2],'RemoteStopTransaction')
    assert.equal(f.actions()[0][3].transactionId,302)
    f.ack();f.tick();f.stop()
    assert.equal(f.actions().length,1)
    f.tick();f.status('Finishing')
    assert.equal(f.actions()[1][2],'RemoteStartTransaction')
    f.ack();f.tick()
    assert.equal(f.start(f.actions()[1][3].idTag).idTagInfo.status,'Accepted')
    f.status('Charging')
    await resume
    await last
    await wait(()=>remote.state.onOff.onOff===true && remote.state.bridgedDeviceBasicInformation.reachable===true)
    await outlet.update(s.read(),{at:Date.now(),powerW:6100})
    await wait(()=>Number(remote.state.electricalPowerMeasurement.activePower)===6100000)
    const off=remote.commandsOf('onOff').off()
    off.catch(()=>{})
    await wait(()=>s.read().pending==='stop')
    assert.equal(f.actions()[2][3].transactionId,303)
    f.ack();f.tick();f.stop(303)
    // Hold the connector report until the commissioned subscriber sees
    // the confirmed end. Command completion must still wait for Finishing.
    try {
      assert.equal(s.read().stopDisplay,true)
      await last
      await wait(()=>remote.state.onOff.onOff===false &&
        remote.state.bridgedDeviceBasicInformation.reachable===true &&
        remote.state.electricalPowerMeasurement.activePower===null)
      assert.equal(s.read().pending,'stop')
      assert.equal(s.read().canStart,false)
      assert.equal(s.read().canStop,false)
      assert.equal(f.actions().length,3)
    } finally {
      f.tick();f.status('Finishing')
    }
    await off
    await last
    await wait(()=>remote.state.onOff.onOff===false)
    assert.equal(f.actions().length,3)

    // After that completed Stop the same paired controller can face a
    // different stream without any saved refusal. Keep the cable in.
    assert.equal(s.history.refused,null)
    assert.equal(s.history.ended[0],303)
    f.tick();f.status();f.tick();f.sample(777)
    f.tick(16000);f.sample(777);f.tick();f.status();f.tick(15000);f.sample(777)
    await last
    await wait(()=>remote.state.bridgedDeviceBasicInformation.reachable===true &&
      remote.state.onOff.onOff===false)
    assert.equal(s.read().resume,'new')
    assert.equal(s.read().canStop,false)
    assert.equal(f.actions().length,3)
    const fresh=remote.commandsOf('onOff').on()
    fresh.catch(()=>{})
    await wait(()=>s.read().pending==='start')
    f.cfg()
    assert.equal(f.actions()[3][2],'RemoteStartTransaction')
    f.ack();f.tick()
    const issued=f.start(f.actions()[3][3].idTag)
    assert.equal(issued.idTagInfo.status,'Accepted')
    assert.ok(![301,302,303,777].includes(issued.transactionId))
    f.status('SuspendedEV')
    await fresh
    await last
    await outlet.update(s.read(),{at:Date.now(),powerW:0})
    await wait(()=>remote.state.onOff.onOff===true &&
      remote.state.electricalPowerMeasurement.activePower!=null &&
      Number(remote.state.electricalPowerMeasurement.activePower)===0)
    const end=remote.commandsOf('onOff').off()
    end.catch(()=>{})
    await wait(()=>s.read().pending==='stop')
    assert.deepEqual(f.actions()[4].slice(2),['RemoteStopTransaction',{transactionId:issued.transactionId}])
    f.ack();f.tick();f.stop(issued.transactionId);f.tick();f.status('Finishing')
    await end
    await last
    await wait(()=>remote.state.onOff.onOff===false && remote.state.bridgedDeviceBasicInformation.reachable===true)
    assert.equal(f.actions().length,5)
    assert.equal(warnings.some(line=>/state update failed|registration failed/.test(line)),false)
  } finally {
    await outlet.close()
    await controller.close()
    await server.serverNode.close()
    await env.close()
    await ctrlEnv.close()
  }
})
