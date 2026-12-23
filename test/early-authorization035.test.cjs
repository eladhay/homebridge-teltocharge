'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {Station}=require(join(root,'lib/station'))
const {nativeMode}=require(join(root,'lib/native'))
const {pausedRecovery}=require(join(root,'lib/paused'))

// Drive the verifier, station and paused-session observer from OCPP frames.
// Persist only synthetic receipts. No previous socket's mode or connector
// status is injected into the new one.
function fixture(t) {
  let elapsed=0,seq=0,tx=100,mode,saved=null,history=null,refusal=null
  let bound=true,enrolled=false
  const recovery={load:()=>saved,save:v=>{saved=v},readHistory:()=>history,
    loadHistory:stop=>history?.stop===stop?history:null,saveHistory:v=>{history=v},
    readRefusal:()=>refusal,saveRefusal:v=>{refusal=v},
    receipt:(id,p,policy)=>JSON.stringify([id,p,policy]),homeTagKey:tag=>tag.toUpperCase()}
  const binding={serial:'TEST',manual:true,nativeNoAuth:true,allowDefaultId:true,recovery,
    now:()=>Date.UTC(2026,0,1)+elapsed,clock:()=>elapsed,makeTransaction:()=>++tx,
    enrolled:()=>enrolled,bindingCurrent:()=>bound}
  let s=new Station(binding)
  const frames=[],send=frame=>frames.push(frame),log={debug(){},info(){},warn(){}}
  const result=id=>frames.findLast(f=>f[0]!==2 && f[1]===id)
  const requests=()=>frames.filter(f=>f[0]===2)
  t.after(()=>{
    mode.down()
    s.detach()
    for(const request of requests()){
      assert.equal(request[2],'GetConfiguration')
      assert.deepEqual(request[3],{key:['PlugAndChargeNoAuth']})
    }
  })
  function route(frame){
    if(mode.defer(frame))return
    const duplicate=frame[0]===2 && s.replies.has(frame[1])
    const response=s.receive(frame)
    if(response)send(response)
    mode.receive(frame)
    s.paused.receive(frame,response,duplicate)
  }
  function call(action,payload,id='req-'+(++seq)){
    route([2,id,action,payload])
    return result(id)?.[2]
  }
  const tick=(n=1000)=>{elapsed+=n;s.tick();mode.tick()}
  const answer=(value='2')=>route([3,requests().at(-1)[1],
    {configurationKey:[{key:'PlugAndChargeNoAuth',value,readonly:true}]}])
  const status=(status,connectorId=1,errorCode='NoError',timestamp=s.iso())=>
    call('StatusNotification',{connectorId,status,errorCode,timestamp})
  const start=(idTag='LOCAL',lag=0,id)=>call('StartTransaction',{connectorId:1,idTag,meterStart:120,
    timestamp:new Date(s.now()-lag).toISOString()},id)
  const auth=(id='auth')=>call('Authorize',{idTag:'LOCAL'},id)
  const meter=(transactionId,power='0')=>call('MeterValues',{connectorId:1,transactionId,
    meterValue:[{timestamp:s.iso(),sampledValue:[
      {measurand:'Power.Active.Import',unit:'W',value:power,context:'Sample.Periodic'},
      {measurand:'Energy.Active.Import.Register',unit:'Wh',value:'120',context:'Sample.Periodic'}]}]})
  function connect(resumed=false){
    if(mode){mode.down();s.detach();elapsed+=10000}
    s.attach(send)
    mode=nativeMode(binding,s,send,log)
    s.paused=pausedRecovery(binding,s,send,log,mode)
    if(resumed){
      assert.equal(enrolled,true)
      s.beginConnection(true,true)
    }else{
      const reply=call('BootNotification',{chargePointVendor:'Teltonika',
        chargePointModel:'EVC121',chargePointSerialNumber:'TEST'})
      assert.equal(reply.status,'Accepted')
      enrolled=true
    }
    mode.boot()
    s.paused.boot()
  }
  connect();tick();answer()
  function previousDecline(tag='LOCAL'){
    status('Available');tick();status('Preparing');tick()
    const first=start()
    assert.equal(first.idTagInfo.status,'Accepted')
    tick();status('SuspendedEV');tick(10000)
    connect();tick();answer()
    call('StopTransaction',{transactionId:first.transactionId,meterStop:120,
      timestamp:new Date(s.now()-6000).toISOString(),reason:'Reboot'})
    assert.equal(history.ended[0],first.transactionId)
    tick(8000)
    const declined=start(tag,2000)
    assert.equal(declined.idTagInfo.status,'Invalid')
    assert.equal(s.accessDecision,'after-stop')
    assert.equal(refusal.id,declined.transactionId)
    tick(3000);status('SuspendedEVSE');tick(7000)
    meter(declined.transactionId)
    assert.equal(s.streamDecision,'denied')
    tick(1800000)
    return declined.transactionId
  }
  function restart(){
    mode.down();s.detach();mode=null
    s=new Station(binding)
    connect(true)
  }
  return {get s(){return s},frames,result,requests,connect,tick,answer,status,start,auth,meter,previousDecline,call,restart,
    revoke:()=>{bound=false},forget:()=>{enrolled=false}}
}

test('A healthy station report preserves a returning authorization during mode readback',t=>{
  const f=fixture(t)
  f.connect(true)
  f.auth()
  f.status('Available',0)
  assert.equal(f.result('auth'),undefined)
  f.answer()
  assert.equal(f.result('auth')[2].idTagInfo.status,'Accepted')
  assert.equal(f.s.read().status,'Unknown')
  assert.equal(f.s.read().canStart,false)
  assert.equal(f.s.transaction,null)
})

