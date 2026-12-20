'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {Station}=require(join(root,'lib','station.js'))
const {nativeMode}=require(join(root,'lib','native.js'))

const key='PlugAndChargeNoAuth'
const read=(value,readonly=false)=>({configurationKey:[{key,readonly,value}]})
const boot={chargePointSerialNumber:'TEST',chargePointVendor:'Teltonika',chargePointModel:'EVC121'}

// In-memory OCPP transport. The optional store survives replacing both the
// Station and the native verifier, just like the real private binding.
function fixture(t,options={},store={guard:null}) {
  let ms=0, seq=0, tx=0
  const frames=[],modes=[],logs=[]
  const send=frame=>frames.push(frame)
  const log=message=>logs.push(message)
  const binding={manual:true,nativeNoAuth:true,allowDefaultId:true,readNativeMode:true,
    readNativeGuard:()=>store.guard,writeNativeGuard:value=>{store.guard=value},
    reportNativeMode:snapshot=>modes.push(snapshot),...options}
  const station=new Station({...binding,serial:'TEST',clock:()=>ms,now:()=>1800000000000+ms,
    makeTag:()=>'MANUAL',makeTransaction:()=>++tx})
  const native=nativeMode(binding,station,send,{debug:log,info:log,warn:log})
  const down=()=>{native.down();station.detach()}
  t.after(down)
  function route(frame) {
    if (native.defer(frame)) return
    const reply=station.receive(frame)
    if(reply) send(reply)
    native.receive(frame)
    if(frame[0]===2 && frame[2]==='BootNotification' && station.verified) native.boot()
  }
  const call=(action,data,id='ev-'+(++seq))=>route([2,id,action,data])
  const tick=(n=1000)=>{ms+=n;station.tick();native.tick()}
  const status=(status,connectorId=1)=>call('StatusNotification',{connectorId,status,errorCode:'NoError'})
  const connect=()=>{station.attach(send);call('BootNotification',boot)}
  const result=id=>frames.find(f=>f[0]!==2 && f[1]===id)
  const answer=data=>route([3,frames.findLast(f=>f[0]===2)[1],data])
  const actions=()=>frames.filter(f=>f[0]===2).map(f=>f[2])
  const start=(id='tx',idTag='LOCAL')=>call('StartTransaction',
    {connectorId:1,idTag,meterStart:10,timestamp:station.iso()},id)
  const auth=(id='auth',idTag='LOCAL')=>call('Authorize',{idTag},id)
  connect()
  return {station,native,frames,modes,logs,call,tick,status,connect,down,result,answer,actions,start,auth,route}
}

test('Early native calls wait for the matching mode read, with or without a preceding Authorize',t=>{
  for (const tag of ['','LOCAL']) {
    const f=fixture(t)
    if (tag) f.auth()
    f.start('tx',tag)
    f.start('tx',tag)
    f.status('Preparing')
    f.tick()
    assert.deepEqual(f.actions(),['GetConfiguration'])
    f.route([3,'unrelated',read('2')])
    assert.equal(f.result('tx'),undefined)
    assert.equal(f.result('auth'),undefined)
    assert.equal(f.station.read().canStart,false)
    f.answer(read(tag?'2':'1'))
    if (tag) assert.equal(f.result('auth')[2].idTagInfo.status,'Accepted')
    const response=f.result('tx')[2]
    assert.equal(response.idTagInfo.status,'Accepted')
    assert.equal(f.station.transaction.id,response.transactionId)
    assert.equal(f.station.read().canStop,true)
    assert.equal(f.frames.filter(row=>row[1]==='tx').length,1)
    assert.deepEqual(f.actions(),['GetConfiguration'])
    assert.equal(f.logs.join('').includes('LOCAL'),false)
  }
})

