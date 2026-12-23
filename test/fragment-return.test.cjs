'use strict'

const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {diagnostics,connectionHistory}=require(join(process.env.TELTO_PACKAGE||join(__dirname,'..'),'lib/diagnostics'))
const {Station}=require(join(process.env.TELTO_PACKAGE||join(__dirname,'..'),'lib/station'))
const base=Date.parse('2026-01-01T00:00:00Z')

function returning({interruptedFragments=true,generic=false}={}){
  let clock=0
  const sent=[]
  const station={verified:true,resumed:true,manual:true,needsRecovery:true,nativePlug:true,bootWall:base,
    clock:()=>clock,now:()=>base+clock,issued:{id:15,receipt:'synthetic',t:base-5000},
    read:()=>({status:'Unknown'}),referenceStored:()=>true,bindingCurrent:()=>true,enrolled:()=>true,
    awaitingConnector:true,unpluggedAt:null,streamEligible:Station.prototype.streamEligible,
    paused:{modeVerified:()=>true}}
  const binding={nativeNoAuth:true,allowDefaultId:true,...(generic?{chargerProfile:'ocpp16j'}:{})}
  const poll=diagnostics(binding,station,frame=>sent.push(frame),undefined,{interruptedFragments})
  const tick=(ms,opts={})=>{clock=ms;poll.tick(opts)}
  const beat=(duplicate=false,ok=true)=>poll.receive([2,'hb','Heartbeat',{}],
    [ok?3:4,'hb',{currentTime:new Date(base+clock).toISOString()}],duplicate)
  function refuse(last='Rejected'){
    for(const ms of [5000,17000,29000,41000]){
      tick(ms)
      const [,id,method,payload]=sent.at(-1)
      assert.equal(method,ms===29000?'ExtendedTriggerMessage':'TriggerMessage')
      assert.equal(payload.requestedMessage,ms===41000?'MeterValues':'StatusNotification')
      poll.receive([3,id,{status:ms===41000?last:'Rejected'}])
    }
    tick(53000)
    assert.equal(sent.length,4)
  }
  poll.boot()
  return {poll,station,binding,tick,beat,refuse,sent}
}

test('An early status acknowledgement without a report preserves the original fallback',()=>{
  const {station,tick,poll,sent,beat,refuse}=returning()
  refuse()
  tick(64000)
  beat()
  tick(66999)
  assert.equal(sent.length,4)
  tick(67000)
  assert.equal(sent.length,5)
  assert.deepEqual(sent.at(-1).slice(2),['TriggerMessage',{requestedMessage:'StatusNotification',connectorId:1}])
  assert.equal(poll.reconnect.phase,'checking')
  assert.equal(station.last,undefined)
  assert.equal(station.needsRecovery,true)
  poll.receive([3,sent.at(-1)[1],{status:'Accepted'}])
  beat()
  for(let t=68000;t<131000;t+=1000){
    tick(t)
    assert.equal(sent.length,5)
    assert.equal(poll.allowUnconfirmedRead,false)
  }
  tick(131000)
  assert.equal(sent.length,6)
  assert.equal(sent.at(-1)[3].requestedMessage,'StatusNotification')
  tick(142999)
  assert.equal(poll.allowUnconfirmedRead,false)
  tick(143000)
  assert.equal(poll.allowUnconfirmedRead,true)
  tick(185999)
  assert.equal(sent.length,6)
  tick(186000)
  assert.equal(sent.length,7)
  assert.equal(station.last,undefined)
  assert.ok(sent.every(f=>f[3].requestedMessage))
})

