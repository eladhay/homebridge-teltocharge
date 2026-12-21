'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const fs=require('node:fs')
const {tmpdir}=require('node:os')
const root=process.env.TELTO_PACKAGE||join(__dirname,'..')
const {createOnboarding}=require(join(root,'lib/onboarding'))
const {bridgeFiles,digest}=require(join(root,'lib/commission'))

function fixture(t){
  const storage=fs.mkdtempSync(join(tmpdir(),'meter-consent-'))
  t.after(()=>fs.rmSync(storage,{recursive:true,force:true}))
  const dir=join(storage,'teltocharge'), cfg=join(storage,'config.json')
  fs.mkdirSync(dir,{mode:0o700})
  const put=(path,value)=>fs.writeFileSync(join(dir,path),JSON.stringify(value),{mode:0o600})
  const revision=digest('{}')
  put('connection.json',{})
  const binding={revision,configured:true,mode:'manual',address:'192.168.1.10',port:9443}
  const host=opts=>fs.writeFileSync(cfg,JSON.stringify({platforms:[{platform:'TeltoCharge',
    mode:'manual',bindAddress:binding.address,_bridge:{username:'02:10:AB:BB:CC:77'},...opts}]}))
  host()
  const routes=createOnboarding(storage,cfg,{state:()=>binding})
  const io=bridgeFiles(dir,revision,'test-identity')
  const report=(extra={})=>io.publishStatus({listening:true,authenticated:true,identified:true,
    connector:'SuspendedEV',connectorAt:Date.now(),session:true,canStop:true,reporting:{state:'idle'},...extra})
  report()
  const state=routes['/state']
  const payload=(patch={})=>({revision,hostRevision:state().hostRevision,meterRevision:state().live?.meterRevision,confirm:true,action:'enable',...patch})
  const request=q=>routes['/meter'](q)
  return {state,io,report,put,payload,request,dir,host,binding}
}
test('Meter opt-in requires a fresh, verified manual child and an explicit single-use approval',t=>{
  const {state,io,report,payload,request,host,binding}=fixture(t)
  const q=payload()
  assert.ok(q.meterRevision)
  assert.equal(io.takeMeterRequest(),null)
  assert.throws(()=>request({...q,confirm:false}))
  assert.throws(()=>request({...q,action:'remote-start'}))
  assert.throws(()=>request({...q,meterRevision:'stale'}))
  for(const patch of [{identified:false},{authenticated:false},{uncertain:true},{pending:true},
    {connector:'Faulted'},{connector:'Unknown'},{reporting:{state:'writing',busy:true}}]){
    report(patch)
    assert.throws(()=>request(payload()))
  }
  report()
  host({_bridge:null})
  assert.throws(()=>request(payload()))
  host()
  binding.mode='inspect'
  assert.throws(()=>request(payload()))
  binding.mode='manual'
  const pending=request(q)
  assert.equal(pending.live.reporting.busy,true)
  assert.throws(()=>request(q))
  assert.equal(io.takeMeterRequest(),'enable')
  assert.equal(io.takeMeterRequest(),null)
  report()
  assert.notEqual(state().live.meterRevision,q.meterRevision)
  assert.throws(()=>request(q))
})
test('A copied request, changed binding or new listener must never replay a meter setting',t=>{
  const {dir,io,request,payload,report,put}=fixture(t)
  request(payload())
  const path=join(dir,'meter-request.json')
  const data=JSON.parse(fs.readFileSync(path))
  fs.renameSync(path,path+'.bak')
  put('meter-request.json',data)
  assert.equal(io.takeMeterRequest(),null)
  io.beginListener()
  report()
  request(payload())
  io.beginMeter()
  assert.equal(io.takeMeterRequest(),null)
  report()
  request(payload())
  put('connection.json',{changed:true})
  assert.equal(io.takeMeterRequest(),null)
})
test('Meter backup follows the original wallbox across certificate replacement and is never sent to UI',t=>{
  const {dir,io,put,state,report,request,payload}=fixture(t)
  const record={list:'Energy.Active.Import.Register',interval:'3600',stage:'enabled'}
  assert.equal(io.loadMeterRecord(),null)
  io.saveMeterRecord(record)
  assert.deepEqual(io.loadMeterRecord(),record)
  assert.equal(fs.statSync(join(dir,'meter-original.json')).mode&0o077,0)
  report({monitoring:true,reporting:{state:'enabled',canRestore:true}})
  assert.doesNotMatch(JSON.stringify(state()),/Energy.Active|test-identity/)
  request(payload({action:'restore'}))
  assert.equal(io.takeMeterRequest(),'restore')
  put('connection.json',{renewed:true})
  const next=digest('{"renewed":true}')
  assert.throws(()=>io.saveMeterRecord(null))
  assert.throws(()=>bridgeFiles(dir,next,'other-identity').loadMeterRecord())
  const rotated=bridgeFiles(dir,next,'test-identity')
  assert.deepEqual(rotated.loadMeterRecord(),record)
  rotated.saveMeterRecord(null)
  assert.equal(rotated.loadMeterRecord(),null)
})
test('Meter IPC filters sensitive, invalid, stale and unavailable readings and keeps numeric zero separate',t=>{
  const {state,report}=fixture(t)
  const now=Date.now(),meter={at:now,powerW:0,energyWh:1234,currentA:0,temperatureC:31,
    serial:'secret',phases:{L1:{currentA:0,voltageV:231,junk:'secret'},other:{currentA:200}}}
  const good={monitoring:true,meter,reporting:{state:'enabled',canRestore:true,id:'secret'}}
  report(good)
  const s=state().live
  assert.equal(s.meter.powerW,0)
  assert.equal(s.meter.phases.L1.voltageV,231)
  assert.equal(s.meter.offeredA,null)
  assert.doesNotMatch(JSON.stringify(s),/secret|other|serial/)
  for(const patch of [{meter:{...meter,at:now-46000}},{meter:{...meter,at:now+60000}},
    {monitoring:false},{identified:false},{authenticated:false},{error:'stopped'},{session:false},{uncertain:true}]){
    report({...good,...patch})
    assert.equal(state().live.meter,null)
  }
})
test('Matter options are independent from the protected HAP child configuration',t=>{
  const {state,host}=fixture(t)
  const initial=state()
  assert.equal(initial.hostMatterOutlet,false)
  assert.equal(initial.childMatter,false)
  host({matterOutlet:true})
  assert.equal(state().hostMatterOutlet,true)
  assert.equal(state().protectedRevision,initial.protectedRevision)
  host({matterOutlet:true,_bridge:{username:'02:10:AB:BB:CC:77',matter:{port:5551}}})
  assert.equal(state().childMatter,true)
  assert.notEqual(state().protectedRevision,initial.protectedRevision)
})

