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
test('An idle peer has the normal boot deadline, even if it acknowledges the probe',()=>{
  const frames=[]
  const check=identification(frame=>frames.push(frame),{warn:assert.fail})
  check.receive([2,'status','StatusNotification',{}])
  assert.equal(check.tick(2),true)
  assert.equal(frames.length,0)
  assert.equal(check.tick(3),true)
  check.receive([3,frames[0][1],{status:'Accepted'}])
  assert.equal(check.tick(19),true)
  assert.equal(check.tick(20),false)
  assert.equal(frames.length,1)
})

for (const kind of ['StartTransaction','StopTransaction','MeterValues']) {
  test('Before identification, '+kind+' gets only one additional identity probe and a fixed deadline',()=>{
    const frames=[],warning=[]
    const check=identification(frame=>frames.push(frame),{warn:s=>warning.push(s)})
    const report=[2,'queued',kind,{idTag:'SAMPLE-PRIVATE'}]
    check.receive(report)
    assert.equal(frames.length,1)
    check.receive([3,frames[0][1],{status:'Rejected'}])
    for (let elapsed=1;elapsed<60;elapsed++) {
      check.receive(report)
      assert.equal(check.tick(elapsed),true)
      assert.equal(frames.length,elapsed<20?1:2)
    }
    assert.equal(check.tick(60),false)
    assert.notEqual(frames[0][1],frames[1][1])
    for(const f of frames) assert.deepEqual(f.slice(2),['TriggerMessage',{requestedMessage:'BootNotification'}])
    assert.equal(warning.length,1)
    assert.match(warning[0],/before identification/)
    assert.ok(warning.every(s=>!s.includes('SAMPLE-PRIVATE')))
  })
}

function identityTrace() {
  const frames=[],lines=[]
  const write=line=>lines.push(line)
  const check=identification(frame=>frames.push(frame),{debug:write,info:write,warn:write})
  return {check,frames,lines}
}

test('An early Authorize burst advances only the first probe, never the deadline or trust',()=>{
  for(const outcome of ['Rejected','Accepted','NotImplemented','silent']){
    const {check,frames,lines}=identityTrace()
    const call=[2,'PRIVATE-CALL','Authorize',{idTag:'PRIVATE-TAG'}]
    check.receive(call)
    assert.equal(frames.length,1)
    if(outcome!=='silent')check.receive([3,frames[0][1],{status:outcome}])
    const retry=outcome==='Rejected'
    const deadline=retry?60:20
    for(let s=1;s<deadline;s++){
      check.receive(call,true)
      if(s<=16)check.receive([2,'PRIVATE-'+s,'Authorize',{idTag:'PRIVATE-TAG'}])
      assert.equal(check.tick(s),true)
      assert.equal(frames.length,s<20?1:s<47?2:3)
      if(s===20 || s===47)check.receive([3,frames.at(-1)[1],{status:'Rejected'}])
    }
    assert.equal(check.tick(deadline),false)
    for(const frame of frames)assert.deepEqual(frame.slice(2),['TriggerMessage',{requestedMessage:'BootNotification'}])
    check.finish(false)
    check.finish(false)
    assert.equal(lines.filter(s=>s.startsWith('Authorize before identification')).length,1)
    assert.deepEqual(lines.filter(s=>s.includes('Authorize calls before identification')),[
      'Observed '+(deadline+16)+' Authorize calls before identification. '+(deadline-1)+' used cached call IDs.'])
    assert.ok(lines.every(s=>!/PRIVATE|identify-/.test(s)))
  }
})