for(const [why,patch] of Object.entries({
  'no fragment error':f=>{},'duplicate heartbeat':f=>{},'bad reply':f=>{},'no heartbeat':f=>{},
  'meter accepted':f=>{},'different session':f=>{f.station.issued={...f.station.issued,id:16}},
  'lost proof':f=>{f.station.referenceStored=()=>false},
  'unsupported Stop':f=>{f.station.issued.unsupportedStop=true},
  'verification pending':f=>{f.station.issued.verifyAfter=0},
  'inferred session':f=>{f.station.issued.inferred=true},
  'no mode readback':f=>{f.station.paused.modeVerified=()=>false},
  'no enrollment':f=>{f.station.enrolled=()=>false},'different profile':f=>{f.station.bindingCurrent=()=>false},
  'charger fault':f=>{f.station.stationFault=true},
  'unverified identity':f=>{f.station.verified=false},
  'concurrent report':f=>{f.poll.receive([2,'mv','MeterValues',{connectorId:1,transactionId:16}],[3,'mv',{}])},
  'different meter reference':f=>{f.station.meterReference={id:16}},
  'busy':f=>{},'pendingPong':f=>{},'draining':f=>{},'meterBusy':f=>{}
})){
  test('No expedited refresh during '+why,()=>{
    const f=returning({interruptedFragments:why!=='no fragment error'})
    f.refuse(why==='meter accepted'?'Accepted':'Rejected')
    f.tick(64000)
    if(why!=='no heartbeat')f.beat(why==='duplicate heartbeat',why!=='bad reply')
    patch(f)
    f.tick(68000,{[why]:true})
    assert.equal(f.sent.length,4)
    assert.equal(f.poll.allowUnconfirmedRead,false)
  })
}

test('A replacement is counted independently from a protocol failure or expired heartbeat',()=>{
  const history=connectionHistory()
  history.add('replaced')
  assert.deepEqual(history.snapshot().counts,{replaced:1})
})

test('Continuous fragmented input cannot starve normal status requests',()=>{
  const {tick,refuse,sent}=returning()
  refuse()
  for(const ms of [131000,132000,133000])tick(ms,{draining:true})
  assert.equal(sent.length,5)
  assert.equal(sent.at(-1)[3].requestedMessage,'StatusNotification')
})

test('A delayed pong preserves the first connector checks on a saved session',()=>{
  const {tick,poll,sent}=returning()
  tick(13000)
  tick(24999,{pendingPong:true})
  assert.equal(poll.initialRetryDue,false)
  tick(25000,{pendingPong:true})
  assert.equal(sent.length,2)
  assert.deepEqual(sent[1].slice(2),['TriggerMessage',{requestedMessage:'StatusNotification'}])
  tick(36999)
  assert.equal(poll.initialRetryDue,false)
  tick(37000,{busy:true})
  assert.equal(poll.initialRetryDue,true)
  tick(37001)
  assert.equal(poll.initialRetryDue,false)
})

test('A pending fallback waits for a pong without spending the status request',()=>{
  const {tick,refuse,sent,poll}=returning()
  refuse()
  for(const ms of [131000,132000,133000])tick(ms,{pendingPong:true})
  assert.equal(sent.length,4)
  assert.equal(poll.reconnect.phase,'quiet')
  tick(134000)
  assert.equal(sent.length,5)
  assert.equal(sent.at(-1)[3].requestedMessage,'StatusNotification')
  tick(135000)
  assert.equal(sent.length,5)
})

test('The ordinary poll yields to an outstanding pong on a returning session',()=>{
  const {tick,station,sent}=returning()
  station.needsRecovery=false
  station.transaction=station.issued
  station.last={status:'SuspendedEV',at:0,timestamp:base}
  tick(55000,{pendingPong:true})
  assert.deepEqual(sent,[])
  tick(56000)
  assert.equal(sent.length,1)
  assert.equal(sent[0][3].requestedMessage,'StatusNotification')
})

for(const at of [116000,116001]){
  test('A late heartbeat leaves at least 15 seconds before the fallback / '+at,()=>{
    const f=returning()
    f.refuse()
    f.tick(at-3000)
    f.beat()
    f.tick(at)
    const count=at===116000?5:4
    assert.equal(f.sent.length,count)
    f.tick(130999)
    assert.equal(f.sent.length,count)
    f.tick(131000)
    assert.equal(f.sent.length,count+1)
    assert.equal(f.sent.at(-1)[3].requestedMessage,'StatusNotification')
    assert.equal(f.poll.allowUnconfirmedRead,false)
  })
}

test('A heartbeat received during the first three checks cannot advance a later query',()=>{
  const {tick,beat,sent,poll}=returning()
  for(const ms of [5000,17000,29000,41000]){
    tick(ms)
    if(ms===41000)beat()
    poll.receive([3,sent.at(-1)[1],{status:'Rejected'}])
  }
  tick(53000)
  assert.equal(sent.length,4)
  tick(131000)
  assert.equal(sent.length,5)
})

