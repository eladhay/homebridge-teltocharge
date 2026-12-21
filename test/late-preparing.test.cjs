'use strict'

const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {homeValue}=require(join(process.env.TELTO_PACKAGE||join(__dirname,'..'),'lib/station'))
const {fixture}=require('./paused-lab.cjs')

// An unknown old meter ID, a rejected fresh request and a new connection.
// Only a second, deliberate Home On can generate the request under test.
async function request(t,order='ack first'){
  const f=fixture(null,{stoppedOnly:true}),s=f.s
  t.after(()=>s.detach())
  s.recovery.load=()=>f.saved
  const initial=assert.rejects(s.write(true),/rejected/)
  f.cfg();f.reply({status:'Rejected'});await initial
  s.suspendWrites();s.detach();f.connect()
  f.tick();f.boot();f.tick();f.status('Preparing');f.tick(55000);f.status('Preparing')
  let owner=true
  const home=s.write(true,()=>owner).then(()=>true,e=>e.message)
  f.cfg()
  const command=f.actions()[1],tag=command[3].idTag
  assert.equal(command[2],'RemoteStartTransaction')
  const authorize=()=>f.call('Authorize',{idTag:tag}).idTagInfo.status
  if(order==='ack first' || order==='no authorize')f.ack()
  if(order!=='no authorize')assert.equal(authorize(),'Accepted')
  if(order==='auth first')f.ack()
  return Object.assign(f,{home,command,tag,authorize,unpair:()=>{owner=false}})
}

for(const order of ['ack first','auth first'])for(const ms of [6499,6500,7000,9999,10000]){
  test('Preparing recovery with '+order+' at '+ms+' ms',async t=>{
    const f=await request(t,order),s=f.s
    f.tick(ms)
    if(ms>=6500){
      assert.equal(await f.home,'unknown')
      assert.equal(s.read().pending,null)
      assert.equal(s.read().canStop,false)
      assert.equal(s.read().canStart,false)
    }
    // Simulate a collision with the previously unknown meter ID.
    let id=301
    s.makeTransaction=()=>++id
    const tx=f.start(f.tag)
    assert.equal(tx.idTagInfo.status,ms<10000?'Accepted':'Invalid')
    assert.equal(await f.home,ms<6500?true:'unknown')
    f.status('Charging')
    assert.equal(s.read().canStop,ms<10000)
    assert.equal(f.actions().length,2)
    if(ms>=10000)return
    assert.equal(s.read().unconfirmed,undefined)
    assert.equal(homeValue(s.read(),'on'),true)
    assert.notEqual(tx.transactionId,302)
    assert.equal(f.saved.issued.id,tx.transactionId)
    assert.equal(f.saved.issued.receipt,undefined)
    assert.deepEqual(f.start(f.tag),tx)
    const stop=s.write(false)
    assert.deepEqual(f.actions()[2].slice(2),['RemoteStopTransaction',{transactionId:tx.transactionId}])
    f.ack();f.tick();f.stop(tx.transactionId);f.tick();f.status('Finishing')
    await stop
    assert.equal(s.read().canStop,false)
    assert.equal(f.start(f.tag).idTagInfo.status,'Invalid')
    assert.equal(f.actions().length,3)
  })
}

for(const reason of ['no ack','no authorize','rejected','late ack','late authorize',
  'off','permission','binding','mode','fault','power','meter','stop','wrong tag','other authorize',
  'charging','finishing','disconnect','restart','expired proof','history','held','missing tag',
  'future','old','reservation','clock','slow save','failed save','history after save']){
  test('No late recovery on '+reason,async t=>{
    const order=['no ack','rejected','late ack'].includes(reason)?'no ack':
      ['no authorize','late authorize'].includes(reason)?'no authorize':'ack first'
    const f=await request(t,order),s=f.s
    if(reason==='rejected')f.reply({status:'Rejected'})
    f.tick(7000)
    assert.equal(await f.home,reason==='rejected'?'rejected':'unknown')
    if(reason==='late ack')f.ack()
    if(reason==='late authorize')assert.equal(f.authorize(),'Invalid')
    if(reason==='off')await assert.rejects(s.write(false))
    if(reason==='permission')f.unpair()
    if(reason==='binding')f.revoke()
    if(reason==='mode')s.changingMode=true
    if(reason==='fault')f.status('Faulted')
    if(reason==='power')f.sample(302,'9000')
    if(reason==='meter')f.sample()
    if(reason==='stop')f.stop()
    if(reason==='wrong tag')assert.equal(f.start('OTHER').idTagInfo.status,'Invalid')
    if(reason==='other authorize')f.call('Authorize',{idTag:'OTHER'})
    if(reason==='charging')f.status('Charging')
    if(reason==='finishing')f.status('Finishing')
    if(reason==='disconnect'){s.detach();f.connect();f.boot()}
    if(reason==='restart')f.boot()
    if(reason==='expired proof')s.reconnecting.qualified=null
    if(reason==='history')f.lose()
    if(reason==='held')s.recovery.load=()=>({...f.saved,hold:true})
    if(reason==='missing tag')s.recovery.load=()=>({...f.saved,homeTags:[]})
    if(reason==='clock')s.now=()=>Date.now()+900000
    if(reason.includes('save')){
      const save=s.recovery.save
      s.recovery.save=v=>{
        if(v.issued && reason==='failed save')throw Error('disk')
        save(v)
        if(v.issued && reason==='slow save')f.tick(3500)
        if(v.issued && reason==='history after save')f.lose()
      }
    }
    const offset=reason==='future'?5000:reason==='old'?-10000:0
    const sent={connectorId:1,idTag:f.tag,meterStart:120,timestamp:new Date(s.now()+offset).toISOString()}
    if(reason==='reservation')sent.reservationId=22
    assert.equal(f.call('StartTransaction',sent).idTagInfo.status,'Invalid')
    f.tick(500)
    assert.equal(f.start(f.tag).idTagInfo.status,'Invalid')
    assert.equal(s.read().canStop,false)
    assert.equal(f.saved.issued,null)
    assert.equal(f.actions().length,2)
  })
}