test('Malformed Authorize cannot advance a probe and a later Authorize cannot duplicate one',()=>{
  const {check,frames}=identityTrace()
  for(const frame of [
    [2,'x','Authorize',{}], [2,'x','Authorize',{idTag:42}],
    [2,'x','Authorize',{idTag:'A'.repeat(21)}], [2,'','Authorize',{idTag:'A'}],
    [2,'x'.repeat(37),'Authorize',{idTag:'A'}], [2,'x','Authorize',null],
    [2,'x','Authorize',{idTag:'A'},{}], [3,'x','Authorize',{idTag:'A'}]
  ])check.receive(frame)
  assert.equal(frames.length,0)
  check.tick(3)
  check.receive([2,'x','Authorize',{idTag:'A'}])
  assert.equal(frames.length,1)
  check.receive([3,frames[0][1],{status:'Accepted'}])
  check.receive([2,'y','Authorize',{idTag:'A'}])
  assert.equal(check.tick(20),false)
  assert.equal(frames.length,1)
})

test('An early Authorize is separate from queued transaction evidence, including across reconnects',()=>{
  const previous=identityTrace()
  previous.check.receive([2,'first','Authorize',{idTag:'PRIVATE'}])
  previous.check.finish(false)
  for(const kind of ['MeterValues','StartTransaction']){
    const {check,frames,lines}=identityTrace()
    const queued=[2,'queued',kind,{connectorId:1,meterValue:[{}]}]
    const call=[2,'first','Authorize',{idTag:''}]
    check.receive(call)
    assert.equal(frames.length,1)
    check.receive(queued)
    check.receive(call,true)
    check.receive([3,previous.frames[0][1],{status:'Rejected'}])
    check.receive([3,frames[0][1],{status:'Rejected'}])
    assert.equal(check.tick(20),true)
    check.receive([3,frames[1][1],{status:'Rejected'}])
    assert.equal(check.tick(47),true)
    assert.equal(frames.length,kind==='MeterValues'?3:2)
    assert.equal(check.tick(60),false)
    check.finish(false)
    assert.ok(lines.includes('Observed 2 Authorize calls before identification. 1 used cached call IDs.'))
    assert.ok(lines.every(line=>!line.includes('PRIVATE')))
  }
})

for(const [outcome,answer] of [
  ['accepted',id=>[3,id,{status:'Accepted'}]],
  ['rejected',id=>[3,id,{status:'Rejected'}]],
  ['not implemented',id=>[3,id,{status:'NotImplemented'}]],
  ['not implemented',id=>[4,id,'NotImplemented','PRIVATE',{}]],
  ['not supported',id=>[4,id,'NotSupported','PRIVATE',{}]],
  ['protocol error',id=>[4,id,'ProtocolError','PRIVATE',{detail:'PRIVATE'}]],
  ['protocol error',id=>[3,id,{status:'Accepted'},'PRIVATE']],
  ['protocol error',id=>[3,id,{status:'PRIVATE'}]]
]) {
  const reply=answer('id')
  const type=reply[0]===4?'CALLERROR':reply.length===3?'CALLRESULT':'malformed reply'
  test('A matching probe '+type+' reports '+outcome+' once, without identifying the peer',()=>{
    const {check,frames,lines}=identityTrace()
    check.tick(3)
    const id=frames[0][1]
    check.receive(answer('PRIVATE'))
    check.receive(answer(id))
    check.receive(answer(id))
    const retry=outcome==='rejected'
    assert.equal(check.tick(20),retry)
    if(retry)assert.equal(check.tick(60),false)
    assert.equal(lines.filter(s=>s.includes('probe 1 '+outcome)).length,1)
    assert.ok(lines.some(s=>s.includes('without BootNotification')))
    assert.ok(lines.every(s=>!s.includes(id)&&!s.includes('PRIVATE')&&!s.includes('identified.')))
    assert.equal(frames.length,retry?2:1)
  })
}

