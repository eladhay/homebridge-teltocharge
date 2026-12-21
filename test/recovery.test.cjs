'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {tmpdir}=require('node:os')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {Station}=require(join(root,'lib','station.js'))
const {createRecovery}=require(join(root,'lib','recovery.js'))
const {nativeMode}=require(join(root,'lib','native.js'))
const {diagnostics}=require(join(root,'lib','diagnostics.js'))

// These fixtures create only private disposable state. The OCPP peer is an
// array of frames and the clock never controls a real device or scheduler.
function fixture(t) {
  const dir=fs.mkdtempSync(join(tmpdir(),'telto-recovery-'))
  const path=join(dir,'session.json')
  const serial='LAB-123', identity='TEST-ONLY'
  const sent=[]
  let seq=0, issued=400, ms=0, station
  const now=()=>Date.parse('2026-12-18T01:00:00Z')+ms
  const stamp=(offset=0)=>new Date(now()+offset).toISOString()
  const tick=(n=1000)=>{ms+=n;station.tick()}
  const call=(name,data)=>station.receive([2,String(++seq),name,data])[2]
  const auth=()=>call('Authorize',{idTag:'SAMPLE-TAG'}).idTagInfo.status
  const start=()=>call('StartTransaction',{connectorId:1,timestamp:stamp(),meterStart:12,idTag:'SAMPLE-TAG'})
  const stop=(id=401)=>call('StopTransaction',{transactionId:id,timestamp:stamp(),meterStop:22})
  const status=(name='Charging',options={})=>call('StatusNotification',{
    connectorId:1,status:name,errorCode:'NoError',timestamp:stamp(),...options})
  const sample=(offset=0)=>({timestamp:stamp(offset),sampledValue:[{value:'15',context:'Trigger'}]})
  const meter=(transactionId=401,meterValue=[sample()])=>call('MeterValues',{connectorId:1,transactionId,meterValue})
  const store=()=>createRecovery(dir,identity,serial)
  function boot(id=serial) {
    station.attach(f=>sent.push(f))
    return call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',
      chargePointSerialNumber:id}).status
  }
  function restart(overrides={}) {
    station?.detach()
    station=new Station({serial,manual:true,plugAndCharge:true,makeTag:()=>'HOME-TAG',
      makeTransaction:()=>++issued,now,clock:()=>ms,recovery:store(),...overrides})
    assert.equal(boot(),'Accepted')
  }
  function open() {
    status('Preparing')
    assert.deepEqual(start(),{transactionId:401,idTagInfo:{status:'Accepted'}})
    status()
    assert.equal(station.read().canStop,true)
    tick()
  }
  t.after(()=>{station?.detach();fs.rmSync(dir,{recursive:true,force:true})})
  restart()
  return {dir,path,sent,store,stamp,tick,auth,start,stop,status,sample,meter,boot,restart,open,
    get station(){return station}}
}

// The socket interval starts before BootNotification. Its first tick can
// fall on either side of the one-second delay for a native mode query.
for (const first of ['MeterValues','GetConfiguration']) {
  test('A card-free restart waits for both reports when '+first+' comes first',async t=>{
    const lab=fixture(t)
    lab.open()
    lab.restart({plugAndCharge:false})
    const {station,sent,status,tick,meter}=lab
    const binding={manual:true,nativeNoAuth:true,allowDefaultId:true}
    const send=frame=>sent.push(frame)
    const native=nativeMode(binding,station,send,{info(){},warn(){}})
    const poll=diagnostics(binding,station,send)
    native.boot()
    poll.boot()
    status()
    const queries=first==='MeterValues'?[first,'GetConfiguration']:[first,'MeterValues']
    for(const [i,kind] of queries.entries()) {
      tick(i===0&&first==='MeterValues'?990:1000)
      native.tick()
      poll.tick({busy:native.busy})
      assert.equal(sent.length,i+1)
      assert.equal(station.read().canStop,false)
      if(kind==='MeterValues'){
        assert.deepEqual(sent[i].slice(2),['TriggerMessage',{requestedMessage:'MeterValues',connectorId:1}])
        meter()
      }else{
        const key='PlugAndChargeNoAuth'
        assert.deepEqual(sent[i].slice(2),['GetConfiguration',{key:[key]}])
        native.receive([3,sent[i][1],{configurationKey:[{key,value:'2',readonly:false}]}])
      }
      assert.equal(station.read().canStop,i===1)
      assert.equal(station.read().canStart,false)
    }
    assert.equal(sent.length,2)
    const stop=station.write(false)
    assert.deepEqual(sent[2].slice(2),['RemoteStopTransaction',{transactionId:401}])
    station.receive([3,sent[2][1],{status:'Accepted'}])
    tick()
    lab.stop()
    status('Finishing')
    await stop
    assert.equal(sent.length,3)
  })
}

for (const restart of [false,true]) {
  for (const state of ['Charging','SuspendedEV','SuspendedEVSE']) {
    test((restart?'Restart':'Reconnect')+' needs both fresh proofs for '+state,async t=>{
      const lab=fixture(t)
      lab.open()
      if (restart) lab.restart()
      else lab.boot()
      const {station,sent,status,meter,tick,stop}=lab
      assert.equal(station.needsRecovery,true)
      assert.equal(lab.auth(),'Invalid')
      assert.equal(station.transaction,null)
      tick()
      if (restart) status(state)
      else meter()
      assert.equal(station.read().canStop,false)
      await assert.rejects(station.write(false),/unconfirmed/)
      if (restart) meter()
      else status(state)
      assert.equal(station.needsRecovery,false)
      assert.equal(station.transaction.recovered,true)
      assert.equal(station.read().canStop,true)
      assert.equal(station.read().inUse,state==='Charging')
      assert.deepEqual(sent,[])
      const command=station.write(false)
      assert.deepEqual(sent[0].slice(2),['RemoteStopTransaction',{transactionId:401}])
      station.receive([3,sent[0][1],{status:'Accepted'}])
      tick()
      stop()
      status('Finishing')
      await command
      assert.equal(sent.length,1)
      assert.equal(lab.store().load().issued,null)
    })
  }
}

test('A paused car with an unmatched meter session stays uncertain until fresh idle evidence',async t=>{
  const lab=fixture(t)
  lab.status('SuspendedEVSE')
  assert.equal(lab.station.read().uncertain,false)
  lab.meter(707)
  const state=lab.station.read()
  assert.equal(state.uncertain,true)
  assert.equal(state.canStart,false)
  assert.equal(state.canStop,false)
  assert.equal(state.inUse,false)
  for (const on of [true,false]) await assert.rejects(lab.station.write(on))
  assert.deepEqual(lab.sent,[])
  lab.tick()
  lab.status('Charging')
  assert.equal(lab.station.read().inUse,true)
  assert.equal(lab.station.read().uncertain,true)
  lab.tick()
  lab.status('Available')
  assert.equal(lab.station.read().uncertain,false)
  assert.equal(lab.station.read().on,false)
})

test('A meter reference alone cannot create an ID or grant native charging',async t=>{
  const lab=fixture(t)
  lab.status()
  lab.meter()
  assert.equal(lab.station.needsRecovery,false)
  await assert.rejects(lab.station.write(false),/unconfirmed/)
  assert.equal(lab.auth(),'Invalid')
  assert.equal(lab.start().idTagInfo.status,'Invalid')
  assert.deepEqual(lab.sent,[])
})