const {createMonitor}=require(join(root,'lib/monitor'))
const names='Energy.Active.Import.Register,Current.Import,Current.Offered,Temperature,Voltage,Power.Active.Import'

test('Only a bounded confirmed end survives IPC while the connector is unknown',t=>{
  const {report,state,payload,request}=fixture(t)
  const now=Date.now()
  const end={connector:'Unknown',connectorAt:null,session:false,pending:false,uncertain:false,
    canStop:false,canStart:false,stopDisplay:true,stopDisplayUntil:now+60000}
  report(end)
  assert.equal(state().live.stopDisplay,true)
  assert.equal(state().live.stopDisplayUntil,end.stopDisplayUntil)
  assert.equal(state().live.meter,null)
  assert.throws(()=>request(payload()))
  for(const patch of [{pending:true},{session:true},{uncertain:true},{canStop:true},{canStart:true},
    {error:'disconnected'},{identified:false},{listening:false},{authenticated:false},
    {connector:'Finishing'},{connectorAt:now},{unconfirmed:'stop'},{meterBacked:true},{meter:{at:now,powerW:0}},
    {stopDisplay:'PRIVATE'},{stopDisplayUntil:now},{stopDisplayUntil:now+100000},{stopDisplayUntil:undefined}]){
    report({...end,...patch})
    const current=state().live
    assert.equal(current.stopDisplay,undefined)
    assert.equal(current.stopDisplayUntil,undefined)
  }
})

test('A confirmed Off is display-only while waiting for status and cannot consume meter settings',()=>{
  const state={status:'Unknown',on:false,inUse:false,stopDisplay:true,pending:null,uncertain:false}
  const station={verified:true,resumed:true,read:()=>state}
  for(const saved of [null,{list:names,interval:'15',stage:'enabled'}]){
    let claims=0
    const sent=[]
    const meterStore={beginMeter(){},loadMeterRecord:()=>saved,takeMeterRequest(){claims++}}
    const monitor=createMonitor({manual:true,meterStore,bindingCurrent:()=>true},station,f=>sent.push(f))
    monitor.boot()
    monitor.tick(false,true)
    assert.equal(claims,0)
    assert.equal(monitor.read().meter,null)
    assert.deepEqual(sent,[])
  }
})

