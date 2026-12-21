'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {fixture}=require('./paused-lab.cjs')
const {join}=require('node:path')
const {homeValue}=require(join(process.env.TELTO_PACKAGE||join(__dirname,'..'),'lib/station'))

// 0.2.1 persisted the completed Stop alone. No Preparing witnessed the
// subsequent refusal, so the fresh meter ID is never a target for Stop.
function stopped(){
  const f=fixture(null,{stoppedOnly:true})
  f.s.recovery.load=()=>f.saved
  assert.deepEqual(f.s.history,{stop:f.saved.stoppedAt,ended:[301],refused:null})
  return f
}

test('A recorded Stop without a refusal permits one fresh paired Start only after mode verification',async()=>{
  const f=stopped()
  assert.equal(homeValue(f.s.read(),'on'),false)
  assert.equal(f.s.read().resume,'new')
  assert.equal(f.s.read().canStop,false)
  await assert.rejects(f.s.write(false))
  await assert.rejects(f.s.write(true,()=>false))
  assert.deepEqual(f.actions(),[])
  const home=f.s.write(true)
  assert.deepEqual(f.sent.at(-1)[3].key,['PlugAndChargeNoAuth'])
  await assert.rejects(f.s.write(true),/busy/)
  f.cfg()
  const cmd=f.actions()[0]
  assert.equal(cmd[2],'RemoteStartTransaction')
  f.ack()
  assert.equal(f.s.read().canStop,false)
  assert.equal(f.saved.issued,null)
  f.tick()
  const started=f.start(cmd[3].idTag)
  assert.equal(started.idTagInfo.status,'Accepted')
  assert.ok(![301,302].includes(started.transactionId))
  f.status('Charging')
  await home
  assert.equal(f.saved.issued.id,started.transactionId)
  assert.equal(f.s.read().canStop,true)
  assert.equal(f.actions().length,1)
})

for(const change of ['erased','added','mutated','replaced','failed','session','after save','before send','slow read','expired','off','mode','disconnect','revoke','power','energy','reference']){
  test('Cancel fresh post-charge request on '+change+' before transmission',async()=>{
    const f=stopped(),s=f.s,db=s.recovery
    assert.equal(s.read().resume,'new')
    if(change==='slow read'){
      f.tick(28800)
      const read=db.readHistory
      db.readHistory=()=>{if(s.pending)f.tick(300);return read()}
    }
    const request=assert.rejects(s.write(true))
    const q=f.sent.at(-1)
    const different={...s.history,ended:[301,303]}
    if(change==='erased')f.lose()
    if(change==='added')db.readHistory=()=>different
    if(change==='mutated')s.history.ended.push(303)
    if(change==='replaced'){s.history=different;db.saveHistory(different)}
    if(change==='failed')db.readHistory=()=>{throw Error('unreadable')}
    if(change==='session')db.load=()=>({...f.saved,hold:true})
    if(change==='after save'){
      const save=db.save
      db.save=value=>{save(value);f.lose()}
    }
    if(change==='before send'){
      const publish=s.publish.bind(s)
      s.publish=()=>{if(s.pending)f.lose();publish()}
    }
    if(change==='expired')f.tick(6500)
    if(change==='off')await assert.rejects(s.write(false))
    if(change==='disconnect')s.detach()
    if(change==='revoke')f.revoke()
    if(change==='power'){f.tick();f.sample(302,'1')}
    if(change==='energy'){f.tick();f.sample(302,'0','121')}
    if(change==='reference'){f.tick();f.sample(303)}
    if(change!=='disconnect')f.cfg(change==='mode'?'1':'2',q)
    await request
    assert.deepEqual(f.actions(),[])
    assert.equal(f.saved.issued,null)
  })
}

