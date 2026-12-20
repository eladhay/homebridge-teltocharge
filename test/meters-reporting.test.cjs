'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE||join(__dirname,'..')
const {createMeters}=require(join(root,'lib/meters'))
const listKey='MeterValuesSampledData',intervalKey='MeterValueSampleInterval'
const original={list:'Energy.Active.Import.Register',interval:'3600'}
const all=original.list+',Current.Import,Current.Offered,Temperature,Voltage,Power.Active.Import'
const partial={list:all,interval:original.interval}
const target={list:all,interval:'15'}
const enabled={...original,stage:'enabled'}
const restoring={...enabled,restoring:true}
const settings=({list,interval},lock={})=>({configurationKey:[
  {key:intervalKey,value:interval,readonly:lock.interval??false},
  {key:listKey,value:list,readonly:lock.list??false}
]})
const get=['GetConfiguration',{key:[listKey,intervalKey]}]
const write=(key,value)=>['ChangeConfiguration',{key,value}]

function lab({record=null,onSave,onSend}={}) {
  const sent=[],saves=[]
  let wall=1800000000000,mono=0
  const meters=createMeters({record,now:()=>wall,clock:()=>mono,
    save(next) {
      const accepted=onSave?.(next)
      if (accepted===false) return false
      saves.push(next)
      record=next
    },
    send(frame) {
      sent.push({frame,record})
      return onSend?.(frame)
    }})
  function next(expected) {
    const before=sent.length
    meters.tick({busy:true})
    assert.equal(sent.length,before)
    meters.tick({busy:false})
    assert.equal(sent.length,before+1)
    const {frame}=sent.at(-1)
    assert.deepEqual(frame.slice(2),expected)
    assert.equal(frame[0],2)
    assert.equal(typeof frame[1],'string')
    assert.ok(frame[1].length>0 && frame[1].length<=36)
    assert.equal(new Set(sent.map(r=>r.frame[1])).size,sent.length)
    meters.tick()
    assert.equal(sent.length,before+1)
    return frame[1]
  }
  function answer(body) {
    const id=sent.at(-1).frame[1]
    meters.receive([3,id,body])
    meters.receive([3,id,body])
  }
  function inspect(pair,lock) {
    next(get)
    answer(settings(pair,lock))
  }
  function change(key,value) {
    next(write(key,value))
    answer({status:'Accepted'})
    assert.equal(status().state,'verifying')
  }
  function status() {
    assert.equal(meters.busy,meters.read().reporting.busy)
    return meters.read().reporting
  }
  function quiet(state) {
    const count=sent.length
    assert.equal(meters.busy,false)
    for (let i=0;i<30;i++) {
      meters.tick()
      wall+=1000
      mono+=1000
    }
    assert.equal(status().state,state)
    assert.equal(sent.length,count)
  }
  return {meters,sent,saves,next,answer,inspect,change,status,quiet,stored:()=>record,
    request:action=>assert.ok(meters.request(action)),advance:(t,elapsed=t)=>{wall+=t;mono+=elapsed}}
}

test('Interrupted meter changes retain the recovery checkpoint without retrying on a late reply',()=>{
  for(const restoring of [false,true]){
    const f=lab({record:restoring?enabled:null})
    f.request(restoring?'restore':'enable')
    f.inspect(restoring?target:original)
    f.next(restoring?write(intervalKey,original.interval):write(listKey,all))
    const checkpoint=f.stored()
    assert.equal(checkpoint.stage,restoring?'intervalPending':'listPending')
    f.meters.cancelWrites()
    f.answer({status:'Accepted'})
    f.quiet('failed')
    assert.deepEqual(f.stored(),checkpoint)
    assert.equal(f.status().canRestore,true)
    f.request('verify')
    f.meters.cancelWrites()
    f.inspect(partial)
    f.quiet('unverified')
  }
})