function pausedConnector(){
  const f=require('./paused-lab.cjs').fixture(undefined,{stoppedOnly:true})
  const sent=[]
  const store={beginMeter(){},loadMeterRecord:()=>({list:'Energy.Active.Import.Register',interval:'3600',stage:'enabled'}),
    takeMeterRequest(){assert.fail('unexpected meter action')}}
  const monitor=createMonitor({manual:true,meterStore:store,bindingCurrent:f.s.bindingCurrent},f.s,row=>sent.push(row))
  monitor.boot()
  monitor.tick(false)
  assert.deepEqual(sent.map(row=>row[2]),['GetConfiguration'])
  monitor.receive([3,sent[0][1],{configurationKey:[
    {key:'MeterValueSampleInterval',readonly:false,value:'15'},
    {key:'MeterValuesSampledData',readonly:false,value:names}
  ]}])
  f.tick(14000)
  const frame=[2,'connector','MeterValues',{connectorId:1,transactionId:302,meterValue:[{
    timestamp:f.s.iso(),sampledValue:[
      {measurand:'Energy.Active.Import.Register',value:'120'},
      {measurand:'Power.Active.Import',value:'0',unit:'W'},
      {measurand:'Current.Import',phase:'L1',value:'0.1',unit:'A'},
      {measurand:'Current.Offered',value:'16',unit:'A'},
      {measurand:'Voltage',phase:'L1-N',value:'231',unit:'V'},
      {measurand:'Temperature',value:'23',unit:'Celsius'}
    ]}]}]
  const reply=f.s.receive(frame)
  assert.equal(f.s.pauseEvidence.flat,true)
  return {...f,monitor,frame,reply,sent,store}
}

test('A qualified flat pause has its own short-lived reading and never grants a transaction',()=>{
  for(const clock of ['now','clock']){
    const {s,monitor,frame,reply,actions,sent}=pausedConnector()
    const before=s.read()
    monitor.receive(frame,reply)
    const {meter,connectorMeter:sample}=monitor.read()
    assert.equal(meter,null)
    assert.equal(sample.powerW,0)
    assert.equal(sample.at,s.pauseEvidence.t)
    assert.equal(sample.energyWh,120)
    assert.equal(sample.temperatureC,23)
    assert.equal(sample.phases.L1.currentA,0.1)
    assert.equal(sample.phases['L1-N'].voltageV,231)
    assert.doesNotMatch(JSON.stringify(sample),/transaction|ref|stream|connectorId/)
    assert.deepEqual(s.read(),before)
    assert.equal(s.transaction,null)
    assert.equal(s.read().canStop,false)
    const stamp=s[clock]()
    s[clock]=()=>stamp+29999
    assert.equal(monitor.read().connectorMeter.powerW,0)
    s[clock]=()=>stamp+30000
    assert.equal(monitor.read().connectorMeter,undefined)
    s[clock]=()=>stamp
    assert.equal(monitor.read().connectorMeter,undefined)
    assert.deepEqual(actions(),[])
    assert.equal(sent.length,1)
  }
})

test('A connector reading belongs to one exact stream and never survives conflicts or loss of consent',()=>{
  for(const change of [
    f=>{f.s.pauseEvidence={...f.s.pauseEvidence,stream:{}}},
    f=>{f.s.pauseEvidence.flat=false},f=>{f.s.history.ended.push(302)},
    f=>{f.s.transportUncertain=true},f=>f.revoke(),f=>f.status('Charging'),
    f=>{f.store.loadMeterRecord=()=>null},f=>{f.s.verified=false},f=>f.monitor.boot()
  ]){
    const f=pausedConnector()
    f.monitor.receive(f.frame,f.reply)
    assert.equal(f.monitor.read().connectorMeter.powerW,0)
    change(f)
    assert.equal(f.monitor.read().connectorMeter,undefined)
    assert.equal(f.monitor.read().meter,null)
  }
  for(const change of [
    f=>{f.frame[3].transactionId=301},f=>{f.reply[0]=4},
    f=>{f.frame[3].meterValue[0].timestamp=new Date(f.s.now()-1000).toISOString()},
    f=>{f.frame[3].meterValue[0].sampledValue[0].value='121'},
    f=>{f.frame[3].meterValue[0].sampledValue[1].value='10'},
    f=>{f.frame[3].meterValue[0].sampledValue.push({measurand:'Temperature',value:'24',unit:'Celsius'})}
  ]){
    const f=pausedConnector()
    change(f)
    f.monitor.receive(f.frame,f.reply)
    assert.equal(f.monitor.read().connectorMeter,undefined)
    assert.equal(f.monitor.read().meter,null)
  }
})

