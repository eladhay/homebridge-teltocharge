'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE||join(__dirname,'..')
const {offlineKeys,diagnostics,connectorAt,identification}=require(join(root,'lib/diagnostics'))
const keys=['LocalAuthorizeOffline','AllowOfflineTxForUnknownId','AuthorizationCacheEnabled',
  'LocalAuthListEnabled','LocalPreAuthorize']
const empty=Object.fromEntries(keys.map(k=>[k,null]))
const base=1800000000000
// OCPP 1.6 errata §3.40 forbids prompting an already accepted
// station for another BootNotification. Even when local registration
// proof is missing, this implementation waits for the station itself.
function identityTrace(issuedId) {
  const lines=[]
  const write=line=>lines.push(line)
  const check=identification({debug:write,info:write,warn:write},issuedId)
  return {check,lines}
}

test('A quiet transport and routine connector messages yield no transaction diagnostics',()=>{
  const {check,lines}=identityTrace()
  for(let n=0;n<100;n++){
    check.receive([2,'PRIVATE-'+n,'Heartbeat',{}])
    check.receive([2,'PRIVATE-'+n,'StatusNotification',{connectorId:1,status:'Preparing',errorCode:'NoError'}])
  }
  check.finish()
  assert.deepEqual(lines,[])
})

for(const kind of ['StartTransaction','StopTransaction','MeterValues']){
  test('Queued '+kind+' gives a single bounded diagnostic per category',()=>{
    const {check,lines}=identityTrace()
    const timestamp='2026-01-02T03:04:05Z'
    const body=kind==='MeterValues'?{connectorId:1,transactionId:987654,
      meterValue:[{timestamp,sampledValue:[{value:'123456'}]}]}:
      kind==='StartTransaction'?{connectorId:1,meterStart:123456,idTag:'PRIVATE',timestamp}:
        {transactionId:987654,meterStop:123456,timestamp}
    for(let second=1;second<=180;second++){
      check.receive([2,'PRIVATE-ID',kind,body],second>1)
    }
    check.finish()
    assert.equal(lines.filter(line=>line.startsWith(kind+' before identification. Request declined.')).length,1)
    assert.ok(lines.length<=2)
    assert.ok(lines.every(line=>!/PRIVATE|123456|987654|2026-01|identify-/i.test(line)))
  })
}

for(const [saved,detail] of [
  [undefined,'No saved session.'],[987654,'Reference matches the saved session.'],[987655,'No reference match.']
]){
  test('Pre-registration Stop diagnostics stay bounded and private · '+detail,()=>{
    const {check,lines}=identityTrace(()=>saved)
    for(let n=0;n<100;n++)check.receive([2,'PRIVATE-'+n,'StopTransaction',
      {transactionId:987654,meterStop:9012345,idTag:'PRIVATE',timestamp:'2026-01-02T03:04:05Z'}])
    check.finish()
    assert.deepEqual(lines,['StopTransaction before identification. Request declined. '+detail])
  })
}

for(const tag of ['PRIVATE-TAG','']){
  test('Authorize bursts yield one anonymous count for '+(tag?'a nonempty tag':'an empty tag'),()=>{
    const {check,lines}=identityTrace()
    for(let second=1;second<=200;second++){
      const id=second%2?'PRIVATE-'+second:'PRIVATE-'+(second-1)
      check.receive([2,id,'Authorize',{idTag:tag}],second%2===0)
    }
    check.finish()
    check.finish()
    assert.deepEqual(lines,[
      'Authorize before identification. Request declined.',
      'Observed 200 Authorize calls before identification. 100 used cached call IDs.'
    ])
  })
}

test('Malformed Authorize is not counted as a well-formed early request',()=>{
  const {check,lines}=identityTrace()
  for(const frame of [
    [2,'x','Authorize',{}], [2,'x','Authorize',{idTag:42}],
    [2,'x','Authorize',{idTag:'A'.repeat(21)}], [2,'','Authorize',{idTag:'A'}],
    [2,'x'.repeat(37),'Authorize',{idTag:'A'}], [2,'x','Authorize',null],
    [2,'x','Authorize',{idTag:'A'},{}], [3,'x','Authorize',{idTag:'A'}]
  ])check.receive(frame)
  check.finish()
  assert.deepEqual(lines,[])
})

test('Registration diagnostics never carry retry, authorization or comparison state to another socket',()=>{
  for(const id of ['PRIVATE-FIRST','PRIVATE-SECOND']){
    const {check,lines}=identityTrace()
    check.receive([2,id,'Authorize',{idTag:''}])
    check.receive([2,'PRIVATE-START','StartTransaction',{connectorId:1,meterStart:123456,
      idTag:'PRIVATE',timestamp:'2026-01-02T03:04:05Z'}])
    check.finish()
    assert.deepEqual(lines,[
      'Authorize before identification. Request declined.',
      'StartTransaction before identification. Request declined.',
      'Observed 1 Authorize call before identification. 0 used cached call IDs.'
    ])
  }
})

for(const [kind,frame] of [
  ['Accepted',[3,'PRIVATE',{status:'Accepted'}]],
  ['Rejected',[3,'PRIVATE',{status:'Rejected'}]],
  ['NotImplemented',[3,'PRIVATE',{status:'NotImplemented'}]],
  ['CALLERROR',[4,'PRIVATE','NotImplemented','PRIVATE',{}]],
  ['unsupported error',[4,'PRIVATE','NotSupported','PRIVATE',{}]],
  ['protocol error',[4,'PRIVATE','ProtocolError','PRIVATE',{detail:'PRIVATE'}]],
  ['invalid shape',[3,'PRIVATE',{status:'Accepted'},'PRIVATE']],
  ['unexpected value',[3,'PRIVATE',{status:'PRIVATE'}]]
]){
  test('Unsolicited '+kind+' has no effect on registration diagnostics',()=>{
    const {check,lines}=identityTrace()
    for(let n=0;n<6;n++){
      check.receive(frame)
    }
    check.finish()
    assert.deepEqual(lines,[])
  })
}