test('Conflicting history never confers a new Start or ownership of an unknown ID',async()=>{
  for(const change of ['ended','different refusal','wrong stop','empty','unreadable','no reader']){
    const f=stopped(),s=f.s
    if(change==='ended')s.history.ended.push(302)
    if(change==='different refusal')s.history.refused={id:303,t:s.plugStoppedAt+1,key:'x'}
    if(change==='wrong stop')s.history.stop--
    if(change==='empty')s.history.ended=[]
    if(change==='unreadable')s.historyFailed=true
    if(change==='no reader')delete s.recovery.readHistory
    assert.equal(s.read().canStart,false,change)
    await assert.rejects(s.write(true))
    assert.deepEqual(f.actions(),[])
  }
})

test('A station-originated end of the corroborated stream clears the mismatch without a remote Stop',async()=>{
  const f=stopped(),s=f.s
  f.tick()
  f.stop(302)
  assert.equal(s.meterReference,false)
  assert.deepEqual(s.history.ended,[302,301])
  assert.equal(s.read().canStart,false)
  assert.equal(s.read().canStop,false)
  f.tick();f.status('Finishing')
  assert.equal(s.read().canStart,true)
  assert.equal(s.read().resume,undefined)
  assert.equal(f.saved.issued,null)
  assert.deepEqual(f.actions(),[])
  f.tick()
  assert.equal(f.start().idTagInfo.status,'Invalid')
  assert.equal(f.saved.issued,null)
})

test('Only a fresh, consistent terminal event can retire a previously unowned stream',()=>{
  for(const change of ['other ID','other register','stale','future','other reason','history','reference','incomplete','busy','uncertain','disabled']){
    const f=stopped(),s=f.s
    f.tick()
    const data={transactionId:302,meterStop:120,timestamp:s.iso()}
    if(change==='other ID')data.transactionId=301
    if(change==='other register')data.meterStop++
    if(change==='stale')data.timestamp=new Date(s.pauseEvidence.t-1).toISOString()
    if(change==='future')data.timestamp=new Date(s.now()+1000).toISOString()
    if(change==='other reason')data.reason='EmergencyStop'
    if(change==='history')f.lose()
    if(change==='reference')f.sample(501)
    if(change==='incomplete')s.pauseEvidence=null
    if(change==='busy')s.changingMode=true
    if(change==='uncertain')s.suspendWrites()
    if(change==='disabled')f.revoke()
    f.call('StopTransaction',data)
    assert.equal(s.meterReference,true,change)
    assert.deepEqual(s.history.ended,[301],change)
    assert.deepEqual(f.actions(),[])
  }
})

// Keep the listener alive across a real change of transport. A new Station
// would forget the in-memory meter conflict and hide this regression.
async function reconnect({change,early}={}){
  const f=stopped(),s=f.s
  const initial=assert.rejects(s.write(true),/rejected/)
  f.cfg();f.reply({status:'Rejected'});await initial
  assert.equal(s.read().canStop,false)
  early?.(f)
  s.suspendWrites()
  if(change!=='same socket'){
    s.detach()
    f.connect()
  }else s.transportUncertain=false
  f.tick();f.boot()
  if(change==='second boot'){f.tick();f.boot()}
  if(change==='boot second')f.status('Preparing')
  f.tick()
  const native=()=>f.call('Authorize',{idTag:'DEFAULT'}).idTagInfo.status
  assert.equal(native(),'Invalid')
  f.status('Preparing')
  assert.equal(s.read().canStart,false)
  assert.equal(s.read().canStop,false)
  const first=s.iso()
  if(change==='meter')f.sample()
  if(change==='other meter')f.sample(999,'1200')
  if(change==='without id')f.sample(null)
  if(change==='pause')f.status()
  if(change==='fault')f.status('Faulted')
  if(change==='bad status')f.call('StatusNotification',{connectorId:1,status:'Faulted',errorCode:'GroundFailure',timestamp:'unknown'})
  if(change==='unknown end')f.stop(777)
  if(change==='start')f.start()
  if(change==='unavailable')f.status('Unavailable')
  f.tick(change==='too close'?1000:55000)
  if(change==='same timestamp')f.call('StatusNotification',{connectorId:1,status:'Preparing',timestamp:first,errorCode:'NoError'})
  else f.status('Preparing')
  assert.equal(f.actions().length,1)
  assert.equal(s.read().canStop,false)
  assert.equal(f.saved.issued,null)
  return {f,s,native}
}