test('Connector IPC publishes numeric readings alone under fresh authenticated paused conditions',t=>{
  const {state,report,payload,request,dir}=fixture(t)
  const now=Date.now(),sample={at:now,powerW:0,energyWh:120,transactionId:'PRIVATE',
    phases:{L1:{voltageV:231,id:'PRIVATE'},unknown:{currentA:1}}}
  const paused={connector:'SuspendedEVSE',session:false,pending:false,uncertain:true,sessionMismatch:true,
    displayStopped:true,canStart:false,canStop:false,monitoring:true,reporting:{state:'enabled',busy:false},
    connectorMeter:sample}
  report(paused)
  const current=state().live
  assert.equal(current.meter,null)
  assert.equal(current.connectorMeter.phases.L1.voltageV,231)
  assert.doesNotMatch(JSON.stringify(current.connectorMeter),/PRIVATE|transactionId|unknown/)
  assert.doesNotMatch(fs.readFileSync(join(dir,'live.json'),'utf8'),/PRIVATE|transactionId/)
  assert.throws(()=>request(payload()))
  for(const patch of [{connector:'Charging'},{connectorAt:now-120000},{canStop:true},{canStart:true},
    {uncertain:false},{pending:true},{sessionMismatch:false},{displayStopped:false},{session:true},
    {error:'identity'},{listening:false},{authenticated:false},{identified:false},{monitoring:false},
    {reporting:{state:'unverified'}},{reporting:{state:'enabled',busy:true}},
    ...[{at:now-30000},{at:now+60000},{powerW:100},{energyWh:null},{phases:{L1:{powerW:1}}}]
      .map(change=>({connectorMeter:{...sample,...change}}))]){
    report({...paused,...patch})
    assert.equal(state().live.connectorMeter,undefined)
  }
})

function controller({saved,request,session}){
  const outgoing=[]
  let current=true,status=session?'Charging':'Available'
  const station={verified:true,bootWall:Date.now()-10000,transaction:session?{id:7,t:Date.now()-20000}:null,
    read:()=>({status,inUse:status==='Charging'})}
  const meterStore={beginMeter(){},loadMeterRecord:()=>saved,
    saveMeterRecord:r=>{saved=r},takeMeterRequest(){const r=request;request=null;return r}}
  const monitor=createMonitor({manual:true,meterStore,bindingCurrent:()=>current},station,frame=>outgoing.push(frame))
  monitor.boot()
  monitor.tick(false)
  assert.equal(outgoing.length,1)
  const [,id,action]=outgoing.shift()
  assert.equal(action,'GetConfiguration')
  monitor.receive([3,id,{configurationKey:[
    {key:'MeterValueSampleInterval',readonly:false,value:session?'15':'3600'},
    {key:'MeterValuesSampledData',readonly:false,value:session?names:'Energy.Active.Import.Register'}
  ]}])
  return {monitor,outgoing,station,invalidate(){current=false},transition(next){status=next}}
}

test('A heartbeat delay cancels planned meter changes even when a competing operation is busy',()=>{
  const {monitor,outgoing,station}=controller({request:'enable',session:false})
  assert.equal(monitor.busy,true)
  station.transportUncertain=true
  monitor.tick(true)
  assert.equal(monitor.busy,false)
  station.transportUncertain=false
  monitor.tick(false)
  assert.equal(monitor.read().reporting.state,'failed')
  assert.deepEqual(outgoing,[])
})
test('A heartbeat delay cannot consume a new reporting request',()=>{
  let count=0
  const station={verified:true,transportUncertain:true,read:()=>({status:'Available',inUse:false})}
  const meterStore={beginMeter(){},loadMeterRecord:()=>null,takeMeterRequest(){count++}}
  const monitor=createMonitor({manual:true,meterStore,bindingCurrent:()=>true},station,()=>assert.fail('No traffic'))
  monitor.boot()
  monitor.tick(false)
  assert.equal(count,0)
})

