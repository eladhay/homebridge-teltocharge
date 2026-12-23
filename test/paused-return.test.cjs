'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {setImmediate:turn}=require('node:timers/promises')
const {runtime}=require('./host.cjs')
const {fixture:matterHost}=require('./matter-host.cjs')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {Station,homeValue}=require(join(root,'lib/station'))
const {pausedRecovery}=require(join(root,'lib/paused'))

// A directly issued session was recovered on this socket. The link then
// stalled until both the last meter and connector had aged out.
function lab(change,status='SuspendedEV') {
  const epoch=Date.UTC(2026,0,1),sent=[]
  const saved={issued:{id:101,t:epoch-5000,unsupportedStop:false,receipt:'test'},
    hold:false,stoppedAt:null,availableAt:null}
  let at=0,id=0
  const s=new Station({serial:'SAMPLE',manual:true,plugAndCharge:true,change,
    clock:()=>at,now:()=>epoch+at,enrolled:()=>true,
    recovery:{loadHistory:()=>null,saveHistory:()=>assert.fail('unexpected stop'),
      load:()=>structuredClone(saved),save:record=>Object.assign(saved,record)}})
  const send=frame=>sent.push(frame)
  s.attach(send)
  s.paused=pausedRecovery({manual:true,allowDefaultId:true,nativeNoAuth:true},s,send,
    {info(){}},{snapshot:()=>({state:'verified',verified:true,value:'2'})})
  s.beginConnection(true,true)
  const advance=ms=>{at+=ms;s.tick()}
  function report(action,payload) {
    const frame=[2,'test-'+(++id),action,{connectorId:1,...payload}]
    const result=s.receive(frame)
    assert.equal(result[0],3,action)
    s.paused.receive(frame,result,false)
  }
  const connector=status=>report('StatusNotification',{status,timestamp:s.iso(),errorCode:'NoError'})
  const point=({watts=0,energy=120,ref=101,lag=0,context='Sample.Periodic'}={})=>
    report('MeterValues',{transactionId:ref,meterValue:[{timestamp:new Date(s.now()-lag).toISOString(),
      sampledValue:[{context,measurand:'Power.Active.Import',value:String(watts),unit:'W'},
        {context,measurand:'Energy.Active.Import.Register',value:String(energy),unit:'Wh'}]}]})
  advance(2000);connector(status)
  advance(1000);point()
  assert.ok(s.transaction?.recovered && s.read().canStop)
  s.suspendWrites();advance(125000);s.resumeWrites()
  const home=()=>['on','inUse'].map(k=>homeValue(s.read(),k))
  assert.deepEqual(home(),[null,null])
  return {s,home,advance,connector,point,sent,saved}
}

for(const status of ['SuspendedEV','SuspendedEVSE'])for(const restored of ['connector','fourth sample'])
  test('Resumed '+status+' display waits for '+restored+' before allowing Stop',async()=>{
    const {s,home,advance,connector,point,sent}=lab(undefined,status)
    const row=s.last,tx=s.transaction
    point()
    assert.deepEqual(home(),[null,null])
    advance(15000);point()
    const state=s.read()
    assert.deepEqual(home(),[true,false])
    assert.equal(s.last,row)
    assert.equal(s.transaction,tx)
    assert.equal(state.status,'Unknown')
    assert.equal(state.on,null)
    assert.equal(state.inUse,null)
    assert.equal(state.canStart,false)
    assert.equal(state.canStop,false)
    assert.equal(state.meterBacked,undefined)
    for(const value of [true,false])await assert.rejects(s.write(value),/unconfirmed/)
    advance(15000);point()
    assert.deepEqual(home(),[true,false])
    assert.equal(s.read().canStop,false)
    if(restored==='connector'){advance(1000);connector(status)}
    else {advance(15000);point()}
    assert.equal(s.read().canStop,true)
    assert.equal(s.transaction,tx)
    assert.deepEqual(sent,[])
  })

test('Matching lower registers after a gap cannot provide an early pause display',()=>{
  const f=lab()
  f.point({energy:119});f.advance(15000);f.point({energy:119})
  assert.deepEqual(f.home(),[null,null])
  assert.equal(f.s.read().canStop,false)
  f.s.beginConnection(true,true)
  assert.equal(f.s.pauseRegister,undefined)
  assert.deepEqual(f.sent,[])
})

