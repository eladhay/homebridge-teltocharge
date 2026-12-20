'use strict'
const assert=require('node:assert/strict')
const {test}=require('node:test')
const {join,resolve}=require('node:path')
const {setImmediate:turn}=require('node:timers/promises')
const {runtime}=require('./host.cjs')
const root=resolve(process.env.TELTO_PACKAGE || join(__dirname,'..'))
const {Station}=require(join(root,'lib/station'))

// Replace only the transport while loading the plugin. The entry point captures
// its imports, so restore both cache entries before exercising the accessory.
async function offlineHost() {
  const main=require.resolve(root)
  const server=require.resolve(join(root,'lib/server'))
  const saved=[main,server].map(path=>[path,require.cache[path]])
  try {
    delete require.cache[main]
    require.cache[server]={loaded:true,exports:{
      // PluginManager can reuse the entry point via import(). Resolve each
      // test's binding when the platform launches, even on a cached import.
      readBinding:(_,config)=>config.fixture,
      openServer(binding,change) {
        const station=new Station({...binding,change})
        return {station,ready:Promise.resolve(),close:()=>station.detach()}
      }
    }}
    return await runtime(root)
  } finally {
    for (const [path,entry] of saved) {
      if (entry) require.cache[path]=entry
      else delete require.cache[path]
    }
  }
}

test('Home distinguishes a paused car from an unmatched session after reconnect',async t=>{
  const host=await offlineHost()
  t.after(host.close)
  host.api.user={storagePath:()=>__dirname}
  const {station}=host.launch({mode:'manual',fixture:{serial:'LAB',manual:true}}).connection
  const tile=host.home(host.accessories[0])
  const outbound=[]
  station.attach(frame=>outbound.push(frame))
  station.receive([2,'boot','BootNotification',{chargePointVendor:'Teltonika',
    chargePointModel:'EVC121',chargePointSerialNumber:'LAB'}])
  const status=(id,value)=>station.receive([2,id,'StatusNotification',
    {connectorId:1,status:value,errorCode:'NoError',timestamp:station.iso()}])
  status('paused','SuspendedEVSE')
  assert.deepEqual(await tile.read(),[false,false])
  station.receive([2,'meter','MeterValues',{connectorId:1,transactionId:707,
    meterValue:[{timestamp:station.iso(),sampledValue:[{value:'0'}]}]}])
  const unavailable=code=>code===host.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE
  await assert.rejects(tile.on.handleGetRequest(),unavailable)
  assert.equal(await tile.use.handleGetRequest(),false)
  status('power','Charging')
  assert.deepEqual(await tile.read(),[true,true])
  await assert.rejects(tile.write(false,{isAuthenticated:()=>true}))
  assert.deepEqual(outbound,[])
  status('idle','Available')
  assert.deepEqual(await tile.read(),[false,false])
})