test('Pre-boot samples use physical coordinates and report each observation once per connection',()=>{
  const timestamp='2028-06-09T13:40:01Z'
  const payload={meterStart:591286,connectorId:1,timestamp,idTag:'PRIVATE'}
  for (const change of [{meterStart:591287},{timestamp:'2028-06-09T13:40:02Z'}]) {
    const {check,lines}=identityTrace()
    const start=(id,body)=>check.receive([2,id,'StartTransaction',body])
    start('PRIVATE-FIRST',payload)
    assert.ok(lines.every(s=>!s.includes('sample')))
    assert.ok(lines.some(s=>s.includes('StartTransaction')&&s.includes('declined')))
    start('PRIVATE-RETRY',{...payload,idTag:'private',timestamp:'2028-06-09T14:40:01+01:00'})
    assert.ok(lines.some(s=>s.includes('Same sample')))
    for (let i=0;i<200;i++) {
      start('PRIVATE-'+i,{...payload,...change})
      check.receive([2,'PRIVATE-METER','MeterValues',{transactionId:591286}])
      check.receive([2,'PRIVATE-STOP','StopTransaction',{transactionId:591286}])
    }
    assert.equal(lines.filter(s=>s.includes('Same sample')&&s.includes('this connection')).length,1)
    assert.equal(lines.filter(s=>s.includes('Different sample')&&s.includes('this connection')).length,1)
    for (const action of ['StartTransaction','MeterValues','StopTransaction'])
      assert.ok(lines.some(s=>s.includes(action+' before identification')))
    assert.ok(lines.length<=6)
    assert.ok(lines.every(s=>!/private|2028|59128|identify-/i.test(s)))
  }
})

function fixture(log) {
  const frames=[]
  let ms=0
  const station={verified:false,clock:()=>ms,now:()=>base+ms,read:()=>({status:station.last?.status??'Unknown'})}
  const poll=diagnostics({readOfflineSettings:true},station,frame=>frames.push(frame),log)
  const tick=(n,options={})=>{ms+=n;poll.tick(options)}
  const boot=()=>{station.verified=true;poll.boot()}
  return {station,poll,frames,tick,boot}
}
test('Only a matching reply on this verified boot can supply offline settings',()=>{
  assert.deepEqual(offlineKeys,keys)
  const {station,poll,frames,tick,boot}=fixture()
  tick(10000)
  assert.equal(frames.length,0)
  station.last={at:10000,timestamp:base+10000,status:'Preparing'}
  boot();tick(4000)
  assert.equal(frames.length,1)
  const [type,id,op,body]=frames[0]
  assert.deepEqual([type,op,body],[2,'GetConfiguration',{key:keys}])
  const data={configurationKey:[...keys.map((key,i)=>({key,readonly:true,value:['true','0','1','false','?'][i]})),
    {key:'AuthorizationKey',value:'PRIVATE',readonly:false}]}
  poll.receive([3,'wrong',data])
  assert.deepEqual(poll.settings,empty)
  poll.receive([3,id,data])
  assert.deepEqual(Object.values(poll.settings),[true,false,true,false,null])
  assert.deepEqual(Object.keys(poll.settings),keys)
  assert.equal(JSON.stringify(poll.settings).includes('PRIVATE'),false)
  tick(7000)
  assert.equal(frames.length,1)
  boot();tick(4000)
  assert.notEqual(frames.at(-1)[1],id)
  poll.receive([3,id,data])
  assert.deepEqual(poll.settings,empty)
  tick(13000);poll.receive([3,frames[1][1],data])
  assert.deepEqual(poll.settings,empty)
})
test('Unsupported, duplicate, unknown and malformed keys stay unknown and never authorize anything',()=>{
  const rows=keys.map(key=>({key,readonly:false,value:'true'}))
  for(const result of [null,{}, {configurationKey:rows,unknownKey:keys}, {configurationKey:rows,unknownKey:'invalid'},
    {configurationKey:rows.concat(rows)}, {configurationKey:rows.map(r=>({...r,readonly:null}))}]) {
    const {poll,station,frames,tick,boot}=fixture()
    station.last={at:0,timestamp:base,status:'Preparing'}
    boot();tick(4000)
    poll.receive(result?[3,frames[0][1],result]:[4,frames[0][1],'NotSupported','',{}])
    tick(40000)
    assert.deepEqual(poll.settings,empty)
    assert.deepEqual(frames.map(f=>f[2]),['GetConfiguration'])
    assert.equal(station.plugAndCharge,undefined)
  }
})
test('A heartbeat or wall clock drift never makes a stale connector sample fresh',()=>{
  const {station,tick}=fixture()
  assert.equal(connectorAt(station),null)
  station.verified=true
  station.last={at:0,timestamp:base+5000,status:'Available'}
  assert.equal(connectorAt(station),base)
  tick(50000)
  assert.equal(connectorAt(station),base)
  station.last={at:50000,timestamp:base-20000,status:'Available'}
  assert.equal(connectorAt(station),base-20000)
  station.verified=false
  assert.equal(connectorAt(station),null)
})
test('Recovery probes ask for fresh status and meters on a bounded schedule without replay',()=>{
  const {poll,station,frames,tick,boot}=fixture()
  boot()
  station.last={status:'Charging',timestamp:base,at:0}
  station.needsRecovery=true
  for(let i=0;i<35;i++){
    const prior=frames.length
    tick(1000)
    assert.ok(frames.length-prior<=1,'No second outgoing diagnostic call on the same tick')
  }
  const queries=frames.filter(f=>f[2]==='TriggerMessage')
  assert.deepEqual(queries.map(f=>f[3].requestedMessage),['MeterValues','StatusNotification','MeterValues',
    'StatusNotification','MeterValues'])
  assert.equal(queries.every(f=>f[3].connectorId===1),true)
  assert.equal(frames.every(f=>['GetConfiguration','TriggerMessage'].includes(f[2])),true)
  assert.equal(new Set(frames.map(f=>f[1])).size,frames.length)
  boot();station.needsStatusRefresh=true
  station.transaction=null
  station.last={status:'Unknown',at:station.clock(),timestamp:station.now()}
  tick(1000)
  assert.equal(frames.at(-1)[3].requestedMessage,'StatusNotification')
  station.transaction={id:123}
  station.needsStatusRefresh=false
  for(let i=0;i<18;i++) tick(1000)
  assert.equal(frames.filter(f=>f[3].requestedMessage==='MeterValues').length,3)
  assert.deepEqual(poll.settings,empty)
})
test('An outstanding pong defers recovery retries without losing, reordering or bunching a pair',()=>{
  const {station,tick,boot,frames}=fixture()
  station.resumed=station.needsRecovery=true
  station.issued={id:1}
  station.last={status:'SuspendedEV',timestamp:base,at:0}
  boot()
  const sent=[]
  for(let second=1;second<=35;second++){
    const count=frames.length
    tick(1000,{pendingPong:second<12 || (second>12 && second<16)})
    assert.ok(frames.length-count<=1)
    if(frames.length===count)continue
    const [,,action,p]=frames.at(-1)
    if(action==='GetConfiguration')continue
    assert.equal(action,'TriggerMessage')
    sent.push([second,p.requestedMessage])
  }
  assert.deepEqual(sent,[[1,'MeterValues'],[12,'StatusNotification'],[16,'MeterValues'],
    [21,'StatusNotification'],[22,'MeterValues']])
  assert.equal(station.transaction,undefined)
  assert.equal(connectorAt(station),base)
})
test('A resolved session discards deferred retries. Post-Stop status keeps priority over a ping',()=>{
  const {station,tick,boot,frames}=fixture()
  station.resumed=station.needsRecovery=true
  station.issued={id:1}
  station.last={status:'Charging',timestamp:base,at:0}
  boot()
  tick(1000)
  tick(4000,{pendingPong:true})
  station.needsRecovery=false
  station.transaction=station.issued
  tick(11000)
  assert.deepEqual(frames.filter(f=>f[2]==='TriggerMessage').map(f=>f[3].requestedMessage),['MeterValues'])
  station.pending={type:'stop'}
  station.last=station.transaction=undefined
  tick(1000,{stopped:true,pendingPong:true})
  assert.deepEqual(frames.at(-1).slice(2),['TriggerMessage',{requestedMessage:'StatusNotification',connectorId:1}])
})
test('Fresh status is requested while waiting for a cable or an idle setup, never credited by a trigger reply',()=>{
  const {station,poll,frames,tick,boot}=fixture()
  boot();station.last={status:'Available',at:0,timestamp:base}
  poll.tick({waitingForCable:true})
  assert.equal(frames[0][3].requestedMessage,'StatusNotification')
  poll.receive([3,frames[0][1],{status:'Accepted'}])
  for(let i=0;i<32;i++)tick(1000)
  assert.equal(frames.filter(f=>f[3].requestedMessage==='StatusNotification').length,4)
  assert.equal(connectorAt(station),base)
})