test('Old, mixed, empty, non-measurement and untimestamped reports cannot restore Stop',t=>{
  const lab=fixture(t)
  const {status,meter,sample,stamp,tick}=lab
  lab.open()
  lab.restart()
  status()
  for (const rows of [[],[{}],[sample(-1)],[sample(6000)],[sample(),sample(-1)],
    [{timestamp:stamp(),sampledValue:[]}],
    [{timestamp:stamp(),sampledValue:[{value:'0',context:'Transaction.End'}]}],
    [{timestamp:stamp(),sampledValue:[{value:'n/a'}]}]]) {
    meter(401,rows)
    assert.equal(lab.station.read().canStop,false)
  }
  meter(null)
  assert.equal(lab.station.read().canStop,false)
  tick(31000)
  meter()
  assert.equal(lab.station.read().canStop,false)
  status('Charging',{timestamp:undefined})
  assert.equal(lab.station.read().canStop,false)
  tick(31000)
  status()
  assert.equal(lab.station.read().canStop,false)
  meter()
  assert.equal(lab.station.read().canStop,true)
})

test('Stale candidates, a new boot, wrong serial and inspection mode cannot inherit authority',t=>{
  const lab=fixture(t)
  lab.open()
  lab.restart()
  lab.meter()
  assert.equal(lab.boot('WRONG'),'Rejected')
  assert.equal(lab.status(),'SecurityError')
  assert.equal(lab.meter(),'SecurityError')
  lab.boot()
  lab.status()
  assert.equal(lab.station.read().canStop,false)
  lab.restart({manual:false})
  lab.status()
  lab.meter()
  assert.equal(lab.station.transaction,null)
  lab.tick(48*60*60*1000)
  lab.restart()
  lab.status()
  lab.meter()
  assert.equal(lab.station.needsRecovery,false)
  assert.equal(lab.station.read().canStop,false)
  assert.equal(lab.auth(),'Invalid')
  assert.deepEqual(lab.sent,[])
})

for (const conflict of ['different meter','conflict after recovery','Finishing','Preparing','Available','Stop']) {
  test(conflict+' prevents recovery of the old transaction, even across another restart',t=>{
    const lab=fixture(t)
    lab.open()
    lab.restart()
    if (conflict==='different meter') lab.meter(999)
    else if (conflict==='conflict after recovery') {
      lab.status()
      lab.meter()
      assert.equal(lab.station.read().canStop,true)
      lab.meter(999)
    } else if (conflict==='Stop') lab.stop()
    else lab.status(conflict)
    lab.tick()
    lab.status()
    lab.meter()
    assert.equal(lab.station.read().canStop,false)
    lab.restart()
    lab.status()
    lab.meter()
    assert.equal(lab.station.read().canStop,false)
    assert.equal(lab.auth(),'Invalid')
    assert.deepEqual(lab.sent,[])
  })
}

test('An interrupted Stop is never replayed and a refused Stop remains suppressed',async t=>{
  const lab=fixture(t)
  lab.open()
  const interrupted=assert.rejects(lab.station.write(false),/unknown/)
  lab.boot()
  await interrupted
  lab.status()
  lab.meter()
  assert.equal(lab.sent.length,1)
  const declined=assert.rejects(lab.station.write(false),/unsupported/)
  lab.station.receive([4,lab.sent[1][1],'NotSupported','',{}])
  await declined
  lab.restart()
  lab.status()
  lab.meter()
  assert.equal(lab.station.read().canStop,false)
  await assert.rejects(lab.station.write(false))
  assert.equal(lab.sent.length,2)
})

test('A Stop survives a process restart, and equal-time unplug followed by a later replug clears it',t=>{
  const lab=fixture(t)
  lab.open()
  lab.stop()
  lab.restart()
  assert.equal(lab.auth(),'Invalid')
  lab.status('Preparing')
  assert.equal(lab.start().idTagInfo.status,'Invalid')
  lab.status('Available')
  assert.equal(lab.auth(),'Invalid')
  lab.tick()
  lab.status('Preparing')
  assert.equal(lab.auth(),'Accepted')
  assert.equal(lab.start().idTagInfo.status,'Accepted')
  assert.deepEqual(lab.sent,[])
})

test('An observed unplug survives a restart but never grants a native session by itself',t=>{
  const lab=fixture(t)
  lab.open()
  lab.stop()
  lab.status('Available')
  lab.tick(180000)
  lab.restart()
  assert.equal(lab.auth(),'Invalid')
  lab.status('Preparing')
  assert.equal(lab.auth(),'Accepted')
  assert.equal(lab.start().idTagInfo.status,'Accepted')
  assert.deepEqual(lab.sent,[])
})

test('State is private, atomic, binding-specific and never stores a tag, password, identity or serial',t=>{
  const lab=fixture(t)
  lab.open()
  assert.deepEqual(fs.readdirSync(lab.dir),['session.json'])
  assert.equal(fs.statSync(lab.path).mode & 0o777,0o600)
  const contents=fs.readFileSync(lab.path,'utf8')
  assert.doesNotMatch(contents,/SAMPLE-TAG|HOME-TAG|LAB-123|TEST-ONLY|password/i)
  assert.throws(()=>createRecovery(lab.dir,'TEST-ONLY','OTHER').load())
  assert.throws(()=>createRecovery(lab.dir,'OTHER','LAB-123').load())
  assert.throws(()=>new Station({serial:'OTHER',manual:true,recovery:lab.store()}))
  fs.chmodSync(lab.path,0o644)
  assert.throws(()=>lab.store().load())
  fs.chmodSync(lab.path,0o600)
  fs.writeFileSync(lab.path,contents.replace('"id":401','"id":999'))
  assert.throws(()=>lab.restart())
  fs.unlinkSync(lab.path)
  fs.symlinkSync('unrelated',lab.path)
  assert.throws(()=>lab.store().load())
  assert.throws(()=>lab.store().save({issued:null,hold:false,stoppedAt:null}))
  assert.equal(fs.readlinkSync(lab.path),'unrelated')
})

test('A failed state write cannot grant a session',t=>{
  const lab=fixture(t)
  lab.restart({recovery:{load:()=>null,save(){throw Error('storage unavailable')}}})
  lab.status('Preparing')
  assert.equal(lab.start().idTagInfo.status,'Invalid')
  assert.equal(lab.auth(),'Invalid')
  assert.equal(lab.station.recoveryFailed,true)
  assert.equal(lab.station.read().canStart,false)
  assert.equal(lab.station.read().canStop,false)
  assert.deepEqual(lab.sent,[])
})

test('A revoked binding denies new starts immediately while retaining Stop for a known session',async t=>{
  let fresh=true
  const f=fixture(t)
  f.restart({bindingCurrent:()=>fresh})
  f.open()
  fresh=false
  assert.equal(f.station.read().canStop,true)
  f.station.changingMode=true
  f.station.nativeReadFailed=true
  assert.equal(f.station.read().canStop,true)
  f.stop()
  f.tick();f.status('Available')
  f.tick();f.status('Preparing')
  f.station.changingMode=false
  assert.equal(f.auth(),'Invalid')
  assert.equal(f.station.read().canStart,false)
  await assert.rejects(f.station.write(true))
  assert.equal(f.sent.length,0)
})

test('A pre-identity retry of an issued start still needs the original receipt and two live reports',t=>{
  const f=fixture(t)
  const payload={connectorId:1,timestamp:f.stamp(),meterStart:12,idTag:'SAMPLE-TAG'}
  const retry=()=>f.station.receive([2,'again','StartTransaction',payload])
  f.open()
  f.station.attach(()=>assert.fail('Unexpected command'))
  assert.deepEqual(retry(),[4,'again','SecurityError','',{}])
  assert.equal(f.boot(),'Accepted')
  assert.deepEqual(retry(),[3,'again',{transactionId:401,idTagInfo:{status:'Accepted'}}])
  assert.equal(f.station.transaction,null)
  f.status()
  assert.equal(f.station.read().canStop,false)
  f.meter()
  assert.equal(f.station.read().canStop,true)
  assert.equal(f.station.transaction.recovered,true)
})