test('Only an explicit request can start reporting. Read back both keys independently after each change',()=>{
  const f=lab()
  f.quiet('idle')
  for (const a of ['restore','verify','auto','Reset',true,{}]) assert.equal(f.meters.request(a),false)
  f.request('enable')
  assert.deepEqual(f.status(),{state:'checking',busy:true,canRestore:false,readOnly:null})
  assert.equal(f.meters.request('enable'),false)
  f.inspect(original)
  assert.equal(f.status().state,'writing')
  f.change(listKey,all)
  assert.deepEqual(f.sent.at(-1).record,{...original,stage:'listPending'})
  assert.equal(f.status().canRestore,true)
  f.inspect(partial)
  f.change(intervalKey,'15')
  assert.deepEqual(f.sent.at(-1).record,{...original,stage:'intervalPending'})
  f.inspect(target)
  f.quiet('enabled')
  assert.deepEqual(f.stored(),enabled)
  assert.deepEqual(f.status(),{state:'enabled',busy:false,canRestore:true,readOnly:false})
  assert.doesNotMatch(JSON.stringify(f.meters.read()),/Energy.Active|3600|MeterValue/)
  f.request('restore')
  f.inspect(target)
  f.change(intervalKey,original.interval)
  f.inspect(partial)
  f.change(listKey,original.list)
  f.inspect(original)
  f.quiet('restored')
  assert.equal(f.stored(),null)
  assert.equal(f.status().canRestore,false)
  assert.equal(f.sent.length,10)
  assert.ok(f.saves.slice(0,-1).every(row=>row.list===original.list && row.interval===original.interval))
})

test('Existing fields, order, spaces and the exact original interval survive a restart and restoration',()=>{
  const old={list:'Voltage, Current.Import, Temperature',interval:'03600'}
  const expanded='Voltage,Current.Import,Temperature,Energy.Active.Import.Register,Current.Offered,Power.Active.Import'
  const f=lab()
  f.request('enable')
  f.inspect(old)
  f.change(listKey,expanded)
  f.inspect({...old,list:expanded})
  f.change(intervalKey,'15')
  f.inspect({list:expanded,interval:'15'})
  assert.deepEqual(f.stored(),{...old,stage:'enabled'})
  const g=lab({record:f.stored()})
  g.quiet('unverified')
  g.request('verify')
  g.inspect({list:expanded,interval:'15'})
  g.quiet('enabled')
  assert.deepEqual(g.saves,[])
  g.request('restore')
  g.inspect({list:expanded,interval:'15'})
  g.change(intervalKey,'03600')
  g.inspect({...old,list:expanded})
  g.change(listKey,old.list)
  g.inspect(old)
  g.quiet('restored')
  assert.equal(g.stored(),null)
})

test('A charger can reorder or space the expanded six keys during readbacks, verification and restoration',()=>{
  const sorted=all.split(',').sort().join(',')
  const spaced=all.split(',').join(', ')
  const reversed=all.split(',').reverse().join(', ')
  for (const list of [sorted,spaced,reversed]) {
    const f=lab()
    f.request('enable')
    f.inspect(original)
    f.change(listKey,all)
    f.inspect({...partial,list})
    f.change(intervalKey,'15')
    f.inspect({...target,list:reversed})
    f.quiet('enabled')
    assert.deepEqual(f.stored(),enabled)
    const g=lab({record:f.stored()})
    g.request('verify')
    g.inspect({...target,list})
    g.quiet('enabled')
    g.request('enable')
    g.inspect({...target,list:spaced})
    g.quiet('enabled')
    assert.equal(g.sent.length,2)
    g.request('restore')
    g.inspect({...target,list:sorted})
    g.change(intervalKey,original.interval)
    g.inspect({...partial,list})
    g.change(listKey,original.list)
    g.inspect(original)
    g.quiet('restored')
    assert.equal(g.stored(),null)
  }
})

test('An expanded list must still contain all six unique names, with no substitutions or extras',()=>{
  for (const [list,state] of [
    [all.split(',').slice(1).join(','),'conflict'],[all.replace('Voltage','Temperature'),'unsupported'],
    [all.replace('Voltage','SoC'),'unsupported'],[all+',SoC','unsupported']
  ]) {
    const f=lab()
    f.request('enable')
    f.inspect(original)
    f.change(listKey,all)
    f.inspect({...partial,list})
    f.quiet(state)
    assert.equal(f.sent.length,3)
    assert.equal(f.status().canRestore,true)
  }
})

test('Formatting tolerance never applies to the saved original, including an original six-item list',()=>{
  const old={list:'Voltage, Current.Import',interval:'15'}
  const expanded='Voltage,Current.Import,Energy.Active.Import.Register,Current.Offered,Temperature,Power.Active.Import'
  for (const list of ['Voltage,Current.Import','Current.Import, Voltage']) {
    const f=lab({record:{...old,stage:'enabled'}})
    f.request('restore')
    f.inspect({list:expanded.split(',').reverse().join(', '),interval:'15'})
    f.change(listKey,old.list)
    f.inspect({...old,list})
    f.quiet('conflict')
    assert.equal(f.stored().list,old.list)
    assert.equal(f.stored().restoring,true)
  }
  const before={list:all.split(',').reverse().join(', '),interval:'3600'}
  const g=lab({record:{...before,stage:'enabled'}})
  g.request('restore')
  g.inspect(target)
  g.quiet('conflict')
  assert.equal(g.sent.length,1)
  assert.equal(g.stored().list,before.list)
})