function delayedPause(log){
  const f=fixture(log)
  const {station,frames,tick,boot}=f
  station.last={at:0,timestamp:base,status:'SuspendedEVSE'}
  station.meterReference=true
  const state={sessionMismatch:true,status:'SuspendedEVSE',displayStopped:true}
  station.read=()=>state
  boot()
  tick(0) // initial check for an unmatched session
  tick(4000) // normal offline settings check in its own slot
  tick(51000) // scheduled refresh, no actual StatusNotification yet
  const status=()=>frames.filter(f=>f[3].requestedMessage==='StatusNotification')
  assert.equal(status().length,2)
  return {...f,state,status}
}

test('A waiting pong defers the optional recheck without spending it or moving ordinary refresh',()=>{
  const {tick,status}=delayedPause()
  tick(15000,{pendingPong:true})
  assert.equal(status().length,2)
  tick(1000)
  assert.equal(status().length,3)
  tick(39000,{pendingPong:true})
  assert.equal(status().length,4)
})
test('One missed pause report gets one extra read before the 90-second Start limit',()=>{
  const {poll,station,frames,tick,status}=delayedPause()
  tick(14999)
  assert.equal(status().length,2)
  tick(1)
  const extra=status()[2]
  assert.ok(extra)
  assert.deepEqual(extra.slice(2),['TriggerMessage',{requestedMessage:'StatusNotification',connectorId:1}])
  poll.receive([3,extra[1],{status:'Accepted'}])
  assert.equal(connectorAt(station),base)
  for(let i=0;i<39;i++)tick(1000)
  assert.equal(status().length,3)
  tick(1000)
  assert.equal(status().length,4,'normal cadence is preserved even if the extra read fails')
  assert.ok(frames.every(f=>['GetConfiguration','TriggerMessage'].includes(f[2])))
})