test('A returning pause needs consistent, fresh, spaced readings and the same confirmed session',()=>{
  for(const invalidate of [
    f=>f.point({ref:102}), f=>f.point({watts:100}), f=>f.point({energy:121}), f=>f.point({energy:119}),
    f=>f.point({lag:10000}), f=>f.point({context:'Trigger'}), f=>f.point({lag:15000}),
    f=>{f.s.bindingCurrent=()=>false}, f=>{f.s.enrolled=()=>false}, f=>{f.s.plugAndCharge=false},
    f=>{f.s.paused.modeVerified=()=>false}, f=>{f.s.expectedModel.chargerProfile='ocpp16j'},
    f=>{f.s.priorSampleAt=f.s.now()+1000}, f=>{f.s.transaction.inferred=true},
    f=>{f.s.issued.verifyAfter=f.s.now()}, f=>{f.s.interrupted={type:'stop',tx:101}},
    f=>{f.saved.issued.receipt='changed'}, f=>{f.s.recovery.load=()=>{throw Error('unreadable')}},
    f=>{f.s.lastDenial={id:101}}, f=>{f.s.last.disputed=true}, f=>{f.s.last.warning=true},
    f=>{f.s.grantEpoch++}, f=>f.s.suspendWrites(), f=>f.s.detach(), f=>f.s.beginConnection(true,true)
  ]){
    const f=lab()
    f.point();f.advance(15000);f.point()
    assert.deepEqual(f.home(),[true,false])
    f.advance(15000);invalidate(f)
    assert.deepEqual(f.home(),[null,null],String(invalidate))
    assert.equal(f.s.read().canStop,false)
    assert.deepEqual(f.sent,[])
  }
  for(const status of ['Charging','SuspendedEV']){
    const f=lab(undefined,status)
    f.point();f.advance(9999);f.point()
    assert.deepEqual(f.home(),[null,null])
    f.advance(5001);f.point()
    assert.deepEqual(f.home(),status==='Charging'?[null,null]:[true,false])
    f.advance(29999)
    assert.deepEqual(f.home(),status==='Charging'?[null,null]:[true,false])
    f.advance(1)
    assert.deepEqual(f.home(),[null,null])
    f.connector('Charging')
    assert.deepEqual(f.home(),[true,true])
  }
})

// Use production outlets with a simulated station as the only transport.
async function bridge() {
  const file=require.resolve(join(root,'lib/server')),previous=require.cache[file]
  try {
    require.cache[file]={loaded:true,exports:{
      readBinding:()=>({serial:'SAMPLE',bindingCurrent:()=>true}),
      openServer(binding,change){
        const f=lab(change)
        return {f,station:f.s,ready:Promise.resolve(),close:()=>f.s.detach()}
      }
    }}
    return await runtime(root)
  } finally {
    if(previous)require.cache[file]=previous
    else delete require.cache[file]
  }
}

test('HAP and Matter recover the paused display alone and revalidate queued delivery',async t=>{
  const host=await bridge(),{api}=host
  api.user={storagePath:()=>__dirname}
  const matter=api.versionGreaterOrEqual('2.5.1')?await matterHost(t,host):null
  if(!matter)t.after(host.close)
  const {connection:{f},matter:outlet}=host.launch({mode:'manual',matterOutlet:true})
  assert.equal(await outlet.ready,!!matter)
  const hap=host.home(host.accessories[0]),H=api.hap.HAPStatus
  const device=matter?.server.accessories.values().next().value
  const cluster=name=>api.matter.getAccessoryState(device.UUID,name)
  const sample={at:Date.now(),powerW:7000,currentA:30,voltageV:234,energyWh:120}
  f.point();f.advance(15000);f.point()
  const observed=f.s.read()
  await outlet.update(observed,sample)
  assert.deepEqual([hap.on.value,hap.use.value],[true,false])
  assert.deepEqual(await hap.read(),[true,false])
  for(const value of [true,false]){
    await assert.rejects(hap.write(value,{isAuthenticated:()=>true}),code=>code===H.NOT_ALLOWED_IN_CURRENT_STATE)
    if(matter)await assert.rejects(matter.invoke(device.endpoint,value?'on':'off'),api.matter.status.InvalidInState)
  }
  await turn()
  assert.deepEqual(await hap.read(),[true,false])
  await outlet.update(f.s.read(),sample)
  if(matter){
    assert.equal((await cluster('bridgedDeviceBasicInformation')).reachable,true)
    assert.equal((await cluster('onOff')).onOff,true)
    const power=await cluster('electricalPowerMeasurement')
    for(const field of ['activePower','activeCurrent','voltage'])assert.equal(power[field],null)
    assert.equal((await cluster('electricalEnergyMeasurement')).cumulativeEnergyImported,null)
  }
  f.advance(30000)
  await outlet.update(observed,sample)
  await assert.rejects(hap.on.handleGetRequest(),code=>code===H.SERVICE_COMMUNICATION_FAILURE)
  if(matter)assert.equal((await cluster('bridgedDeviceBasicInformation')).reachable,false)
  assert.deepEqual(f.sent,[])
  await outlet.close()
})