test('A queued call cannot cross an unplug, station fault, stop, second boot or transport loss',t=>{
  for (const boundary of ['Available','Faulted','stop','boot','down']) {
    const f=fixture(t)
    f.status('Preparing')
    f.auth()
    f.start()
    f.tick()
    if (boundary==='down') {f.down();f.connect()}
    else if (boundary==='boot') f.call('BootNotification',boot)
    else if (boundary==='stop') f.call('StopTransaction',
      {transactionId:200,meterStop:0,timestamp:f.station.iso()})
    else if (boundary==='Faulted') {f.status('Faulted',0);f.status('Available',0)}
    else f.status(boundary)
    f.status('Preparing')
    f.tick()
    f.answer(read('1'))
    assert.notEqual(f.result('auth')?.[2]?.idTagInfo?.status,'Accepted',boundary)
    assert.notEqual(f.result('tx')?.[2]?.idTagInfo?.status,'Accepted',boundary)
    assert.equal(f.station.transaction,null)
    f.start('new')
    assert.equal(f.result('new')[2].idTagInfo.status,'Accepted',boundary)
  }
})

test('Deferred calls have size, count, time and identity bounds',t=>{
  const f=fixture(t)
  f.auth('first')
  assert.throws(()=>f.auth('first','DIFFERENT'),TypeError)
  const g=fixture(t)
  g.auth('large','a'.repeat(4096))
  assert.equal(g.result('large')[0],4)
  for(let i=0;i<12;i++) g.auth('a'+i)
  assert.equal(g.result('a11')[0],4)
  g.tick(13000)
  assert.equal(g.result('a0')[0],4)
  g.answer(read('1'))
  assert.equal(g.station.nativePlug,false)
  assert.equal(g.native.snapshot().verified,false)
  assert.deepEqual(g.actions(),['GetConfiguration'])
})

test('The original deadline still bounds a deferred call when a write and readback overlap',t=>{
  const f=fixture(t,{consumeNativePermit:()=>true})
  f.status('Preparing');f.tick();f.answer(read('0'));f.tick()
  f.auth()
  f.tick(11000)
  f.answer({status:'Accepted'})
  f.tick(1000)
  assert.equal(f.result('auth')[0],4)
  f.answer(read('1'))
  assert.equal(f.station.nativePlug,true)
  assert.equal(f.frames.filter(row=>row[1]==='auth').length,1)
})

test('Inspection reports only the exact key and read-only flag without granting or writing',t=>{
  for (const manual of [false,true]){
    const f=fixture(t,{manual,nativeNoAuth:false,allowDefaultId:false,
      consumeNativePermit:()=>assert.fail('no permission')})
    f.tick(5000)
    f.answer({...read('2',true),configurationKey:[...read('2',true).configurationKey,
      {key:'Other',value:'PRIVATE',readonly:false}]})
    f.status('Available')
    f.tick()
    assert.deepEqual(f.native.snapshot(),{state:'verified',value:'2',readOnly:true,verified:true,
      rebootRequired:false,writeAttempted:false})
    assert.deepEqual(f.modes.at(-1),f.native.snapshot())
    assert.equal(JSON.stringify([f.modes,f.logs]).includes('PRIVATE'),false)
    assert.equal(f.station.nativePlug,false)
    assert.deepEqual(f.actions(),['GetConfiguration'])
    f.down()
    assert.equal(f.native.snapshot().value,null)
    assert.equal(f.native.snapshot().verified,false)
  }
})