test('Only a matched recent status reply on this boot supplies transport diagnostics',()=>{
  const {station,poll,tick,status,boot}=delayedPause()
  const id=status()[1][1]
  for(const frame of [[3,'other',{status:'Accepted'}],[3,id,{status:'PRIVATE'}],
    [3,id,{status:'Rejected'},'bad'],[4,id],[2,id,'StatusNotification',{}]]){
    poll.receive(frame)
    assert.equal(poll.lastStatusReplyAt,undefined)
  }
  tick(1000)
  poll.receive([3,id,{status:'Rejected'}])
  assert.equal(poll.lastStatusReplyAt,56000)
  tick(2000)
  poll.receive([3,id,{status:'Accepted'}])
  assert.equal(poll.lastStatusReplyAt,56000)
  assert.equal(connectorAt(station),base)
  boot()
  poll.receive([3,id,{status:'Accepted'}])
  assert.equal(poll.lastStatusReplyAt,undefined)
})

test('An unconfirmed pause gets one additional status query only with fresh supporting evidence',()=>{
  for(const reason of ['ready','none','no-pair','busy','meter','waiting','pending','suspect','expired','changed']){
    const logs=[]
    const {station,poll,frames,tick,state,status}=delayedPause({debug:l=>logs.push(l)})
    state.displayStopped=false
    if(reason!=='none')station.needsPauseRefresh=()=>reason!=='no-pair'
    if(reason==='changed')state.status='SuspendedEV'
    if(reason==='suspect')station.transportUncertain=true
    if(reason==='pending')station.pending={type:'stop'}
    tick(reason==='expired'?35000:15000,{busy:reason==='busy',meterBusy:reason==='meter',
      waitingForCable:reason==='waiting'})
    // The existing waiting-for-cable path can request its own refresh.
    if(reason==='waiting'){
      assert.equal(logs.length,0)
      continue
    }
    assert.equal(status().length,reason==='ready'?3:2,reason)
    if(reason!=='ready')continue
    const req=status().at(-1)
    poll.receive([3,req[1],{status:'Accepted'}])
    assert.equal(poll.lastStatusReplyAt,70000)
    assert.equal(connectorAt(station),base)
    tick(1000)
    assert.equal(status().length,3)
    assert.equal(state.displayStopped,false)
    assert.ok(logs.some(l=>l.includes('requested')))
    assert.ok(logs.some(l=>l.includes('accepted')))
    assert.ok(logs.every(l=>!l.includes(req[1])))
    assert.ok(frames.every(f=>['TriggerMessage','GetConfiguration'].includes(f[2])))
    const update=[2,'PRIVATE','StatusNotification',{connectorId:1}]
    poll.receive(update)
    assert.equal(logs.length,2)
    station.last={status:'SuspendedEVSE',timestamped:true,received:base+71000,
      timestamp:base+71000,at:71000}
    poll.receive(update)
    poll.receive(update)
    assert.equal(logs.length,3)
    assert.ok(logs.at(-1).includes('newer dated report'))
    assert.ok(logs.every(l=>!l.includes('PRIVATE')))
  }
})

test('With an unmatched stream the first Off can use a fresh recheck but never its acknowledgment',()=>{
  const {fixture:paused}=require('./paused-lab.cjs')
  const {homeValue}=require(join(root,'lib/station'))
  for(const response of ['status','rejected','ack-only','unanswered']){
    const f=paused(undefined,{legacy:true}),requests=[]
    let t=0
    const poll=diagnostics({},f.s,frame=>requests.push({t,frame}))
    f.tick(47000)
    f.status()
    poll.boot()
    for(;t<=120;t++) {
      if(t)f.tick()
      if(t%15===4)f.sample()
      if(t===72 && response==='status') f.status()
      poll.tick({})
      if(t===70 && response!=='unanswered'){
        const {frame}=requests.at(-1)
        poll.receive([3,frame[1],{status:response==='rejected'?'Rejected':'Accepted'}])
      }
      const state=f.s.read()
      const confirmed=response==='status' && t>=79
      assert.equal(homeValue(state,'on'),confirmed?false:null,response+' at '+t)
      assert.equal(state.canStart,confirmed)
      assert.equal(state.canStop,false)
      if(t===120 && !confirmed)assert.equal(state.status,'Unknown')
    }
    assert.deepEqual(requests.filter(({frame})=>frame[3].requestedMessage==='StatusNotification')
      .map(({t})=>t),[0,55,70,110])
    assert.ok(requests.every(({frame})=>frame[2]==='TriggerMessage'))
    assert.equal(f.actions().length,0)
  }
})

test('A timely report or an ineligible pause needs no extra connector traffic',()=>{
  for(const reason of ['timely','pending','busy','config','resolved','not-stopped','expired','other-status']){
    const {station,state,status,tick}=delayedPause()
    if(reason==='timely')station.last={at:55000,timestamp:base+55000,status:'SuspendedEVSE'}
    if(reason==='pending')station.pending={type:'start'}
    if(reason==='resolved')state.sessionMismatch=false
    if(reason==='not-stopped')state.displayStopped=false
    if(reason==='other-status')state.status='SuspendedEV'
    tick(reason==='expired'?35000:15000,{busy:reason==='busy',meterBusy:reason==='config'})
    assert.equal(status().length,2,reason)
  }
})

test('A second dispute on the same boot gets a new bounded window for independent proof',()=>{
  const {station,frames,tick,boot}=fixture()
  boot()
  station.last={status:'Charging',at:0,timestamp:base}
  station.needsRecovery=true
  station.issued={id:1}
  const meters=()=>frames.filter(f=>f[3].requestedMessage==='MeterValues').length
  for(let n=0;n<18;n++)tick(1000)
  assert.equal(meters(),3)
  station.issued={id:1,verifyAfter:station.now()}
  station.last={status:'Unknown',timestamp:station.now(),at:station.clock()}
  station.needsStatusRefresh=true
  tick(1000)
  assert.equal(meters(),3)
  station.last={status:'Charging',timestamp:station.now(),at:station.clock()}
  station.needsStatusRefresh=false
  tick(1000)
  assert.equal(meters(),4)
  station.transaction={id:1}
  station.needsRecovery=false
  tick(10000)
  assert.equal(meters(),4)
})