// A recovered active connector with one ordinary poll at 55 s and a
// supplemental read at 70 s. Hold the pong across the last 95–98 s slot.
function missedWindow({eligible=true}={}){
  let now=0,enabled=eligible
  const times=[],events=[]
  const station={verified:true,resumed:true,manual:true,nativePlug:true,bootWall:base,grantEpoch:3,
    clock:()=>now,now:()=>base+now,issued:{id:8,receipt:'sample'},transaction:{id:8,recovered:true},
    last:{at:0,timestamp:base,timestamped:true,received:base,status:'SuspendedEV'},
    referenceStored:()=>true,bindingCurrent:()=>true,enrolled:()=>true,
    streamEligible:Station.prototype.streamEligible,paused:{modeVerified:()=>true},unpluggedAt:null,
    read(){
      const fresh=base+now-this.last.timestamp<120000
      return fresh?{status:this.last.status,on:true}:{status:'Unknown',on:null}
    }}
  const poll=diagnostics({nativeNoAuth:true,allowDefaultId:true},station,frame=>{
    assert.deepEqual(frame.slice(2),['TriggerMessage',{requestedMessage:'StatusNotification',connectorId:1}])
    times.push(now)
  },undefined,{recoveredSession:()=>enabled&&!station.pending,trace:x=>events.push(x)})
  const tick=(ms,flags={})=>{now=ms;poll.tick(flags)}
  poll.boot()
  tick(55000);tick(70000)
  station.transportUncertain=true
  for(let t=95000;t<104000;t+=1000)tick(t,{pendingPong:true})
  station.transportUncertain=false
  tick(104000,{draining:true})
  tick(110000)
  assert.deepEqual(times,[55000,70000,110000])
  return {tick,station,times,events,poll,stall:ms=>{now+=ms},disable:()=>{enabled=false}}
}

test('A missed final status read can use one free slot without moving the regular polls',()=>{
  const f=missedWindow()
  f.tick(121999)
  assert.deepEqual(f.times,[55000,70000,110000])
  f.tick(122000)
  for(let t=123000;t<=220000;t+=1000)f.tick(t)
  assert.deepEqual(f.times,[55000,70000,110000,122000,165000,220000])
  assert.deepEqual(f.events,['deferredStatus'])
})

for(const flag of ['busy','meterBusy','draining','pendingPong']){
  test('The missed read waits during '+flag,()=>{
    const f=missedWindow()
    f.tick(122000,{[flag]:true})
    assert.deepEqual(f.events,[])
    f.tick(123000)
    assert.deepEqual(f.times,[55000,70000,110000,123000])
    assert.deepEqual(f.events,['deferredStatus'])
  })
}

for(const [reason,change] of Object.entries({
  'no recovered session':()=>{},
  'new connector report':f=>{f.station.last={...f.station.last,timestamp:base+112000,at:112000,received:base+112000}},
  'session replaced with same number':f=>{f.station.transaction={...f.station.transaction}},
  'new grant':f=>{f.station.grantEpoch++},
  'Stop pending':f=>{f.station.pending={type:'stop'}},
  'receipt revoked':f=>{f.station.referenceStored=()=>false},
  'registration revoked':f=>{f.station.enrolled=()=>false},
  'binding changed':f=>{f.station.bindingCurrent=()=>false},
  'mode unverified':f=>{f.station.paused.modeVerified=()=>false},
  'link no longer eligible':f=>f.disable(),
  'station fault':f=>{f.station.stationFault=true},
  'meter stream restored':f=>{f.station.read=()=>({status:'Unknown',on:true,meterBacked:true})},
  'opportunity expired':f=>f.tick(149999,{busy:true})
})){
  test('Cancel a deferred status check on '+reason,()=>{
    const f=missedWindow({eligible:reason!=='no recovered session'})
    change(f)
    if(reason!=='opportunity expired')f.tick(122000)
    f.tick(150000)
    assert.deepEqual(f.times,[55000,70000,110000])
    assert.deepEqual(f.events,[])
  })
}

for(const [at,delay,sent] of [
  [149999,0,true],[149999,1,false],[149999,4000,false],[122000,-1,false],[122000,20,true]
]){
  test('Recheck the missed read deadline after storage at '+at+' with delay '+delay,()=>{
    const f=missedWindow()
    f.station.referenceStored=()=>{f.stall(delay);return true}
    f.tick(at)
    f.tick(165000)
    assert.deepEqual(f.times,[55000,70000,110000,...sent?[at+delay]:[],165000])
    assert.deepEqual(f.events,sent?['deferredStatus']:[])
  })
}