test('Two fresh Preparing reports on a new connection allow only a fresh paired request',async()=>{
  const {f,s,native}=await reconnect()
  assert.equal(s.read().canStart,true)
  assert.equal(s.read().sessionMismatch,false)
  assert.equal(s.meterReference,true)
  assert.equal(native(),'Invalid')
  const on=s.write(true)
  assert.deepEqual(f.sent.at(-1)[3].key,['PlugAndChargeNoAuth'])
  f.cfg()
  const cmd=f.actions()[1]
  assert.equal(cmd[2],'RemoteStartTransaction')
  assert.notEqual(cmd[3].idTag,f.actions()[0][3].idTag)
  assert.equal(s.read().canStop,false)
  f.ack();f.tick()
  const tx=f.start(cmd[3].idTag)
  assert.equal(tx.idTagInfo.status,'Accepted')
  assert.ok(![301,302].includes(tx.transactionId))
  f.status('SuspendedEV')
  await on
  assert.equal(s.read().canStop,true)
  assert.equal(f.actions().length,2)
})

for (const change of ['same socket','second boot','too close','same timestamp','meter','other meter',
  'without id','pause','fault','bad status','unavailable','unknown end','start'])
  test('An old meter reference stays blocked on '+change,async()=>{
    const {s,f}=await reconnect({change})
    assert.equal(s.read().canStart,false)
    await assert.rejects(s.write(true))
    assert.equal(f.actions().length,1)
  })

for(const change of ['old evidence','unsettled power','different reference','conflicting history','held'])
  test('Preparing cannot supersede '+change,async()=>{
    const {s,f}=await reconnect({early:f=>{
      if(change==='old evidence')f.tick(50000)
      if(change==='unsettled power')f.sample(302,'8000')
      if(change==='different reference')f.sample(999)
      if(change==='conflicting history')f.s.history.ended.push(302)
      if(change==='held')f.s.hold=true
    }})
    assert.equal(s.read().canStart,false)
    assert.equal(f.actions().length,1)
  })

for(const change of ['denied','disconnect','meter','new status','expired','mode','history','held','after save'])
  test('Before a new Home command after Preparing, abort on '+change,async()=>{
    const {s,f}=await reconnect()
    assert.equal(s.read().canStart,true)
    const on=assert.rejects(s.write(true))
    const q=f.sent.at(-1)
    if(change==='denied')f.revoke()
    if(change==='disconnect')s.detach()
    if(change==='meter')f.sample()
    if(change==='new status')f.status('Finishing')
    if(change==='expired')f.tick(6500)
    if(change==='history')f.lose()
    if(change==='held')s.recovery.load=()=>({...f.saved,hold:true})
    if(change==='after save'){
      const save=s.recovery.save
      s.recovery.save=v=>{save(v);f.lose()}
    }
    if(change!=='disconnect')f.cfg(change==='mode'?'1':'2',q)
    await on
    assert.equal(f.actions().length,1)
    assert.equal(f.saved.issued,null)
  })

test('Boot-second Preparing is ignored and a stable series keeps Start available without a retry',async()=>{
  const {f,s}=await reconnect({change:'boot second'})
  for(let i=0;i<8;i++){
    assert.equal(s.read().canStart,true)
    f.tick(1000);f.status('Preparing')
    assert.equal(s.read().canStart,true)
    f.tick(54000);f.status('Preparing')
  }
  assert.equal(f.actions().length,1)
  f.tick(90000)
  assert.equal(s.read().canStart,false)
  f.status('Preparing')
  assert.equal(s.read().canStart,false)
  f.tick(16000);f.status('Preparing')
  assert.equal(s.read().canStart,true)
})