test('A repeated whole-second tie gets a second bounded refresh before insertion timeout',()=>{
  const {station,frames,boot,tick}=fixture()
  boot();station.last={status:'Preparing',at:0,timestamp:base}
  station.needsStatusRefresh=true
  for(let n=0;n<12;n++)tick(1000)
  assert.equal(frames.filter(f=>f[3].requestedMessage==='StatusNotification').length,2)
})

test('A slow meter setting defers the offline read while preserving urgent status requests',()=>{
  const {station,frames,tick,boot}=fixture()
  station.last={at:0,timestamp:base,status:'Preparing'}
  boot()
  tick(4500,{meterBusy:true})
  assert.equal(frames.length,0)
  tick(1,{meterBusy:true,stopped:true})
  assert.equal(frames[0][3].requestedMessage,'StatusNotification')
  tick(1)
  assert.equal(frames[1][2],'GetConfiguration')
})

test('The log window is local, bounded by event and independent of charging operations',()=>{
  const {eventLog}=require(join(root,'lib/logging'))
  let at=0
  const warnings=[],info=[],errors=[]
  const target={warn:x=>warnings.push(x),info:x=>info.push(x),error:x=>errors.push(x)}
  const log=eventLog(target,()=>at)
  log.debug('No debug handler is required.')
  for(let i=0;i<1303;i++)log.warn('Authorization declined.','auth-declined')
  assert.deepEqual(warnings,['Authorization declined.'])
  at=299999
  log.warn('Authorization declined.','auth-declined')
  log.warn('Session start declined.','start-declined')
  assert.equal(warnings.length,2)
  at=300000
  log.warn('Authorization declined.','auth-declined')
  assert.equal(warnings[2],'Authorization declined. Suppressed 1303 repeats.')
  for(let i=0;i<2;i++){
    log.info('Session stop confirmed.')
    log.warn('Session command unconfirmed.')
    log.error('Secure listener unavailable.')
  }
  assert.equal(info.length,2)
  assert.equal(errors.length,2)
  assert.equal(warnings.length,5)
  eventLog(target,()=>at).warn('Authorization declined.','auth-declined')
  assert.equal(warnings.length,6)
})

