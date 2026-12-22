'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE||join(__dirname,'..')
const {Station,homeValue}=require(join(root,'lib/station'))
const {pausedRecovery}=require(join(root,'lib/paused'))

// This uses the production Station and recovery policy, synthetic clocks and
// in-memory records. No controller, service, physical charger or timer needed.
const epoch=Date.UTC(2026,0,8,12)
function lab({prior=false,issued=false,deny=390,refusal=false,history=true,missing=false}={}) {
  const end=epoch-600000
  const h=history ? {stop:end,ended:[301],refused:refusal?{id:398,t:end+5000,key:'saved'}:null}:null
  let saved=missing?null:{issued:issued?{id:302,t:epoch-120000,unsupportedStop:false}:null,
    stoppedAt:prior?end:null,availableAt:null,hold:false}
  let time=0,seq=0
  const actions=[]
  const recovery={load:()=>structuredClone(saved), save:value=>{saved=structuredClone(value)},
    readHistory:()=>structuredClone(h),readRefusal:()=>({id:deny,t:end+6000,key:'other'}),
    loadHistory:t=>t===h?.stop?structuredClone(h):null,saveHistory:()=>assert.fail('unexpected end')}
  const s=new Station({serial:'SAMPLE',manual:true,plugAndCharge:true,now:()=>epoch+time,
    clock:()=>time,bindingCurrent:()=>true,enrolled:()=>true,recovery})
  const send=frame=>{if(frame[2].startsWith('Remote'))actions.push(frame)}
  s.attach(send)
  s.defaultIdCurrent=()=>true
  s.paused=pausedRecovery({manual:true,nativeNoAuth:true,allowDefaultId:true},s,send,
    {info:()=>{}},{snapshot:()=>({state:'verified',verified:true,value:'2'})})
  s.beginConnection(true,true)
  const report=(action,p)=>{
    const frame=[2,'test-'+(++seq),action,{connectorId:1,...p}]
    const result=s.receive(frame)
    assert.equal(result[0],3,action)
    s.paused.receive(frame,result,false)
    s.paused.tick(false)
  }
  const advance=ms=>{time+=ms;s.tick()}
  const status=(status,lag=0)=>report('StatusNotification',{status,errorCode:status==='Faulted'?'OtherError':'NoError',
    timestamp:new Date(epoch+time-lag).toISOString()})
  const point=(power=0,energy=5000,transactionId=302,lag=0)=>report('MeterValues',{transactionId,
    meterValue:[{timestamp:new Date(epoch+time-lag).toISOString(),sampledValue:[
      {measurand:'Power.Active.Import',unit:'W',value:String(power)},
      {measurand:'Energy.Active.Import.Register',unit:'Wh',value:String(energy)}]}]})
  return {s,actions,status,point,advance,saved:()=>saved}
}

for (const kind of ['SuspendedEVSE','SuspendedEV','Charging']) {
  for (const first of ['before first','before fourth','after fourth','no status','only first']) {
    for(const prior of [false,true])test('Unissued live ID · '+kind+' · '+first+(prior?' · prior Stop':' · no Stop'),()=>{
      const f=lab({prior})
      const active=kind==='Charging'
      // Before/after the fourth sample changes ONLY the delivery time of
      // one status, with identical timestamps and payloads on the wire.
      for (let i=0;i<32;i++) {
        f.advance(i===0?5000:10000)
        if(i===0 && ['before first','only first'].includes(first))f.status(kind)
        if(i===3 && first==='before fourth')f.status(kind)
        if(i>3 && i%4===3 && !['only first','no status'].includes(first))f.status(kind)
        f.advance(2500)
        f.point(active?7200:0,active?5000+30*i:5000)
        if(i<3)assert.equal(f.s.read().canStop,false)
        f.advance(2500)
        if(i===3 && first==='after fourth')f.status(kind,5000)
      }
      assert.equal(f.s.transaction?.id,302)
      assert.equal(f.s.read().canStop,true)
      assert.equal(f.s.read().canStart,false)
      assert.equal(f.saved().issued.inferred,true)
      assert.equal(homeValue(f.s.read(),'on'),true)
      assert.deepEqual(f.actions,[])
    })
  }
}