test('RebootRequired survives apparent readback, reconnect and a new process until explicit acknowledgment',t=>{
  const store={guard:null}
  let ack=false, checks=0
  const options={consumeNativePermit:()=>true,ackNativeReboot:(record,value)=>{
    checks++
    assert.deepEqual(record,store.guard)
    assert.equal(value,'1')
    return ack
  }}
  const f=fixture(t,options,store)
  f.status('Available')
  f.tick();f.answer(read('0'));f.tick()
  assert.deepEqual(f.actions(),['GetConfiguration','ChangeConfiguration'])
  assert.match(store.guard.token,/^[a-f0-9]{32}$/)
  f.answer({status:'RebootRequired'})
  f.answer(read('1'))
  assert.equal(checks,0)
  assert.equal(f.native.snapshot().rebootRequired,true)
  assert.equal(f.native.snapshot().verified,false)
  assert.equal(f.station.nativePlug,false)
  f.status('Preparing')
  assert.equal(f.station.read().canStart,false)
  f.call('BootNotification',boot,'ev-1')
  f.tick()
  assert.equal(f.native.snapshot().writeAttempted,true)
  assert.deepEqual(f.actions(),['GetConfiguration','ChangeConfiguration','GetConfiguration'])
  f.down();f.connect();f.tick();f.answer(read('1'))
  assert.equal(checks,1)
  assert.equal(f.station.nativePlug,false)
  f.down()
  const g=fixture(t,options,store)
  g.tick();g.answer(read('1'));g.status('Preparing')
  assert.equal(g.native.snapshot().rebootRequired,true)
  assert.equal(g.station.nativePlug,false)
  ack=true
  g.tick()
  assert.deepEqual(g.actions(),['GetConfiguration'])
  assert.equal(g.station.nativePlug,false)
  g.down();g.connect();g.tick();g.answer(read('1'))
  assert.equal(store.guard,null)
  assert.equal(g.station.nativePlug,true)
  assert.equal(g.native.snapshot().verified,true)
  assert.deepEqual(g.actions(),['GetConfiguration','GetConfiguration'])
})

test('Changing or erasing a pending guard cannot clear it via the old write reply',t=>{
  for (const mismatch of [null,{from:'0',to:'1',token:'0'.repeat(32)}]){
    const store={guard:null}
    const f=fixture(t,{consumeNativePermit:()=>true},store)
    f.status('Available');f.tick();f.answer(read('0'));f.tick()
    f.answer({status:'Accepted'})
    store.guard=mismatch
    f.answer(read('1'))
    assert.equal(f.station.nativePlug,false)
    assert.equal(f.native.snapshot().verified,false)
    assert.equal(store.guard,mismatch)
  }
})

test('An unresolved configuration write never grants unattended access or replays after restart',t=>{
  for(const outcome of ['lost','disconnect','invalid','contradiction','late']){
    const store={guard:null}, opts={consumeNativePermit:()=>true}
    const f=fixture(t,opts,store)
    f.status('Available');f.tick();f.answer(read('0'));f.tick()
    if (outcome==='lost') f.tick(13000)
    if (outcome==='invalid') f.answer({status:'unexpected'})
    if (outcome==='contradiction') f.answer({status:'Rejected'})
    if (outcome==='late') {
      const id=f.frames.at(-1)[1]
      f.tick(13000)
      f.route([3,id,{status:'Accepted'}])
    }
    if (outcome!=='disconnect') f.answer(read('1'))
    assert.equal(f.station.nativePlug,false,outcome)
    f.down()
    const g=fixture(t,opts,store)
    g.status('Available');g.tick();g.answer(read('1'));g.tick()
    assert.equal(g.station.nativePlug,false,outcome)
    assert.deepEqual(g.actions(),['GetConfiguration'])
  }
})

test('A later staged request rechecks older mode readings and permits only one adjacent change per boot',t=>{
  const consumed=[]
  let target=null
  const f=fixture(t,{hasNativeRequest:()=>target!==null,nextNativeMode:()=>target,
    consumeNativePermit:(from,to)=>{consumed.push([from,to]);return true}})
  f.tick();f.answer(read('1'))
  f.status('Available')
  f.tick(310000)
  target='0'
  f.status('Available')
  f.tick()
  assert.deepEqual(f.actions(),['GetConfiguration','GetConfiguration'])
  f.answer(read('1'));f.tick()
  assert.deepEqual(consumed,[['1','0']])
  assert.deepEqual(f.frames.at(-1).slice(2),['ChangeConfiguration',{key,value:'0'}])
  assert.equal(f.native.snapshot().writeAttempted,true)
  target='1'
  f.answer({status:'Accepted'});f.answer(read('0'))
  f.tick();f.tick()
  assert.equal(f.station.nativePlug,false)
  assert.equal(f.native.snapshot().verified,true)
  assert.equal(f.native.snapshot().writeAttempted,true)
  assert.deepEqual(consumed,[['1','0']])
})