test('Skip unchanged keys, including an already configured wallbox, without losing the disable path',()=>{
  const already={list:all.split(',').reverse().join(', '),interval:'15'}
  const f=lab()
  f.request('enable')
  f.inspect(already,{list:true,interval:true})
  f.quiet('enabled')
  assert.deepEqual(f.stored(),{...already,stage:'enabled'})
  f.request('restore')
  f.inspect(already,{list:true,interval:true})
  f.quiet('restored')
  assert.equal(f.stored(),null)
  assert.equal(f.sent.length,2)
  for (const [old,key,value,before] of [[partial,intervalKey,'15','3600'],
    [{...original,interval:'15'},listKey,all,original.list]]) {
    const f=lab()
    f.request('enable')
    f.inspect(old)
    f.change(key,value)
    f.inspect(target)
    f.quiet('enabled')
    f.request('restore')
    f.inspect(target)
    f.change(key,before)
    f.inspect(old)
    f.quiet('restored')
    assert.equal(f.sent.length,6)
  }
})

test('Malformed, missing, duplicated, locked or unsupported settings cannot authorize a write',()=>{
  const good=settings(original)
  const malformed=[{}, {unknownKey:[intervalKey]},
    {...good,unknownKey:[listKey]},{...good,unknownKey:'PRIVATE'},
    {configurationKey:[good.configurationKey[0]]},
    {configurationKey:[...good.configurationKey,good.configurationKey[1]]},
    {configurationKey:[good.configurationKey[0],good.configurationKey[0]]},
    settings(original,{list:'false'}),settings(original,{interval:1}),
    settings(original,{list:true}),settings(original,{interval:true}),
    ...[original.list+',SoC','Voltage,Voltage','Current.Offered,','',null,' ','PRIVATE',
      'Voltage,\nTemperature','Voltage'+' '.repeat(193),['Voltage']].map(list=>settings({...original,list})),
    ...['0','4','84601','-15',' 15','15.5','1e2','',3600,null].map(interval=>settings({...original,interval}))]
  for (const reply of malformed) {
    const f=lab()
    f.request('enable')
    f.next(get)
    f.answer(reply)
    f.quiet('unsupported')
    assert.deepEqual(f.saves,[])
    assert.doesNotMatch(JSON.stringify(f.status()),/PRIVATE/)
  }
  const f=lab({record:enabled})
  f.request('restore')
  f.inspect(target,{list:true})
  f.quiet('unsupported')
  assert.equal(f.status().readOnly,true)
  assert.equal(f.status().canRestore,true)
  assert.deepEqual(f.stored(),restoring)
})

test('A corrupt private record never acts as an invitation to capture a replacement baseline',()=>{
  for (const record of [true,'',[],{},original,{...enabled,stage:'PRIVATE'},{...enabled,restoring:false},
    {...enabled,restoring:'true'},{...restoring,extra:'PRIVATE'},
    {...enabled,list:'PRIVATE'},{...enabled,interval:'0'},{...enabled,serial:'PRIVATE'}]) {
    const f=lab({record})
    for (const action of ['verify','enable','restore']) assert.equal(f.meters.request(action),false)
    f.quiet('storage')
    assert.deepEqual(f.saves,[])
    assert.doesNotMatch(JSON.stringify(f.status()),/PRIVATE/)
  }
})

test('Readback checks both keys and rejects unsolicited changes even to a prior value',()=>{
  for (const later of [original,partial,{...target,interval:'10'},{...target,list:'Voltage'}]) {
    for (const action of ['verify','enable','restore']) {
      const f=lab({record:enabled})
      f.request(action)
      f.inspect(later)
      f.quiet('conflict')
      assert.deepEqual(f.stored(),action==='restore'?restoring:enabled)
      assert.deepEqual(f.saves,action==='restore'?[restoring]:[])
    }
  }
  for (const actual of [target,original,{...partial,interval:'30'},{...partial,list:'Current.Import'}]) {
    const f=lab()
    f.request('enable')
    f.inspect(original)
    f.change(listKey,all)
    f.inspect(actual)
    f.quiet('conflict')
    assert.equal(f.status().canRestore,true)
    assert.equal(f.sent.length,3)
  }
  const g=lab()
  g.request('enable')
  g.inspect(original)
  g.change(listKey,all)
  g.inspect(partial,{interval:true})
  g.quiet('unsupported')
  assert.equal(g.status().readOnly,true)
  assert.equal(g.status().canRestore,true)
})

