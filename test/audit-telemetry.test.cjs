'use strict'

const {test}=require('node:test')
const assert=require('node:assert/strict')
const {fixture}=require('./paused-lab.cjs')

const {join}=require('node:path')
const {Station}=require(join(process.env.TELTO_PACKAGE || join(__dirname,'..'),'lib/station'))
function session(){
  const lab=fixture()
  assert.ok(lab.s instanceof Station)
  lab.tick();lab.status('Available');lab.tick();lab.status('Preparing');lab.tick()
  const tx=lab.start()
  assert.equal(tx.idTagInfo.status,'Accepted')
  lab.tick();lab.status('Charging');lab.tick()
  assert.equal(lab.s.read().canStop,true)
  const stamp=delay=>new Date(lab.s.now()+delay).toISOString()
  const status=(connectorId,status,delay=0,errorCode='NoError')=>
    lab.call('StatusNotification',{connectorId,status,timestamp:stamp(delay),errorCode})
  const meter=(sampledValue,id=tx.transactionId,timestamp=stamp(0))=>
    lab.call('MeterValues',{connectorId:1,transactionId:id,meterValue:[{timestamp,sampledValue}]})
  return {lab,s:lab.s,tx:tx.transactionId,stamp,status,meter}
}

for(const id of [0,1])for(const delay of [1000,25000]){
  test('Ahead status cannot mask a current fault on '+id+' at +'+delay,async()=>{
    const {lab,s,status,tx}=session()
    lab.stop(tx);lab.tick()
    status(1,'Finishing')
    status(id,id===0?'Available':'Finishing',delay)
    lab.tick(500)
    status(id,'Faulted',0,'GroundFailure')
    assert.equal(s.read().status,'Faulted')
    assert.equal(s.read().canStart,false)
    await assert.rejects(s.write(true))
    assert.deepEqual(lab.actions(),[])
    lab.tick();status(0,'Available');lab.tick();status(1,'Finishing')
    assert.equal(s.read().canStart,true)
  })
}

for(const id of [0,1])test('Ahead healthy status cannot clear an existing fault on '+id,()=>{
  const {lab,s,status}=session()
  status(id,'Faulted',0,'GroundFailure')
  lab.tick();status(id,id===0?'Available':'Charging',2000)
  assert.equal(s.read().status,'Faulted')
})

for(const [name,sample] of [
  ['unknown measurand',{value:'10',measurand:'Unknown'}],
  ['hexadecimal',{value:'0x20'}],
  ['wrong dimension',{value:'20',unit:'A',measurand:'Power.Active.Import'}],
  ['signed data',{value:'1234',format:'SignedData'}],
  ['end sample',{value:'1234',context:'Transaction.End'}],
  ['invalid phase',{value:'42',phase:'L7'}]
])test('Never restore Stop authority with '+name,async()=>{
  const {lab,s,meter}=session()
  lab.boot();lab.tick();lab.status('SuspendedEV');lab.tick()
  meter([sample])
  assert.equal(s.read().canStop,false)
  await assert.rejects(s.write(false))
  assert.deepEqual(lab.actions(),[])
  lab.tick()
  meter([{value:'123.2',unit:'kWh',context:'Trigger'},
    {value:'0.13',measurand:'Current.Import',phase:'L1',unit:'A'}])
  assert.equal(s.read().canStop,true)
})

test('Invalid calendar days cannot restore a session on a matching sample',()=>{
  const {lab,s,meter}=session()
  lab.boot();lab.tick()
  const epoch=Date.parse('2030-03-01T00:00:00Z')
  s.now=()=>epoch
  s.bootWall=epoch
  s.boundary=epoch
  s.issued={...s.issued,t:epoch}
  lab.status('Charging')
  meter([{value:'10'}],undefined,'2030-02-29T00:00:00Z')
  assert.equal(s.read().canStop,false)
  meter([{value:'10'}])
  assert.equal(s.read().canStop,true)
})

test('A malformed ID cannot erase a prior issuance or qualify a Stop, a genuine conflict blocks recovery',()=>{
  const {lab,s,meter,tx}=session()
  lab.boot();lab.tick();lab.status('SuspendedEV');lab.tick()
  meter([{value:'10'}],'bogus')
  assert.equal(s.read().canStop,false)
  assert.equal(lab.saved.issued?.id,tx)
  lab.tick();meter([{value:'10'}],tx+1)
  assert.equal(s.read().canStop,false)
  lab.tick();meter([{value:'10'}])
  assert.equal(s.read().canStop,false)
})

for(const connector of [0,1])test('A future dated Stop cannot suppress an immediate fault on '+connector,()=>{
  const {lab,s,status,tx,stamp}=session()
  lab.call('StopTransaction',{transactionId:tx,meterStop:120,timestamp:stamp(4000)})
  lab.tick();status(connector,'Faulted',0,'GroundFailure')
  assert.equal(s.read().status,'Faulted')
  assert.equal(s.read().canStart,false)
})

test('A future dated Start cannot mask a current fault or release the ordering guard early',()=>{
  const lab=fixture()
  lab.tick();lab.status('Available');lab.tick();lab.status('Preparing');lab.tick()
  const started=lab.call('StartTransaction',{connectorId:1,idTag:'DEFAULT',meterStart:120,
    timestamp:new Date(lab.s.now()+4000).toISOString()})
  assert.equal(started.idTagInfo.status,'Accepted')
  lab.tick();lab.status('Faulted')
  assert.equal(lab.s.read().status,'Faulted')
  lab.tick();lab.status('Charging')
  assert.equal(lab.s.read().status,'Faulted')
  lab.tick(3000);lab.status('Charging')
  assert.equal(lab.s.read().canStop,true)
})
