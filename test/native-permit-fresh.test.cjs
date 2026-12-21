'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE||join(__dirname,'..')
const {Station}=require(join(root,'lib','station.js'))
const {nativeMode}=require(join(root,'lib','native.js'))
const key='PlugAndChargeNoAuth'

// The two clocks can move independently during synchronous owner-permit I/O.
function fixture(t,{staged=true,afterSave,cleanupFails=false}={}) {
  let elapsed=0,wall=1800000000612,id=0
  const frames=[],warnings=[],states=[]
  const station=new Station({manual:true,serial:'TEST',now:()=>wall,clock:()=>elapsed})
  const f={station,frames,warnings,states,used:0,guard:null,
    advance(ms,wallMs=ms){elapsed+=ms;wall+=wallMs},
    available(offset=0){
      station.receive([2,'status-'+ ++id,'StatusNotification',{connectorId:1,status:'Available',
        errorCode:'NoError',...(offset===null?{}:{timestamp:new Date(wall+offset).toISOString()})}])
    },
    answer(value){f.mode.receive([3,frames.at(-1)[1],{configurationKey:[{key,readonly:false,value}]}])},
    writes:()=>frames.filter(x=>x[2]==='ChangeConfiguration')}
  const binding={manual:true,nativeNoAuth:true,allowDefaultId:true,readNativeMode:true,
    hasNativeRequest:()=>staged,nextNativeMode:()=>'2',consumeNativePermit:()=>{f.used++;return true},
    reportNativeMode:snapshot=>states.push(snapshot.state),
    readNativeGuard:()=>f.guard,writeNativeGuard:next=>{
      if (!next && cleanupFails) return false
      f.guard=next
      if(next)afterSave?.(f)
    }}
  f.mode=nativeMode(binding,station,frame=>frames.push(frame),
    {info(){},warn:message=>warnings.push(message)})
  station.attach(()=>{})
  t.after(()=>station.detach())
  station.receive([2,'boot','BootNotification',{chargePointVendor:'Teltonika',
    chargePointModel:'EVC121',chargePointSerialNumber:'TEST'}])
  f.mode.boot()
  f.advance(1000)
  f.mode.tick()
  assert.equal(frames.at(-1)[2],'GetConfiguration')
  f.answer('1')
  return f
}

test('On-disk permissions require dated Available from this boot on both clocks',t=>{
  for (const staged of [true,false]) {
    for (const sample of ['undated','future','preboot','old-read','old-receipt','wall-back','clock-back']) {
      const f=fixture(t,{staged})
      f.available(sample==='undated'?null:sample==='future'?25000:sample==='preboot'?-1100:0)
      if(sample==='old-read') f.advance(0,15001)
      if(sample==='old-receipt') f.advance(15001,0)
      if(sample==='wall-back') f.advance(0,-1)
      if(sample==='clock-back') f.advance(-1,0)
      f.mode.tick()
      assert.equal(f.used,0,sample)
      assert.equal(f.guard,null,sample)
      assert.equal(f.writes().length,0,sample)
    }
    const f=fixture(t,{staged})
    f.available()
    f.advance(15000)
    f.mode.tick()
    assert.equal(f.used,1)
    assert.equal(f.guard.to,'2')
    assert.deepEqual(f.writes()[0].slice(2),['ChangeConfiguration',{key,value:'2'}])
    f.mode.receive([3,f.writes()[0][1],{status:'Accepted'}])
    assert.equal(f.mode.snapshot().verified,false)
    f.answer('2')
    assert.equal(f.mode.snapshot().value,'2')
    assert.equal(f.guard,null)
    f.mode.tick()
    assert.equal(f.writes().length,1)
  }
})

test('Expiration or a conflicting observation during guard persistence consumes without sending or retrying',t=>{
  for (const afterSave of [f=>f.advance(16000),f=>f.advance(16000,0),f=>f.advance(0,16000),
    f=>f.available(null),f=>{f.station.meterReference=true}]) {
    const f=fixture(t,{afterSave})
    f.available()
    f.mode.tick()
    assert.equal(f.used,1)
    assert.equal(f.guard,null)
    assert.equal(f.writes().length,0)
    assert.equal(f.states.includes('writing'),false)
    assert.equal(f.mode.snapshot().verified,false)
    assert.match(f.warnings[0],/No setting sent/)
    f.advance(1000)
    f.station.meterReference=false
    f.available()
    f.mode.tick()
    assert.deepEqual(f.frames.map(x=>x[2]),['GetConfiguration','GetConfiguration'])
    f.answer('1')
    f.mode.tick()
    assert.equal(f.mode.snapshot().value,'1')
    assert.equal(f.mode.snapshot().writeAttempted,true)
    assert.equal(f.writes().length,0)
    assert.equal(f.used,1)
  }
})

test('A refused cleanup retains the existing guard and cannot imply success',t=>{
  const f=fixture(t,{afterSave:f=>f.advance(16000),cleanupFails:true})
  f.available()
  f.mode.tick()
  assert.equal(f.guard.to,'2')
  assert.equal(f.mode.snapshot().verified,false)
  assert.equal(f.mode.snapshot().rebootRequired,true)
  f.available()
  f.mode.tick()
  assert.equal(f.used,1)
  assert.equal(f.writes().length,0)
})