for (const connection of ['reconnect','process restart']) {
  test('A lost StartTransaction reply on '+connection+' returns the same ID without granting Stop',async t=>{
    const f=fixture(t)
    const payload={connectorId:1,timestamp:f.stamp(),meterStart:12,idTag:'SAMPLE-TAG'}
    const retry=id=>f.station.receive([2,id,'StartTransaction',payload])[2]
    f.status('Preparing')
    const first=retry('original')
    assert.equal(first.idTagInfo.status,'Accepted')
    f.tick(7000)
    if(connection==='reconnect') f.boot()
    else f.restart()
    const snapshot=fs.readFileSync(f.path,'utf8')
    assert.doesNotMatch(snapshot,/SAMPLE-TAG|meterStart|idTag/)
    assert.deepEqual(retry('original'),first)
    assert.deepEqual(retry('original'),first)
    assert.deepEqual(retry('different-call-id'),first)
    assert.equal(f.station.transaction,null)
    assert.equal(fs.readFileSync(f.path,'utf8'),snapshot)
    f.status('Charging')
    assert.deepEqual(retry('another'),first)
    assert.equal(f.station.read().canStop,false)
    await assert.rejects(f.station.write(false))
    f.meter(first.transactionId)
    assert.equal(f.station.read().canStop,true)
    assert.deepEqual(f.sent,[])
    f.stop(first.transactionId)
    assert.equal(retry('original').idTagInfo.status,'Invalid')
  })
}

test('A stored receipt cannot authorize a different event, even with matching timestamps',t=>{
  const f=fixture(t)
  const payload={connectorId:1,timestamp:f.stamp(),meterStart:12,idTag:'SAMPLE-TAG',reservationId:23}
  const retry=(id,extra={})=>f.station.receive([2,id,'StartTransaction',{...payload,...extra}])[2]
  f.status('Preparing')
  const original=retry('initial')
  f.tick();f.restart()
  for(const [n,edit] of [{idTag:'OTHER'},{timestamp:f.stamp()},{meterStart:99},
    {reservationId:42},{reservationId:undefined}].entries()){
    assert.equal(retry('edit-'+n,edit).idTagInfo.status,'Invalid')
    assert.equal(f.station.transaction,null)
  }
  assert.deepEqual(retry('genuine'),original)
  assert.equal(f.station.transaction,null)
  f.tick(29000)
  assert.equal(retry('genuine').idTagInfo.status,'Invalid')
  assert.equal(retry('expired').idTagInfo.status,'Invalid')
  assert.equal(f.station.read().canStop,false)
})

for(const cause of ['fault','revocation','mode change','contradictory meter','Stop intent','offline start']){
  test('A StartTransaction received after '+cause+' fails closed',async t=>{
    const f=fixture(t)
    const data={connectorId:1,timestamp:f.stamp(),meterStart:12,idTag:'SAMPLE-TAG'}
    if (cause!=='offline start') f.open()
    let outcome
    if(cause==='Stop intent') outcome=assert.rejects(f.station.write(false))
    f.tick(cause==='offline start'?90000:5000)
    f.restart(cause==='revocation'?{bindingCurrent:()=>false}:cause==='mode change'?{plugAndCharge:false}:{})
    if(outcome)await outcome
    if(cause==='fault')f.status('Faulted')
    else f.status('Charging')
    if(cause==='contradictory meter')f.meter(999)
    assert.equal(f.station.receive([2,'retry','StartTransaction',data])[2].idTagInfo.status,'Invalid')
    assert.equal(f.station.read().canStop,false)
    assert.equal(f.sent.length,cause==='Stop intent'?1:0)
  })
}

test('A dispute survives a restart until both measurements strictly postdate it',t=>{
  const f=fixture(t)
  f.open()
  f.status('Charging')
  f.status('Available')
  const candidate=f.store().load().issued
  assert.equal(candidate.verifyAfter,Date.parse(f.stamp()))
  assert.equal(candidate.receipt,undefined)
  f.restart()
  f.status('Charging');f.meter()
  assert.equal(f.station.read().canStop,false)
  f.tick();f.status('SuspendedEV')
  assert.equal(f.station.read().canStop,false)
  f.meter()
  assert.equal(f.station.read().canStop,true)
  assert.deepEqual(f.sent,[])
})

test('An older record without a receipt permits two-proof recovery but cannot confirm a retry',t=>{
  const f=fixture(t)
  const issued={id:401,t:Date.parse(f.stamp()),unsupportedStop:false}
  f.store().save({issued,stoppedAt:null,hold:false})
  f.restart()
  assert.equal(f.start().idTagInfo.status,'Invalid')
  f.status('Charging')
  assert.equal(f.station.read().canStop,false)
  f.meter()
  assert.equal(f.station.read().canStop,true)
  assert.deepEqual(f.sent,[])
})

test('An explicit cancellation before a transaction survives a process restart',async t=>{
  const f=fixture(t)
  f.status('Preparing')
  const request=assert.rejects(f.station.write(true),/unknown/)
  const tag=f.sent[0][3].idTag
  f.station.receive([3,f.sent[0][1],{status:'Accepted'}])
  await assert.rejects(f.station.write(false),/unconfirmed/)
  await request
  f.tick();f.restart();f.status('Preparing')
  assert.equal(f.station.receive([2,'cancelled','Authorize',{idTag:tag}])[2].idTagInfo.status,'Invalid')
  assert.equal(f.auth(),'Invalid')
  assert.equal(f.start().idTagInfo.status,'Invalid')
  assert.equal(f.station.read().canStart,false)
  f.tick();f.status('Available')
  f.tick();f.status('Preparing')
  assert.equal(f.auth(),'Accepted')
  assert.equal(f.start().idTagInfo.status,'Accepted')
  assert.equal(f.sent.length,1)
})

for (const outcome of ['refused','unsupported','lost','lost after acceptance','timeout','cancelled']) {
  test('Restart keeps Home Start separate from a card-free insertion ('+outcome+')',async t=>{
    const f=fixture(t)
    f.status('Preparing')
    const result=assert.rejects(f.station.write(true))
    const [,id,,{idTag}]=f.sent[0]
    const timestamp=f.stamp()
    if (outcome==='refused') f.station.receive([3,id,{status:'Rejected'}])
    if (outcome==='unsupported') f.station.receive([4,id,'NotSupported','',{}])
    if (['lost after acceptance','timeout','cancelled'].includes(outcome))
      f.station.receive([3,id,{status:'Accepted'}])
    if (outcome==='timeout') f.tick(6501)
    if (outcome==='cancelled') await assert.rejects(f.station.write(false))
    f.tick()
    f.restart()
    await result
    f.status('Preparing')
    const auth=(key,tag)=>f.station.receive([2,key,'Authorize',{idTag:tag}])[2].idTagInfo.status
    const start=(key,tag,at)=>f.station.receive([2,key,'StartTransaction',
      {connectorId:1,idTag:tag,timestamp:at,meterStart:15}])[2].idTagInfo.status
    assert.equal(auth('old',idTag),'Invalid')
    assert.equal(start('stale',idTag,timestamp),'Invalid')
    assert.equal(f.station.read().canStop,false)
    f.tick();f.status('Available')
    f.tick();f.restart();f.status('Preparing')
    assert.equal(auth('retry',idTag.toLowerCase()),'Invalid')
    assert.equal(start('resent',idTag,f.stamp()),'Invalid')
    const local='ABBACD56473829100ACB'
    assert.equal(auth('charger',local),'Accepted')
    assert.equal(start('plug',local,f.stamp()),'Accepted')
    assert.equal(f.station.read().canStop,true)
    assert.deepEqual(f.sent.map(row=>row[2]),['RemoteStartTransaction'])
  })
}