test('Rollback and configuration writes require the right mode, a safe idle connector and durable storage',t=>{
  for(const [from,to,status] of [['1','0','Preparing'],['1','0','Finishing'],['0','2','Available'],
    ['2','0','Available'],['1','1','Available'],['1',null,'Available'],['1',0,'Available']]){
    const f=fixture(t,{nextNativeMode:()=>to,consumeNativePermit:()=>assert.fail('no permission')})
    f.status(status);f.tick();f.answer(read(from));f.tick()
    assert.deepEqual(f.actions(),['GetConfiguration'])
  }
  for (const broken of [{writeNativeGuard:()=>{throw Error('PRIVATE')}},
    {writeNativeGuard:()=>{}},{readNativeGuard:()=>({from:'0',to:'1',token:''})}]){
    const f=fixture(t,{...broken,consumeNativePermit:()=>true})
    f.status('Available');f.tick()
    if(f.actions().length) f.answer(read('0'))
    f.tick()
    assert.equal(f.actions().includes('ChangeConfiguration'),false)
    assert.equal(f.station.nativePlug,false)
    assert.equal(f.logs.join('').includes('PRIVATE'),false)
  }
})

test('A new unsolicited session after 30 seconds rechecks the mode without a Start command',t=>{
  const f=fixture(t)
  f.status('Preparing');f.tick();f.answer(read('2'))
  f.tick(31000)
  f.auth('refresh')
  assert.equal(f.result('refresh'),undefined)
  assert.deepEqual(f.actions(),['GetConfiguration','GetConfiguration'])
  f.answer(read('0'))
  assert.equal(f.result('refresh')[0],4)
  assert.equal(f.station.nativePlug,false)
})

test('A stale or occupied connector cannot consume any on-disk permit',t=>{
  for(const staged of [false,true]) {
    let used=0
    const f=fixture(t,{hasNativeRequest:()=>staged,nextNativeMode:()=>'2',
      consumeNativePermit:()=>{used++;return true}})
    f.status('Available')
    f.tick();f.answer(read('1'))
    f.tick(15001)
    assert.equal(used,0)
    f.call('StatusNotification',{status:'Available',connectorId:1,errorCode:'NoError',
      timestamp:new Date(f.station.now()-15002).toISOString()})
    f.tick()
    assert.equal(used,0)
    f.status('Preparing');f.tick()
    assert.equal(used,0)
    f.status('Available');f.tick()
    assert.equal(used,1)
    assert.deepEqual(f.actions(),['GetConfiguration','ChangeConfiguration'])
  }
})

test('A later unsolicited request can recover from a lost mode read without granting early access',t=>{
  const f=fixture(t)
  f.status('Preparing');f.tick();f.tick(12000)
  assert.equal(f.native.snapshot().verified,false)
  f.auth('too-soon')
  assert.equal(f.result('too-soon')[0],4)
  f.tick(31000)
  assert.deepEqual(f.actions(),['GetConfiguration'])
  f.auth('again')
  assert.equal(f.result('again'),undefined)
  assert.deepEqual(f.actions(),['GetConfiguration','GetConfiguration'])
  f.answer(read('2'))
  assert.equal(f.result('again')[2].idTagInfo.status,'Accepted')
})

test('A cached authorization cannot bypass a new configuration read after expiry',t=>{
  const f=fixture(t)
  f.status('Preparing');f.tick();f.answer(read('2'))
  f.auth('cached')
  assert.equal(f.result('cached')[2].idTagInfo.status,'Accepted')
  f.tick(31000);f.auth('cached')
  assert.equal(f.frames.filter(row=>row[1]==='cached').length,1)
  assert.deepEqual(f.actions(),['GetConfiguration','GetConfiguration'])
  f.answer(read('0'))
  assert.equal(f.frames.at(-1)[0],4)
  assert.equal(f.station.nativePlug,false)
})