function returningProbe() {
  const warnings=[]
  const f=fixture({warn:line=>warnings.push(line)})
  f.station.resumed=true
  f.station.bootWall=base
  f.boot()
  f.tick(4000)
  assert.equal(f.frames.length,0)
  f.tick(1000)
  const primary=f.frames.at(-1)
  assert.deepEqual(primary.slice(2),['TriggerMessage',{requestedMessage:'StatusNotification',connectorId:1}])
  return {...f,warnings,primary}
}
for(const [name,result,word] of [
  ['silent',null,'no reply'],['error',[4,'GenericError','PRIVATE',{}],'call error'],
  ['unknown',[3,{status:'SECRET'}],'invalid reply'],['accepted',[3,{status:'Accepted'}],'accepted'],
  ['denied',[3,{status:'Rejected'}],'rejected'],['unsupported',[3,{status:'NotImplemented'}],'unsupported']
]){
  test('Missing initial status on resumption requests all connectors once · '+name,()=>{
    const {tick,poll,primary,station,frames,warnings}=returningProbe()
    const reply=(id,body)=>poll.receive([body[0],id,...body.slice(1)])
    reply('unrelated',[3,{status:'Accepted'}])
    if(result) reply(primary[1],result)
    tick(11999)
    assert.equal(frames.length,1)
    tick(1)
    assert.deepEqual(frames[1].slice(2),['TriggerMessage',{requestedMessage:'StatusNotification'}])
    assert.ok(warnings[0].includes(word) && warnings[0].includes('no connector report'),warnings[0])
    assert.equal(station.last,undefined)
    reply(primary[1],[3,{status:'Accepted'}])
    tick(12000)
    assert.match(warnings[1],/no reply/)
    for(let n=0;n<300;n++)tick(1000)
    assert.equal(warnings.length,2)
    assert.equal(frames.filter(f=>f[2]==='TriggerMessage' && f[3].connectorId===undefined).length,1)
    assert.doesNotMatch(warnings.join(' '),/SECRET|PRIVATE|refresh-/)
    assert.equal(station.last,undefined)
  })
}
test('A pending pong preserves the initial connector fallback before write suspension',()=>{
  const {tick,station,frames,boot}=fixture()
  station.resumed=true
  boot()
  tick(5000,{pendingPong:true})
  assert.equal(frames.length,1)
  assert.equal(frames[0][3].connectorId,1)
  tick(11999,{pendingPong:true})
  assert.equal(frames.length,1)
  tick(1,{pendingPong:true})
  assert.deepEqual(frames[1].slice(2),['TriggerMessage',{requestedMessage:'StatusNotification'}])
  assert.equal(station.last,undefined)
})
test('Initial status fallback respects other operations and stops on a real report',()=>{
  for(const block of ['transportUncertain','pending','meterBusy','waitingForCable','busy','stopped']){
    const {tick,station,frames,poll,primary}=returningProbe()
    poll.receive([3,primary[1],{status:'Accepted'}])
    station[block]=true
    tick(13000,{[block]:true})
    assert.ok(!frames.some(f=>f[2]==='TriggerMessage' && f[3].connectorId===undefined))
    station[block]=false
    station.last={status:'Finishing',timestamped:true,at:18000,timestamp:base+18000}
    poll.receive([2,'new','StatusNotification',{connectorId:1,timestamp:new Date(base+18000).toISOString()}],[3,'new',{}])
    tick(5000)
    station.last=null
    tick(13000)
    assert.ok(!frames.some(f=>f[2]==='TriggerMessage' && f[3].connectorId===undefined))
  }
})
test('Boot and ordinary status refresh never inherit the reconnect fallback',()=>{
  const {tick,poll,station,frames,warnings}=returningProbe()
  station.resumed=false
  poll.boot()
  for(let n=0;n<75;n++)tick(1000)
  assert.equal(warnings.length,0)
  assert.ok(!frames.some(f=>f[2]==='TriggerMessage' && f[3].connectorId===undefined))
})
for(const [reason,payload] of [
  ['undated',{connectorId:1}],['station only',{connectorId:0}],
  ['before reconnect',{connectorId:1,timestamp:new Date(base-10).toISOString()}],
  ['ahead',{connectorId:1,timestamp:new Date(base+5001).toISOString()}],
  ['invalid',{connectorId:1,timestamp:'SECRET'}]
]){
  test('Ignored status report reveals only a reason · '+reason,()=>{
    const {tick,frames,station,poll,primary,warnings}=returningProbe()
    poll.receive([3,primary[1],{status:'Accepted'}])
    const message=[2,'PRIVATE','StatusNotification',{...payload,info:'SECRET'}]
    poll.receive(message,reason==='invalid'?[4,'PRIVATE','FormationViolation','',{}]:[3,'PRIVATE',{}])
    tick(12000)
    assert.equal(station.last,undefined)
    assert.deepEqual(frames.at(-1).slice(2),['TriggerMessage',{requestedMessage:'StatusNotification'}])
    assert.ok(warnings[0].includes(reason),warnings[0])
    assert.doesNotMatch(warnings.join(' '),/SECRET|PRIVATE|refresh-|\d{4}-/)
  })
}
test('Only evidence of time trouble triggers one OCPP clock exchange, never a startup or fresh status',()=>{
  const {tick,frames,station,poll,primary}=returningProbe()
  poll.receive([3,primary[1],{status:'Accepted'}])
  const stale=[2,'s','StatusNotification',{connectorId:1,timestamp:new Date(base-60000).toISOString()}]
  poll.receive(stale,[3,'s',{}])
  tick(5000,{busy:true})
  assert.equal(frames.length,1)
  tick(1000)
  assert.deepEqual(frames[1].slice(2),['TriggerMessage',{requestedMessage:'Heartbeat'}])
  poll.receive([3,frames[1][1],{status:'Accepted'}])
  poll.receive([2,'hb','Heartbeat',{}])
  assert.equal(station.last,undefined)
  tick(6000)
  poll.receive(stale,[3,'s',{}])
  tick(6000)
  assert.deepEqual(frames.map(f=>f[3].requestedMessage),['StatusNotification','Heartbeat','StatusNotification'])
})
test('Follow-up uses the successful fallback scope on this socket only. Meter scope stays specific',()=>{
  const {tick,frames,station,poll}=returningProbe()
  tick(12000)
  const all=frames.at(-1)
  poll.receive([3,all[1],{status:'Accepted'}])
  station.last={timestamped:true,at:17000,timestamp:base+17000,status:'Finishing'}
  const payload={connectorId:1,timestamp:new Date(base+17000).toISOString()}
  poll.receive([2,'ok','StatusNotification',payload],[3,'ok',{}])
  station.nativePlug=true
  tick(1000)
  assert.deepEqual(frames.at(-1)[3],{requestedMessage:'MeterValues',connectorId:1})
  tick(54000)
  assert.deepEqual(frames.at(-1)[3],{requestedMessage:'StatusNotification'})
  station.last=null
  poll.boot()
  tick(5000)
  assert.deepEqual(frames.at(-1)[3],{requestedMessage:'StatusNotification',connectorId:1})
})

function refusedPair(first='Rejected',second='Rejected'){
  const f=returningProbe()
  const answer=(ref,status)=>{
    if(status===undefined || status===null)return
    f.poll.receive([3,ref,{status}])
  }
  answer(f.primary[1],first)
  f.tick(12000)
  const all=f.frames.at(-1)
  assert.deepEqual(all.slice(2),['TriggerMessage',{requestedMessage:'StatusNotification'}])
  answer(all[1],second)
  return {...f,all,extra:()=>f.frames.filter(frame=>frame[2]==='ExtendedTriggerMessage')}
}