test('A confirmed Home Start can repeat its exact receipt without renewing the Home tag',async t=>{
  const f=fixture(t)
  f.status('Preparing')
  const sent=f.station.write(true)
  const [,id,,{idTag}]=f.sent[0]
  f.station.receive([3,id,{status:'Accepted'}])
  const event={idTag,connectorId:1,timestamp:f.stamp(),meterStart:10}
  const first=f.station.receive([2,'original','StartTransaction',event])[2]
  assert.equal(first.idTagInfo.status,'Accepted')
  await sent
  f.tick();f.restart()
  assert.deepEqual(f.station.receive([2,'retry','StartTransaction',event])[2],first)
  assert.equal(f.station.read().canStop,false)
  f.status('Charging');f.meter(first.transactionId)
  assert.equal(f.station.read().canStop,true)
  f.stop(first.transactionId)
  f.tick();f.status('Available')
  f.tick();f.restart();f.status('Preparing')
  assert.equal(f.station.receive([2,'renew','Authorize',{idTag}])[2].idTagInfo.status,'Invalid')
  assert.equal(f.auth(),'Accepted')
  assert.equal(f.sent.length,1)
})

test('Home Start requires a durable denial record before sending the request',async t=>{
  const f=fixture(t)
  const store=f.store()
  f.restart({recovery:{...store,save(){throw Error('read only')}}})
  f.status('Preparing')
  await assert.rejects(f.station.write(true),/unconfirmed/)
  assert.equal(f.station.read().canStart,false)
  assert.equal(f.auth(),'Invalid')
  assert.deepEqual(f.sent,[])
})

for (const change of ['revoked binding','expired connector']) {
  test('Home Start rechecks eligibility after saving the tag ('+change+')',async t=>{
    const f=fixture(t)
    const store=f.store()
    let current=true
    const save=data=>{
      store.save(data)
      if (change==='revoked binding') current=false
      else f.tick(5)
    }
    f.restart({bindingCurrent:()=>current,recovery:{...store,save}})
    f.status('Preparing')
    if (change==='expired connector') f.tick(119998)
    assert.equal(f.station.read().canStart,true)
    const request=assert.rejects(f.station.write(true),/unconfirmed/)
    if (f.sent.length) f.station.detach()
    await request
    assert.deepEqual(f.sent,[])
    assert.equal(f.station.read().canStart,false)
    assert.equal(store.load().homeTags.length,1)
  })
}

test('Saving a pending Home tag preserves the one explicit waiting Start',async t=>{
  const f=fixture(t)
  f.restart({allowWaitingStart:true,plugAndCharge:false})
  f.status('SuspendedEVSE');f.tick(12000)
  const result=assert.rejects(f.station.write(true),/rejected/)
  assert.equal(f.sent.length,1)
  assert.equal(f.store().load().homeTags.length,1)
  f.station.receive([3,f.sent[0][1],{status:'Rejected'}])
  await result
  assert.equal(f.station.read().canStart,false)
})

test('Recent Home tags are bounded, bound to the station and saved only as digests',async t=>{
  const f=fixture(t)
  let seq=0
  f.restart({makeTag:()=>String(++seq).padStart(20,'0')})
  f.status('Preparing')
  for (let i=0;i<130;i++) {
    const write=assert.rejects(f.station.write(true),/rejected/)
    f.station.receive([3,f.sent.at(-1)[1],{status:'Rejected'}])
    await write
  }
  const store=f.store(),saved=store.load()
  const tag=f.sent.at(-1)[3].idTag
  assert.equal(saved.homeTags.length,128)
  assert.equal(saved.homeTags.at(-1),store.homeTagKey(tag))
  assert.notEqual(saved.homeTags.at(-1),createRecovery(f.dir,'OTHER','LAB-123').homeTagKey(tag))
  assert.equal(fs.statSync(f.path).mode&0o777,0o600)
  assert.doesNotMatch(fs.readFileSync(f.path,'utf8'),/0000000000000000|LAB-123|TEST-ONLY/)
  assert.throws(()=>store.save({...saved,homeTags:[tag]}))
  assert.throws(()=>store.save({...saved,homeTags:[...saved.homeTags,store.homeTagKey('extra')]}))
  f.tick();f.restart();f.status('Preparing')
  assert.equal(f.station.receive([2,'retry','Authorize',{idTag:tag}])[2].idTagInfo.status,'Invalid')
  assert.equal(f.start().idTagInfo.status,'Accepted')
  assert.equal(store.load().homeTags.length,128)
  const data=JSON.parse(fs.readFileSync(f.path))
  data.homeTags.pop()
  fs.writeFileSync(f.path,JSON.stringify(data))
  assert.throws(()=>f.restart())
})

test('Revocation also blocks cached Start confirmations while retaining Stop for the known ID',t=>{
  const f=fixture(t)
  let current=true
  f.restart({bindingCurrent:()=>current})
  f.status('Preparing')
  const payload={connectorId:1,timestamp:f.stamp(),meterStart:12,idTag:'SAMPLE-TAG'}
  const retry=id=>f.station.receive([2,id,'StartTransaction',payload])[2]
  const accepted=retry('first')
  assert.equal(accepted.idTagInfo.status,'Accepted')
  f.status('Charging')
  current=false
  for (const id of ['first','different'])
    assert.equal(retry(id).idTagInfo.status,'Invalid')
  assert.equal(f.station.read().canStop,true)
  assert.deepEqual(f.sent,[])
})

test('A lost Stop is visible across sockets, retains its own ID and never sends on reconnect',async t=>{
  const f=fixture(t)
  f.open()
  const {station,sent}=f
  const result=assert.rejects(station.write(false),/unknown/)
  assert.equal(station.read().unconfirmed,undefined)
  station.detach()
  await result
  assert.equal(station.read().unconfirmed,'stop')
  assert.equal(f.store().load('LAB-123').issued.id,401)
  f.tick(66000)
  f.boot()
  const checks=diagnostics({},station,x=>sent.push(x))
  checks.boot()
  f.tick()
  checks.tick({busy:true})
  assert.equal(sent.length,1)
  checks.tick({})
  assert.equal(sent[1][3].requestedMessage,'StatusNotification')
  checks.receive([3,sent[1][1],{status:'Accepted'}])
  for(let n=0;n<3;n++){f.tick();checks.tick({})}
  assert.equal(sent.length,2)
  assert.equal(station.read().unconfirmed,'stop')
  assert.equal(station.read().canStop,false)
  f.status('SuspendedEV')
  assert.equal(station.read().unconfirmed,'stop')
  assert.equal(station.read().canStop,false)
  f.tick();f.meter(401)
  assert.equal(station.transaction.id,401)
  assert.equal(station.read().on,true)
  assert.equal(station.read().inUse,false)
  assert.equal(station.read().canStop,true)
  assert.equal(station.read().unconfirmed,undefined)
  assert.deepEqual(sent.map(f=>f[2]),['RemoteStopTransaction','TriggerMessage'])
})

test('An interrupted Stop clears only after a matching close or a real unplug',async t=>{
  for(const event of ['close','unplug']){
    const f=fixture(t)
    f.open()
    const pending=assert.rejects(f.station.write(false),/unknown/)
    f.station.receive([3,f.sent[0][1],{status:'Accepted'}])
    f.station.detach()
    await pending
    f.tick();f.boot();f.tick()
    f.stop(999)
    assert.equal(f.station.read().unconfirmed,'stop')
    if(event==='close')f.stop()
    else f.status('Available')
    assert.equal(f.station.read().unconfirmed,undefined)
    assert.equal(f.station.read().canStop,false)
    assert.equal(f.sent.length,1)
  }
})

test('An unconfirmed Start retains no ability to issue a new command. A rejection is conclusive',async t=>{
  for(const kind of ['lost','rejected','late']){
    const f=fixture(t)
    f.status('Preparing')
    const pending=assert.rejects(f.station.write(true),kind==='rejected'?/rejected/:/unknown/)
    const [frame]=f.sent
    if(kind==='lost')f.station.detach()
    else f.station.receive([3,frame[1],{status:kind==='rejected'?'Rejected':'Accepted'}])
    f.tick(6501)
    await pending
    if(kind==='lost')f.boot()
    if(kind!=='rejected')assert.equal(f.station.read().unconfirmed,'start')
    else assert.equal(f.station.read().unconfirmed,undefined)
    if(kind==='late'){
      const reply=f.station.receive([2,'late','StartTransaction',{connectorId:1,meterStart:10,
        idTag:frame[3].idTag,timestamp:f.stamp()}])
      assert.equal(reply[2].idTagInfo.status,'Accepted')
    }else f.status('Available')
    assert.equal(f.station.read().unconfirmed,undefined)
    assert.equal(f.sent.length,1)
  }
})

