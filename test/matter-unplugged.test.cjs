'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {setImmediate:turn}=require('node:timers/promises')
const {fixture}=require('./matter-host.cjs')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {Station}=require(join(root,'lib/station'))
const {createMatter}=require(join(root,'lib/matter'))

test('Only a verified, idle Available outlet can absorb an unplugged Matter On',async t=>{
  const host=await fixture(t)
  if(!host)return
  const {bridge:{api},server}=host
  const config={mode:'manual',matterOutlet:true}
  const actions=[]
  let elapsed=0,bound=true,outlet,last
  const station=new Station({serial:'SAMPLE',manual:true,allowedTags:['CAR'],
    makeTag:()=>'TEST',bindingCurrent:()=>bound,
    clock:()=>elapsed,now:()=>Date.UTC(2026,0,1)+500+elapsed,
    change:state=>{last=outlet?.update(state,null)}})
  const report=(status,offset=0,errorCode='NoError')=>{
    elapsed+=1000
    const reply=station.receive([2,'status-'+elapsed,'StatusNotification',
      {connectorId:1,status,errorCode,...(offset===null?{}:{timestamp:new Date(station.now()+offset).toISOString()})}])
    assert.equal(reply[0],3)
  }
  station.attach(([,id,action])=>{
    actions.push(action)
    // The cable comes out after a genuine Start was sent, before the
    // asynchronous handler receives the refusal. Never swallow that error.
    station.receive([3,id,{status:'Rejected'}])
    report('Available')
  })
  station.receive([2,'boot','BootNotification',{chargePointSerialNumber:'SAMPLE',
    chargePointVendor:'Teltonika',chargePointModel:'EVC121'}])
  // A report just before boot can share its rounded second and look idle.
  report('Available',-1100)
  outlet=createMatter({api,config,station,uid:'test',name:'EV Charger Demo',log:{warn(){}}})
  assert.equal(await outlet.ready,true)
  const [{endpoint}]=server.accessories.values()
  const on=()=>host.invoke(endpoint,'on')
  const refused=async()=>{
    await assert.rejects(on(),api.matter.status.InvalidInState)
    // Finish the refusal's deferred cluster read-back before the next case.
    await turn()
    await outlet.update(station.read(),null)
  }
  try {
    assert.equal(station.read().status,'Available')
    await refused()
    report('Available',null)
    await last
    assert.equal(station.read().status,'Available')
    await refused()
    report('Available')
    await last
    await assert.rejects(async()=>endpoint.commandsOf('onOff').on(),/commissioned controller/)
    config.mode='inspect'
    await assert.rejects(on(),api.matter.status.PermissionDenied)
    config.mode='manual'
    await assert.rejects(station.write(true),/unconfirmed/)
    bound=false
    await refused()
    bound=true
    for(const flag of ['hold','changingMode','recoveryFailed','meterReference']){
      const saved=station[flag]
      station[flag]=true
      await refused()
      station[flag]=saved
      await outlet.update(station.read(),null)
    }

    report('Preparing',0,'EVCommunicationError')
    await last
    assert.equal(station.read().canStart,false)
    await refused()
    for(const state of ['Finishing','SuspendedEVSE','Unavailable','Reserved','Faulted']){
      report(state)
      await last
      assert.equal(station.read().status,state)
      await refused()
    }
    report('Available')
    await last
    elapsed+=120000
    station.tick()
    await last
    assert.equal(station.read().status,'Unknown')
    await refused()
    report('Available')
    await last
    station.sentRead('poll')
    await on()
    report('Preparing')
    station.finishRead(true)
    await turn()
    await last
    assert.deepEqual(actions,[])
    assert.equal(station.read().pending,null)
    assert.equal(station.read().canStart,true)
    await refused()
    assert.equal(station.read().status,'Available')
    assert.deepEqual(actions,['RemoteStartTransaction'])

    station.suspendWrites()
    assert.equal(station.read().status,'Available')
    await refused()
    station.detach()
    await last
    await refused()
    assert.equal(endpoint.state.bridgedDeviceBasicInformation.reachable,false)
    assert.deepEqual(actions,['RemoteStartTransaction'])
  } finally {
    await outlet.close()
  }
})
