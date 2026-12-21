'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {tmpdir}=require('node:os')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {Station}=require(join(root,'lib/station'))
const {createRecovery}=require(join(root,'lib/recovery'))
const {pausedRecovery}=require(join(root,'lib/paused'))

// Two independent Station instances, the same private journal, a synthetic
// enrolled peer in Default ID mode and no real transport or Home controller.
function fixture(t,dispute=false){
  const dir=fs.mkdtempSync(join(tmpdir(),'telto-saved-reference-'))
  const open=(profile='a'.repeat(64),enrollment=profile)=>createRecovery(dir,'TEST','LAB',profile,enrollment)
  const frames=[],send=frame=>frames.push(frame)
  let s,elapsed=0,seq=0,enrolled=true
  const now=()=>Date.parse('2026-01-01T00:00:00Z')+elapsed
  const stamp=delta=>new Date(now()+delta).toISOString()
  const tick=(ms=1000)=>{elapsed+=ms;s.tick();s.paused.tick(false)}
  const restart=(same=false)=>{
    s?.detach()
    elapsed+=3000
    const recovery=open()
    if(!same)s=new Station({manual:true,serial:'LAB',plugAndCharge:true,now,clock:()=>elapsed,
      enrolled:()=>enrolled && recovery.recognition.matches(now()),recovery})
    s.defaultIdCurrent=()=>true
    s.attach(send)
    s.paused=pausedRecovery({manual:true,nativeNoAuth:true,allowDefaultId:true},s,send,
      {debug(){},info(){}},{snapshot:()=>({verified:true,value:'2',state:'verified'})})
    s.beginConnection(true,true)
    s.paused.boot()
  }
  t.after(()=>{s?.detach();fs.rmSync(dir,{recursive:true,force:true})})
  function receive(frame){
    const reply=s.receive(frame)
    s.paused.receive(frame,reply,false)
    return reply?.[2]
  }
  const call=(action,p)=>receive([2,'m'+(++seq),action,p])
  const status=(status='SuspendedEVSE',delta=0)=>call('StatusNotification',
    {connectorId:1,status,errorCode:'NoError',timestamp:stamp(delta)})
  const sample=(transactionId=302,delta=0)=>call('MeterValues',{connectorId:1,transactionId,
    meterValue:[{timestamp:stamp(delta),sampledValue:[{value:'120',unit:'Wh'},
      {value:'0',measurand:'Power.Active.Import',unit:'W'}]}]})
  const stop=(transactionId=302,delta=0)=>call('StopTransaction',
    {transactionId,meterStop:120,timestamp:stamp(delta)})
  const series=(n=4,id=302,delta=0)=>{for(let i=0;i<n;i++){tick(15000);sample(id,delta)}}
  const actions=()=>frames.filter(frame=>frame[2].startsWith('Remote'))
  const store=open()
  store.recognition.remember(now()-2000)
  store.save({issued:null,stoppedAt:now()-1000,hold:false})
  store.saveHistory({stop:now()-1000,ended:[301],refused:null})
  restart()
  series()
  assert.equal(s.read().canStop,true)
  assert.equal(store.load().issued.id,302)
  if(dispute){
    tick()
    status('Preparing')
    assert.ok(store.load().issued.verifyAfter>store.load().issued.t)
  }
  restart()
  assert.equal(s.read().canStop,false)
  assert.deepEqual(actions(),[])
  return {get s(){return s},revoke(){enrolled=false},tick,status,sample,stop,series,actions,open,dir,
    restart,store,ack:()=>receive([3,actions().at(-1)[1],{status:'Accepted'}])}
}

for(const timing of ['none','meter first','31 s late'])test('Saved reference across a status gap · '+timing,async t=>{
  const f=fixture(t)
  if(timing==='meter first'){f.sample();f.tick();f.status()}
  if(timing==='31 s late'){f.status();f.tick(31000);f.sample()}
  f.series(10)
  assert.equal(f.s.read().status,'Unknown')
  assert.equal(f.s.read().canStop,true)
  assert.equal(f.s.read().canStart,false)
  assert.deepEqual(f.actions(),[])
  const done=f.s.write(false)
  assert.deepEqual(f.actions().map(m=>m.slice(2)),[['RemoteStopTransaction',{transactionId:302}]])
  f.ack();f.tick();f.stop();f.tick();f.status('Finishing')
  await done
  assert.equal(f.s.read().on,false)
  assert.equal(f.store.load().issued,null)
})

for(const issue of ['enrollment','disk hold','expired'])test('Fresh pair after restart still checks '+issue,async t=>{
  const f=fixture(t)
  f.sample();f.tick();f.status()
  assert.equal(f.s.read().canStop,true)
  if(issue==='enrollment')f.revoke()
  if(issue==='disk hold')f.store.save({issued:null,stoppedAt:null,hold:true})
  if(issue==='expired'){f.tick(121000);f.status()}
  const done=f.s.write(false)
  if(f.actions().length)f.s.detach() // settle a regression without waiting for real time
  await assert.rejects(done)
  assert.deepEqual(f.actions(),[])
})

for(const issue of ['stale meter','foreign ID','already ended'])test('No Stop after restart · '+issue,t=>{
  const f=fixture(t)
  if(issue==='already ended'){f.stop(302,-1500);f.tick();f.status('Finishing');f.restart()}
  if(issue==='foreign ID')f.sample(303)
  f.series(10,302,issue==='stale meter'?-34000:0)
  assert.equal(f.s.read().canStop,false)
  assert.equal(f.s.transaction,null)
  assert.deepEqual(f.actions(),[])
})