// The charger can send its present status before queued transaction messages.
// A verified, historical Stop can settle the record, never operate the outlet.
for(const first of ['Preparing','Finishing'])for(const timedOut of [false,true]){
  test('Queue settlement after '+first+' with interrupted Stop '+timedOut,async t=>{
    const f=fixture(t),s=f.station
    f.open()
    if(timedOut){
      const sent=assert.rejects(s.write(false),/unknown/)
      f.tick(7000)
      await sent
    }
    const end=f.stamp()
    f.tick(20000)
    s.detach()
    s.attach(msg=>f.sent.push(msg))
    const report={transactionId:401,timestamp:end,meterStop:22,reason:'Remote'}
    assert.equal(s.receive([2,'early','StopTransaction',report])[2],'SecurityError')
    assert.equal(f.store().load().issued.id,401)
    f.tick()
    const boot=s.receive([2,'boot','BootNotification',{chargePointVendor:'Teltonika',
      chargePointModel:'EVC121',chargePointSerialNumber:'LAB-123'}])
    assert.equal(boot[2].status,'Accepted')
    f.tick()
    f.status(first)
    const row=f.stamp()
    assert.equal(f.store().load().hold,true)
    assert.equal(s.read().canStop,false)
    assert.equal(s.read().canStart,false)
    assert.equal(f.auth(),'Invalid')
    f.tick()
    assert.deepEqual(s.receive([2,'retry','StopTransaction',report]),[3,'retry',{}])
    assert.equal(f.store().load().hold,false)
    assert.equal(f.store().load().stoppedAt,Date.parse(end))
    assert.deepEqual(f.store().readHistory().ended,[401])
    assert.equal(s.read().unconfirmed,undefined)
    assert.equal(s.read().canStop,false)
    assert.equal(s.read().canStart,false)
    f.status(first,{timestamp:row})
    assert.equal(s.read().canStart,false)
    f.status(first,{timestamp:undefined})
    assert.equal(s.read().canStart,false)
    f.tick()
    f.status(first)
    assert.equal(s.read().canStart,true)
    assert.equal(f.auth(),'Invalid')
    assert.deepEqual(f.sent.map(frame=>frame[2]),timedOut?['RemoteStopTransaction']:[])
  })
}
for(const cause of ['wrong id','before issue','after first report','detach','meter','fault','lost binding',
  'data conflict','late','untimed','active','invalid','history failure','save failure','other start']){
  test('A queued Stop cannot remove the conflict hold after '+cause,t=>{
    const f=fixture(t),s=f.station
    f.open()
    const end=f.stamp()
    f.tick(20000)
    f.boot()
    f.tick()
    f.status('Preparing',cause==='untimed'?{timestamp:undefined}:{})
    assert.equal(f.store().load().hold,true)
    f.tick()
    const report={transactionId:401,timestamp:end,meterStop:23}
    if(cause==='wrong id')report.transactionId=402
    if(cause==='before issue')report.timestamp=f.stamp(-30000)
    if(cause==='after first report')report.timestamp=f.stamp()
    if(cause==='detach')f.boot()
    if(cause==='meter')f.meter(876)
    if(cause==='fault')f.status('Faulted')
    if(cause==='lost binding')s.bindingCurrent=()=>false
    if(cause==='data conflict')f.store().saveHistory({stop:Date.parse(end),refused:null,ended:[402]})
    if(cause==='late')f.tick(120000)
    if(cause==='active')f.status('Charging')
    if(cause==='invalid')report.meterStop='23'
    if(cause==='history failure')s.recovery.saveHistory=()=>{throw Error('simulated')}
    if(cause==='save failure')s.recovery.save=()=>{throw Error('simulated')}
    if(cause==='other start')f.start()
    s.receive([2,'retry','StopTransaction',report])
    f.tick()
    f.status('Preparing')
    assert.equal(f.store().load().hold,true)
    assert.equal(s.read().canStart,false)
    assert.equal(s.read().canStop,false)
    assert.deepEqual(f.sent,[])
  })
}
for(const revocation of ['start','stop']){
  test('Paired '+revocation+' permission rechecked after storage before sending',async t=>{
    const f=fixture(t),s=f.station
    f.open()
    if(revocation==='start'){
      f.stop()
      f.tick()
      f.status('Finishing')
    }
    let valid=true
    const save=s.recovery.save
    s.recovery.save=x=>{save(x);valid=false}
    const reply=s.write(revocation==='start',()=>valid).catch(e=>e)
    f.tick(8000)
    await reply
    assert.equal(valid,false)
    assert.deepEqual(f.sent,[])
  })
}

test('Exact retry after 40 seconds keeps the issued ID across restart without renewing a grant',t=>{
  const f=fixture(t)
  const payload={connectorId:1,idTag:'SAMPLE-TAG',meterStart:12,timestamp:f.stamp()}
  f.open()
  f.tick(39000);f.restart()
  const snapshot=fs.readFileSync(f.path,'utf8')
  assert.deepEqual(f.station.receive([2,'late','StartTransaction',payload]),
    [3,'late',{transactionId:401,idTagInfo:{status:'Invalid'}}])
  const other=f.station.receive([2,'other','StartTransaction',{...payload,meterStart:13}])
  assert.notEqual(other[2].transactionId,401)
  assert.equal(other[2].idTagInfo.status,'Invalid')
  assert.equal(f.station.read().canStop,false)
  assert.equal(fs.readFileSync(f.path,'utf8'),snapshot)
  assert.deepEqual(f.sent,[])
})

test('One cable retains the current issued session when the previous end repeats',t=>{
  const f=fixture(t)
  f.open()
  const older={transactionId:401,timestamp:f.stamp(),meterStop:22}
  f.stop();f.tick();f.status('Available');f.tick();f.status('Preparing');f.tick()
  const next=f.start()
  assert.equal(next.idTagInfo.status,'Accepted')
  assert.notEqual(next.transactionId,401)
  f.status('Charging')
  const end={transactionId:next.transactionId,timestamp:f.stamp(),meterStop:23}
  f.tick();f.restart();f.tick()
  f.status('Preparing')
  f.station.receive([2,'previous','StopTransaction',older])
  assert.equal(f.store().load().hold,true)
  assert.equal(f.station.read().canStop,false)
  f.station.receive([2,'current','StopTransaction',end])
  assert.deepEqual(f.store().readHistory().ended,[next.transactionId,401])
  assert.deepEqual(f.sent,[])
})

test('An exact end during the boot mode read cannot enable Home until the read completes',async t=>{
  const f=fixture(t)
  f.open()
  const end={transactionId:401,timestamp:f.stamp(),meterStop:22}
  f.tick(20200);f.restart()
  const s=f.station
  s.changingMode=true
  s.plugAndCharge=false
  f.status('Preparing',{timestamp:f.stamp(-200)})
  assert.equal(s.hold,true)
  s.receive([2,'end','StopTransaction',end])
  assert.deepEqual(f.store().readHistory()?.ended,[401])
  assert.equal(s.read().canStart,false)
  f.tick();f.status('Preparing')
  await assert.rejects(s.write(true))
  assert.equal(s.read().canStop,false)
  assert.deepEqual(f.sent,[])
  s.changingMode=false
  s.plugAndCharge=true
  assert.equal(s.read().canStart,true)
  assert.equal(f.auth(),'Invalid')
})

