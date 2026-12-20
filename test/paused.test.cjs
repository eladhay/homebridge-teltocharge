'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {fixture}=require('./paused-lab.cjs')
const {join}=require('node:path')
const {homeValue}=require(join(process.env.TELTO_PACKAGE||join(__dirname,'..'),'lib/station'))
const {diagnostics}=require(join(process.env.TELTO_PACKAGE||join(__dirname,'..'),'lib/diagnostics'))

test('A late pause refresh preserves Start only with an actual report, without sending a command',()=>{
  for(const response of ['status','ack-only']){
    const f=fixture(undefined,{legacy:true}),requests=[]
    const poll=diagnostics({},f.s,frame=>requests.push(frame))
    f.tick()
    f.status()
    poll.boot()
    const statuses=()=>requests.filter(frame=>frame[3].requestedMessage==='StatusNotification')
    for(let second=0;second<=110;second++){
      if(second)f.tick()
      if(second && second%15===0)f.sample()
      if(second===72 && response==='status')f.status()
      poll.tick({})
      if(second===55 || second===70){
        const reads=statuses()
        assert.equal(reads.length,second===55?2:3)
        poll.receive([3,reads.at(-1)[1],{status:'Accepted'}])
      }
      const state=f.s.read()
      assert.equal(state.displayStopped,true)
      assert.equal(state.canStart,second<90 || response==='status',response+' at '+second)
      assert.equal(state.canStop,false)
    }
    assert.equal(statuses().length,4)
    assert.ok(requests.every(frame=>frame[2]==='TriggerMessage'))
    assert.equal(f.actions().length,0)
  }
})

for(const event of ['off','clock','disconnect','boot','revoke','authorization','sample','different ID','lost history','mode']){
  test('Ordinary Home On cancels before any physical action on '+event,async()=>{
    const f=fixture()
    let paired=true
    assert.equal(f.s.read().resume,'matched')
    const request=assert.rejects(f.s.write(true,()=>paired))
    assert.equal(f.s.read().pending,'start')
    const query=f.sent.at(-1)
    await assert.rejects(f.s.write(true),/busy/)
    if(event==='off')await assert.rejects(f.s.write(false))
    if(event==='clock')f.tick(6500)
    if(event==='disconnect')f.s.detach()
    if(event==='boot')f.boot()
    if(event==='revoke')f.revoke()
    if(event==='authorization')paired=false
    if(event==='sample'){f.tick();f.sample(302,'1')}
    if(event==='different ID'){f.tick();f.sample(40)}
    if(event==='lost history')f.lose()
    if(event!=='disconnect')f.cfg(event==='mode'?'1':'2',query)
    await request
    assert.equal(f.actions().length,0)
    assert.equal(f.saved.issued,null)
  })
}

for(const event of ['off','clock','revoke','wrong stop','load','fault','disconnect','status only']){
  test('No follow-up Start when a confirmed close is interrupted by '+event,async()=>{
    const f=fixture()
    const request=assert.rejects(f.s.write(true))
    f.cfg()
    assert.deepEqual(f.actions().map(x=>x[2]),['RemoteStopTransaction'])
    f.ack()
    f.tick()
    if(event==='wrong stop')f.stop(200)
    if(event==='load')f.sample(302,'0.5')
    if(event==='status only')f.status('Finishing')
    if(event==='fault')f.status('Faulted')
    if(event!=='status only')f.stop()
    if(event==='off')await assert.rejects(f.s.write(false))
    if(event==='clock' || event==='status only')f.tick(7000)
    if(event==='revoke')f.revoke()
    if(event==='disconnect')f.s.detach()
    else {f.tick();f.status('Finishing')}
    await request
    assert.equal(f.actions().length,1)
  })
}
test('A station ending its own declined attempt restores standalone Home Start with no commands',()=>{
  const f=fixture()
  f.stop()
  f.tick()
  f.status('Finishing')
  assert.equal(f.s.read().resume,undefined)
  assert.equal(f.s.read().canStart,true)
  assert.equal(f.s.read().canStop,false)
  assert.equal(f.saved.issued,null)
  assert.deepEqual(f.s.history.ended,[302,301])
  assert.equal(f.actions().length,0)
})
test('A matched close can arrive before its acknowledgement',async()=>{
  const f=fixture()
  const request=f.s.write(true)
  f.cfg();f.tick();f.stop()
  assert.equal(f.actions().length,1)
  f.ack();f.tick();f.status('Finishing')
  assert.equal(f.actions().length,2)
  const tag=f.actions()[1][3].idTag
  f.ack();f.tick()
  assert.equal(f.start(tag).idTagInfo.status,'Accepted')
  f.status('Charging')
  await request
  assert.equal(f.s.read().canStop,true)
})
for(const policy of ['1','unsupported'])test('A contradictory or unverified invalid-ID policy blocks a targeted close '+policy,async()=>{
  const f=fixture(null,{policy})
  assert.equal(f.s.read().displayStopped,true)
  assert.equal(f.s.read().canStart,false)
  await assert.rejects(f.s.write(true))
  assert.equal(f.actions().length,0)
})

