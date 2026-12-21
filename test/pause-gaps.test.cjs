'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {fixture}=require('./paused-lab.cjs')
const {homeValue}=require(join(process.env.TELTO_PACKAGE||join(__dirname,'..'),'lib/station'))

function paused(gap,legacy=true) {
  const f=fixture(undefined,{legacy})
  f.tick(14000);f.sample()
  f.tick(15000);f.sample()
  assert.equal(f.s.read().displayStopped,true)
  assert.equal(f.s.read().canStart,true)
  f.tick(gap);f.sample()
  return f
}

test('A missing periodic sample preserves only the unexpired Off, never a command grant',async()=>{
  for(const legacy of [false,true])for(const gap of [15000,29999,30000,31000,44999,45000]){
    const f=paused(gap,legacy),state=f.s.read()
    assert.equal(homeValue(state,'on'),gap<45000?false:null,'gap '+gap)
    assert.equal(state.uncertain,true)
    assert.equal(state.on,null)
    assert.equal(state.canStop,false)
    assert.equal(state.canStart,gap<30000)
    assert.equal(f.saved.issued,null)
    if(gap<30000)continue
    assert.equal(state.resume,undefined)
    for(const value of [true,false])await assert.rejects(f.s.write(value),/unconfirmed/)
    assert.deepEqual(f.actions(),[])
    f.tick(45000-gap)
    assert.equal(homeValue(f.s.read(),'on'),null)
  }
})

test('More matching samples cannot roll forward the old display deadline on either clock',()=>{
  for(const clock of ['now','clock']){
    const f=paused(30000)
    f.tick(14000);f.sample()
    assert.equal(homeValue(f.s.read(),'on'),false)
    const original=f.s[clock]
    f.s[clock]=()=>original()+1000
    assert.equal(homeValue(f.s.read(),'on'),null)
    assert.equal(f.s.read().canStart,false)
    assert.deepEqual(f.actions(),[])
  }
})

test('Only a new pause with enough fresh flat samples restores normal eligibility',()=>{
  const f=paused(30000)
  f.tick(15000);f.sample()
  assert.equal(homeValue(f.s.read(),'on'),null)
  f.tick();f.status()
  assert.equal(f.s.read().canStart,false)
  f.tick(14000);f.sample()
  assert.equal(homeValue(f.s.read(),'on'),false)
  assert.equal(f.s.read().resume,'new')
  assert.equal(f.s.read().canStop,false)
  assert.deepEqual(f.actions(),[])
})

test('A carried display drops immediately on conflicting, invalid or missing evidence',()=>{
  for(const change of [
    f=>f.sample(302,'1'),f=>f.sample(302,'0','121'),f=>f.sample(303),
    f=>f.call('MeterValues',{connectorId:1,transactionId:302,meterValue:[]}),
    f=>f.call('MeterValues',{connectorId:1,transactionId:302,meterValue:[{
      timestamp:f.s.iso(),sampledValue:[{measurand:'Power.Active.Import',unit:'W',value:'0'}]}]}),
    f=>f.boot(),f=>f.s.detach(),f=>f.revoke(),f=>f.status('Faulted'),f=>f.status('SuspendedEV'),
    f=>f.status('Available'),f=>f.status('Charging'),f=>f.start(),
    f=>{const now=f.s.now;f.s.now=()=>now()-2000},
    f=>{const clock=f.s.clock;f.s.clock=()=>clock()-2000}
  ]){
    const f=paused(30000)
    assert.equal(f.s.read().displayStopped,true)
    f.tick()
    change(f)
    assert.equal(f.s.read().displayStopped,false,String(change))
    assert.equal(f.s.read().canStart,false)
    assert.equal(f.s.read().canStop,false)
    assert.deepEqual(f.actions(),[])
  }
})

