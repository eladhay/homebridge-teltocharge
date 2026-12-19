'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {createMatter,deactivateMatter}=require(join(root,'lib/matter'))
const {simulate}=require(join(root,'lib/simulator'))
const INFO='bridgedDeviceBasicInformation'
const POWER='electricalPowerMeasurement'
const ENERGY='electricalEnergyMeasurement'

// The real endpoint and cache run in matter-runtime.test.cjs. This double
// exercises errors, read-back failures and the different actor contexts
// without enrolling any controller or touching a live Homebridge.
function host() {
  const messages=[],writes=[],updates=[],registrations=[]
  const log={warn:text=>messages.push(text)}
  const config={mode:'manual',matterOutlet:true}
  const state={on:false,inUse:false,uncertain:false}
  const station={manual:true,read:()=>state,write:async value=>{
    writes.push(value)
    state.on=value
  }}
  class Behavior {initialize() {}}
  const outlet={
    behaviors:{onOff:Behavior,scenesManagement:Behavior},
    with:(control,scene,info)=>({control,scene,info})
  }
  const clusters={}
  const matter={
    deviceTypes:{OnOffOutlet:outlet,BridgedNode:{behaviors:{bridgedDeviceBasicInformation:Behavior}}},
    uuid:{generate:value=>'uuid-'+value},
    status:{Busy:class extends Error {},InvalidInState:class extends Error {},
      Failure:class extends Error {},PermissionDenied:class extends Error {},InvalidAction:class extends Error {}},
    async registerPlatformAccessories(id,alias,[accessory]){
      registrations.push({id,alias,accessory})
      const {control,info}=accessory.deviceType
      const basic=new info()
      basic.state={reachable:true}
      await basic.initialize()
      assert.equal(basic.state.reachable,false)
      await new control().initialize()
    },
    async updateAccessoryState(uuid,cluster,value) {
      updates.push({uuid,cluster,value})
      clusters[cluster]=value
    },
    async getAccessoryState(uuid,cluster) { return clusters[cluster] }
  }
  const api={isMatterEnabled:()=>true,isMatterExternalsOnly:()=>false,versionGreaterOrEqual:()=>true,matter}
  const create=(options={})=>createMatter({api,log,config,station,uid:'opaque',name:'EV Charger',...options})
  function invoke(method,context,input) {
    const {control}=registrations[0].accessory.deviceType
    const server=new control()
    server.context=context
    return Promise.resolve().then(()=>server[method](input))
  }
  return {create,invoke,station,state,config,writes,updates,registrations,api,matter,messages,clusters,log}
}

function actor() {
  const session={isSecure:true,isPase:false,isEstablishing:false,isClosing:false,isClosed:false,
    fabric:{fabricIndex:1,isDeleting:false},peerNodeId:12n}
  return {command:true,offline:false,session,exchange:{session},fabric:1,subject:{kind:'node',id:12n},
    node:{lifecycle:{isCommissioned:true},state:{commissioning:{fabrics:{1:{fabricIndex:1}}}}}}
}

test('Publishing requires explicit opt-in, compatible Homebridge and a bridged Matter server',async()=>{
  const h=host()
  for (const options of [
    {config:{mode:'manual'}},{config:{mode:'manual',matterOutlet:'true'}},
    {config:{mode:'off',matterOutlet:true}},{config:{mode:'inspect',matterOutlet:true}},
    {config:{mode:'demo',matterOutlet:true}},{api:{}},{api:{...h.api,isMatterEnabled:()=>false}},
    {api:{...h.api,isMatterExternalsOnly:()=>true}},{api:{...h.api,versionGreaterOrEqual:()=>false}},
    {api:{...h.api,matter:undefined}},{api:{...h.api,matter:{}}}
  ]) {
    const outlet=h.create(options)
    assert.equal(await outlet.ready,false)
    outlet.update(h.state,{at:Date.now(),powerW:123})
    outlet.close()
  }
  assert.deepEqual(h.registrations,[])
  assert.deepEqual(h.writes,[])
  assert.deepEqual(h.updates,[])
  await deactivateMatter(h.api,[{UUID:'old'}],h.log)
  assert.deepEqual(h.updates.map(r=>[r.uuid,r.cluster]),[['old',INFO],['old',POWER],['old',ENERGY]])
  assert.equal(h.clusters[INFO].reachable,false)
  assert.equal(h.clusters[POWER].activePower,null)
  assert.equal(h.clusters[ENERGY].cumulativeEnergyImported,null)
})

