'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {runtime}=require('./host.cjs')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {Station}=require(join(root,'lib','station.js'))

// Synthetic data only. No server, network, credentials or Homebridge storage.
const boot={
  chargePointVendor:'Teltonika', chargePointModel:'EVC121',
  chargePointSerialNumber:'TEST-121'
}
function fixture() {
  let seq=0
  const sent=[]
  const station=new Station({
    serial:boot.chargePointSerialNumber,manual:true,allowedTags:['LOCAL'],
    makeTag:()=>'HOME',makeTransaction:()=>71
  })
  const connect=()=>station.attach(frame=>sent.push(frame))
  const call=(action,payload)=>station.receive([2,String(++seq),action,payload])
  const identify=(fields={})=>call('BootNotification',{...boot,...fields})
  const prepare=()=>call('StatusNotification',{connectorId:1,status:'Preparing',errorCode:'NoError'})
  const authorize=idTag=>call('Authorize',{idTag})[2].idTagInfo?.status
  connect()
  return {station,sent,connect,identify,prepare,authorize}
}

test('Only the paired EVC121 family can enter the ready state',()=>{
  for (const chargePointVendor of ['Teltonika','Teltonika Energy']) {
    for (const chargePointModel of ['EVC121','EVC1210P1000','TeltoCharge_EVC121','TeltoCharge_EVC121A0']) {
      const {station,sent,identify,prepare,authorize}=fixture()
      assert.equal(identify({chargePointVendor,chargePointModel})[2].status,'Accepted',chargePointModel)
      assert.equal(station.read().on,null)
      assert.equal(station.read().canStart,false)
      assert.notEqual(authorize('LOCAL'),'Accepted')
      prepare()
      assert.equal(station.read().canStart,true)
      assert.equal(authorize('LOCAL'),'Accepted')
      assert.deepEqual(sent,[])
      station.detach()
    }
  }
})

test('Generic, unrelated and malformed boot identities cannot grant control',()=>{
  const invalid=[
    ...['TeltoCharge','TeltoCharge_EVC2','TeltoCharge_EVC161','EVC121!','EVC121 first',
      'EVC121123456789012345', ['EVC121'], null].map(chargePointModel=>({chargePointModel})),
    ...['Teltonika Other','Teltonika-Energy','Other',null].map(chargePointVendor=>({chargePointVendor})),
    ...['TEST-122','',null,undefined,121].map(chargePointSerialNumber=>({chargePointSerialNumber})),
    {chargePointSerialNumber:'TEST-122',chargeBoxSerialNumber:boot.chargePointSerialNumber}
  ]
  for (const fields of invalid) {
    const {station,sent,identify,prepare,authorize}=fixture()
    const reply=identify(fields)
    assert.notEqual(reply[2]?.status,'Accepted',JSON.stringify(fields))
    prepare()
    assert.equal(station.read().canStart,false)
    assert.equal(station.read().on,null)
    assert.notEqual(authorize('LOCAL'),'Accepted')
    assert.deepEqual(sent,[])
    station.detach()
  }
})

test('A malformed second boot revokes the previous status and outstanding authorization',async()=>{
  const {station,identify,prepare,sent,authorize}=fixture()
  identify()
  prepare()
  const waiting=assert.rejects(station.write(true))
  assert.equal(sent.length,1)
  assert.equal(authorize('HOME'),'Accepted')
  assert.notEqual(authorize('LOCAL'),'Accepted')
  assert.notEqual(identify({chargePointVendor:null})[2]?.status,'Accepted')
  await waiting
  prepare()
  assert.notEqual(authorize('HOME'),'Accepted')
  assert.equal(station.read().on,null)
  await assert.rejects(station.write(false))
  assert.equal(sent.length,1)
  station.detach()
})

test('A fresh connection requires fresh identification and a connector report',async()=>{
  const {station,sent,connect,identify,prepare,authorize}=fixture()
  identify()
  prepare()
  assert.notEqual(authorize('UNKNOWN'),'Accepted')
  assert.equal(authorize('LOCAL'),'Accepted')
  station.detach()
  connect()
  prepare()
  assert.equal(station.read().on,null)
  assert.notEqual(authorize('LOCAL'),'Accepted')
  identify()
  await assert.rejects(station.write(true))
  assert.notEqual(authorize('LOCAL'),'Accepted')
  prepare()
  assert.equal(station.read().canStart,true)
  assert.deepEqual(sent,[])
  station.detach()
})

test('HAP can retain the last booleans on link loss but both fresh reads and control fail',async t=>{
  const host=await runtime()
  t.after(host.close)
  const platform=host.launch({mode:'demo'})
  const {on,use,read,write}=host.home(host.accessories[0])
  const unavailable=code=>code===host.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE
  platform.connection.scene('charging')
  assert.deepEqual(await read(),[true,true])
  platform.connection.scene('lost')
  // HAP keeps its previous values when updateValue receives a status error.
  // The cache is never evidence of a current session or authorization.
  assert.deepEqual([on.value,use.value],[true,true])
  await assert.rejects(on.handleGetRequest(),unavailable)
  await assert.rejects(use.handleGetRequest(),unavailable)
  await assert.rejects(write(false),unavailable)
  await assert.rejects(write(true),unavailable)
  assert.deepEqual(platform.connection.commands,[])
  platform.connection.scene('ready')
  assert.deepEqual(await read(),[false,false])
})