test('Restart at each possible write boundary can only inspect the station until a new explicit request',()=>{
  for (const action of ['enable','restore']) {
    const enable=action==='enable',f=lab({record:enable?null:enabled})
    const steps=enable?[original,partial,target]:[target,partial,original]
    f.request(action)
    for (let i=0;i<2;i++) {
      f.inspect(steps[i])
      const field=(i===0)===enable?'list':'interval'
      f.next(write(field==='list'?listKey:intervalKey,steps[i+1][field]))
      const pending=f.stored()
      assert.deepEqual(pending,{...original,stage:field+'Pending',...(enable?{}:{restoring:true})})
      for (const observed of steps) {
        const g=lab({record:pending})
        g.quiet('unverified')
        g.request('verify')
        g.inspect(observed)
        const allowed=observed===steps[i] || observed===steps[i+1]
        g.quiet(!allowed?'conflict':enable && observed===target?'enabled':'unverified')
        assert.deepEqual(g.saves,[])
        assert.equal(g.sent.length,1)
        g.request('restore')
        g.inspect(observed)
        if (!allowed) {
          g.quiet('conflict')
          continue
        }
        if (observed===target) {
          g.change(intervalKey,original.interval)
          g.inspect(partial)
        }
        if (observed!==original) {
          g.change(listKey,original.list)
          g.inspect(original)
        }
        g.quiet('restored')
        assert.equal(g.stored(),null)
      }
      f.answer({status:'Accepted'})
    }
    f.inspect(steps[2])
    f.quiet(enable?'enabled':'restored')
  }
})

test('Opt-out survives a disconnect before sending anything and a failed restore without silently enabling again',()=>{
  for (const interruption of ['disconnect','read-timeout','read-only','rejected']) {
    const f=lab({record:enabled})
    f.request('restore')
    assert.deepEqual(f.stored(),restoring)
    assert.equal(f.sent.length,0)
    if (interruption==='read-timeout') {
      f.next(get)
      f.advance(12000)
      f.meters.tick()
      f.quiet('timeout')
    } else if (interruption==='read-only') {
      f.inspect(target,{interval:true})
      f.quiet('unsupported')
    } else if (interruption==='rejected') {
      f.inspect(target)
      f.next(write(intervalKey,'3600'))
      f.answer({status:'Rejected'})
      f.quiet('rejected')
    }
    const g=lab({record:f.stored()})
    g.quiet('unverified')
    g.request('verify')
    g.inspect(target)
    g.quiet('unverified')
    assert.equal(g.status().canRestore,true)
    assert.equal(g.sent.length,1)
    assert.deepEqual(g.saves,[])
    g.request('enable')
    g.inspect(target)
    g.quiet('enabled')
    assert.deepEqual(g.stored(),enabled)
    assert.equal(g.sent.length,2)
  }
  const h=lab({record:enabled,onSave:()=>false})
  assert.equal(h.meters.request('restore'),false)
  h.quiet('storage')
  assert.equal(h.sent.length,0)
  assert.deepEqual(h.stored(),enabled)
})

test('A definite refusal excludes later external changes from the interrupted-write recovery path',()=>{
  for (const step of ['list','interval']) {
    const f=lab()
    f.request('enable')
    f.inspect(original)
    if (step==='list') f.next(write(listKey,all))
    else {
      f.change(listKey,all)
      f.inspect(partial)
      f.next(write(intervalKey,'15'))
    }
    f.answer({status:'Rejected'})
    f.quiet('rejected')
    const g=lab({record:f.stored()})
    g.request('restore')
    g.inspect(step==='list'?partial:target)
    g.quiet('conflict')
    assert.equal(g.sent.length,1)
  }
})