test('A cached session can supply meter data only after verification, while active and bound',()=>{
  const saved={list:'Energy.Active.Import.Register',interval:'3600',stage:'enabled'}
  for(const change of ['Preparing','new profile']){
    const {monitor,outgoing,transition,invalidate}=controller({saved,session:true})
    const sample=()=>monitor.receive([2,'r','MeterValues',{connectorId:1,transactionId:7,meterValue:[{
      timestamp:new Date().toISOString(),sampledValue:[{value:'2300',unit:'W',measurand:'Power.Active.Import'}]}]}],[3,'r',{}])
    assert.equal(monitor.read().meter,null)
    sample()
    assert.equal(monitor.read().meter.powerW,2300)
    if(change==='Preparing')transition(change)
    else invalidate()
    assert.equal(monitor.read().meter,null)
    sample()
    assert.equal(monitor.read().meter,null)
    assert.deepEqual(outgoing,[])
  }
})

test('A connector that starts charging without a transaction during the settings read prevents any write',()=>{
  const {monitor,outgoing,transition}=controller({request:'enable',session:false})
  assert.equal(monitor.busy,true)
  transition('Charging')
  monitor.tick(false)
  assert.equal(monitor.read().reporting.state,'failed')
  assert.deepEqual(outgoing,[])
})

function timedMonitor(t){
  t.mock.timers.enable({apis:['Date'],now:1800000000000})
  let current=true,request=null,saved={list:'Energy.Active.Import.Register',interval:'3600',stage:'enabled'}
  const outgoing=[],saves=[]
  const station={verified:true,clock:()=>Date.now(),bootWall:Date.now()-8000,transaction:{id:7,t:Date.now()-9000},
    read:()=>({status:'SuspendedEV',inUse:false})}
  const meterStore={beginMeter(){},loadMeterRecord:()=>saved,
    takeMeterRequest(){const r=request;request=null;return r},saveMeterRecord:r=>{saves.push(r);saved=r}}
  const monitor=createMonitor({manual:true,meterStore,bindingCurrent:()=>current},station,f=>outgoing.push(f))
  monitor.boot()
  const tick=(ms,busy=false)=>{t.mock.timers.tick(ms);monitor.tick(busy)}
  const reply=(i=0,list=names)=>monitor.receive([3,outgoing[i][1],{configurationKey:[
    {key:'MeterValueSampleInterval',readonly:false,value:'15'},
    {key:'MeterValuesSampledData',readonly:false,value:list}
  ]}])
  function zero(id=7) {
    const meterValue=[{timestamp:new Date().toISOString(),sampledValue:[
      {value:'0',measurand:'Power.Active.Import',unit:'W'}]}]
    monitor.receive([2,'m','MeterValues',{connectorId:1,transactionId:id,meterValue}],[3,'m',{}])
  }
  tick(1)
  return {outgoing,saves,monitor,tick,station,reply,zero,revoke(){current=false},
    remove(){saved=null},restore(){request='restore'}}
}

test('A paused session recovers measured zero only after a fresh verification response and new sample',t=>{
  const {outgoing,saves,monitor,tick,reply,zero}=timedMonitor(t)
  t.mock.timers.tick(12001)
  reply() // receive can notice a timeout before the next timer tick
  zero()
  tick(4999)
  assert.equal(monitor.read().reporting.state,'timeout')
  assert.equal(monitor.read().reporting.retry,'waiting')
  assert.equal(outgoing.length,1)
  tick(1)
  assert.equal(outgoing.length,2)
  assert.notEqual(outgoing[0][1],outgoing[1][1])
  reply();zero()
  assert.equal(monitor.read().meter,null)
  reply(1)
  assert.equal(monitor.read().reporting.state,'enabled')
  assert.equal(monitor.read().meter,null)
  zero(8)
  assert.equal(monitor.read().meter,null)
  zero()
  assert.equal(monitor.read().meter.powerW,0)
  tick(45000)
  assert.equal(monitor.read().meter,null)
  assert.deepEqual(outgoing.map(f=>f[2]),['GetConfiguration','GetConfiguration'])
  assert.deepEqual(saves,[])
})

