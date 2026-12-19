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
  return {monitor,outgoing,invalidate(){current=false},transition(next){status=next}}
}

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