test('Transactions wait for independent connector evidence even after Default ID authorization',t=>{
  for(const mode of ['1','2']) for(const outcome of ['ready','timeout','new-idle','stop','fault']) {
    const f=fixture(t)
    const report=status=>f.call('StatusNotification',{status,connectorId:1,errorCode:'NoError',timestamp:f.station.iso()})
    report('Available');f.tick();f.answer(read(mode))
    f.auth();f.start()
    if(mode==='1') assert.equal(f.result('auth'),undefined)
    else assert.equal(f.result('auth')[2].idTagInfo.status,'Accepted')
    assert.equal(f.result('tx'),undefined)
    assert.equal(f.native.waitingForCable,true)
    if(outcome==='timeout') f.tick(12001)
    if(outcome==='new-idle') f.status('Available')
    if(outcome==='stop') f.call('StopTransaction',{transactionId:1,meterStop:0,timestamp:f.station.iso()})
    if(outcome==='fault') f.status('Faulted')
    f.tick(200);report('Preparing')
    assert.equal(f.native.waitingForCable,false)
    if (outcome==='ready') {
      assert.equal(f.result('auth')[2].idTagInfo.status,'Accepted')
      assert.equal(f.result('tx')[2].idTagInfo.status,'Accepted')
    } else {
      if(mode==='1')assert.equal(f.result('auth')[0],4)
      assert.equal(f.result('tx')[0],4)
      assert.equal(f.station.transaction,null)
    }
    assert.deepEqual(f.actions(),['GetConfiguration'])
  }
})

// A station can round both cable reports to one second. Its request can
// arrive on either side of the first Preparing. Only a later report can
// disambiguate that insertion, including when the car was stopped earlier.
function tiedInsertion(t,{postStop=false,staleMode=false,binding={}}={}) {
  const f=fixture(t,binding)
  const report=(status,stamp=f.station.iso())=>f.call('StatusNotification',
    {connectorId:1,status,errorCode:'NoError',timestamp:stamp})
  f.tick();f.answer(read('2'))
  if(postStop) {
    report('Preparing');f.start('first')
    const first=f.result('first')[2]
    assert.equal(first.idTagInfo.status,'Accepted')
    f.tick()
    f.call('StopTransaction',{transactionId:first.transactionId,meterStop:11,timestamp:f.station.iso()})
    report('Finishing')
  }
  f.tick(staleMode?31000:1000)
  const at=f.station.iso()
  report('Available')
  f.tick(125)
  report('Preparing',at)
  assert.equal(f.station.needsStatusRefresh,true)
  assert.equal(f.station.read().canStart,false)
  const request=[2,'tied','StartTransaction',{connectorId:1,idTag:'LOCAL',meterStart:12,timestamp:at}]
  return {...f,at,report,request}
}

test('A request received after tied cable reports waits for a later Preparing on the same insertion',t=>{
  for(const scenario of ['fresh','post-stop','mode-first','status-first']) {
    const f=tiedInsertion(t,{postStop:scenario!=='fresh',staleMode:scenario.endsWith('-first')})
    f.auth(); f.route(f.request); f.route(f.request)
    if(scenario==='mode-first') f.answer(read('2'))
    assert.equal(f.result('auth'),undefined)
    assert.equal(f.result('tied'),undefined)
    assert.equal(f.native.waitingForCable,true)
    f.tick(200); f.report('Preparing',f.at)
    assert.equal(f.result('tied'),undefined)
    assert.equal(f.station.read().canStop,false)
    f.tick(); f.report('Preparing')
    if(scenario==='status-first') {
      assert.equal(f.result('tied'),undefined)
      assert.equal(f.station.transaction,null)
      f.answer(read('2'))
    }
    assert.equal(f.native.waitingForCable,false)
    assert.equal(f.result('auth')[2].idTagInfo.status,'Accepted')
    const receipt=f.result('tied')
    assert.equal(receipt[2].idTagInfo.status,'Accepted')
    assert.equal(f.frames.filter(row=>row[1]==='tied').length,1)
    assert.equal(f.station.read().canStop,true)
    f.route(f.request)
    assert.deepEqual(f.frames.at(-1),receipt)
    assert.deepEqual(f.actions(),Array(scenario.endsWith('-first')?2:1).fill('GetConfiguration'))
  }
})