test('Two explicit status refusals allow one extended connector read per returning socket',()=>{
  const {tick,frames,poll,station,primary,all,extra,warnings}=refusedPair()
  tick(11999)
  assert.equal(extra().length,0)
  tick(1)
  assert.equal(extra().length,1)
  const probe=extra()[0]
  assert.deepEqual(probe.slice(2),['ExtendedTriggerMessage',{requestedMessage:'StatusNotification',connectorId:1}])
  assert.equal(new Set([primary[1],all[1],probe[1]]).size,3)
  poll.receive([3,all[1],{status:'Accepted'}])
  poll.receive([3,probe[1],{status:'Rejected'}])
  for(let n=0;n<250;n++)tick(1000)
  assert.equal(station.last,undefined)
  assert.equal(extra().length,1)
  assert.equal(warnings.length,3)
  assert.match(warnings[2],/Extended connector 1 .*rejected, no connector report/)
  assert.ok(frames.filter(f=>f[2]==='TriggerMessage' && f[3].connectorId===1).length>=4)
  assert.ok(warnings.every(w=>![primary,all,probe].some(f=>w.includes(f[1]))))
})
test('Silence, an error or acceptance in either scope is not a double refusal',()=>{
  for(const other of ['Accepted','NotImplemented','untrusted',null]){
    for(const args of [['Rejected',other],[other,'Rejected']]){
      const {tick,extra}=refusedPair(...args)
      tick(12000)
      tick(60000)
      assert.deepEqual(extra(),[])
    }
  }
  for(const invalid of [
    id=>[4,id,'InternalError','private',{}], id=>[3,id,{status:'Rejected'},{}],
    id=>[3,id,{status:'Rejected',info:'private'}],id=>[3,'unrelated',{status:'Rejected'}]
  ]){
    const {tick,poll,primary,frames,warnings}=returningProbe()
    poll.receive(invalid(primary[1]))
    tick(12000)
    poll.receive([3,frames.at(-1)[1],{status:'Rejected'}])
    tick(12000)
    assert.ok(!frames.some(f=>f[2]==='ExtendedTriggerMessage'))
    assert.doesNotMatch(warnings.join(' '),/private/)
  }
})
test('An intervening station report in either scope rules out an extended request',()=>{
  for(const first of [true,false]){
    const {tick,poll,primary,frames}=returningProbe()
    const report=()=>poll.receive([2,'other','StatusNotification',{connectorId:0}],[3,'other',{}])
    poll.receive([3,primary[1],{status:'Rejected'}])
    if(first)report()
    tick(12000)
    poll.receive([3,frames.at(-1)[1],{status:'Rejected'}])
    if(!first)report()
    tick(12000)
    assert.ok(!frames.some(f=>f[2]==='ExtendedTriggerMessage'))
  }
})
test('Suppress the extended request during other work and cancel on a connector report',()=>{
  for(const key of ['busy','meterBusy','waitingForCable','transportUncertain','stationFault','pending','transaction']){
    const {tick,extra,station}=refusedPair()
    const options={}
    const owner=['busy','meterBusy','waitingForCable'].includes(key)?options:station
    owner[key]=true
    tick(12000,options)
    assert.deepEqual(extra(),[],key)
    owner[key]=false
    station.last={status:'Finishing',at:29000,timestamp:base+29000}
    tick(1000)
    assert.deepEqual(extra(),[],key)
  }
})
test('Only the extended reply and a fresh connector together select the future status method',()=>{
  for(const accept of [true,false]){
    const {tick,extra,station,poll,frames,all}=refusedPair()
    tick(12000)
    const slot=extra()[0]
    assert.ok(slot)
    poll.receive([3,accept?slot[1]:all[1],{status:'Accepted'}])
    station.last={timestamped:true,at:29000,timestamp:base+29000,status:'SuspendedEV'}
    poll.receive([2,'ok','StatusNotification',{connectorId:1,timestamp:new Date(base+29000).toISOString()}],[3,'ok',{}])
    station.nativePlug=true
    tick(1000)
    assert.deepEqual(frames.at(-1).slice(2),['TriggerMessage',{requestedMessage:'MeterValues',connectorId:1}])
    tick(54000)
    assert.deepEqual(frames.at(-1).slice(2),[accept?'ExtendedTriggerMessage':'TriggerMessage',
      {requestedMessage:'StatusNotification',connectorId:1}])
    station.last=null
    poll.boot()
    tick(5000)
    assert.deepEqual(frames.at(-1).slice(2),['TriggerMessage',{requestedMessage:'StatusNotification',connectorId:1}])
  }
})

function reconnectMeter(options={},extended='Rejected'){
  const f=returningProbe()
  Object.assign(f.station,{manual:true,needsRecovery:true,issued:{id:123456},bindingCurrent:()=>true},options)
  for(const item of ['Rejected','Rejected',extended]){
    if(item)f.poll.receive([3,f.frames.at(-1)[1],{status:item}])
    f.tick(12000)
  }
  f.reads=()=>f.frames.filter(x=>x[3].requestedMessage==='MeterValues')
  return f
}
for(const [why,changes,answer] of [
  ['no saved transaction',{issued:null}],['not recovering',{needsRecovery:false}],
  ['inspection',{manual:false}],['prior reference',{meterReference:true}],
  ['binding changed',{bindingCurrent:()=>false}],['recovery storage failed',{recoveryFailed:true}],
  ['history storage failed',{historyFailed:true}],['settings changing',{changingMode:true}],
  ['late command',{late:{}}],['extension accepted',{},'Accepted'],
  ['extension unsupported',{},'NotImplemented'],['silent extension',{},null]
]){
  test('No extra meter request on reconnect · '+why,()=>{
    const f=reconnectMeter(changes,answer)
    f.tick(61000)
    assert.deepEqual(f.reads(),[])
  })
}
for(const [kind,response,expected] of [
  ['reject',[3,{status:'Rejected'}],'rejected'],
  ['error',[4,'InternalError','PRIVATE',{}],'call error'],
  ['malformed',[3,{status:'Accepted',secret:'PRIVATE'}],'invalid reply'],
  ['timeout',null,'no reply']
]){
  test('Bounded reconnect meter diagnostic · '+kind,()=>{
    const f=reconnectMeter()
    const [[type,id,method,data]]=f.reads()
    assert.deepEqual([type,method,data],[2,'TriggerMessage',{requestedMessage:'MeterValues',connectorId:1}])
    f.poll.receive([3,'different',{status:'Accepted'}])
    if(response)f.poll.receive([response[0],id,...response.slice(1)])
    f.poll.receive([2,'PRIVATE','MeterValues',{connectorId:0,transactionId:123456}],[3,'PRIVATE',{}])
    f.poll.receive([2,'PRIVATE','MeterValues',{connectorId:1,transactionId:123456}],[3,'PRIVATE',{}],true)
    f.tick(12000)
    f.poll.receive([3,id,{status:'Accepted'}])
    f.tick(60000)
    assert.deepEqual(f.warnings.filter(x=>x.includes('Reconnect meter request')),
      ['Reconnect meter request — '+expected+', no connector report.'])
    assert.equal(f.reads().length,1)
    assert.doesNotMatch(f.warnings.join(' '),/PRIVATE|123456|meter-|refresh-/)
  })
}

