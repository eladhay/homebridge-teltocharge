'use strict'

const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {homeValue}=require(join(process.env.TELTO_PACKAGE||join(__dirname,'..'),'lib/station'))
const {fixture}=require('./paused-lab.cjs')

// Reproduce the second reconnect on a fresh insertion. Only the saved
// issuance is available when the station reports the end of that charge.
function completed({beforeStop,offset=0,reason}={}){
  const f=fixture()
  f.s.recovery.load=()=>f.saved
  f.tick();f.status('Available');f.tick();f.status('Preparing');f.tick()
  const first=f.start()
  assert.equal(first.idTagInfo.status,'Accepted')
  f.tick();f.status('SuspendedEV');f.tick(20000);f.boot();f.tick()
  assert.equal(f.s.transaction,null)
  assert.equal(f.s.issued.id,first.transactionId)
  beforeStop?.(f)
  const ended=first.transactionId
  const timestamp=new Date(f.s.now()+offset).toISOString()
  f.call('StopTransaction',{transactionId:ended,meterStop:120,timestamp,reason})
  assert.equal(f.saved.issued,null)
  assert.equal(f.s.history.ended[0],ended)
  assert.equal(f.s.history.refused,null)
  return Object.assign(f,{ended})
}
function pause(f,ref){
  f.tick(2000);f.status();f.tick(5000);f.sample(ref)
  f.tick(16000);f.sample(ref);f.tick();f.status();f.tick(15000);f.sample(ref);f.tick()
  assert.equal(homeValue(f.s.read(),'on'),false)
  assert.equal(f.s.read().canStop,false)
  assert.deepEqual(f.actions(),[])
}

for(const [status,delay] of [[null,0],['Preparing',0],['Preparing',2000],
  ['Finishing',0],['Finishing',2000],['SuspendedEVSE',0],['SuspendedEVSE',2000]]){
  test('A later declined Start after a known Stop can be matched with '+(status??'no connector report')+' +'+delay+' ms',()=>{
    const f=completed()
    if(delay)f.tick(delay)
    if(status)f.status(status)
    f.tick(7000-delay)
    const next=f.start()
    assert.equal(next.idTagInfo.status,'Invalid')
    assert.equal(f.s.history.refused?.id,next.transactionId)
    assert.equal(f.s.history.stop,f.saved.stoppedAt)
    assert.deepEqual(f.start(),next)
    assert.equal(f.s.read().resume,undefined)
    const offset=f.sent.length
    pause(f,next.transactionId)
    assert.deepEqual(f.sent.slice(offset).map(frame=>frame[3].key),[['StopTransactionOnInvalidId']])
    assert.equal(f.s.read().resume,undefined)
    f.cfg('0')
    assert.equal(f.s.read().resume,'matched')
    assert.equal(f.s.read().canStart,true)
    assert.deepEqual(f.actions(),[])
  })
}

for(const kind of ['ended','unrelated'])test('No targeted close for '+kind+' meter evidence after a missing Preparing',()=>{
  const f=completed()
  f.tick(7000)
  const refused=f.start()
  assert.equal(f.s.history.refused?.id,refused.transactionId)
  pause(f,kind==='ended'?f.ended:999)
  assert.notEqual(f.s.read().resume,'matched')
  assert.deepEqual(f.actions(),[])
})