for(const idle of ['Preparing','Finishing']) {
  test('Repeated fresh '+idle+' retires a stale issuance even if the queued end never returns',t=>{
    const f=fixture(t)
    f.open()
    f.restart()
    f.tick()
    f.status(idle)
    assert.equal(f.station.read().canStart,false)
    f.tick(16000)
    f.status(idle)
    assert.equal(f.store().load().hold,false)
    assert.equal(f.station.read().canStart,false)
    assert.deepEqual(f.store().readHistory().ended,[401])
    f.tick()
    f.status(idle)
    assert.equal(f.station.read().canStart,true)
    assert.equal(f.station.read().canStop,false)
    assert.equal(f.auth(),'Invalid')
    f.stop()
    assert.deepEqual(f.sent,[])
    f.restart()
    f.tick()
    f.status(idle)
    assert.equal(f.station.read().canStart,true)
    assert.equal(f.auth(),'Invalid')
  })
}
for(const cause of ['replay','short','new boot','different state','warning','lost binding','changed journal',
    'unauthenticated clock','fault','late','charging','meter','unknown stop','untimed','failed save']) {
  test('Idle observation cannot clear an unresolved session after '+cause,t=>{
    const f=fixture(t)
    f.open()
    f.restart()
    f.tick()
    const first=f.stamp()
    f.status('Preparing')
    if(cause==='new boot') f.boot()
    if(cause==='warning') f.status('Preparing',{errorCode:'EVCommunicationError'})
    if(cause==='lost binding') f.station.bindingCurrent=()=>false
    if(cause==='changed journal') f.store().saveHistory({stop:Date.parse(first),refused:null,ended:[777]})
    if(cause==='unauthenticated clock') f.status('Preparing',{timestamp:f.stamp(2000)})
    if(cause==='fault') f.status('Faulted')
    if(cause==='charging') f.status('Charging')
    if(cause==='meter') f.meter()
    if(cause==='unknown stop') f.stop(567)
    if(cause==='untimed') f.status('Preparing',{timestamp:undefined})
    if(cause==='failed save') f.station.recovery.save=()=>{throw Error('synthetic')}
    f.tick(cause==='short'?13000:cause==='late'?120000:16000)
    f.status(cause==='different state'?'Finishing':'Preparing',cause==='replay'?{timestamp:first}:{})
    assert.equal(f.store().load().hold,true)
    assert.equal(f.station.read().canStart,false)
    assert.deepEqual(f.sent,[])
  })
}

test('A station meter cannot take control of the connector or erase an end awaiting confirmation',t=>{
  const f=fixture(t)
  f.open()
  const end=f.stamp()
  f.restart()
  f.tick()
  f.status('Preparing')
  assert.deepEqual(f.station.receive([2,'grid','MeterValues',{connectorId:0,meterValue:[f.sample()]}]),[3,'grid',{}])
  f.station.receive([2,'queued','StopTransaction',{transactionId:401,timestamp:end,meterStop:23}])
  assert.equal(f.store().load().hold,false)
  assert.deepEqual(f.store().readHistory().ended,[401])
})
test('Undated Available never retires a saved session',t=>{
  const f=fixture(t)
  f.open()
  f.restart()
  f.status('Available',{timestamp:undefined})
  assert.equal(f.store().load().issued?.id,401)
  f.tick()
  f.status('Preparing')
  assert.equal(f.station.read().canStart,false)
})
test('A stale sample predating unplug cannot veto a fresh cable, a mixed batch can',t=>{
  for(const mixed of [false,true]){
    const f=fixture(t)
    f.tick()
    f.status('Available')
    f.tick()
    f.meter(891,mixed?[f.sample(-3600000),f.sample()]:[f.sample(-3600000)])
    f.tick()
    f.status('Preparing')
    assert.equal(f.start().idTagInfo.status,mixed?'Invalid':'Accepted')
  }
})
test('The EV communication warning preserves Stop for a known session and suppresses new grants',t=>{
  const f=fixture(t)
  f.open()
  f.status('SuspendedEV',{errorCode:'EVCommunicationError'})
  assert.equal(f.station.read().canStop,true)
  f.stop()
  f.tick()
  f.status('Finishing',{errorCode:'EVCommunicationError'})
  assert.equal(f.station.read().canStart,false)
  assert.equal(f.auth(),'Invalid')
})
test('Case variation of the charger token does not create multiple physical sessions',t=>{
  const f=fixture(t)
  f.status('Preparing')
  const row={connectorId:1,timestamp:f.stamp(),meterStart:12,idTag:'Example'}
  const result=f.station.receive([2,'one','StartTransaction',row])[2]
  assert.equal(result.idTagInfo.status,'Accepted')
  assert.deepEqual(f.station.receive([2,'two','StartTransaction',{...row,idTag:'eXAMPLE'}])[2],result)
  assert.equal(f.store().load().issued.id,result.transactionId)
})

for(const first of ['status','meter']) for(const after of [false,true]){
  test('Only an ordered same-session historical meter may precede an end, '+first+' first, newer '+after,t=>{
    const f=fixture(t)
    f.open()
    const sample=f.sample()
    const stoppedAt=f.stamp(after?-500:500)
    f.tick(10000)
    f.restart()
    f.tick()
    if(first==='meter') f.meter(401,[sample])
    f.status('Preparing')
    if(first==='status') f.meter(401,[sample])
    f.station.receive([2,'ended','StopTransaction',{transactionId:401,timestamp:stoppedAt,meterStop:40}])
    assert.equal(f.store().load().hold,after)
    assert.equal(f.store().readHistory()?.ended?.[0],after?undefined:401)
    f.tick()
    f.status('Preparing')
    assert.equal(f.station.read().canStart,!after)
  })
}
test('A delayed pong blocks unsolicited native grants as well as Home',t=>{
  const f=fixture(t)
  f.status('Preparing')
  f.station.suspendWrites()
  assert.equal(f.station.read().canStart,false)
  assert.equal(f.auth(),'Invalid')
  assert.equal(f.start().idTagInfo.status,'Invalid')
  assert.equal(f.station.transaction,null)
})
test('An interrupted transport still accepts the current exact Stop',t=>{
  const f=fixture(t)
  f.open()
  f.station.suspendWrites()
  f.stop()
  assert.deepEqual(f.store().readHistory().ended,[401])
})

for(const command of [false,true]) test('Preparing before an exact recovered end, Home Stop '+command,async t=>{
  const f=fixture(t)
  f.open(); f.restart(); f.tick()
  f.status('SuspendedEV'); f.meter()
  assert.equal(f.station.read().canStop,true)
  const off=command && f.station.write(false)
  if(command) f.station.receive([3,f.sent.at(-1)[1],{status:'Accepted'}])
  f.tick()
  f.status('Preparing')
  assert.equal(f.station.read().canStop,false)
  f.stop()
  f.tick()
  f.status('Preparing')
  if(command) await off
  assert.equal(f.store().load().hold,false)
  assert.deepEqual(f.store().readHistory().ended,[401])
  assert.equal(f.station.read().canStart,true)
  assert.equal(f.auth(),'Invalid')
  assert.equal(f.sent.length,Number(command))
})
for (const origin of ['native','Home']) test(origin+' Start rechecks profile after transaction persistence',async t=>{
  const f=fixture(t),s=f.station
  f.status('Preparing')
  const waiting=origin==='Home' && assert.rejects(s.write(true))
  if(waiting) s.receive([3,f.sent.at(-1)[1],{status:'Accepted'}])
  const save=s.recovery.save
  s.recovery.save=data=>{ save(data); if(data.issued)s.bindingCurrent=()=>false }
  const resp=s.receive([2,'tx','StartTransaction',{connectorId:1,timestamp:f.stamp(),
    meterStart:30,idTag:waiting?'home-tag':'DEFAULT'}])
  assert.equal(resp[2].idTagInfo.status,'Invalid')
  assert.equal(f.store().load().issued,null)
  assert.equal(s.read().canStop,false)
  if(waiting) await waiting
})