test('A quiet charger rejecting the first probe gets another check with a fixed deadline',()=>{
  for(const status of ['Accepted','Rejected']){
    const {check,frames,lines}=identityTrace()
    check.tick(3)
    const reject=[3,frames[0][1],{status:'Rejected'}]
    check.receive(reject)
    assert.equal(check.tick(19),true)
    assert.equal(frames.length,1)
    assert.equal(check.tick(20),true)
    assert.equal(frames.length,2)
    assert.notEqual(frames[0][1],frames[1][1])
    for(const f of frames)assert.deepEqual(f.slice(2),['TriggerMessage',{requestedMessage:'BootNotification'}])
    check.receive(reject)
    check.receive([3,frames[1][1],{status}])
    assert.equal(check.tick(47),true)
    assert.equal(check.tick(59),true)
    assert.equal(check.tick(60),false)
    assert.equal(frames.length,status==='Rejected'?3:2)
    assert.equal(lines.filter(l=>l.includes('probe 2 '+status.toLowerCase())).length,1)
    assert.ok(lines.at(-1).includes('without BootNotification'))
  }
})

test('Two correlated refusals permit a final probe with a valid meter or on a quiet connection',()=>{
  for(const variant of ['valid','bad-meter','no-meter','late','first-accepted','second-accepted','stale-id','error']){
    const {check,frames,lines}=identityTrace()
    check.tick(3)
    const first=frames[0][1]
    check.receive([3,first,{status:variant==='first-accepted'?'Accepted':'Rejected'}])
    if(variant!=='no-meter')check.receive([2,'PRIVATE','MeterValues',
      {connectorId:variant==='bad-meter'?0:1,meterValue:[{timestamp:'2026-01-02T03:04:05Z',sampledValue:[{value:'123456'}]}]}])
    assert.equal(check.tick(20),true)
    const second=frames[1][1]
    const reply=variant==='error'?[4,second,'InternalError','PRIVATE',{}]:
      [3,variant==='stale-id'?first:second,{status:variant==='second-accepted'?'Accepted':'Rejected'}]
    if(variant!=='late')check.receive(reply)
    for(let sec=21;sec<47;sec++)assert.equal(check.tick(sec),true)
    assert.equal(frames.length,2)
    assert.equal(check.tick(47),true)
    if(variant==='late')check.receive(reply)
    const final=variant==='valid' || variant==='no-meter'
    if(final){
      const third=frames[2]
      assert.ok(third)
      assert.deepEqual(third.slice(2),['TriggerMessage',{requestedMessage:'BootNotification'}])
      assert.equal(new Set(frames.map(f=>f[1])).size,3)
      check.receive([3,third[1],{status:'Rejected'}])
    }
    for(let sec=48;sec<60;sec++)assert.equal(check.tick(sec),true)
    assert.equal(check.tick(60),false)
    assert.equal(frames.length,final?3:2)
    assert.ok(lines.every(s=>!s.includes('PRIVATE')&&!s.includes('123456')))
  }
})

test('Quiet recovery still requires an actual boot after a third accepted trigger',()=>{
  const {check,frames}=identityTrace()
  for(const second of [3,20,47]){
    assert.ok(check.tick(second))
    const f=frames.at(-1)
    assert.equal(f[3].requestedMessage,'BootNotification')
    check.receive([3,f[1],{status:second===47?'Accepted':'Rejected'}])
  }
  assert.equal(frames.length,3)
  for(let s=48;s<90;s++)assert.ok(check.tick(s))
  assert.equal(check.tick(90),false)
  assert.equal(frames.length,3)
})

test('Only the final matched acceptance adds a bounded wait for the actual boot, with no more requests',()=>{
  for(const result of ['accepted','malformed','expired','old-id','error','silent','rejected']){
    const {check,frames}=identityTrace()
    const meter=[2,'early','MeterValues',{connectorId:1,meterValue:[{sampledValue:[{value:'42'}]}]}]
    check.tick(3)
    check.receive(meter)
    check.receive([3,frames[0][1],{status:'Rejected'}])
    check.tick(20)
    check.receive([3,frames[1][1],{status:'Rejected'}])
    check.tick(47)
    const last=frames[2][1]
    const reply=[3,result==='old-id'?frames[1][1]:last,{status:result==='rejected'?'Rejected':'Accepted'}]
    if(result==='malformed')reply.push({})
    if(result==='expired')assert.equal(check.tick(60),false)
    if(result==='error')check.receive([4,last,'InternalError','',{}])
    else if(result!=='silent')check.receive(reply)
    check.receive(meter)
    assert.equal(check.tick(60),result==='accepted',result)
    if(result==='accepted'){
      for(let sec=61;sec<90;sec++){
        check.receive(reply)
        check.receive(meter)
        assert.equal(check.tick(sec),true)
      }
      assert.equal(check.tick(90),false)
    }
    assert.equal(frames.length,3)
  }
})