for(const [name,setup,fields] of [
  ['equal Start and Stop times',()=>{}],
  ['future Start',f=>f.tick(7000),f=>({timestamp:new Date(f.s.now()+1000).toISOString()})],
  ['stale Stop',f=>f.tick(30000)],
  ['expired monotonic window',f=>{f.tick(7000);f.s.clock=()=>900000}],
  ['another boot',f=>{f.tick();f.boot();f.tick(6000)}],
  ['a different meter register',f=>f.tick(7000),()=>({meterStart:121})],
  ['an earlier Home tag',f=>{f.s.homeTags.set('PRIOR',true);f.tick(7000)},()=>({idTag:'prior'})],
  ['a reservation',f=>f.tick(7000),()=>({reservationId:7})],
  ['no recent Default ID verification',f=>{f.tick(7000);f.s.defaultIdCurrent=()=>false}],
  ['a revoked binding',f=>{f.tick(7000);f.revoke()}],
  ['lost history',f=>{f.tick(7000);f.lose()}],
  ['mutated history',f=>{f.tick(7000);f.s.history.ended.push(410)}],
  ['unreadable history',f=>{f.tick(7000);f.s.recovery.readHistory=()=>{throw Error('disk')}}],
  ['history read exceeds the window',f=>{
    f.tick(7000)
    f.s.recovery.readHistory=()=>{f.tick(30000);return f.s.history}
  }],
  ['a different saved Stop',f=>{f.tick(7000);f.s.recovery.load=()=>({...f.saved,stoppedAt:f.s.now()})}],
  ['a meter reference',f=>{f.tick();f.status();f.tick();f.sample(999);f.tick(5000)}],
  ['an intervening charge',f=>{f.status('Charging');f.status('Preparing');f.tick(7000)}],
  ['an undated status',f=>{f.call('StatusNotification',{connectorId:1,status:'Finishing',errorCode:'NoError'});f.tick(7000)}],
  ['another Stop',f=>{f.tick();f.stop(999);f.tick(6000)}]
])test('No new refusal receipt after '+name,()=>{
  const f=completed()
  setup(f)
  const refused=f.call('StartTransaction',{connectorId:1,idTag:'DEFAULT',meterStart:120,timestamp:f.s.iso(),...fields?.(f)})
  assert.equal(refused.idTagInfo.status,'Invalid')
  assert.equal(f.s.history.refused,null)
  assert.deepEqual(f.actions(),[])
})

test('A delayed Stop retains its original time and cannot establish freshness',()=>{
  const f=completed({offset:-5000})
  assert.equal(f.s.history.stop,f.s.now()-5000)
  f.tick(7000)
  assert.equal(f.start().idTagInfo.status,'Invalid')
  assert.equal(f.s.history.refused,null)
})
test('An explicit disconnect is not a same-cable Stop',()=>{
  const f=completed({reason:'EVDisconnected'})
  f.tick(7000)
  assert.equal(f.start().idTagInfo.status,'Invalid')
  assert.equal(f.s.history.refused,null)
})
test('A held call and its retry cannot be promoted to a declined session',()=>{
  const f=completed()
  f.tick(7000)
  const frame=[2,'held','StartTransaction',{connectorId:1,idTag:'DEFAULT',meterStart:120,timestamp:f.s.iso()}]
  const reply=f.s.receive(frame,f.s.now()-1000)
  f.s.paused.receive(frame,reply,false)
  assert.equal(reply[2].idTagInfo.status,'Invalid')
  assert.deepEqual(f.start(),reply[2])
  f.tick()
  assert.equal(f.start().idTagInfo.status,'Invalid')
  assert.equal(f.s.history.refused,null)
})
test('An earlier pre-identification rejection cannot be claimed by the same coordinates',()=>{
  const f=completed({beforeStop:f=>{
    f.s.verified=false
    const p={connectorId:1,idTag:'DEFAULT',meterStart:120,timestamp:new Date(f.s.now()+7000).toISOString()}
    assert.equal(f.call('StartTransaction',p),'SecurityError')
    f.boot()
  }})
  f.tick(7000)
  assert.equal(f.start('default'),'SecurityError')
  assert.equal(f.s.history.refused,null)
})
test('Only the first eligible reply is retained and its replay across a boot remains Invalid',()=>{
  const f=completed()
  f.tick(7000)
  const first={connectorId:1,idTag:'DEFAULT',meterStart:120,timestamp:f.s.iso()}
  const refused=f.call('StartTransaction',first)
  f.tick()
  const second=f.start()
  assert.equal(second.idTagInfo.status,'Invalid')
  assert.notEqual(second.transactionId,refused.transactionId)
  assert.equal(f.s.history.refused?.id,refused.transactionId)
  f.tick();f.boot()
  assert.deepEqual(f.call('StartTransaction',first),refused)
  assert.equal(f.s.history.refused.id,refused.transactionId)
  assert.deepEqual(f.actions(),[])
})
test('A failed refusal write blocks matched recovery',()=>{
  const f=completed()
  f.s.recovery.saveHistory=()=>{throw Error('disk')}
  f.tick(7000)
  const refused=f.start()
  assert.equal(refused.idTagInfo.status,'Invalid')
  assert.equal(f.s.history,null)
  assert.equal(f.s.historyFailed,true)
  pause(f,refused.transactionId)
  assert.notEqual(f.s.read().resume,'matched')
})
test('Only a paired On can close the exact newly declined ID and request a fresh session',async()=>{
  const f=completed()
  f.tick(7000)
  const refused=f.start()
  pause(f,refused.transactionId)
  f.cfg('0')
  await assert.rejects(f.s.write(false))
  assert.deepEqual(f.actions(),[])
  const on=f.s.write(true)
  assert.deepEqual(f.actions(),[])
  f.cfg()
  assert.deepEqual(f.actions().map(x=>x.slice(2)),[
    ['RemoteStopTransaction',{transactionId:refused.transactionId}]])
  f.ack()
  assert.equal(f.actions().length,1)
  f.tick();f.stop(refused.transactionId)
  assert.equal(f.actions().length,1)
  f.tick();f.status('Finishing')
  assert.equal(f.actions()[1][2],'RemoteStartTransaction')
  const tag=f.actions()[1][3].idTag
  f.ack();f.tick()
  const fresh=f.start(tag)
  assert.equal(fresh.idTagInfo.status,'Accepted')
  assert.ok(![f.ended,refused.transactionId].includes(fresh.transactionId))
  f.status('Charging')
  await on
  assert.equal(homeValue(f.s.read(),'on'),true)
  assert.equal(f.s.read().canStop,true)
})
test('Missing evidence logs only bounded categories',()=>{
  const f=completed()
  const previous=f.logs.length
  f.tick(30000)
  for(let i=0;i<5;i++){
    f.tick()
    assert.equal(f.start('UNLOGGABLE').idTagInfo.status,'Invalid')
  }
  assert.deepEqual(f.logs.slice(previous),['Paused session check: decline lacks a recent matching Stop or Preparing.'])
})