test('A rounded first status does not block two later independent idle reports',t=>{
  const f=fixture(t)
  f.open()
  f.tick(500)
  f.restart()
  f.status('Preparing',{timestamp:f.stamp(-500)})
  f.tick(16000)
  f.status('Preparing')
  assert.equal(f.station.read().canStart,false)
  f.tick(16000)
  f.status('Preparing')
  f.tick()
  f.status('Preparing')
  assert.equal(f.station.read().canStart,true)
  assert.deepEqual(f.sent,[])
})
for(const kind of ['revoked','expired during save','valid']){
  test('Late ordinary Home event rechecks '+kind,async t=>{
    const f=fixture(t),s=f.station
    let valid=true
    f.status('Preparing')
    const wait=assert.rejects(s.write(true,()=>valid))
    s.receive([3,f.sent.at(-1)[1],{status:'Accepted'}])
    f.tick(kind==='expired during save'?29000:7000)
    await wait
    if(kind==='revoked') valid=false
    const save=s.recovery.save
    s.recovery.save=record=>{save(record);if(record.issued && kind==='expired during save') f.tick(3000)}
    const expected=kind==='revoked'?'Invalid':'Accepted'
    assert.equal(s.receive([2,'auth','Authorize',{idTag:'HOME-TAG'}])[2].idTagInfo.status,expected)
    const response=s.receive([2,'event','StartTransaction',{connectorId:1,timestamp:f.stamp(),
      idTag:'home-tag',meterStart:12}])
    assert.equal(response[2].idTagInfo.status,kind==='valid'?'Accepted':'Invalid')
    assert.equal(f.sent.length,1)
  })
}

test('A terminal event predating a live recovery sample cannot close a newer session view',t=>{
  const f=fixture(t)
  f.open()
  const before=f.stamp()
  f.tick(60000)
  f.restart()
  f.tick()
  f.status('Charging'); f.meter()
  assert.equal(f.station.read().canStop,true)
  f.station.receive([2,'old','StopTransaction',{transactionId:401,timestamp:before,meterStop:22}])
  assert.equal(f.store().load().issued.id,401)
  assert.equal(f.station.read().canStart,false)
  f.tick()
  f.stop()
  assert.equal(f.store().load().issued,null)
})

for (const combined of [true,false]) test('Home Off preserves the latest sample time, combined batch '+combined,async t=>{
  const f=fixture(t)
  f.open()
  const old=f.stamp()
  f.tick(12000)
  if(!combined) f.meter(401,[f.sample(-12000)])
  f.meter(401,combined?[f.sample(-12000),f.sample()]:[f.sample()])
  f.tick()
  const done=f.station.write(false)
  f.station.receive([3,f.sent.at(-1)[1],{status:'Accepted'}])
  f.station.receive([2,'old','StopTransaction',{transactionId:401,timestamp:old,meterStop:10}])
  assert.equal(f.store().load().issued.id,401)
  assert.equal(f.station.read().canStart,false)
  f.tick(); f.stop(); f.status('Finishing')
  await done
  assert.deepEqual(f.store().readHistory().ended,[401])
})
for(const mode of ['revoked','throws']) test('A pending Home tag cannot be authorized after permission '+mode,async t=>{
  const f=fixture(t),s=f.station
  f.status('Preparing')
  let valid=true
  const done=assert.rejects(s.write(true,()=>{
    if(!valid && mode==='throws') throw Error('revoked')
    return valid
  }))
  s.receive([3,f.sent.at(-1)[1],{status:'Accepted'}])
  const request=[2,'a','Authorize',{idTag:'home-tag'}]
  assert.equal(s.receive(request)[2].idTagInfo.status,'Accepted')
  valid=false
  assert.equal(s.receive(request)[2].idTagInfo.status,'Invalid')
  assert.equal(s.receive([2,'b','Authorize',request[3]])[2].idTagInfo.status,'Invalid')
  f.tick(7000)
  await done
  assert.equal(f.sent.length,1)
})
for(const operation of ['end','idle','older sample']) test('Withdrawal of a pending end receipt prevents '+operation+' settlement',t=>{
  const f=fixture(t),db=createRecovery(f.dir,'TEST-ONLY','LAB-123','9'.repeat(64))
  f.restart({recovery:db}); f.open()
  const old=f.stamp(),sample=f.sample()
  f.tick(4000); f.restart({recovery:db}); f.tick(); f.status('Preparing')
  assert.equal(db.load().ending.id,401)
  db.save({issued:null,stoppedAt:null,hold:true})
  if(operation==='older sample')f.meter(401,[sample])
  if(operation==='idle'){ f.tick(16000);f.status('Preparing') }
  else f.station.receive([2,'q','StopTransaction',{transactionId:401,timestamp:old,meterStop:42}])
  f.tick();f.status('Preparing')
  assert.equal(f.station.read().canStart,false)
  assert.equal(db.load().hold,true)
  assert.equal(db.load().ending,undefined)
  assert.deepEqual(f.sent,[])
})

for (const startup of ['resumed','BootNotification']) {
  test('A network gap cannot erase the last meter time for a still-issued ID · '+startup,t=>{
    const f=fixture(t),s=f.station
    f.open()
    const earlier=f.stamp()
    f.tick(14000);f.meter()
    f.tick();s.detach();f.tick()
    if(startup==='resumed') {s.attach(frame=>f.sent.push(frame));s.beginConnection(true,true)}
    else f.boot()
    s.receive([2,'late-old','StopTransaction',{transactionId:401,timestamp:earlier,meterStop:20}])
    assert.equal(f.store().load().issued?.id,401)
    assert.equal(s.read().canStart,false)
    assert.equal(s.read().canStop,false)
    f.tick(); f.stop(); f.tick(); f.status('Preparing')
    assert.equal(f.store().load().issued,null)
    assert.deepEqual(f.store().readHistory().ended,[401])
    assert.equal(s.read().canStart,true)
    assert.deepEqual(f.sent,[])
  })
}

test('A fresh process rejects a stale end of the same active transaction, no monitoring required',t=>{
  const f=fixture(t)
  f.open()
  const early=f.stamp()
  f.tick(14000)
  f.meter()
  const current=f.stamp()
  f.tick()
  f.restart()
  f.station.receive([2,'early','StopTransaction',{transactionId:401,timestamp:early,meterStop:22}])
  assert.equal(f.store().load().issued?.id,401)
  assert.equal(f.station.read().canStop,false)
  f.station.receive([2,'current','StopTransaction',{transactionId:401,timestamp:current,meterStop:22}])
  f.tick();f.status('Preparing')
  assert.equal(f.station.read().canStart,true)
  assert.deepEqual(f.store().readHistory().ended,[401])
  assert.deepEqual(f.sent,[])
})
test('Only the last verified time survives restart, isolated by issuer, ID and Start',t=>{
  const f=fixture(t)
  f.open()
  f.tick(15000)
  f.meter()
  const ref=f.store().load().issued
  const path=join(f.dir,'meter-time.json')
  const before=fs.readFileSync(path,'utf8'),time=Date.parse(f.stamp())
  const info=fs.statSync(path)
  assert.equal(info.mode&0o777,0o600)
  assert.deepEqual(Object.keys(JSON.parse(before)).sort(),['at','digest','version'])
  assert.equal(f.store().meterTime(ref),time)
  assert.equal(f.store().meterTime({...ref,id:402}),0)
  assert.equal(f.store().meterTime({...ref,t:ref.t+1}),0)
  assert.equal(createRecovery(f.dir,'OTHER','LAB-123').meterTime(ref),0)
  f.meter()
  f.tick()
  f.meter(401,[f.sample(-1000)])
  f.meter(401,[f.sample(2000)])
  assert.equal(fs.statSync(path).ino,info.ino)
  assert.equal(fs.readFileSync(path,'utf8'),before)
  f.restart()
  assert.equal(f.station.read().canStop,false)
  f.status('Charging')
  assert.equal(f.station.read().canStop,false)
  f.meter()
  assert.equal(f.station.read().canStop,true)
})
test('A private timestamp write failure preserves live Stop without making an unsolicited command',t=>{
  const f=fixture(t)
  f.open()
  f.station.recovery.noteMeter=()=>{throw Error('test device full')}
  f.tick()
  f.meter()
  assert.equal(f.station.read().canStop,true)
  assert.equal(f.station.recoveryFailed,true)
  assert.deepEqual(f.sent,[])
})

