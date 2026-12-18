'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const {join}=require('node:path')
const { Station } = require(join(process.env.TELTO_PACKAGE || join(__dirname,'..'),'lib','station.js'))
const boot = { chargePointVendor:'Teltonika', chargePointModel:'EVC121', chargePointSerialNumber:'TEST-01', firmwareVersion:'1.16.6' }
function lab(options = {}) {
  let n=0, elapsed=0, time=Date.parse('2026-12-18T00:59:50Z')
  const sent=[], view=[]
  const s=new Station({
    serial:'TEST-01', manual:true, allowedTags:['LOCAL'], makeTag:()=> 'HOME01',
    makeTransaction:()=>41, now:()=>time+elapsed, clock:()=>elapsed,
    change:v=>view.push(v), ...options
  })
  s.attach(frame=>sent.push(frame))
  const stamp=()=>new Date(time+elapsed).toISOString()
  const call=(action,payload,id=String(++n))=>s.receive([2,id,action,payload])
  const status=(name,props={})=>call('StatusNotification',{connectorId:1,status:name,errorCode:'NoError',timestamp:stamp(),...props})
  const start=(tag='HOME01',props={})=>call('StartTransaction',{connectorId:1,idTag:tag,meterStart:250,timestamp:stamp(),...props})[2]
  const stop=(id=41)=>call('StopTransaction',{transactionId:id,meterStop:251,timestamp:stamp()})
  const ack=(result='Accepted')=>s.receive([3,sent.at(-1)[1],{status:result}])
  const tick=ms=>{elapsed+=ms;s.tick()}
  return {s,call,status,start,stop,ack,tick,sent,view,stamp,ready(){call('BootNotification',boot);status('Preparing')}}
}
test('Unknown commands carry bounded diagnostics and cannot be retried on the same connection',async()=>{
  for(const [response,reason] of [
    [id=>[4,id,'FormationViolation','PRIVATE',{}],'CALLERROR FormationViolation'],
    [id=>[4,id,'PRIVATE','PRIVATE',{details:'PRIVATE'}],'CALLERROR other'],
    [id=>[3,id,{}],'missing result status'],
    [id=>[3,id,{status:'PRIVATE'}],'unexpected result status'],
    [id=>[2,id,'StatusNotification',{}],'invalid StatusNotification']
  ]){
    const {s,ready,call,sent,status}=lab()
    ready()
    const result=s.write(true)
    call('Authorize',{idTag:'PRIVATE'})
    s.receive(response(sent[0][1]))
    await assert.rejects(result,e=>e.message==='unknown' && e.reason===reason && e.auth==='other' &&
      !JSON.stringify(e).includes('PRIVATE'))
    status('Preparing')
    await assert.rejects(s.write(true),/unconfirmed/)
    assert.equal(sent.length,1)
    s.detach()
  }
  const {s,ready}=lab()
  s.attach(()=>{throw Error('PRIVATE')})
  ready()
  await assert.rejects(s.write(true),e=>e.reason==='send failed' && e.auth==='none')
  s.detach()
})
test('A car waiting for 01:00 can have a session without drawing power',()=>{
  const {s,ready,start,tick,status,sent}=lab()
  ready()
  assert.equal(s.read().on,false)
  assert.equal(start('LOCAL').idTagInfo.status,'Accepted')
  status('SuspendedEV')
  assert.equal(s.read().on,true)
  assert.equal(s.read().inUse,false)
  tick(10000)
  assert.equal(s.read().inUse,false)
  status('Charging')
  assert.equal(s.read().inUse,true)
  status('SuspendedEV')
  assert.equal(s.read().inUse,false)
  assert.deepEqual(sent,[])
  s.detach()
})
test('Acceptance alone cannot confirm Start or Stop. Waiting remains stoppable',async()=>{
  const {s,ready,start,stop,ack,status,sent,call}=lab()
  ready()
  const result=s.write(true)
  assert.deepEqual(sent[0].slice(2),['RemoteStartTransaction',{connectorId:1,idTag:'HOME01'}])
  await assert.rejects(s.write(true),/busy/)
  ack()
  assert.equal(s.read().on,false)
  assert.equal(s.read().inUse,false)
  assert.equal(call('Authorize',{idTag:'HOME01'})[2].idTagInfo.status,'Accepted')
  start()
  status('SuspendedEV')
  await result
  assert.equal(s.read().on,true)
  assert.equal(s.read().inUse,false)
  await s.write(true)
  assert.equal(sent.length,1)
  const done=s.write(false)
  assert.deepEqual(sent[1].slice(2),['RemoteStopTransaction',{transactionId:41}])
  ack()
  assert.equal(s.read().on,true)
  stop(42)
  assert.equal(s.read().on,true)
  stop()
  status('Finishing')
  await done
  assert.equal(s.read().on,false)
  assert.equal(sent.length,2)
})
test('Inspect answers status but refuses authorizations, starts and Home writes',async()=>{
  const {s,ready,call,start,sent,status}=lab({manual:false})
  ready()
  assert.equal(call('Authorize',{idTag:'LOCAL'})[2].idTagInfo.status,'Invalid')
  assert.equal(start('LOCAL').idTagInfo.status,'Invalid')
  await assert.rejects(s.write(true))
  status('Charging')
  assert.equal(s.read().inUse,true)
  await assert.rejects(s.write(false))
  assert.deepEqual(sent,[])
})
test('Requires correct boot, fresh connector 1, no fault and a plausible plug state',async()=>{
  const {s,call,ready,status,sent}=lab()
  assert.equal(call('BootNotification',{...boot,chargePointSerialNumber:'another'})[2].status,'Rejected')
  assert.equal(s.read().on,null)
  await assert.rejects(s.write(true))
  ready()
  status('Available')
  await assert.rejects(s.write(true))
  status('Preparing',{connectorId:0,status:'Available'})
  await assert.rejects(s.write(true))
  status('Faulted')
  assert.equal(s.read().inUse,null)
  await assert.rejects(s.write(true))
  status('Preparing')
  status('Faulted',{connectorId:0,errorCode:'OtherError'})
  await assert.rejects(s.write(true))
  assert.deepEqual(sent,[])
})
test('No authorizing arbitrary tags and no duplicate transaction allocation',()=>{
  let id=300
  const {s,ready,start,status,call,stamp}=lab({makeTransaction:()=>++id})
  ready()
  assert.equal(start('WRONG').idTagInfo.status,'Invalid')
  const event={connectorId:1,idTag:'LOCAL',meterStart:123,timestamp:stamp()}
  const first=call('StartTransaction',event,'54')
  assert.deepEqual(call('StartTransaction',event,'54'),first)
  assert.equal(call('StartTransaction',event,'55')[2].transactionId,first[2].transactionId)
  status('Charging')
  assert.equal(s.read().inUse,true)
})
test('No retry after an uncertain start, including disconnect and reattach',async()=>{
  const {s,ready,sent,tick,status,ack}=lab()
  ready()
  const pending=s.write(true)
  tick(7000)
  await assert.rejects(pending,/unknown/)
  ack()
  status('Preparing')
  await assert.rejects(s.write(true))
  s.detach()
  assert.equal(s.read().inUse,null)
  s.attach(x=>sent.push(x))
  ready()
  await assert.rejects(s.write(true))
  assert.equal(sent.length,1)
  status('Available')
  status('Preparing')
  assert.equal(s.read().canStart,true)
})
test('Stale, conflicting and delayed telemetry cannot revive a session',async()=>{
  const {s,ready,start,status,call,tick,stamp,sent}=lab()
  ready()
  start('LOCAL')
  status('Charging')
  const prev=stamp()
  tick(20000)
  status('SuspendedEV')
  status('Charging',{timestamp:prev})
  assert.equal(s.read().inUse,false)
  tick(121000)
  call('Heartbeat',{})
  assert.equal(s.read().on,null)
  status('Preparing',{timestamp:prev})
  await assert.rejects(s.write(true))
  assert.equal(sent.length,0)
})
test('Rejected, concurrent, lost and disconnected commands do not get replayed',async()=>{
  const {s,ready,ack,sent}=lab()
  ready()
  const one=s.write(true)
  ack('Rejected')
  await assert.rejects(one,/rejected/)
  const two=s.write(true)
  s.detach()
  await assert.rejects(two,/unknown/)
  assert.equal(s.read().on,null)
  assert.equal(sent.length,2)
})
test('Charging after a reconnect is observable but cannot be stopped with a guessed ID',async()=>{
  const {s,ready,start,status,sent}=lab()
  ready(); start('LOCAL'); status('Charging')
  s.detach()
  s.attach(x=>sent.push(x))
  ready(); status('Charging')
  assert.equal(s.read().inUse,true)
  await assert.rejects(s.write(false))
  assert.equal(sent.length,0)
})
test('Unplugging during Stop retires the old transaction before another plug',async()=>{
  const {s,ready,start,status,sent,ack,tick}=lab()
  ready(); start('LOCAL'); status('Charging')
  const stop=assert.rejects(s.write(false),/unknown/)
  ack(); tick(3000); status('Available'); tick(4000)
  await stop
  status('Preparing'); status('Charging')
  assert.equal(s.read().canStop,false)
  await assert.rejects(s.write(false))
  assert.equal(sent.length,1)
  assert.equal(start('LOCAL').idTagInfo.status,'Accepted')
})
test('A cached authorization cannot extend the time window for a lost start',async()=>{
  const {s,ready,call,ack,tick}=lab()
  ready()
  const sent=assert.rejects(s.write(true),/unknown/)
  ack()
  const authorize=()=>call('Authorize',{idTag:'HOME01'},'grant')[2].idTagInfo.status
  assert.equal(authorize(),'Accepted')
  tick(31000)
  await sent
  assert.equal(authorize(),'Invalid')
})
test('A duplicate positive StartTransaction cannot reopen a finished session',()=>{
  const {s,ready,call,stop,stamp,status}=lab()
  ready()
  const payload={connectorId:1,idTag:'LOCAL',meterStart:1,timestamp:stamp()}
  const replay=()=>call('StartTransaction',payload,'repeat')[2].idTagInfo.status
  assert.equal(replay(),'Accepted')
  stop();status('Available')
  assert.equal(replay(),'Invalid')
  assert.equal(s.read().on,false)
})

