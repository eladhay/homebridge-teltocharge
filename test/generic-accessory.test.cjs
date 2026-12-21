'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {setImmediate:turn}=require('node:timers/promises')
const {runtime}=require('./host.cjs')
const {fixture}=require('./matter-host.cjs')
const root=process.env.TELTO_PACKAGE||join(__dirname,'..')
const {Station}=require(join(root,'lib/station'))
const {createMonitor}=require(join(root,'lib/monitor'))
const {validProfile}=require(join(root,'lib/profile'))
const generic={chargerProfile:'ocpp16j',setupVersion:1,vendor:'Example AC',model:'Wall One'}
const id='homebridge-teltocharge'

test('Only an explicit profile can change the registration rule. No generic cable grants',()=>{
  assert.equal(validProfile({}),true)
  assert.equal(validProfile(generic),true)
  for(const patch of [{chargerProfile:'auto'},{vendor:''},{model:'Other\n'}, {setupVersion:2},
    {allowedTags:['CARD']},{nativeNoAuth:true},{allowWaitingStart:true},{allowDefaultId:true}])
    assert.equal(validProfile({...generic,...patch}),false)
})

// Substitute the TLS boundary only. generic-wire tests the actual encrypted
// exchange. Here both outlets, their plugin registration and Station are real.
test('Generic HAP and optional Matter expose the pinned product without changing any accessory key',async t=>{
  const server=require(join(root,'lib/server'))
  const calls=[]
  const binding={...generic,identity:'DEMO',serial:'SERIAL',outletKey:'KEEP-THIS-OUTLET',
    manual:true,bindingCurrent:()=>true}
  let time=Date.now()-500,seq=0
  const stamp=()=>new Date(++time).toISOString()
  t.mock.method(server,'readBinding',()=>binding)
  t.mock.method(server,'openServer',(options,change,log,report)=>{
    const station=new Station({...options,change,now:()=>time,makeTag:()=>'HOME',makeTransaction:()=>47})
    const meters=createMonitor(options,station,()=>assert.fail('Unexpected configuration call'))
    station.attach(data=>calls.push(data))
    return {station,ready:Promise.resolve(),close:()=>station.detach(),receive(frame){
      const reply=station.receive(frame)
      if(frame[2]==='BootNotification')meters.boot()
      meters.receive(frame,reply)
      report(station.read(),meters.read().meter)
      return reply?.[2]
    }}
  })
  const host=await runtime(root)
  const {api}=host
  const matter=api.versionGreaterOrEqual('2.5.1')?await fixture(t,host):null
  if(!matter)t.after(host.close)
  const registrations=[]
  api.on('registerMatterPlatformAccessories',(name,alias,items)=>registrations.push({name,alias,items}))
  api.user={storagePath:()=>__dirname}
  const plugin=host.launch({name:'My garage',mode:'manual',matterOutlet:!!matter,
    vendor:'Wrong Vendor',model:'Wrong Model',chargerProfile:'ignored'})
  const [accessory]=host.accessories
  const key=api.hap.uuid.generate(id+'/charger/'+binding.outletKey)
  assert.equal(accessory.UUID,key)
  const info=accessory.getService(api.hap.Service.AccessoryInformation)
  for(const [key,value] of [['Manufacturer',generic.vendor],['Model',generic.model]])
    assert.equal(info.getCharacteristic(api.hap.Characteristic[key]).value,value)
  const tile=host.home(accessory)
  const receive=frame=>plugin.connection.receive(frame)
  const call=(action,payload)=>receive([2,'station-'+(++seq),action,payload])
  const status=status=>call('StatusNotification',{status,errorCode:'NoError',connectorId:1,timestamp:stamp()})
  if(matter){
    assert.equal(await plugin.matter.ready,true)
    const [{name,alias,items:[item]}]=registrations
    assert.equal(name,id)
    assert.equal(alias,'TeltoCharge')
    assert.equal(item.UUID,api.matter.uuid.generate(id+'/matter/'+key))
    assert.equal(item.manufacturer,generic.vendor)
    assert.equal(item.model,generic.model)
  }
  const boot=call('BootNotification',{chargePointVendor:generic.vendor,chargePointModel:generic.model,
    chargeBoxSerialNumber:binding.serial})
  assert.equal(boot.status,'Accepted')
  status('Preparing')
  assert.deepEqual(await tile.read(),[false,false])
  await assert.rejects(tile.write(true))
  assert.deepEqual(calls,[])
  const paired={isAuthenticated:()=>true}
  const starting=tile.write(true,paired)
  await turn()
  const [,start,action,{idTag}]=calls[0]
  assert.equal(action,'RemoteStartTransaction')
  receive([3,start,{status:'Accepted'}])
  const tx=call('StartTransaction',{idTag,connectorId:1,meterStart:0,timestamp:stamp()}).transactionId
  status('Charging')
  await starting
  assert.deepEqual(await tile.read(),[true,true])
  call('MeterValues',{transactionId:tx,connectorId:1,meterValue:[{timestamp:stamp(),
    sampledValue:[{measurand:'Power.Active.Import',unit:'W',value:'6700'}]}]})
  if(matter){
    const [endpoint]=matter.server.accessories.values()
    for(let attempt=0;attempt<50;attempt++){
      const power=await api.matter.getAccessoryState(endpoint.UUID,'electricalPowerMeasurement')
      if(power?.activePower===6700000)break
      await turn()
    }
    assert.equal((await api.matter.getAccessoryState(endpoint.UUID,'electricalPowerMeasurement')).activePower,6700000)
    assert.equal((await api.matter.getAccessoryState(endpoint.UUID,'onOff')).onOff,true)
  }
  const stopping=matter?matter.invoke([...matter.server.accessories.values()][0].endpoint,'off'):tile.write(false,paired)
  for(let i=0;i<50 && calls.length<2;i++)await turn()
  assert.deepEqual(calls[1]?.slice(2),['RemoteStopTransaction',{transactionId:tx}])
  receive([3,calls[1][1],{status:'Accepted'}])
  call('StopTransaction',{transactionId:tx,meterStop:1,timestamp:stamp(),reason:'Remote'})
  status('Finishing')
  await stopping
  assert.deepEqual(await tile.read(),[false,false])
  assert.equal(calls.length,2)
  if(matter)await plugin.matter.close()
})