test('Only live commissioned unicast controller commands may reach station.write',async()=>{
  const h=host()
  const outlet=h.create()
  assert.equal(await outlet.ready,true)
  const denied=h.matter.status.PermissionDenied
  assert.equal(h.registrations.length,1)
  const [{id,alias,accessory}]=h.registrations
  assert.equal(id,'homebridge-teltocharge')
  assert.equal(alias,'TeltoCharge')
  assert.notEqual(accessory.UUID,'opaque')
  assert.deepEqual(accessory.context,{})
  assert.deepEqual(h.writes,[])
  for (const change of [
    c=>{c.command=false},c=>{c.offline=true},c=>{c.node.lifecycle.isCommissioned=false},
    c=>{c.node.state.commissioning.fabrics={}},c=>{c.session.isSecure=false},
    c=>{c.session.isPase=true},c=>{c.session.isClosing=true},c=>{c.session.isClosed=true},
    c=>{c.session.isEstablishing=true},c=>{c.fabric=0},c=>{c.fabric=2},
    c=>{c.session.fabric.isDeleting=true},c=>{c.subject.kind='group'},c=>{c.subject.id=99n},
    c=>{c.exchange.session={}},c=>{delete c.session}
  ]) {
    const context=actor()
    change(context)
    await assert.rejects(h.invoke('on',context),denied)
    await assert.rejects(h.invoke('off',context),denied)
  }
  // Local commands cannot opt into authentication via request fields.
  await assert.rejects(h.invoke('on',undefined,actor()),denied)
  await assert.rejects(h.invoke('toggle',actor()),h.matter.status.InvalidAction)
  h.station.manual=false
  await assert.rejects(h.invoke('on',actor()),denied)
  h.station.manual=true
  h.config.mode='inspect'
  await assert.rejects(h.invoke('off',actor()),denied)
  h.config.mode='manual'
  assert.deepEqual(h.writes,[])
  await h.invoke('on',actor())
  await h.invoke('off',actor())
  await outlet.close()
  await assert.rejects(h.invoke('on',actor()),denied)
  assert.deepEqual(h.writes,[true,false])
})

test('Matter uses the existing simulated Station and publishes only confirmed results',async()=>{
  const h=host()
  let outlet,last
  const demo=simulate(state=>{last=outlet?.update(state,null)})
  outlet=h.create({station:demo.station})
  assert.equal(await outlet.ready,true)
  assert.deepEqual(demo.commands,[])
  await h.invoke('on',actor())
  await last
  assert.equal(h.clusters.onOff.onOff,true)
  await h.invoke('on',actor())
  await h.invoke('off',actor())
  await last
  assert.equal(h.clusters.onOff.onOff,false)
  demo.scene('lost')
  await last
  assert.equal(h.clusters[INFO].reachable,false)
  await assert.rejects(h.invoke('on',actor()),h.matter.status.InvalidInState)
  assert.deepEqual(demo.commands,['RemoteStartTransaction','RemoteStopTransaction'])
  await outlet.close()
})

test('Unavailable, partial and expired measurements are null and measured zero survives',async t=>{
  const h=host()
  const outlet=h.create()
  const now=Date.now()
  let callback,delay
  t.mock.method(Date,'now',()=>now)
  t.mock.method(global,'setTimeout',(fn,ms)=>{
    callback=fn
    delay=ms
    return {unref(){}}
  })
  const sample={at:now-10000,powerW:0,energyWh:0,voltageV:null,currentA:null,
    phases:{L1:{currentA:12,voltageV:231}},offeredA:32}
  outlet.update(h.state,sample)
  assert.equal(await outlet.ready,true)
  assert.equal(delay,35000)
  assert.deepEqual(h.clusters[POWER],{activePower:0,activeCurrent:null,voltage:null})
  assert.deepEqual(h.clusters[ENERGY],{cumulativeEnergyImported:{energy:0}})
  const oldExpiry=callback
  await outlet.update(h.state,{at:now,powerW:7123.456,currentA:10.23,voltageV:230.2,energyWh:12.123})
  await oldExpiry()
  assert.deepEqual(h.clusters[POWER],{activePower:7123456,activeCurrent:10230,voltage:230200})
  assert.deepEqual(h.clusters[ENERGY],{cumulativeEnergyImported:{energy:12123}})
  await callback()
  assert.equal(h.clusters[INFO].reachable,true)
  for (const invalid of [null,{...sample,at:now-45000},{...sample,at:now+1},{...sample,at:null},
    {at:now,powerW:-1,energyWh:Number.MAX_SAFE_INTEGER,currentA:NaN,voltageV:'230'}]) {
    await outlet.update(h.state,invalid)
    assert.deepEqual(h.clusters[POWER],{activePower:null,activeCurrent:null,voltage:null})
    assert.deepEqual(h.clusters[ENERGY],{cumulativeEnergyImported:null})
  }
  await outlet.update({...h.state,uncertain:true},sample)
  assert.equal(h.clusters[INFO].reachable,false)
  assert.equal(h.clusters[POWER].activePower,null)
  await outlet.close()
})