test('Site reports cannot widen the early authorization window or bypass restrictions',async t=>{
  for(const reason of ['expired','fault','unavailable','error','clock ahead','revoked','forgotten',
    'transport','Home','mode','Start first']){
    const f=fixture(t)
    f.connect(true)
    if(reason==='Start first')f.start('LOCAL',0,'auth')
    else f.auth()
    f.tick(11999);f.status('Available',0)
    if(reason==='expired')f.tick(1)
    if(reason==='fault')f.status('Faulted',0)
    if(reason==='unavailable')f.status('Unavailable',0)
    if(reason==='error')f.status('Available',0,'OtherError')
    if(reason==='clock ahead')f.status('Available',0,'NoError',new Date(f.s.now()+1000).toISOString())
    if(reason==='revoked')f.revoke()
    if(reason==='forgotten')f.forget()
    if(reason==='transport')f.s.suspendWrites()
    if(reason==='Home')await assert.rejects(f.s.write(false))
    f.answer(reason==='mode'?'1':'2')
    assert.equal(f.frames.filter(row=>row[1]==='auth').length,1,reason)
    assert.equal(f.result('auth')[2],'SecurityError',reason)
    assert.equal(f.s.transaction,null,reason)
    assert.equal(f.s.read().canStop,false,reason)
  }
})

for(const resumed of [false,true]){
  test('A prior declined zero sample permits a fresh early authorization after '+
    (resumed?'recognized reconnect':'Boot'),t=>{
    for(const order of ['site during read','expired mode','Preparing during read']){
      const f=fixture(t)
      const prior=f.previousDecline()
      f.connect(resumed)
      if(order==='expired mode'){f.tick();f.answer();f.tick(30000)}
      const reads=f.requests().length
      f.auth()
      assert.equal(f.requests().length,reads+1)
      if(order==='site during read')f.status('Available',0)
      if(order==='Preparing during read'){f.tick();f.status('Preparing')}
      assert.equal(f.result('auth'),undefined)
      f.answer()
      assert.equal(f.result('auth')[2].idTagInfo.status,'Accepted')
      assert.equal(f.s.read().canStart,false)
      assert.equal(f.s.transaction,null)
      f.tick()
      const next=f.start()
      assert.equal(next.idTagInfo.status,'Accepted')
      assert.notEqual(next.transactionId,prior)
      assert.equal(f.s.read().canStop,order==='Preparing during read')
      f.tick();f.status('SuspendedEV')
      assert.equal(f.s.read().canStop,true)
    }
  })
}

test('Exact historical Start and Stop retries cannot consume a queued early authorization',t=>{
  for(const [action,tag] of [['StartTransaction','LOCAL'],['StartTransaction',''],['StopTransaction']]){
    const f=fixture(t)
    const prior=f.previousDecline(tag)
    f.connect(true)
    f.auth()
    const payload=action==='StartTransaction'?
      {connectorId:1,meterStart:120,idTag:tag,timestamp:new Date(f.s.lastDenial.t).toISOString()}:
      {transactionId:f.s.history.ended[0],meterStop:120,reason:'Reboot',timestamp:new Date(f.s.plugStoppedAt).toISOString()}
    const reply=f.call(action,payload)
    assert.deepEqual(reply,action==='StartTransaction'?{transactionId:prior,idTagInfo:{status:'Invalid'}}:{})
    f.status('Available',0)
    assert.equal(f.result('auth'),undefined)
    f.answer()
    assert.equal(f.result('auth')[2].idTagInfo.status,'Accepted')
    assert.equal(f.s.transaction,null)
  }
})

test('A persisted refusal retains its native receipt while mode is still unknown after restart',t=>{
  for(const tag of ['LOCAL',''])for(const withMeters of [false,true]){
    const f=fixture(t)
    const prior=f.previousDecline(tag)
    f.restart()
    if(withMeters){
      f.answer()
      for(let i=0;i<3;i++){f.tick(15000);f.meter(prior)}
      f.tick(60000);f.connect(true)
    }
    assert.equal(f.s.transactions.size,0)
    f.auth()
    const receipt=f.call('StartTransaction',{connectorId:1,meterStart:120,idTag:tag,
      timestamp:new Date(f.s.lastDenial.t).toISOString()})
    assert.deepEqual(receipt,{transactionId:prior,idTagInfo:{status:'Invalid'}})
    f.status('Available',0)
    assert.equal(f.result('auth'),undefined)
    f.answer()
    assert.equal(f.result('auth')[2].idTagInfo.status,'Accepted')
    assert.equal(f.s.transaction,null)
    assert.equal(f.s.read().canStop,false)
  }
})

test('New meter evidence during readback or before Start invalidates early recovery',t=>{
  for(const conflict of ['current ID','different ID','power'])for(const afterGrant of [false,true]){
    const f=fixture(t)
    const prior=f.previousDecline()
    f.connect(true)
    f.auth();f.status('Available',0)
    assert.equal(f.result('auth'),undefined)
    if(afterGrant){
      f.answer()
      assert.equal(f.result('auth')[2].idTagInfo.status,'Accepted',conflict)
    }
    f.tick()
    f.meter(conflict==='different ID'?999:prior,conflict==='power'?'1000':'0')
    if(afterGrant){
      f.tick()
      assert.equal(f.start().idTagInfo.status,'Invalid',conflict)
    }else{
      f.answer()
      assert.notEqual(f.result('auth')[2]?.idTagInfo?.status,'Accepted',conflict)
    }
    assert.equal(f.s.transaction,null,conflict)
    assert.equal(f.s.read().canStart,false,conflict)
    assert.equal(f.s.read().canStop,false,conflict)
  }
})
