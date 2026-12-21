'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE||join(__dirname,'..')
const {createMonitor}=require(join(root,'lib/monitor'))

const energy='Energy.Active.Import.Register'
const list=energy+',Current.Import,Current.Offered,Temperature,Voltage,Power.Active.Import'
const enabled={list:energy,interval:'3600',stage:'enabled'}

function fixture(t,{record=enabled,manual=true}={}){
  t.mock.timers.enable({apis:['Date'],now:1800000000000})
  const state={status:'Unknown',inUse:null,uncertain:true,pending:null}
  const station={verified:true,resumed:true,clock:()=>Date.now(),bootWall:Date.now(),
    issued:{id:7,t:Date.now()-30000},transaction:null,needsRecovery:true,read:()=>({...state})}
  const sent=[],saves=[]
  const store={record,current:true,claimed:0,beginMeter(){},
    loadMeterRecord(){return structuredClone(this.record)},
    saveMeterRecord(value){saves.push(value)},
    takeMeterRequest(){this.claimed++;return 'restore'}}
  const monitor=createMonitor({manual,meterStore:store,bindingCurrent:()=>store.current},
    station,frame=>sent.push(frame))
  monitor.boot()
  function tick(ms=1000,busy=false,allow=true){
    t.mock.timers.tick(ms)
    monitor.tick(busy,allow)
  }
  function reply(i=0,interval='15'){
    monitor.receive([3,sent[i][1],{configurationKey:[
      {key:'MeterValueSampleInterval',readonly:false,value:interval},
      {key:'MeterValuesSampledData',readonly:false,value:list}
    ]}])
  }
  function sample(){
    const meterValue=[{timestamp:new Date().toISOString(),
      sampledValue:[{measurand:'Power.Active.Import',unit:'W',value:'500'}]}]
    monitor.receive([2,'m','MeterValues',{connectorId:1,transactionId:7,meterValue}],[3,'m',{}])
  }
  function recover(){
    station.transaction=station.issued
    station.needsRecovery=false
    Object.assign(state,{status:'Charging',inUse:true,uncertain:false})
  }
  function onlyReads(n){
    assert.equal(sent.length,n)
    for(const frame of sent)assert.deepEqual(frame.slice(2),['GetConfiguration',
      {key:['MeterValuesSampledData','MeterValueSampleInterval']}])
    assert.equal(store.claimed,0)
    assert.deepEqual(saves,[])
  }
  return {station,state,store,sent,monitor,tick,reply,sample,recover,onlyReads}
}

test('A quiet profile check waits for permission and a free slot, and cannot expose a sample',t=>{
  const f=fixture(t)
  f.monitor.tick(false)
  f.tick(90000,false,false)
  f.tick(1000,true)
  f.onlyReads(0)
  f.tick()
  assert.equal(f.monitor.busy,true)
  assert.equal(f.monitor.read().reporting.state,'checking')
  f.tick()
  f.sample()
  f.reply()
  f.sample()
  assert.equal(f.monitor.busy,false)
  for(let i=0;i<10;i++)f.tick(15000)
  f.onlyReads(1)
  const view=f.monitor.read()
  assert.equal(view.reporting.state,'enabled')
  assert.equal(view.monitoring,false)
  assert.equal(view.meter,null)
  assert.equal(f.station.transaction,null)
  assert.equal(f.station.needsRecovery,true)
})

test('An interrupted quiet check never consumes a restore or the ordinary retry budget',t=>{
  const f=fixture(t)
  f.state.pending='stop'
  f.tick()
  f.onlyReads(0)
  f.state.pending=null
  f.tick()
  f.onlyReads(1)
  f.station.transportUncertain=true
  f.reply()
  f.station.transportUncertain=false
  f.tick(90000)
  f.onlyReads(1)
  assert.equal(f.monitor.read().reporting.state,'unverified')
  // Once the connector returns, an editor request would normally outrank
  // a timed retry. Simulate an empty queue for the ordinary retry check.
  f.store.takeMeterRequest=()=>null
  f.recover()
  f.tick()
  f.onlyReads(2)
  f.tick(12000)
  assert.equal(f.monitor.read().reporting.retry,'waiting')
  f.tick(5000)
  f.onlyReads(3)
})