test('A prior Stop without history never queries the close policy, including after 30 seconds',async()=>{
  const f=fixture(null,{legacy:true})
  f.tick(15000);f.sample();f.tick();f.status();f.tick(15000);f.sample()
  assert.equal(f.s.read().resume,'new')
  assert.deepEqual(f.sent,[])
  const request=assert.rejects(f.s.write(true))
  assert.deepEqual(f.sent.map(x=>x[3].key),[['PlugAndChargeNoAuth']])
  f.cfg('1')
  await request
  assert.equal(f.actions().length,0)
})

test('Missing proof of the close policy remains blocked and emits one bounded reason',async()=>{
  const f=fixture(null,{unanswered:true})
  f.tick(8000);f.tick();f.tick()
  assert.equal(f.s.read().canStart,false)
  await assert.rejects(f.s.write(true))
  assert.equal(f.actions().length,0)
  assert.equal(f.logs.filter(line=>line.includes('policy read timed out')).length,1)
})

test('Unreadable or unrelated history is never a legacy Start opportunity',async()=>{
  for(const broken of [true,false]){
    const f=fixture(null,{legacy:true})
    if(broken)f.s.historyFailed=true
    else f.s.history={stop:f.s.plugStoppedAt-1,ended:[311],refused:null}
    f.tick()
    assert.equal(f.s.read().displayStopped,true)
    assert.equal(f.s.read().canStart,false)
    await assert.rejects(f.s.write(true))
    assert.deepEqual(f.actions(),[])
  }
})

for(const problem of ['meter change','charge','stop','expired write','wrong tag']){
  test('A fresh request cannot outlive '+problem,async()=>{
    const f=fixture(null,{legacy:true,slow:problem==='expired write'?7000:0})
    assert.equal(f.s.read().resume,'new')
    const request=assert.rejects(f.s.write(true))
    f.cfg()
    const tag=f.actions()[0][3].idTag
    f.tick()
    if(problem==='meter change')f.sample(999,'3000')
    if(problem==='charge')f.status('Charging')
    if(problem==='stop')f.stop()
    if(problem==='wrong tag')f.start('OTHER')
    assert.equal(f.start(tag).idTagInfo.status,'Invalid')
    await request
    assert.equal(f.actions().length,1)
    assert.equal(f.saved.issued,null)
    assert.equal(f.s.read().canStop,false)
  })
}
for(const problem of ['Faulted','Reserved','Unavailable','Charging','SuspendedEV']){
  test('A connector transition through '+problem+' invalidates the same Home tap',async()=>{
    const f=fixture()
    const request=assert.rejects(f.s.write(true))
    f.cfg();f.ack();f.tick();f.stop()
    f.tick();f.status(problem);f.tick();f.status('Preparing')
    await request
    assert.equal(f.actions().length,1)
  })
}
test('The policy read expires and is checked again before any physical command',async()=>{
  const f=fixture()
  f.tick(15000);f.sample();f.tick();f.status();f.tick(15000);f.sample()
  const request=assert.rejects(f.s.write(true))
  assert.equal(f.sent.at(-1)[3].key[0],'StopTransactionOnInvalidId')
  f.cfg('1')
  await request
  assert.equal(f.actions().length,0)
  assert.equal(f.s.read().canStart,false)
})

for(const legacy of [true,false])test('Reachable through a verified pause and confirmed close, legacy='+legacy,async()=>{
  const f=fixture(null,{legacy})
  const off=()=>{
    assert.equal(homeValue(f.s.read(),'on'),false)
    assert.equal(f.s.read().inUse,false)
  }
  off()
  const request=f.s.write(true)
  off()
  f.cfg();off()
  if(!legacy){
    f.ack();f.tick();f.stop();off()
    f.tick();f.status('Finishing');off()
  }
  f.ack();off();f.tick()
  assert.equal(f.start(f.actions().at(-1)[3].idTag).idTagInfo.status,'Accepted')
  f.status('Charging')
  await request
  assert.equal(homeValue(f.s.read(),'on'),true)
})

for(const issue of ['off','delay'])test('Synchronous '+issue+' during publication invalidates unsent Start',async()=>{
  const f=fixture(null,{legacy:true})
  let interrupt
  const publish=f.s.publish.bind(f.s)
  f.s.publish=()=>{
    publish()
    if(!f.s.pending)return
    f.s.publish=publish
    if(issue==='off')interrupt=assert.rejects(f.s.write(false))
    else f.s.clock=()=>123456789
  }
  const request=assert.rejects(f.s.write(true))
  f.cfg()
  await request
  await interrupt
  assert.deepEqual(f.actions(),[])
})
