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
    assert.equal(warning.length,2)
    assert.ok(warning.every(s=>!s.includes('SAMPLE-PRIVATE')))
  })
}

function identityTrace() {
  const frames=[],lines=[]
  const write=line=>lines.push(line)
  const check=identification(frame=>frames.push(frame),{info:write,warn:write})
  return {check,frames,lines}
}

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
    assert.equal(check.tick(20),false)
    assert.equal(lines.filter(s=>s.includes('probe 1 '+outcome)).length,1)
    assert.ok(lines.some(s=>s.includes('without BootNotification')))
    assert.ok(lines.every(s=>!s.includes(id)&&!s.includes('PRIVATE')&&!s.includes('identified.')))
    assert.equal(frames.length,1)
  })
}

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

function fixture() {
  const frames=[]
  let ms=0
  const station={verified:false,clock:()=>ms,now:()=>base+ms,read:()=>({status:station.last?.status??'Unknown'})}
  const poll=diagnostics({readOfflineSettings:true},station,frame=>frames.push(frame))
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
