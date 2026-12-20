'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {Station,homeValue}=require(join(root,'lib/station'))

function lab(t,{status='Charging',dated=true}={}){
  let elapsed=0,seq=0,offset=0,allowed=true
  const sent=[],changes=[]
  const s=new Station({serial:'SAMPLE',manual:true,plugAndCharge:true,makeTransaction:()=>++seq,
    now:()=>Date.UTC(2026,10,1)+elapsed+offset,clock:()=>elapsed,bindingCurrent:()=>allowed,
    change:state=>changes.push(state)})
  t.after(()=>s.detach())
  const call=(action,payload,id='call-'+(++seq))=>s.receive([2,id,action,payload])[2]
  const boot=()=>call('BootNotification',{chargePointVendor:'Teltonika',
    chargePointModel:'EVC121',chargePointSerialNumber:'SAMPLE'})
  const tick=ms=>{elapsed+=ms;s.tick()}
  const stamp=(delay=0)=>new Date(s.now()+delay).toISOString()
  const report=(name,connectorId=1)=>call('StatusNotification',{status:name,connectorId,
    errorCode:'NoError',...(dated?{timestamp:stamp()}:{})})
  const start=()=>call('StartTransaction',{connectorId:1,idTag:'SAMPLE',meterStart:10,timestamp:stamp()})
  s.attach(f=>sent.push(f))
  boot();tick(1000);report('Preparing');tick(1000)
  const tx=start()
  assert.equal(tx.idTagInfo.status,'Accepted')
  tick(1000);report(status)
  const stop=(options={},id)=>call('StopTransaction',{transactionId:tx.transactionId,
    timestamp:stamp(),reason:'Remote',meterStop:15,...options},id)
  const write=()=>{
    const result=s.write(false).then(()=> 'confirmed',error=>error.message)
    assert.deepEqual(sent[0].slice(2),['RemoteStopTransaction',{transactionId:tx.transactionId}])
    return result
  }
  const ack=(status='Accepted')=>s.receive([3,sent[0][1],{status}])
  const display=()=>['on','inUse'].map(field=>homeValue(s.read(),field))
  return {s,sent,changes,boot,tick,call,stamp,report,start,stop,write,ack,display,
    allow:value=>{allowed=value},jump:ms=>{offset=ms}}
}

test('Only a matched and acknowledged Stop bridges the gap to the connector report',async t=>{
  for(const status of ['Charging','SuspendedEV','SuspendedEVSE']){
    const f=lab(t,{status})
    const request=f.write()
    f.tick(500);f.ack()
    assert.equal(f.display()[0],true)
    f.stop({transactionId:999})
    assert.equal(f.display()[0],true)
    f.tick(500);f.stop({reason:status==='Charging'?'Remote':undefined})
    assert.deepEqual(f.display(),[false,false])
    const current=f.s.read()
    assert.equal(current.stopDisplay,true)
    assert.equal(current.status,'Unknown')
    assert.equal(current.pending,'stop')
    assert.equal(current.on,null)
    assert.equal(current.inUse,null)
    assert.equal(current.canStart,false)
    assert.equal(current.canStop,false)
    assert.equal(f.changes.at(-1).stopDisplay,true)
    for(const value of [true,false])await assert.rejects(f.s.write(value),/busy/)
    f.tick(1000);f.report('Finishing')
    assert.equal(await request,'confirmed')
    assert.equal(f.s.read().stopDisplay,undefined)
    assert.deepEqual(f.display(),[false,false])
    assert.equal(f.sent.length,1)
  }
})

test('Closing display cannot extend either the command deadline or the original status freshness',async t=>{
  for(const older of [0,118000]){
    const f=lab(t)
    f.tick(older)
    const request=f.write()
    f.ack();f.tick(1000)
    const timestamp=f.stamp()
    f.stop({timestamp},'repeat')
    f.tick((older?2000:6500)-1001)
    f.stop({timestamp},'repeat')
    f.call('Heartbeat',{})
    assert.deepEqual(f.display(),[false,false])
    f.tick(1)
    assert.deepEqual(f.display(),[null,null])
    assert.equal(f.s.read().stopDisplay,undefined)
    f.tick(6500)
    assert.equal(await request,'unknown')
    assert.equal(f.sent.length,1)
  }
})

test('A slow binding check and a clock rollback cannot revive a closing display',async t=>{
  for(const boundary of ['slow','rollback']){
    const f=lab(t)
    const request=f.write()
    f.ack();f.tick(1000);f.stop()
    assert.deepEqual(f.display(),[false,false])
    if(boundary==='slow')f.s.bindingCurrent=()=>{f.jump(5500);return true}
    else f.jump(-500)
    assert.deepEqual(f.display(),[null,null])
    f.s.bindingCurrent=()=>true
    f.jump(0)
    assert.deepEqual(f.display(),[null,null])
    f.s.detach()
    assert.equal(await request,'unknown')
  }
})

test('No closing display on an early, late, unrelated or unacknowledged end',async t=>{
  for(const reason of ['independent','rejected','before-ack','old','future','untimed','fault','late']){
    const f=lab(t,{dated:reason!=='untimed'})
    f.tick(2000)
    const request=reason==='independent'?null:f.write()
    if(request && reason!=='before-ack')f.ack(reason==='rejected'?'Rejected':'Accepted')
    if(reason==='late')f.tick(6500)
    const timestamp=f.stamp(reason==='old'?-2000:reason==='future'?1000:0)
    f.stop({timestamp,reason:reason==='fault'?'EmergencyStop':'Remote'})
    if(reason==='before-ack')f.ack()
    assert.deepEqual(f.display(),[null,null],reason)
    assert.equal(f.s.read().stopDisplay,undefined)
    f.s.detach()
    if(request)assert.notEqual(await request,'confirmed')
  }
})

test('A new boundary or contradictory evidence retires Off without granting another write',async t=>{
  for(const reason of ['fault','connector','revoked','wall','jump','unidentified','boot','charging','start',
    'mismatched','meter','reference','zero']){
    const f=lab(t)
    const request=f.write()
    f.ack();f.stop()
    assert.deepEqual(f.display(),[false,false])
    f.tick(10)
    if(reason==='fault')f.report('Faulted',0)
    if(reason==='connector')f.report('Faulted')
    if(reason==='revoked')f.allow(false)
    if(reason==='wall')f.jump(-1000)
    if(reason==='jump')f.jump(7000)
    if(reason==='unidentified')f.s.detach()
    if(reason==='boot')f.boot()
    if(reason==='charging')f.report('Charging')
    if(reason==='start')assert.equal(f.start().idTagInfo.status,'Invalid')
    if(reason==='mismatched')f.stop({transactionId:999})
    if(['meter','reference','zero'].includes(reason))f.call('MeterValues',{connectorId:1,
      transactionId:reason==='reference'?999:undefined,
      meterValue:[{timestamp:f.stamp(),sampledValue:[
        {measurand:'Power.Active.Import',unit:'W',value:reason==='meter'?'200':'0'}]}]})
    assert.equal(f.s.read().stopDisplay,undefined,reason)
    assert.equal(f.s.read().canStart,false)
    assert.equal(f.s.read().canStop,false)
    f.jump(0);f.allow(true)
    assert.notEqual(f.display()[0],false,reason)
    f.s.detach()
    assert.equal(await request,'unknown')
    assert.equal(f.sent.length,1)
  }
})