for(const idle of ['Preparing','Finishing']){
  for(const cause of ['ordered','prior foreign','malformed','future sample','old sample','tied status',
    'older end','later end','wrong reference','no clock','changed settings','intervening fault','subsecond tie']){
    test('Returning meter before '+idle+' and delayed Stop · '+cause,t=>{
      const f=fixture(t)
      f.open()
      f.restart()
      const s=f.station
      s.beginConnection(true,true)
      f.tick(cause==='subsecond tie'?41800:41000)
      if(cause==='prior foreign')f.meter(777)
      if(cause==='malformed')f.meter('401')
      f.meter(401,[f.sample(cause==='future sample'?1000:0)])
      const sampleTime=f.stamp()
      f.tick(cause==='old sample'?35000:4000)
      const end=f.stamp()
      f.tick()
      if(cause==='changed settings')s.bindingCurrent=()=>false
      f.status(idle,cause==='tied status'?{timestamp:sampleTime}:cause==='no clock'?{timestamp:undefined}:
        cause==='subsecond tie'?{timestamp:new Date(Date.parse(sampleTime)-300).toISOString()}:{})
      assert.equal(s.read().canStop,false)
      assert.equal(s.read().canStart,false)
      if(cause==='intervening fault')f.status('Faulted')
      f.tick(2000)
      const report={transactionId:cause==='wrong reference'?777:401,meterStop:23,
        timestamp:cause==='older end'?new Date(Date.parse(sampleTime)-1000).toISOString():
          cause==='later end'?f.stamp():end}
      assert.deepEqual(s.receive([2,'end','StopTransaction',report]),[3,'end',{}])
      assert.equal(s.read().canStop,false)
      assert.equal(s.read().canStart,false)
      if(cause==='ordered'){
        assert.equal(f.store().load().hold,false)
        assert.deepEqual(f.store().readHistory().ended,[401])
        f.tick()
        f.status(idle)
        assert.equal(s.read().canStart,true)
        assert.equal(s.read().canStop,false)
        assert.equal(f.auth(),'Invalid')
      }else{
        // An undated status is ignored. The Stop then follows the ordinary
        // exact-ID path. None of the conflicting sequences may clear a hold.
        if(cause!=='no clock')assert.equal(f.store().load().hold,true,cause)
        assert.equal(s.read().canStart,false)
        assert.equal(s.read().canStop,false)
      }
      assert.deepEqual(f.sent,[])
    })
  }
}

for(const idle of ['Finishing','Preparing']){
  for(const order of ['old end','old idle','valid end']){
    test('Queued '+idle+' retains the latest exact sample within a second · '+order,t=>{
      const f=fixture(t)
      f.open()
      f.restart()
      f.station.beginConnection(true,true)
      f.tick(41800)
      const at=offset=>f.stamp(offset)
      const stale=at(-400), good=at(100), boundary=at(order==='old idle'?-300:200)
      f.meter()
      f.meter(401,[f.sample(-600)])
      f.tick(1200)
      f.status(idle,{timestamp:boundary})
      const ready=order==='valid end'
      const frame={transactionId:401,timestamp:ready?good:stale,meterStop:23}
      assert.deepEqual(f.station.receive([2,'end','StopTransaction',frame]),[3,'end',{}])
      assert.equal(f.store().load().hold,!ready)
      assert.equal(f.store().readHistory()?.ended.includes(401)??false,ready)
      assert.equal(f.station.read().canStop,false)
      assert.equal(f.station.read().canStart,false)
      assert.deepEqual(f.sent,[])
    })
  }
}

// A real Boot can follow a station power cycle with the cable still attached.
// A matching sample is a lower time bound for a queued end, never a grant.
for(const idle of ['Preparing','Finishing']){
  for(const cause of ['ordered','interrupted Stop','restart before Boot','no prior enrollment','revoked',
    'revoked after idle','blocked registration','failed registration','wrong ID','older end','future end',
    'older idle','tied idle','stale meter','foreign sample','missing end','fault','changed binding',
    'changed history','another Boot','resumed after idle','expired window']){
    test('Boot with current meter before '+idle+' and delayed end · '+cause,async t=>{
      const f=fixture(t)
      const recovery=createRecovery(f.dir,'TEST-ONLY','LAB-123','a'.repeat(64))
      let current=true,blocked=false
      const options={recovery,bindingCurrent:()=>current,
        enrolled:()=>!blocked && current && recovery.recognition.matches(Date.parse(f.stamp()))}
      f.restart(options)
      if(cause!=='no prior enrollment')recovery.recognition.remember(Date.parse(f.stamp()))
      f.open()
      if(cause==='interrupted Stop'){
        const pending=assert.rejects(f.station.write(false),/unknown/)
        f.station.detach()
        await pending
      }
      f.tick(60000)
      if(cause==='revoked')recovery.recognition.forget()
      if(cause==='blocked registration')blocked=true
      if(cause==='restart before Boot')f.restart(options)
      else assert.equal(f.boot(),'Accepted')
      const s=f.station
      assert.equal(s.resumed,false)
      recovery.recognition.remember(Date.parse(f.stamp()))
      blocked=cause==='failed registration'
      f.tick(3800)
      const old=f.stamp(-400),sample=f.stamp(),end=f.stamp(100)
      f.meter(cause==='foreign sample'?402:401)
      f.meter(401,[f.sample(-600)])
      f.tick(cause==='stale meter'?30000:1200)
      f.status(idle,{timestamp:cause==='older idle'?old:cause==='tied idle'?sample:f.stamp()})
      assert.ok(recovery.load().hold)
      assert.equal(s.read().canStop,false)
      assert.equal(s.read().canStart,false)
      if(cause==='changed binding')current=false
      if(cause==='changed history')recovery.saveHistory({stop:Date.parse(end),ended:[999],refused:null})
      if(cause==='revoked after idle')recovery.recognition.forget()
      if(cause==='fault')f.status('Faulted')
      if(cause==='another Boot')f.boot()
      if(cause==='resumed after idle'){
        s.detach()
        s.attach(msg=>f.sent.push(msg))
        s.beginConnection(true,true)
      }
      f.tick(cause==='expired window'?120000:1000)
      if(cause!=='missing end'){
        const event={transactionId:cause==='wrong ID'?402:401,meterStop:24,reason:'PowerLoss',
          timestamp:cause==='older end'?old:cause==='future end'?f.stamp():end}
        assert.deepEqual(s.receive([2,'end','StopTransaction',event]),[3,'end',{}])
      }
      assert.equal(s.read().canStop,false)
      assert.equal(s.read().canStart,false)
      const matched=['ordered','interrupted Stop','restart before Boot'].includes(cause)
      if(matched){
        assert.equal(recovery.load().stoppedAt,Date.parse(end))
        assert.deepEqual(recovery.readHistory().ended,[401])
        assert.equal(s.read().unconfirmed,undefined)
        f.status(idle,{timestamp:sample})
        assert.equal(s.read().canStart,false)
      }
      f.tick(16000);f.status(idle)
      f.tick();f.status(idle)
      assert.equal(recovery.load().hold,!matched)
      assert.equal(s.read().canStart,matched)
      assert.equal(s.read().canStop,false)
      assert.equal(f.auth(),'Invalid')
      assert.deepEqual(f.sent.map(frame=>frame[2]),cause==='interrupted Stop'?['RemoteStopTransaction']:[])
    })
  }
}