test('A waiting request is opt-in, one-shot, and needs a matching real transaction for Stop',async()=>{
  const {s,call,status,tick,sent,ack,start,stop}=lab({allowedTags:[],allowWaitingStart:true})
  call('BootNotification',boot)
  status('SuspendedEVSE')
  await assert.rejects(s.write(true))
  tick(12000)
  status('SuspendedEVSE')
  assert.equal(s.read().on,null)
  await assert.rejects(s.write(false))
  assert.equal(s.read().canStart,true)
  assert.equal(sent.length,0)
  const pending=s.write(true)
  ack()
  assert.equal(s.read().canStop,false)
  assert.equal(start().idTagInfo.status,'Accepted')
  await pending
  assert.equal(s.read().canStop,true)
  const end=s.write(false)
  assert.equal(sent[1][3].transactionId,41)
  ack()
  stop()
  status('SuspendedEVSE')
  await end
  assert.equal(s.read().on,false)
  assert.deepEqual(sent.map(frame=>frame[2]),['RemoteStartTransaction','RemoteStopTransaction'])
})
test('No waiting retries, inferred transaction IDs or starts after contrary evidence', async()=>{
  for (const why of ['declined','meter','charging','vehicle','stale','disconnect','badStart','notEnabled','localTags']) {
    const {s,call,tick,status,sent,ack,start}=lab({allowedTags:why==='localTags'?['LOCAL']:[],allowWaitingStart:why!=='notEnabled'})
    call('BootNotification',boot)
    tick(13000)
    status('SuspendedEVSE')
    if (why==='declined') {
      const rejected=assert.rejects(s.write(true),/rejected/)
      ack('Rejected')
      await rejected
    }
    if (why==='meter') call('MeterValues',{connectorId:1,meterValue:[],transactionId:231})
    if (why==='charging') {status('Charging');status('SuspendedEVSE')}
    if (why==='vehicle') {status('SuspendedEV');status('SuspendedEVSE')}
    if (why==='badStart') assert.equal(start('OTHER').idTagInfo.status,'Invalid')
    if (why==='stale') tick(121000)
    if (why==='disconnect') s.detach()
    await assert.rejects(s.write(true),undefined,why)
    await assert.rejects(s.write(false),undefined,why)
    assert.equal(sent.length,why==='declined'?1:0,why)
  }
})