for(const change of ['undated','future','meter without energy','old meter','other connector state','expired','slow save'])
  test('After dispatch on a new socket, invalidate the grant on '+change,async()=>{
    const {s,f}=await reconnect()
    if(['expired','slow save'].includes(change))f.tick(89800)
    const on=assert.rejects(s.write(true))
    f.cfg();f.ack()
    const tag=f.actions()[1][3].idTag
    const row={connectorId:1,status:'Preparing',errorCode:'NoError'}
    if(change==='undated')f.call('StatusNotification',row)
    if(change==='future')f.call('StatusNotification',{...row,timestamp:new Date(s.now()+5000).toISOString()})
    if(change==='old meter')f.sample()
    if(change==='meter without energy')f.call('MeterValues',{connectorId:1,transactionId:302,
      meterValue:[{timestamp:s.iso(),sampledValue:[{measurand:'Power.Active.Import',unit:'W',value:'0'}]}]})
    if(change==='other connector state')f.status('Finishing')
    if(change==='expired')f.tick()
    if(change==='slow save'){
      const save=s.recovery.save
      s.recovery.save=v=>{save(v);if(v.issued)f.tick(300)}
    }else assert.equal(f.call('Authorize',{idTag:tag}).idTagInfo.status,'Invalid')
    assert.equal(f.start(tag).idTagInfo.status,'Invalid')
    if(s.pending)f.tick(7000)
    await on
    assert.equal(s.read().canStop,false)
    assert.equal(f.saved.issued,null)
    assert.equal(f.actions().length,2)
  })

for(const change of ['missing time','future time','boot time','valid'])
  test('Available after reconnect with '+change+' and the old meter conflict',()=>{
    const f=stopped()
    const stop=f.saved.stoppedAt
    f.s.detach();f.connect();f.tick();f.boot()
    const boot=f.s.iso()
    f.tick(2000)
    const timestamp=change==='missing time'?undefined:change==='future time'?
      new Date(f.s.now()+1000).toISOString():change==='boot time'?boot:f.s.iso()
    f.call('StatusNotification',{connectorId:1,status:'Available',timestamp,errorCode:'NoError'})
    f.tick(2000);f.status('Preparing')
    assert.equal(f.s.plugStoppedAt,change==='valid'?null:stop)
    assert.equal(f.start().idTagInfo.status,change==='valid'?'Accepted':'Invalid')
    assert.deepEqual(f.actions(),[])
  })

test('Delayed Preparing reports cannot qualify a pair when the first source time has expired',()=>{
  const f=stopped()
  f.s.detach();f.connect();f.tick();f.boot()
  const t=f.s.now()
  const report=seconds=>f.call('StatusNotification',{connectorId:1,status:'Preparing',
    timestamp:new Date(t+seconds*1000).toISOString(),errorCode:'NoError'})
  f.tick(111000);report(1);f.tick(20000);report(51)
  assert.equal(f.s.read().canStart,false)
  assert.deepEqual(f.actions(),[])
})

for (const gap of ['one quiet','two quiet','expired','changed meter','intervening request','wrong station']){
  test('An interrupted handshake preserves only a bounded exclusion, '+gap,async()=>{
    const f=stopped(),s=f.s
    const original=assert.rejects(s.write(true),/rejected/)
    f.cfg();f.reply({status:'Rejected'});await original
    s.suspendWrites();s.detach()
    for(let n=0;n<(gap==='two quiet'?2:1);n++){
      f.connect();f.tick(gap==='expired'?120000:20000)
      if(gap==='changed meter')f.sample()
      if(gap==='intervening request')f.call('Authorize',{idTag:'DEFAULT'})
      if(gap==='wrong station')f.call('BootNotification',{chargePointVendor:'Teltonika',
        chargePointModel:'EVC121',chargePointSerialNumber:'OTHER'})
      assert.equal(s.read().canStart,false)
      assert.equal(s.read().canStop,false)
      s.detach()
    }
    f.connect();f.tick();f.boot()
    f.tick();f.status('Preparing')
    assert.equal(s.read().canStart,false)
    f.tick(16000);f.status('Preparing')
    assert.equal(s.read().canStart,gap.endsWith('quiet'))
    assert.equal(s.read().canStop,false)
    assert.equal(f.saved.issued,null)
    assert.equal(f.actions().length,1)
    s.detach()
  })
}