for(const kind of ['SuspendedEV','SuspendedEVSE'])test('Import before a '+kind+' pause ages out',()=>{
  const f=lab({prior:true})
  for(let i=0;i<12;i++) {
    f.advance(12000)
    if(i%3===2)f.status(kind)
    f.advance(3000)
    f.point(i<2?7200:0,5000+30*Math.min(2,i))
    if(i<5)assert.equal(f.s.read().canStop,false)
  }
  assert.equal(f.s.read().canStop,true)
  assert.equal(f.s.transaction.id,302)
  assert.deepEqual(f.actions,[])
})

for(const which of ['ended','denied','foreign','lost file','held','tampered history','unrelated unresolved refusal','mode','unplug','fault','regression','delayed','changing']) {
  for(const silent of [true,false])test('No grant for '+which+(silent?' · meters only':' · with status'),()=>{
    const f=lab({deny:which==='denied'?302:390,issued:which==='foreign',
      prior:which==='unrelated unresolved refusal',refusal:which==='unrelated unresolved refusal'})
    if(which==='lost file')f.s.recovery.load=()=>null
    if(which==='held')f.saved().hold=true
    if(which==='tampered history')f.s.recovery.readHistory=()=>null
    if(which==='mode')f.s.plugAndCharge=false
    for(let i=0;i<14;i++) {
      f.advance(12000)
      if(!silent && i%3===2)f.status('SuspendedEVSE')
      if(i===2 && which==='unplug')f.status('Available')
      if(i===2 && which==='fault')f.status('Faulted')
      if((which==='fault'||which==='unplug') && i>2)break
      f.advance(3000)
      f.point(0,which==='regression'?6000-i:6000,
        which==='ended'?301:which==='foreign'||(which==='changing'&&i%2)?303:302,which==='delayed'?14000:0)
      assert.equal(f.s.read().canStop,false)
    }
    assert.deepEqual(f.actions,[])
  })
}


for(const status of ['SuspendedEV','SuspendedEVSE'])test('Missing initial journal is distinct from losing an existing file · '+status,()=>{
  const f=lab({missing:true,history:false})
  f.advance(1000)
  f.status(status)
  for(let i=0;i<5;i++){f.advance(15000);f.point()}
  assert.equal(f.s.read().canStop,true)
  assert.equal(f.saved().issued.id,302)
  assert.deepEqual(f.actions,[])
})

test('A provisional power observation needs a new series across intervening pause and resume',()=>{
  const f=lab()
  f.advance(500)
  f.status('Charging')
  for(let i=1;i<=2;i++){f.advance(15000);f.point(7200,5000+i*30)}
  assert.equal(f.s.stream?.steadyLoad,true)
  f.advance(1000)
  f.status('SuspendedEV')
  f.advance(1000)
  f.status('Charging')
  assert.ok(!f.s.stream?.steadyLoad)
  f.advance(13000)
  f.point(7200,5090)
  assert.equal(f.s.stream?.steadyLoad,false)
  for(let i=1;i<=3;i++){f.advance(15000);f.point(7200,5090+i*30)}
  assert.equal(f.s.read().canStop,true)
  assert.deepEqual(f.actions,[])
})

test('An old active status does not keep the early authorization window open',()=>{
  const f=lab()
  f.advance(12000)
  f.status('Charging',21000)
  f.status('SuspendedEV',20000)
  assert.ok(!f.s.last)
  assert.equal(f.s.canRenewDefault('Default'),false)
  for(let i=0;i<4;i++){f.advance(15000);f.point()}
  assert.equal(f.s.read().canStop,true)
  assert.deepEqual(f.actions,[])
})