function declinedReconnect(){
  const f=reconnectMeter()
  f.poll.receive([3,f.reads()[0][1],{status:'Rejected'}])
  f.tick(12000)
  return f
}

for(const heartbeat of [true,false])test('Repeated refusals leave time for the charger clock · heartbeat '+heartbeat,()=>{
  const {frames,station,tick,poll,warnings}=declinedReconnect()
  const early=frames.length
  assert.deepEqual(poll.reconnect,{status:'rejected',meter:'rejected',phase:'quiet',heartbeat:false})
  tick(48000)
  if(heartbeat)poll.receive([2,'private','Heartbeat',{}],[3,'private',{currentTime:new Date(station.now()).toISOString()}])
  tick(29999)
  assert.equal(poll.reconnect.heartbeat,heartbeat)
  assert.equal(poll.allowUnconfirmedRead,false)
  assert.equal(frames.length,early)
  assert.equal(station.last,undefined)
  tick(1)
  assert.equal(poll.reconnect.phase,'checking')
  assert.equal(frames.length,early+1)
  assert.deepEqual(frames.at(-1).slice(2),['TriggerMessage',{requestedMessage:'StatusNotification',connectorId:1}])
  assert.equal(poll.allowUnconfirmedRead,false)
  poll.receive([3,frames.at(-1)[1],{status:'Rejected'}])
  tick(11000)
  assert.equal(frames.length,early+1)
  tick(1000)
  assert.equal(poll.allowUnconfirmedRead,true)
  assert.equal(frames.at(-1)[2],'GetConfiguration')
  assert.equal(station.last,undefined)
  assert.equal(warnings.length,4)
  assert.ok(!JSON.stringify(poll.reconnect).includes('private'))
  poll.boot()
  assert.equal(poll.reconnect,undefined)
  assert.equal(poll.allowUnconfirmedRead,false)
})
test('A connector report interrupts the quiet interval without waiting or retaining a refusal',()=>{
  const {frames,station,poll,tick}=declinedReconnect()
  const at=station.clock()
  station.last={timestamp:base+at,at,timestamped:true,status:'SuspendedEV'}
  poll.receive([2,'fresh','StatusNotification',{connectorId:1}],[3,'fresh',{}])
  assert.equal(poll.reconnect,undefined)
  tick(100)
  assert.equal(frames.at(-1)[3].requestedMessage,'MeterValues')
  assert.equal(poll.allowUnconfirmedRead,false)
})
test('A fresh verification of a pending Stop gets priority over the quiet interval',()=>{
  const {station,poll,tick,frames}=declinedReconnect()
  station.justStopped=true
  tick(1000,{stopped:true})
  assert.equal(frames.at(-1)[3].requestedMessage,'StatusNotification')
  assert.equal(poll.reconnect,undefined)
})
test('No clock evidence from an invalid, replayed or other message',()=>{
  const {poll}=declinedReconnect()
  const q=[2,'PRIVATE','Heartbeat',{}],r=[3,'PRIVATE',{currentTime:new Date(base).toISOString()}]
  poll.receive(q,r,true)
  poll.receive(q,[4,'PRIVATE','InternalError','PRIVATE',{}])
  poll.receive([2,'PRIVATE','MeterValues',{}],r)
  assert.equal(poll.reconnect.heartbeat,false)
})
for(const answer of [null,'NotImplemented','Accepted']){
  test('Only a confirmed triple refusal can delay routine checks · '+answer,()=>{
    const {poll,tick,frames}=reconnectMeter({},answer)
    tick(55000)
    assert.equal(poll.reconnect,undefined)
    assert.equal(poll.allowUnconfirmedRead,false)
    assert.equal(frames.at(-1)[3].requestedMessage,'StatusNotification')
  })
}

test('Checks exposes only recognized reconnect categories while connector evidence is missing',t=>{
  const fs=require('node:fs')
  const {readCommission}=require(join(root,'lib/commission'))
  const storage=fs.mkdtempSync(join(require('node:os').tmpdir(),'telto-report-'))
  t.after(()=>fs.rmSync(storage,{recursive:true,force:true}))
  fs.mkdirSync(join(storage,'teltocharge'),{mode:0o700})
  const state={configured:true,revision:'profile'}
  const reconnect={status:'rejected',phase:'quiet',heartbeat:true,meter:'rejected'}
  const read=(patch={})=>readCommission(storage,state,{at:Date.now(),revision:state.revision,
    recognized:true,identified:true,listening:true,authenticated:true,connector:'Unknown',
    canStart:false,canStop:false,pending:false,session:false,reconnect,...patch}).live
  assert.deepEqual(read({reconnect:{...reconnect,reason:'untrusted',reference:17}}).reconnect,reconnect)
  assert.deepEqual(read({reconnect:{...reconnect,phase:'checking',heartbeat:'yes',meter:'untrusted'}}).reconnect,
    {status:'rejected',phase:'checking',heartbeat:false})
  for(const patch of [{connector:'Preparing'},{pending:true},{session:true},{canStart:true},{canStop:true},
    {error:'disconnected'},{recognized:false},{identified:false},{listening:false},{authenticated:false},
    {reconnect:{...reconnect,status:'accepted'}},{reconnect:{...reconnect,phase:'untrusted'}}]){
    assert.equal(read(patch).reconnect,undefined)
  }
  assert.equal(read({at:0}),null)
  assert.equal(read({revision:'changed'}),null)
})