test('Stale profile replies cannot finish a check on the next connection',t=>{
  const f=fixture(t)
  f.tick()
  f.monitor.boot()
  f.tick()
  f.onlyReads(2)
  f.reply(0)
  assert.equal(f.monitor.read().reporting.state,'checking')
  f.reply(1)
  assert.equal(f.monitor.read().reporting.state,'enabled')
  f.store.record={...enabled,restoring:true}
  assert.equal(f.monitor.read().reporting.state,'unverified')
  f.onlyReads(2)
})

for(const outcome of ['success','conflict','late','silent','error','still pending']){
  test('Ordinary verification remains independent after a quiet read · '+outcome,t=>{
    const f=fixture(t)
    f.tick()
    f.onlyReads(1)
    if(outcome==='success')f.reply()
    if(outcome==='conflict')f.reply(0,'3600')
    if(outcome==='late'){t.mock.timers.tick(12001);f.reply()}
    if(outcome==='error')f.monitor.receive([4,f.sent[0][1],'NotSupported','',{}])
    if(outcome!=='still pending'){
      for(let i=0;i<10;i++)f.tick(15000)
      const result=f.monitor.read().reporting
      assert.equal(result.state,({success:'enabled',conflict:'conflict',error:'unsupported'})[outcome]||'timeout')
      assert.equal(result.retry,undefined)
    }
    f.onlyReads(1)
    f.recover()
    f.sample()
    assert.equal(f.monitor.read().meter,null)
    f.tick()
    if(outcome==='still pending'){
      f.onlyReads(1)
      assert.equal(f.monitor.busy,true)
      assert.equal(f.monitor.read().reporting.state,'unverified')
      f.reply(0)
      assert.equal(f.monitor.busy,false)
      f.tick()
    }
    f.onlyReads(2)
    assert.notEqual(f.sent[0][1],f.sent[1][1])
    f.reply(0)
    f.sample()
    assert.equal(f.monitor.read().meter,null)
    f.reply(1)
    assert.equal(f.monitor.read().monitoring,true)
    assert.equal(f.monitor.read().meter,null)
    f.sample()
    assert.equal(f.monitor.read().meter.powerW,500)
    f.onlyReads(2)
  })
}

for(const [reason,changes] of Object.entries({
  'new boot':{resumed:false},unverified:{verified:false},'mode change':{changingMode:true},
  'mode failed':{nativeReadFailed:true},transport:{transportUncertain:true},fault:{stationFault:true},
  'connector already seen':{last:{status:'Preparing'}},'live session':{transaction:{id:7}},
  'storage failure':{recoveryFailed:true}
})){
  test('No quiet verification during '+reason,t=>{
    const f=fixture(t)
    Object.assign(f.station,changes)
    f.tick()
    f.onlyReads(0)
  })
}

for(const [reason,options] of Object.entries({
  'inspection mode':{manual:false},'no opt-in':{record:null},
  'restore':{record:{...enabled,restoring:true}},
  'partial change':{record:{...enabled,stage:'intervalPending'}},
  'invalid profile':{record:{...enabled,interval:'bad'}}
})){
  test('No quiet verification for '+reason,t=>{
    const f=fixture(t,options)
    f.tick()
    f.onlyReads(0)
  })
}

for(const [reason,patch] of Object.entries({
  'binding changed':{current:false},'record removed':{record:null},
  'restoring':{record:{...enabled,restoring:true}},
  'original changed':{record:{...enabled,interval:'300'}}
})){
  test('A changed profile cancels a quiet read before send or before reply · '+reason,t=>{
    const f=fixture(t)
    Object.assign(f.store,patch)
    f.tick()
    f.onlyReads(0)
    Object.assign(f.store,{current:true,record:enabled})
    f.monitor.boot()
    f.tick()
    f.onlyReads(1)
    Object.assign(f.store,patch)
    f.reply()
    assert.notEqual(f.monitor.read().reporting.state,'enabled')
    f.tick(90000)
    f.onlyReads(1)
  })
}

test('An unanswered quiet check releases the read slot at its deadline after recovery',t=>{
  const f=fixture(t)
  f.tick()
  f.recover()
  f.tick(11999)
  f.onlyReads(1)
  assert.equal(f.monitor.busy,true)
  assert.equal(f.monitor.read().reporting.state,'unverified')
  f.tick(1)
  f.onlyReads(2)
  f.reply(0)
  assert.equal(f.monitor.read().reporting.state,'checking')
  f.reply(1)
  f.sample()
  assert.equal(f.monitor.read().meter.powerW,500)
})