test('Registration and update errors stay isolated and cannot leak host details',async()=>{
  for (const register of [async()=>{},async()=>{throw Error('private host detail')}]) {
    const h=host()
    h.matter.registerPlatformAccessories=register
    const outlet=h.create()
    assert.equal(await outlet.ready,false)
    assert.match(h.messages.join(' '),/registration failed/)
    assert.doesNotMatch(h.messages.join(' '),/private/)
    outlet.close()
  }
  const h=host()
  const outlet=h.create()
  await outlet.ready
  const read=h.matter.getAccessoryState
  h.matter.getAccessoryState=async()=>undefined
  await outlet.update(h.state,{at:Date.now(),powerW:10})
  assert.equal(h.clusters[INFO].reachable,false)
  await assert.rejects(h.invoke('on',actor()),h.matter.status.InvalidInState)
  assert.deepEqual(h.writes,[])
  h.matter.getAccessoryState=read
  await outlet.update(h.state,{at:Date.now(),powerW:12})
  assert.equal(h.clusters[INFO].reachable,true)
  assert.equal(h.clusters[POWER].activePower,12000)
  for (const [error,status] of [['busy','Busy'],['unsupported','InvalidInState'],['rejected','InvalidInState'],
    ['unknown','Failure'],['private host detail','Failure']]) {
    h.station.write=async()=>{ throw Error(error) }
    await assert.rejects(h.invoke('on',actor()),h.matter.status[status])
  }
  h.station.write=async()=>{}
  await assert.rejects(h.invoke('on',actor()),h.matter.status.Failure)
  assert.doesNotMatch(h.messages.join(' '),/private/)
  await outlet.close()
  assert.equal(h.clusters[INFO].reachable,false)
  assert.equal(h.clusters[POWER].activePower,null)
})

test('Platform shares one simulated station with HAP and leaves legacy hosts working',async t=>{
  const {runtime}=require('./host.cjs')
  const path=require.resolve(join(root,'lib/server'))
  const previous=require.cache[path]
  let opens=0,bridge,demo,report
  try {
    // The platform captures this transport at load time. No sockets or
    // access to the machine's Homebridge storage are required here.
    require.cache[path]={loaded:true,exports:{
      readBinding:()=>({serial:'TEST',bindingCurrent:()=>true}),
      openServer(binding,change,log,onReport) {
        opens++
        report=onReport
        demo=simulate(state=>{change(state); onReport(state,null)})
        return {...demo,ready:Promise.resolve()}
      }
    }}
    bridge=await runtime(root)
  } finally {
    if (previous) require.cache[path]=previous
    else delete require.cache[path]
  }
  t.after(bridge.close)
  const h=host()
  const {api}=bridge
  api.user={storagePath:()=>__dirname}
  const supported=api.versionGreaterOrEqual('2.5.1')
  if (supported) {
    Object.defineProperty(api,'matter',{value:h.matter})
    api.isMatterEnabled=()=>true
  }
  const platform=bridge.launch(h.config)
  assert.equal(await platform.matter.ready,supported)
  assert.equal(opens,1)
  assert.equal(bridge.accessories.length,1)
  assert.deepEqual(demo.commands,[])
  const hap=bridge.home(bridge.accessories[0])
  assert.deepEqual(await hap.read(),[false,false])
  await assert.rejects(hap.write(true),code=>code===api.hap.HAPStatus.INSUFFICIENT_AUTHORIZATION)
  await hap.write(true,{isAuthenticated:()=>true})
  assert.deepEqual(await hap.read(),[true,true])
  if (supported) {
    const settle=()=>new Promise(resolve=>setImmediate(resolve))
    report(demo.station.read(),{at:Date.now(),powerW:7400})
    await settle()
    assert.equal(h.registrations.length,1)
    assert.equal(h.clusters.onOff.onOff,true)
    assert.equal(h.clusters[POWER].activePower,7400000)
    await h.invoke('off',actor())
    await settle()
    assert.equal(h.clusters.onOff.onOff,false)
    assert.equal(h.clusters[POWER].activePower,null)
  } else {
    assert.equal(h.registrations.length,0)
    await hap.write(false,{isAuthenticated:()=>true})
  }
  assert.deepEqual(await hap.read(),[false,false])
  assert.deepEqual(demo.commands,['RemoteStartTransaction','RemoteStopTransaction'])
})