test('Only three read-only retries per boot, with backoff and priority for foreground work',t=>{
  const {monitor,station,outgoing,tick,saves}=timedMonitor(t)
  for(const [index,delay] of [5000,15000,45000].entries()){
    tick(12000)
    tick(delay-1)
    assert.equal(outgoing.length,index+1)
    station.transportUncertain=true
    tick(1)
    station.transportUncertain=false
    tick(1000,true)
    assert.equal(outgoing.length,index+1)
    tick(1000)
    assert.equal(outgoing.length,index+2)
  }
  for(let i=0;i<300;i++)tick(1000)
  assert.equal(monitor.read().reporting.state,'timeout')
  assert.equal(monitor.read().reporting.retry,'ended')
  assert.deepEqual(outgoing.map(f=>f[2]),Array(4).fill('GetConfiguration'))
  assert.deepEqual(saves,[])
})
for(const reason of ['revoked','removed','restore','conflict','unsupported','new boot']){
  test('Meter verification retries stop after '+reason,t=>{
    const f=timedMonitor(t)
    f.tick(12001)
    if(reason==='revoked')f.revoke()
    if(reason==='removed')f.remove()
    if(reason==='restore')f.restore()
    if(reason==='new boot')f.monitor.boot()
    f.tick(5000)
    if(reason==='revoked'||reason==='removed'){
      assert.equal(f.outgoing.length,1)
    }else{
      assert.equal(f.outgoing.length,2)
      if(reason==='restore')assert.equal(f.saves[0]?.restoring,true)
      if(reason==='new boot')f.reply(1)
      if(reason==='unsupported')f.monitor.receive([4,f.outgoing[1][1],'NotSupported','',{}])
      if(reason==='conflict')f.reply(1,'Current.Import')
    }
    for(let i=0;i<200;i++)f.tick(1000)
    assert.equal(f.outgoing.length,['revoked','removed'].includes(reason)?1:2)
    assert.ok(f.outgoing.every(frame=>frame[2]==='GetConfiguration'))
    if(reason!=='restore')assert.deepEqual(f.saves,[])
    else assert.equal(f.monitor.read().reporting.retry,undefined)
  })
}

test('Checks receives only the two fixed unconfirmed command names, including while disconnected',t=>{
  // A timestamp or opaque revision can contain 888 without exposing a command ID.
  t.mock.method(Date,'now',()=>1_800_000_000_888)
  const {report,state}=fixture(t)
  for(const unconfirmed of ['start','stop','other',{id:888},{id:'private-command-id'},'<b>start</b>']){
    report({unconfirmed,identified:false,authenticated:false,session:false,error:'disconnected'})
    const live=state().live
    assert.equal(live.unconfirmed,['start','stop'].includes(unconfirmed)?unconfirmed:undefined)
    assert.doesNotMatch(JSON.stringify(live),/\b888\b|private-command-id|<b>/)
  }
})

test('Meter retry notices require an allowlisted read outcome and a timeout',t=>{
  const {report,state}=fixture(t)
  for(const retry of ['waiting','ended','PRIVATE']){
    report({reporting:{state:'timeout',retry}})
    assert.equal(state().live.reporting.retry,retry==='PRIVATE'?undefined:retry)
    report({reporting:{state:'enabled',retry}})
    assert.equal(state().live.reporting.retry,undefined)
  }
})

test('A corroborated station pause allows a read-only reporting check and no restore or unowned measurements',t=>{
  const f=timedMonitor(t)
  f.station.transaction=null
  const state={uncertain:true,sessionMismatch:true,displayStopped:false,status:'SuspendedEVSE',inUse:false}
  f.station.read=()=>state
  f.monitor.boot()
  f.outgoing.length=0
  f.restore()
  f.tick(1)
  assert.deepEqual(f.outgoing,[])
  state.displayStopped=true
  f.tick(1,true)
  assert.deepEqual(f.outgoing,[])
  f.tick(1)
  assert.equal(f.outgoing.length,1)
  f.tick(12001)
  f.tick(5000)
  assert.deepEqual(f.outgoing.map(x=>x[2]),['GetConfiguration','GetConfiguration'])
  f.reply(1)
  f.zero()
  f.tick(1000)
  assert.equal(f.monitor.read().reporting.state,'enabled')
  assert.equal(f.monitor.read().meter,null)
  assert.deepEqual(f.saves,[])
  assert.equal(f.outgoing.length,2)
  state.uncertain=false
  state.sessionMismatch=state.displayStopped=false
  state.status='Finishing'
  f.tick(1)
  assert.equal(f.saves.length,1)
  assert.equal(f.saves[0].restoring,true)
})

test('A pending monitoring change cannot advance on an unowned paused session',t=>{
  const f=timedMonitor(t)
  f.reply()
  f.restore()
  f.tick(50)
  f.station.transaction=null
  f.station.read=()=>({uncertain:true,sessionMismatch:true,displayStopped:true,status:'SuspendedEVSE',inUse:false})
  f.reply(1)
  f.tick(1)
  assert.deepEqual(f.outgoing.map(x=>x[2]),['GetConfiguration','GetConfiguration'])
  assert.equal(f.saves.length,1)
})