test('A delayed 49-hour old end does not renew pause recovery on reconnect',()=>{
  const f=fixture()
  f.s.recovery.load=()=>f.saved
  f.tick(); f.status('Available'); f.tick(); f.status('Preparing'); f.tick()
  const tx=f.start()
  assert.equal(tx.idTagInfo.status,'Accepted')
  f.tick()
  const ended=f.s.iso()
  f.tick(49*3600*1000)
  f.boot()
  f.tick()
  f.call('StopTransaction',{transactionId:tx.transactionId,meterStop:120,timestamp:ended})
  assert.equal(f.s.history.stop,Date.parse(ended))
  f.tick(); f.status(); f.tick(4000); f.sample(773)
  f.tick(16000); f.sample(773); f.tick(); f.status(); f.tick(15000); f.sample(773)
  assert.equal(f.s.read().canStart,false)
  assert.equal(f.s.read().displayStopped,false)
  assert.deepEqual(f.actions(),[])
})

test('A refusal from an earlier cable cannot block a later exact queued end',()=>{
  const f=fixture()
  f.s.recovery.load=()=>f.saved
  const prior=f.s.history.refused.id
  f.tick(); f.status('Available'); f.tick(); f.status('Preparing'); f.tick()
  const current=f.start()
  assert.equal(current.idTagInfo.status,'Accepted')
  f.tick()
  const timestamp=f.s.iso()
  f.tick(5000); f.boot(); f.tick(); f.status('Preparing')
  f.call('StopTransaction',{transactionId:current.transactionId,meterStop:130,timestamp})
  assert.equal(f.s.hold,false)
  assert.equal(f.s.history.ended[0],current.transactionId)
  assert.ok(f.s.history.ended.includes(prior))
  assert.equal(f.s.history.refused,null)
  f.tick()
  f.status('Preparing')
  assert.equal(f.s.read().canStart,true)
  assert.deepEqual(f.actions(),[])
})