test('Post-Stop mismatch needs independent evidence to display Off and never enables a write',async t=>{
  const host=await offlineHost()
  t.after(host.close)
  host.api.user={storagePath:()=>__dirname}
  let ms=0,seq=0
  const fixture={serial:'LAB',manual:true,plugAndCharge:true,makeTransaction:()=>77,
    now:()=>Date.UTC(2026,10,1)+ms,clock:()=>ms}
  const {station}=host.launch({mode:'manual',fixture}).connection
  const tile=host.home(host.accessories[0]),sent=[]
  station.attach(frame=>sent.push(frame))
  const call=(action,data)=>station.receive([2,String(++seq),action,data])[2]
  const status=status=>call('StatusNotification',{connectorId:1,status,errorCode:'NoError',timestamp:station.iso()})
  const meter=()=>call('MeterValues',{connectorId:1,transactionId:77,
    meterValue:[{timestamp:station.iso(),sampledValue:[{measurand:'Power.Active.Import',value:'0',unit:'W'}]}]})
  call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',chargePointSerialNumber:'LAB'})
  ms+=1000;status('Preparing')
  call('StartTransaction',{connectorId:1,idTag:'LAB',timestamp:station.iso(),meterStart:1})
  ms+=1000;status('SuspendedEV')
  assert.deepEqual(await tile.read(),[true,false])
  ms+=1000;call('StopTransaction',{transactionId:77,meterStop:2,timestamp:station.iso()})
  ms+=1000;status('SuspendedEVSE')
  ms+=1000;meter()
  await assert.rejects(tile.on.handleGetRequest(),code=>code===host.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  ms+=1000;status('SuspendedEVSE')
  ms+=15000;meter()
  assert.deepEqual(await tile.read(),[false,false])
  for(const value of [false,true])await assert.rejects(tile.write(value,{isAuthenticated:()=>true}))
  await turn()
  assert.deepEqual(await tile.read(),[false,false])
  assert.deepEqual(sent,[])
  ms+=46000;station.tick()
  await assert.rejects(tile.on.handleGetRequest(),code=>code===host.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
})

test('HAP dispatcher checks each connection and waits for confirmed charger state',async t=>{
  let ms=0, seq=0, iid=1, saved=null
  const sent=[]
  const host=await offlineHost()
  const fixture={serial:'LAB',manual:true,clock:()=>ms,now:()=>Date.UTC(2026,11,19,1)+ms,
    makeTag:()=>'LAB',makeTransaction:()=>71,recovery:{load:()=>saved,save:value=>{saved=value}}}
  t.after(host.close)
  host.api.user={storagePath:()=>__dirname}
  const {station}=host.launch({mode:'manual',fixture}).connection
  assert.equal(station.clock(),0,'Each simulated charger must receive its own binding')
  const device=host.accessories[0]
  const tile=host.home(device)
  // Use the host's own HAP library, including when the dependency is hoisted.
  // No publication, socket constructor, key exchange or real pairing.
  const {Bridge,uuid,HAPConnection,HAPConnectionState:S,HAPStatus:H}=host.api.hap
  const bridge=new Bridge('Test Bridge',uuid.generate('offline dispatcher'))
  bridge.addBridgedAccessory(device._associatedHAPAccessory,true)
  bridge._assignIDs({getAID:()=>2,getIID:()=>++iid})
  const session=state=>Object.assign(Object.create(HAPConnection.prototype),{state})
  const first=session(S.AUTHENTICATED),second=session(S.AUTHENTICATED),guest=session(S.FULLY_SET_UP)
  const write=(connection,value)=>new Promise((resolve,reject)=>{
    const characteristics=[{aid:2,iid:tile.on.iid,value}]
    bridge.handleSetCharacteristics(connection,{characteristics},(error,response)=>{
      if (error) reject(error)
      else resolve(response.characteristics[0].status)
    })
  })
  const stillPending=async request=>assert.equal(await Promise.race([request,turn('pending')]),'pending')
  const call=(action,payload)=>station.receive([2,'c'+(++seq),action,payload])[2]
  const status=value=>call('StatusNotification',{connectorId:1,status:value,errorCode:'NoError',timestamp:station.iso()})
  const acknowledge=()=>station.receive([3,sent.at(-1)[1],{status:'Accepted'}])
  function boot() {
    station.attach(frame=>sent.push(frame))
    call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',chargePointSerialNumber:'LAB'})
  }

  boot()
  status('Preparing')
  for (const state of [S.CONNECTING,S.FULLY_SET_UP,S.TO_BE_TEARED_DOWN,S.CLOSING,S.CLOSED])
    assert.equal(await write(session(state),1),H.INSUFFICIENT_AUTHORIZATION)
  // A paired object passed as the legacy context is not the requester.
  for (const connection of [undefined,guest])
    await assert.rejects(tile.write(true,connection,first),code=>code===H.INSUFFICIENT_AUTHORIZATION)
  assert.deepEqual(await tile.read(),[false,false])
  assert.deepEqual(sent,[])

  const start=write(first,1)
  await stillPending(start)
  assert.equal(await write(guest,0),H.INSUFFICIENT_AUTHORIZATION)
  assert.equal(await write(second,1),H.RESOURCE_BUSY)
  assert.deepEqual(sent.map(frame=>frame[2]),['RemoteStartTransaction'])
  acknowledge()
  await stillPending(start)
  const tx=call('StartTransaction',{connectorId:1,idTag:sent[0][3].idTag,meterStart:0,timestamp:station.iso()})
  assert.equal(tx.idTagInfo.status,'Accepted')
  status('SuspendedEV')
  assert.equal(await start,H.SUCCESS)
  assert.deepEqual(await tile.read(),[true,false])
  status('Charging')
  assert.deepEqual(await tile.read(),[true,true])
  first.state=S.TO_BE_TEARED_DOWN
  assert.equal(await write(first,0),H.INSUFFICIENT_AUTHORIZATION)
  ms+=120000
  station.tick()
  await assert.rejects(tile.read(),code=>code===H.SERVICE_COMMUNICATION_FAILURE)
  assert.equal(await write(second,0),H.SERVICE_COMMUNICATION_FAILURE)

  // Reconnection permits Stop only after fresh status and matching meter proof.
  boot()
  status('Charging')
  assert.equal(await write(second,0),H.NOT_ALLOWED_IN_CURRENT_STATE)
  assert.equal(sent.length,1)
  const transactionId=tx.transactionId
  call('MeterValues',{connectorId:1,transactionId,
    meterValue:[{timestamp:station.iso(),sampledValue:[{value:'10',context:'Trigger'}]}]})
  // A vehicle at its charge limit can pause without ending the session.
  // This is also how some cars wait for a timer. Keep a deliberate Stop
  // available and never infer a full battery or end the session on a pause.
  assert.deepEqual(await tile.read(),[true,true])
  ms+=1000
  status('SuspendedEV')
  assert.deepEqual(await tile.read(),[true,false])
  assert.equal(station.read().canStop,true)
  assert.equal(sent.length,1)
  const stop=write(second,0)
  await stillPending(stop)
  assert.deepEqual(sent[1].slice(2),['RemoteStopTransaction',{transactionId}])
  acknowledge()
  call('StopTransaction',{transactionId,meterStop:10,timestamp:station.iso()})
  await stillPending(stop)
  status('Finishing')
  assert.equal(await stop,H.SUCCESS)
  assert.deepEqual(await tile.read(),[false,false])

  // An acknowledgement without a transaction must time out and never replay.
  const unconfirmed=write(second,1)
  await stillPending(unconfirmed)
  assert.equal(sent.length,3)
  acknowledge()
  ms+=6501
  station.tick()
  assert.equal(await unconfirmed,H.SERVICE_COMMUNICATION_FAILURE)
  boot()
  status('Preparing')
  assert.deepEqual(sent.map(frame=>frame[2]),['RemoteStartTransaction','RemoteStopTransaction','RemoteStartTransaction'])
})