test('Tied cable reports cannot turn a stale mode or a contrary status into permission',t=>{
  for(const end of ['expired','denied','unplug','stop','fault','disconnect','other-boot','revoked','missing-time','older','wrong-state']) {
    let allowed=true
    const f=tiedInsertion(t,{postStop:true,staleMode:end==='denied',binding:{bindingCurrent:()=>allowed}})
    if(end==='older') f.request[3].timestamp=new Date(Date.parse(f.at)-1).toISOString()
    f.route(f.request)
    assert.equal(f.result('tied'),undefined)
    assert.equal(f.native.waitingForCable,true)
    if(end==='expired') f.tick(12000)
    if(end==='denied') f.answer(read('0'))
    if(end==='unplug') f.report('Available')
    if(end==='stop') f.call('StopTransaction',{transactionId:1,meterStop:12,timestamp:f.station.iso()})
    if(end==='fault') f.status('Faulted',0)
    if(end==='disconnect') {f.down();f.connect()}
    if(end==='other-boot') f.call('BootNotification',boot)
    if(end==='revoked') allowed=false
    f.tick()
    if(end==='missing-time') f.status('Preparing')
    if(end==='wrong-state') f.report('Charging')
    f.report('Preparing')
    if(f.native.busy) f.answer(read('2'))
    assert.equal(f.station.transaction,null,end)
    assert.equal(f.native.waitingForCable,false,end)
    assert.notEqual(f.result('tied')?.[2]?.idTagInfo?.status,'Accepted',end)
    assert.ok(f.actions().every(a=>a==='GetConfiguration'),end)
  }
})

test('Card-free diagnostics distinguish a held authorization from a held transaction without logging identifiers',t=>{
  for (const kind of ['Authorize','StartTransaction']) for(const end of ['expired','idle','released']) {
    const f=fixture(t)
    const report=status=>f.call('StatusNotification',{status,connectorId:1,errorCode:'NoError',timestamp:f.station.iso()})
    f.tick()
    const mode=kind==='Authorize'?'1':'2'
    f.answer(read(mode))
    f.tick(31000)
    report('Available')
    const id='SENSITIVE_CALL',tag='SENSITIVE_TAG'
    if(kind==='Authorize')f.auth(id,tag)
    else f.start(id,tag)
    f.answer(read(mode))
    assert.equal(f.result(id),undefined)
    assert.ok(f.logs.includes('Card-free '+kind+' held for connector evidence.'))
    if(end==='expired')f.tick(12000)
    if(end==='idle')report('Available')
    if(end==='released'){f.tick(200);report('Preparing')}
    assert.ok(f.logs.includes('Card-free '+kind+' '+end+'.'))
    assert.equal(f.result(id)[0],end==='released'?3:4)
    assert.ok(!f.logs.join('').includes('SENSITIVE'))
  }
})

test('Default ID can ask for authorization before the station sends Preparing',t=>{
  for (const refresh of [false,true]) for (const stopped of [false,true]) {
    const f=fixture(t)
    const report=status=>f.call('StatusNotification',{status,connectorId:1,errorCode:'NoError',timestamp:f.station.iso()})
    f.tick();f.answer(read('2'))
    if(stopped) {
      report('Preparing');f.start('old')
      f.tick()
      f.call('StopTransaction',{transactionId:f.result('old')[2].transactionId,meterStop:11,timestamp:f.station.iso()})
      report('Finishing')
    }
    f.tick(1000)
    report('Available')
    if(refresh) {f.tick(31000);report('Available')}
    const latch=f.station.plugStoppedAt
    const payload={idTag:'TEST-DEFAULT'}
    f.call('Authorize',payload,'early')
    if(refresh) {
      assert.equal(f.result('early'),undefined)
      f.answer(read('2'))
    }
    assert.equal(f.result('early')?.[2]?.idTagInfo?.status,'Accepted')
    assert.equal(f.native.waitingForCable,false)
    assert.equal(f.station.transaction,null)
    assert.equal(f.station.read().canStart,false)
    assert.equal(f.station.read().canStop,false)
    assert.equal(f.station.read().on,false)
    assert.equal(f.station.plugStoppedAt,latch)
    f.call('Authorize',payload,'early')
    assert.equal(f.frames.at(-1)[2].idTagInfo.status,'Accepted')
    f.tick();report('Preparing');f.start('real',payload.idTag)
    assert.equal(f.result('real')[2].idTagInfo.status,'Accepted')
    assert.equal(f.station.read().canStop,true)
    assert.ok(f.actions().every(name=>name==='GetConfiguration'))
    assert.ok(!f.logs.join('').includes(payload.idTag))
  }
})