test('An unsolicited, late or malformed rejection never extends a quiet connection',()=>{
  for(const scenario of ['unrelated','late','malformed']){
    const {check,frames}=identityTrace()
    check.tick(3)
    const id=frames[0][1]
    if(scenario==='late')check.receive([3,id,{status:'Accepted'}])
    const result=[3,scenario==='unrelated'?'another':id,{status:'Rejected'}]
    if(scenario==='malformed')result.push('invalid')
    check.receive(result)
    assert.equal(check.tick(20),false)
    assert.equal(frames.length,1)
  }
})

test('An accepted trigger followed by pre-boot traffic and a rejection keeps both outcomes separate',()=>{
  const {check,frames,lines}=identityTrace()
  check.tick(3)
  check.receive([3,frames[0][1],{status:'Accepted'}])
  check.receive([2,'PRIVATE','StartTransaction',{}])
  assert.equal(check.tick(20),true)
  check.receive([3,frames[1][1],{status:'Rejected'}])
  assert.equal(check.tick(60),false)
  assert.ok(lines.some(s=>s.includes('probe 1 accepted')&&s.includes('Waiting for BootNotification')))
  assert.ok(lines.some(s=>s.includes('probe 2 rejected')))
  assert.ok(lines.every(s=>!s.includes('expired')))
})

test('A silent first probe expires before the retry, and its late reply cannot answer the second probe',()=>{
  const {check,frames,lines}=identityTrace()
  check.tick(3)
  check.receive([2,'PRIVATE','MeterValues',{}])
  assert.equal(check.tick(20),true)
  check.receive([3,frames[0][1],{status:'Accepted'}])
  assert.equal(check.tick(60),false)
  assert.equal(frames.length,2)
  for (const order of [1,2]) {
    assert.equal(lines.filter(s=>s.includes('probe '+order+' sent')).length,1)
    assert.equal(lines.filter(s=>s.includes('probe '+order+' expired without a reply')).length,1)
  }
  assert.ok(lines.every(s=>!s.includes('accepted')))
})

test('A pending probe separates disconnect or real boot from trigger acceptance and timeout',()=>{
  for (const boot of [true,false]) {
    const {check,lines}=identityTrace()
    check.tick(3)
    check.finish(boot)
    check.finish(false)
    assert.equal(lines.filter(s=>s.includes('unanswered at '+(boot?'BootNotification':'disconnect'))).length,1)
    assert.ok(lines.every(s=>!s.includes('accepted')&&!s.includes('expired')))
  }
})

test('Pre-boot samples use physical coordinates and report each observation once per connection',()=>{
  const timestamp='2028-06-09T13:40:01Z'
  const payload={meterStart:591286,connectorId:1,timestamp,idTag:'PRIVATE'}
  for (const change of [{meterStart:591287},{timestamp:'2028-06-09T13:40:02Z'}]) {
    const {check,frames,lines}=identityTrace()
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
    assert.equal(frames.length,1)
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
  for(let i=0;i<35;i++)tick(1000)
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
  tick(55000) // scheduled refresh, no actual StatusNotification yet
  const status=()=>frames.filter(f=>f[3].requestedMessage==='StatusNotification')
  assert.equal(status().length,2)
  return {...f,state,status}
}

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