for(const edge of ['exact','wrong ID','stale end','disputed'])test('Finishing overtakes a queued end · '+edge,t=>{
  const f=fixture(t,edge==='disputed')
  f.tick();f.status('Finishing')
  assert.equal(f.s.read().canStart,false)
  f.stop(edge==='wrong ID'?303:302,edge==='stale end'?-5000:-1500)
  assert.equal(f.s.read().canStart,false)
  f.tick();f.status('Preparing')
  assert.equal(f.s.read().canStart,edge==='exact')
  assert.equal(f.s.read().canStop,false)
  assert.deepEqual(f.actions(),[])
})

for(const event of ['new profile','new enrollment','corrupt marker','legacy'])test('Saved reference provenance · '+event,t=>{
  const f=fixture(t)
  const file=join(f.dir,'session.json')
  const data=JSON.parse(fs.readFileSync(file,'utf8'))
  const {version,digest,referenceKey,...base}=data
  assert.equal(version,1)
  assert.equal(digest,require('node:crypto').createHash('sha256').update(JSON.stringify([1,'TEST','LAB',base])).digest('hex'))
  assert.deepEqual(base.issued,{id:302,t:base.issued.t,unsupportedStop:false,verifyAfter:base.issued.t})
  assert.equal(f.store.load().issued.inferred,true)
  if(event==='legacy'){
    fs.writeFileSync(file,JSON.stringify({version,...base,digest}))
    f.restart()
    assert.equal(f.s.issued.inferred,undefined)
    f.sample();f.tick();f.status()
    assert.equal(f.s.read().canStop,true)
    f.revoke()
    assert.equal(f.s.read().canStop,false)
  }else{
    if(event==='corrupt marker')fs.writeFileSync(file,JSON.stringify({...data,referenceKey:'bad'}))
    const other=event==='new profile'?f.open('b'.repeat(64),'a'.repeat(64)):
      event==='new enrollment'?f.open(undefined,'b'.repeat(64)):f.store
    assert.equal(other.load().hold,true)
    assert.equal(other.load().issued,null)
  }
  assert.deepEqual(f.actions(),[])
})

for(const edge of ['idle only','revoked','legacy','exact after restart'])test('No idle shortcut · '+edge,t=>{
  const f=fixture(t)
  if(edge==='legacy'){
    const {inferred,...issued}=f.store.load().issued
    f.store.save({issued,hold:false,stoppedAt:null})
    f.restart()
  }
  f.tick();f.status('Finishing')
  if(edge==='idle only'){f.tick(16000);f.status('Finishing')}
  if(edge==='revoked')f.revoke()
  if(edge==='exact after restart')f.restart()
  if(edge!=='idle only')f.stop(302,edge==='exact after restart'?-3500:-1500)
  f.tick();f.status('Preparing')
  assert.equal(f.s.read().canStart,edge==='exact after restart')
  assert.equal(f.s.read().canStop,false)
  assert.deepEqual(f.actions(),[])
})

test('A disputed reference still requires newer active status and matching meters',t=>{
  const f=fixture(t,true)
  f.series(10)
  assert.equal(f.s.read().canStop,false)
  f.tick();f.status()
  assert.equal(f.s.read().canStop,true)
  f.revoke()
  assert.equal(f.s.read().canStop,false)
  assert.deepEqual(f.actions(),[])
})

test('An interrupted explicit Stop is never retried when a new pair restores control',async t=>{
  const f=fixture(t)
  f.sample();f.tick();f.status()
  const done=assert.rejects(f.s.write(false))
  f.s.detach()
  await done
  assert.equal(f.actions().length,1)
  f.restart(true)
  f.tick();f.status();f.tick();f.sample()
  assert.equal(f.s.read().canStop,true)
  assert.equal(f.actions().length,1)
})

for(const reason of ['future meter','revoked','expired during read','changed history'])test('No two-proof recovery · '+reason,t=>{
  const f=fixture(t)
  f.sample(302,reason==='future meter'?500:0)
  f.tick()
  if(reason==='revoked')f.revoke()
  if(reason==='changed history')f.store.saveHistory({stop:f.s.now(),ended:[302],refused:null})
  if(reason==='expired during read'){
    const load=f.s.recovery.load
    f.s.recovery.load=()=>{const data=load();f.tick(31000);return data}
  }
  f.status()
  assert.equal(f.s.transaction,null)
  assert.equal(f.s.read().canStop,false)
  assert.deepEqual(f.actions(),[])
})

test('An older saved meter ID keeps its safeguards through a dispute and restart',async t=>{
  const f=fixture(t)
  const {inferred,...issued}=f.store.load().issued
  f.store.save({issued,hold:false,stoppedAt:null})
  f.restart();f.sample();f.tick();f.status();f.tick();f.status('Preparing')
  f.restart();f.tick();f.status();f.tick();f.sample()
  f.revoke()
  const request=f.s.write(false)
  if(f.actions().length)f.s.detach()
  await assert.rejects(request)
  assert.deepEqual(f.actions(),[])
})

for(const change of ['binding','enrollment'])test('Recheck '+change+' after the last journal read',async t=>{
  const f=fixture(t)
  f.sample();f.tick();f.status()
  assert.equal(f.s.read().canStop,true)
  const load=f.s.recovery.load
  f.s.recovery.load=()=>{
    const record=load()
    if(change==='binding')f.s.bindingCurrent=()=>false
    else f.revoke()
    return record
  }
  const request=f.s.write(false)
  if(f.actions().length)f.s.detach()
  await assert.rejects(request)
  assert.deepEqual(f.actions(),[])
})