test('Early Default ID permission needs current idle evidence and cannot start a transaction',t=>{
  for (const problem of ['stale','time','revoked','mode','latch','home','unverified','fault','unbound','no-time','hold','direct','missing-tag','inactive','prior-meter']) {
    let current=true
    const f=fixture(t,{bindingCurrent:()=>current,allowDefaultId:problem!=='unbound'})
    f.tick();f.answer(read(problem==='mode'?'1':'2'))
    f.tick()
    if(problem==='no-time')f.status('Available')
    else f.call('StatusNotification',{status:'Available',connectorId:1,errorCode:'NoError',
      timestamp:new Date(f.station.now()+(problem==='time'?2000:0)).toISOString()})
    if(problem==='stale')f.tick(16000)
    if(problem==='revoked')current=false
    if(problem==='home')f.station.homeTags.set('LOCAL',true)
    if(problem==='latch')f.station.plugStoppedAt=f.station.now()-2000
    if(problem==='hold')f.station.hold=true
    if(problem==='prior-meter')f.station.meterReference=true
    if(problem==='fault')f.status('Faulted',0)
    if(problem==='inactive')f.station.manual=false
    if(problem==='unverified')f.tick(31000)
    if(problem==='direct')f.start('before')
    else f.auth('before',problem==='missing-tag'?'':'LOCAL')
    f.tick(12001)
    assert.notEqual(f.result('before')?.[2]?.idTagInfo?.status,'Accepted',problem)
    assert.equal(f.station.transaction,null)
    assert.equal(f.station.read().canStop,false)
    assert.ok(f.actions().every(name=>name==='GetConfiguration'))
  }
})

// The wallbox can wait for Authorize.conf before reporting Preparing.
// Drive the low-priority read separately so the prefetch and the on-demand
// path see exactly the same dated cable report and response delay.
function idleAfterStop(t,options={}) {
  const f=fixture(t,options)
  const report=(status,timestamp=f.station.iso())=>f.call('StatusNotification',
    {connectorId:1,status,errorCode:'NoError',timestamp})
  f.tick();f.answer(read('2'))
  report('Preparing')
  f.start('previous')
  f.tick()
  f.call('StopTransaction',{transactionId:f.result('previous')[2].transactionId,
    meterStop:11,timestamp:f.station.iso()})
  report('Finishing')
  f.tick(40000)
  const at=f.station.iso()
  f.tick(2310)
  report('Available',at)
  return {...f,report}
}

test('A slow mode read after long idle finishes before an early card-free request without clearing Stop',t=>{
  const f=idleAfterStop(t)
  const stopped=f.station.plugStoppedAt
  assert.ok(stopped)
  f.tick(690)
  f.native.refreshIdle()
  assert.deepEqual(f.actions(),['GetConfiguration','GetConfiguration'])
  assert.deepEqual(f.frames.at(-1)[3],{key:[key]})
  f.tick(6090);f.answer(read('2'))
  f.tick(1420)
  f.auth()
  assert.equal(f.result('auth')[2].idTagInfo.status,'Accepted')
  assert.equal(f.station.plugStoppedAt,stopped)
  assert.equal(f.station.transaction,null)
  assert.equal(f.station.read().canStart,false)
  f.start()
  assert.equal(f.result('tx'),undefined)
  f.tick(200);f.report('Preparing')
  assert.equal(f.result('tx')[2].idTagInfo.status,'Accepted')
  assert.equal(f.station.read().canStop,true)
  assert.deepEqual(f.actions(),['GetConfiguration','GetConfiguration'])
})