test('Only a fresh, stable zero pair qualifies for an extra read before initial confirmation',()=>{
  for(const clock of ['now','clock']){
    const f=fixture(undefined,{legacy:true})
    f.tick(46000);f.status();f.tick();f.sample()
    assert.equal(f.s.needsPauseRefresh(),false)
    f.tick(15000);f.sample()
    assert.equal(f.s.needsPauseRefresh(),true)
    assert.equal(homeValue(f.s.read(),'on'),null)
    assert.equal(f.s.read().canStart,false)
    const original=f.s[clock]
    f.s[clock]=()=>original()+30000
    assert.equal(f.s.needsPauseRefresh(),false)
  }
  for(const change of [
    f=>{f.tick(13999);f.sample()},f=>{f.tick(15000);f.sample(303)},
    f=>{f.tick(15000);f.sample(302,'0','121')},f=>{f.tick(15000);f.sample(302,'1')},
    f=>f.revoke(),f=>f.s.detach(),f=>f.s.suspendWrites(),f=>f.status('Faulted')
  ]){
    const f=fixture(undefined,{legacy:true})
    assert.equal(f.s.needsPauseRefresh(),true)
    change(f)
    assert.equal(f.s.needsPauseRefresh(),false,String(change))
  }
})

function ready(){
  const f=fixture(undefined,{legacy:true})
  f.tick();f.status('Available');f.tick();f.status('Preparing');f.tick()
  return f
}

test('An uncertain transport blocks new Home writes, retaining independent readings and sent Stop',async()=>{
  const f=ready()
  f.s.suspendWrites()
  await assert.rejects(f.s.write(true),/unconfirmed/)
  assert.equal(f.s.read().canStart,false)
  assert.equal(f.start().idTagInfo.status,'Invalid')
  assert.equal(f.s.transaction,null)
  f.s.transportUncertain=false
  f.tick()
  const fresh=f.start()
  assert.equal(fresh.idTagInfo.status,'Accepted')
  f.s.suspendWrites()
  f.status('Charging')
  assert.equal(homeValue(f.s.read(),'on'),true)
  assert.equal(f.s.read().canStop,false)
  await assert.rejects(f.s.write(false),/unconfirmed/)
  assert.deepEqual(f.actions(),[])
  f.s.transportUncertain=false
  const stop=f.s.write(false)
  f.s.suspendWrites()
  f.ack()
  f.stop(fresh.transactionId)
  f.status('Finishing')
  await stop
  assert.equal(f.actions().length,1)
  f.s.detach()
  assert.equal(f.s.transportUncertain,false)
})

test('Unanswered pings cancel paused, pending and late starts without replay',async()=>{
  for(const type of ['paused','pending','late']){
    const f=type==='paused'?fixture(undefined,{legacy:true}):ready()
    const result=assert.rejects(f.s.write(true),/unknown/)
    if(type==='late'){
      f.ack()
      f.tick(6500)
      assert.ok(f.s.late)
    }
    f.s.suspendWrites()
    await result
    assert.equal(f.s.read().canStart,false)
    assert.equal(f.s.read().pending,null)
    f.s.transportUncertain=false
    if(type==='paused'){
      f.cfg()
      assert.deepEqual(f.actions(),[])
    }else{
      const tag=f.actions()[0][3].idTag
      assert.equal(f.start(tag).idTagInfo.status,'Invalid')
      assert.equal(f.actions().length,1)
    }
  }
})

test('An observed Start can still receive its matching result during a pong delay',async()=>{
  const f=ready()
  const result=f.s.write(true)
  const tag=f.actions()[0][3].idTag
  assert.equal(f.start(tag).idTagInfo.status,'Accepted')
  f.s.suspendWrites()
  assert.equal(f.s.read().pending,'start')
  f.ack()
  await result
  assert.equal(f.s.read().on,true)
  assert.equal(f.s.read().canStop,false)
  f.s.transportUncertain=false
  assert.equal(f.s.read().canStop,true)
  assert.equal(f.actions().length,1)
})
