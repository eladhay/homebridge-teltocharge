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