test('Read-ahead never extends the 15 second idle proof or the 12 second hold',t=>{
  for(const delay of [4490,4491,6090]){
    const f=idleAfterStop(t)
    f.tick(8200);f.auth()
    f.tick(delay);f.answer(read('2'))
    if(delay===4490)assert.equal(f.result('auth')[2].idTagInfo.status,'Accepted')
    else{
      assert.equal(f.result('auth'),undefined)
      f.tick(12000-delay)
      assert.equal(f.result('auth')[0],4)
    }
    assert.equal(f.station.transaction,null)
  }
})

test('Idle refreshes are spaced, single-flight and cannot arm a native change',t=>{
  const f=fixture(t,{nextNativeMode:()=>null})
  const idle=()=>f.call('StatusNotification',{connectorId:1,status:'Available',
    errorCode:'NoError',timestamp:f.station.iso()})
  f.tick();f.answer(read('2',true))
  f.tick(17999);idle();f.native.refreshIdle()
  assert.equal(f.actions().length,1)
  f.tick(1);f.native.refreshIdle()
  assert.equal(f.station.defaultIdCurrent(),true)
  assert.equal(f.station.changingMode,false)
  f.tick(2000);f.native.refreshIdle()
  f.auth()
  assert.equal(f.result('auth')[2].idTagInfo.status,'Accepted')
  f.answer(read('0'))
  f.tick(20000);idle();f.native.refreshIdle()
  assert.equal(f.station.nativePlug,false)
  assert.deepEqual(f.actions(),['GetConfiguration','GetConfiguration'])
})

test('No idle prefetch across conflicting evidence, a stalled transport or expired consent',t=>{
  for(const reason of ['stale','detached','no date','fault','transport','binding','staged','plugged','held']){
    let current=true,staged=false
    const f=idleAfterStop(t,{bindingCurrent:()=>current,hasNativeRequest:()=>staged})
    if(reason==='stale')f.tick(12691)
    if(reason==='detached')f.down()
    if(reason==='no date')f.status('Available')
    if(reason==='fault')f.report('Faulted')
    if(reason==='transport')f.station.suspendWrites()
    if(reason==='binding')current=false
    if(reason==='staged')staged=true
    if(reason==='plugged')f.report('Preparing')
    if(reason==='held')f.station.hold=true
    f.native.refreshIdle()
    assert.deepEqual(f.actions(),['GetConfiguration'],reason)
  }
})

test('Losing a background read cannot renew mode or displace the next on-demand check',t=>{
  const f=idleAfterStop(t)
  f.native.refreshIdle()
  const old=f.frames.at(-1)[1]
  f.tick(12000)
  f.report('Available')
  f.native.refreshIdle()
  assert.equal(f.station.defaultIdCurrent(),false)
  assert.equal(f.actions().length,2)
  f.auth()
  assert.equal(f.actions().length,3)
  f.route([3,old,read('2')])
  assert.equal(f.result('auth'),undefined)
  f.answer(read('2'))
  assert.equal(f.result('auth')[2].idTagInfo.status,'Accepted')
  assert.equal(f.station.transaction,null)
})

test('An arrival joins an unfinished idle read without refreshing the old idle proof',t=>{
  for(const result of ['valid','expired','withdrawn','unplugged']){
    const f=idleAfterStop(t)
    f.tick(5900);f.native.refreshIdle()
    f.tick(2300);f.auth()
    assert.equal(f.result('auth'),undefined)
    assert.equal(f.actions().length,2)
    if(result==='unplugged')f.report('Available')
    f.tick(result==='expired'?6090:4000)
    f.answer(read(result==='withdrawn'?'0':'2'))
    f.tick(13000)
    assert.equal(f.result('auth')?.[2]?.idTagInfo?.status==='Accepted',result==='valid',result)
    assert.equal(f.station.transaction,null)
    assert.deepEqual(f.actions(),['GetConfiguration','GetConfiguration'])
  }
})