test('Rejections, reboot requests, malformed responses and CALLERRORs never trigger a write retry or a reset',()=>{
  for (const [state,response] of [
    ['rejected',id=>[3,id,{status:'Rejected'}]],
    ['unsupported',id=>[3,id,{status:'NotSupported'}]],
    ['rebootRequired',id=>[3,id,{status:'RebootRequired'}]],
    ['failed',id=>[3,id,{status:'PRIVATE'}]],
    ['failed',id=>[3,id,{status:'Accepted',extra:'PRIVATE'}]],
    ['failed',id=>[3,id,{status:'Accepted'},'PRIVATE']],
    ['failed',id=>[3,id,null]],
    ['failed',id=>[4,id,'GenericError','PRIVATE',{reason:'PRIVATE'}]],
    ['unsupported',id=>[4,id,'NotImplemented','PRIVATE',{}]]
  ]) {
    const f=lab()
    f.request('enable')
    f.inspect(original)
    f.change(listKey,all)
    f.inspect(partial)
    const id=f.next(write(intervalKey,'15'))
    f.meters.receive(response('other-id'))
    f.meters.receive([2,id,'Heartbeat',{}])
    assert.equal(f.status().state,'writing')
    f.meters.receive(response(id))
    f.meters.receive([3,id,{status:'Accepted'}])
    f.quiet(state)
    assert.equal(f.sent.length,4)
    assert.equal(f.status().canRestore,true)
    assert.equal(f.stored().list,original.list)
    assert.equal(f.stored().interval,original.interval)
    assert.doesNotMatch(JSON.stringify([f.status(),f.stored()]),/PRIVATE/)
  }
})

test('Only a matched, timely reply can advance the plan, including waits behind another operation',()=>{
  for (const [wall,mono] of [[12000,1],[1,12000],[-1,10]]) {
    for (const step of ['queued','checking','writing','writeSent','verifying']) {
      const f=lab()
      f.request('enable')
      let id
      if (step!=='queued') id=f.next(get)
      if (!['queued','checking'].includes(step)) f.answer(settings(original))
      if (step==='writeSent' || step==='verifying') id=f.next(write(listKey,all))
      if (step==='verifying') {
        f.answer({status:'Accepted'})
        id=f.next(get)
      }
      const count=f.sent.length
      f.advance(wall,mono)
      if (id) f.meters.receive([3,id,step==='writeSent'?{status:'Accepted'}:settings(partial)])
      f.meters.tick({busy:true})
      f.quiet('timeout')
      assert.equal(f.sent.length,count)
      assert.equal(f.status().canRestore,step==='writeSent' || step==='verifying')
    }
  }
})

test('A failed save prevents that write, including the second key. A failed cleanup keeps the record',()=>{
  const fail=()=>{throw Error('PRIVATE')}
  for (const onSave of [fail,()=>false]) {
    const f=lab({onSave})
    f.request('enable')
    f.inspect(original)
    f.meters.tick()
    f.quiet('storage')
    assert.equal(f.sent.length,1)
    assert.equal(f.stored(),null)
    assert.doesNotMatch(JSON.stringify(f.status()),/PRIVATE/)
  }
  const f=lab({onSave:next=>next.stage!=='intervalPending'})
  f.request('enable')
  f.inspect(original)
  f.change(listKey,all)
  f.inspect(partial)
  f.meters.tick()
  f.quiet('storage')
  assert.equal(f.sent.length,3)
  assert.equal(f.stored().list,original.list)
  assert.equal(f.status().canRestore,true)
  const g=lab({record:enabled,onSave:next=>!!next})
  g.request('restore')
  g.inspect(target)
  g.change(intervalKey,original.interval)
  g.inspect(partial)
  g.change(listKey,original.list)
  g.inspect(original)
  g.quiet('storage')
  assert.equal(g.status().canRestore,true)
  assert.equal(g.stored().interval,original.interval)
})

test('Transport failure cannot leak an exception or repeat a transmission',()=>{
  for (const answer of [()=>false,()=>{throw Error('PRIVATE')}]) {
    const f=lab({onSend:frame=>frame[2]==='ChangeConfiguration'?answer():true})
    f.request('enable')
    f.inspect(original)
    f.meters.tick()
    f.quiet('failed')
    assert.equal(f.sent.length,2)
    assert.equal(f.status().canRestore,true)
    assert.doesNotMatch(JSON.stringify(f.status()),/PRIVATE/)
  }
})

test('A delayed or asynchronous store cannot authorize a write with an old or unconfirmed read',async ()=>{
  const f=lab({onSave:()=>f.advance(12000)})
  f.request('enable')
  f.inspect(original)
  f.meters.tick()
  f.quiet('timeout')
  assert.equal(f.sent.length,1)
  assert.equal(f.status().canRestore,true)
  const sent=[]
  const meters=createMeters({send:frame=>sent.push(frame),save:async ()=>{throw Error('PRIVATE')}})
  assert.ok(meters.request('enable'))
  meters.tick()
  meters.receive([3,sent[0][1],settings(original)])
  meters.tick()
  await Promise.resolve()
  assert.equal(meters.read().reporting.state,'storage')
  assert.equal(sent.length,1)
})
