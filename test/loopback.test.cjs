'use strict'
const assert=require('node:assert/strict')
const {test}=require('node:test')
const {execFileSync}=require('node:child_process')
const {once}=require('node:events')
const fs=require('node:fs')
const {join}=require('node:path')
const {tmpdir}=require('node:os')
const {randomBytes,createHash}=require('node:crypto')
const net=require('node:net')
const WebSocket=require('ws')
const {runtime}=require('./host.cjs')

async function freePort() {
  const server=net.createServer()
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const port=server.address().port
  await new Promise(resolve=>server.close(resolve))
  return port
}
function credentials(t) {
  const tmp=fs.mkdtempSync(join(tmpdir(),'telto-test-'))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
  const dir=join(tmp,'teltocharge')
  fs.mkdirSync(dir,{mode:0o700})
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1',
    '-keyout','key.pem','-out','cert.pem'],{cwd:dir,stdio:'pipe',timeout:15000})
  for (const file of ['key.pem','cert.pem']) fs.chmodSync(join(dir,file),0o600)
  const ca=fs.readFileSync(join(dir,'cert.pem'))
  const password=randomBytes(20).toString('hex')
  const passwordHash=createHash('sha256').update(password).digest('hex')
  const serial='SAMPLE-121',identity='SAMPLE-OCPP'
  return {tmp,dir,password,passwordHash,serial,identity,ca}
}
test('Loopback TLS, real Homebridge, simulated TeltoCharge and car', {timeout:24000},async t=>{
  const {tmp,dir,password,passwordHash,serial,identity,ca}=credentials(t)
  const port=await freePort()
  const config={mode:'manual',bindAddress:'127.0.0.1',port}
  const file=join(dir,'connection.json')
  fs.writeFileSync(file,JSON.stringify({...config,serial,identity,passwordHash,allowedTags:['SCHEDULE']}),{mode:0o600})
  const h=await runtime()
  t.after(h.close)
  h.api.user.setStoragePath(tmp)
  const p=h.launch(config)
  assert.ok(p.connection,h.messages.join(' '))
  await p.connection.ready
  const url='wss://127.0.0.1:'+port+'/ocpp/'+identity
  const client=(secret=password,suffix='',protocol='ocpp1.6')=>new WebSocket(url+suffix,protocol,
    {ca,auth:identity+':'+secret,handshakeTimeout:2000})
  await Promise.all([client('incorrect-password'),client(password,'b'),client(password,'','ocpp2.0.1')]
    .map(wrong=>assert.rejects(once(wrong,'open'),/403/)))
  const tile=h.home(h.accessories[0])
  const paired={isAuthenticated:()=>true}
  const authDenied=code=>code===h.api.hap.HAPStatus.INSUFFICIENT_AUTHORIZATION
  const unavailable=code=>code===h.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE
  const disallowed=code=>code===h.api.hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE
  async function denyUnpaired(value) {
    // The HAP write context is not a connection, even if it has a similar shape.
    for (const connection of [undefined,{}, {isAuthenticated:()=>false},
      {isAuthenticated:()=>1}, {isAuthenticated:()=>{throw Error('closed')}}]) {
      await assert.rejects(tile.write(value,connection,paired),authDenied)
      assert.equal(p.connection.station.read().pending,null)
    }
  }
  await assert.rejects(tile.read())
  const ws=client()
  t.after(()=>ws.terminate())
  await once(ws,'open')
  const send=message=>ws.send(JSON.stringify(message))
  const next=async()=>JSON.parse((await once(ws,'message',{signal:AbortSignal.timeout(2500)}))[0].toString())
  let seq=0
  const call=async(name,payload)=>{
    const id=String(++seq)
    send([2,id,name,payload])
    const result=await next()
    assert.deepEqual(result.slice(0,2),[3,id])
    return result[2]
  }
  const boot={chargePointVendor:'Teltonika Energy',chargePointModel:'TeltoCharge_EVC121',
    chargePointSerialNumber:serial,firmwareVersion:'1.16.6'}
  const stamp=()=>new Date().toISOString()
  const status=(name,timestamp=stamp())=>call('StatusNotification',{connectorId:1,status:name,errorCode:'NoError',timestamp})
  assert.equal((await call('BootNotification',boot)).status,'Accepted')
  // A wallbox can emit queued samples from before the accepted boot.
  await call('StatusNotification',{connectorId:1,status:'Available',errorCode:'NoError',
    timestamp:new Date(Date.now()-4000).toISOString()})
  await assert.rejects(tile.read())
  for (const pause of ['SuspendedEVSE','SuspendedEV']) {
    await status(pause)
    assert.deepEqual(await tile.read(),[false,false])
    assert.deepEqual([tile.on.value,tile.use.value],[false,false])
    assert.equal(p.connection.station.read().on,null)
    await assert.rejects(tile.write(false,paired),disallowed)
    await assert.rejects(tile.write(true,paired),disallowed)
  }
  // A healthy report tied with a fault cannot clear it. Local TLS can
  // deliver both messages in one millisecond, even on a real clock.
  const faultTime=stamp()
  await status('Faulted',faultTime)
  await assert.rejects(tile.read(),unavailable)
  await status('Preparing',faultTime)
  await assert.rejects(tile.read(),unavailable)
  assert.equal(p.connection.station.read().canStart,false)
  while (Date.now()<=Date.parse(faultTime)) await new Promise(resolve=>setTimeout(resolve,1))
  await status('Preparing')
  assert.deepEqual(await tile.read(),[false,false])
  await denyUnpaired(true)
  assert.deepEqual(await tile.read(),[false,false])
  const rejected=assert.rejects(tile.write(true,paired),disallowed)
  const declined=await next()
  send([3,declined[1],{status:'Rejected'}])
  await rejected
  assert.deepEqual(await tile.read(),[false,false])
  const unsupported=assert.rejects(tile.write(true,paired),disallowed)
  const startRequest=await next()
  send([4,startRequest[1],'NotSupported','sensitive details',{idTag:startRequest[3].idTag}])
  await unsupported
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(tile.on.statusCode,h.api.hap.HAPStatus.SUCCESS)
  assert.deepEqual(await tile.read(),[false,false])
  await assert.rejects(tile.write(true,paired),disallowed)
  assert.equal(p.connection.station.read().canStart,false)
  assert.ok(h.messages.some(x=>x.includes('Start unsupported') && x.includes('NotSupported')))
  assert.ok(!h.messages.join('').includes(startRequest[3].idTag))
  await status('Available')
  await status('Preparing')
  const failed=assert.rejects(tile.write(true,paired),unavailable)
  const bad=await next()
  send([4,bad[1],'InternalError','sensitive details',{idTag:bad[3].idTag}])
  await failed
  assert.ok(h.messages.some(x=>x.includes('Reason CALLERROR InternalError. Authorization none.')))
  for(const secret of [bad[3].idTag,'sensitive details']) assert.ok(!h.messages.join('').includes(secret))
  await assert.rejects(tile.write(true,paired),disallowed)
  await status('Available')
  await status('Preparing')
  const start=tile.write(true,paired)
  const request=await next()
  assert.equal(request[2],'RemoteStartTransaction')
  assert.deepEqual(Object.keys(request[3]).sort(),['connectorId','idTag'])
  const {idTag}=request[3]
  send([3,request[1],{status:'Accepted'}])
  assert.equal((await call('Authorize',{idTag})).idTagInfo.status,'Accepted')
  assert.deepEqual(await tile.read(),[false,false])
  await status('SuspendedEV')
  const tx=await call('StartTransaction',{connectorId:1,idTag,meterStart:500,timestamp:stamp()})
  await start
  assert.equal(tx.idTagInfo.status,'Accepted')
  assert.deepEqual(await tile.read(),[true,false])
  await status('SuspendedEVSE')
  assert.deepEqual(await tile.read(),[true,false])
  await status('Charging')
  assert.deepEqual(await tile.read(),[true,true])
  await denyUnpaired(false)
  assert.deepEqual(await tile.read(),[true,true])
  const stop=tile.write(false,paired)
  // The final await below asserts success even if the fake peer fails early.
  stop.catch(()=>{})
  const req=await next()
  assert.deepEqual(req.slice(2),['RemoteStopTransaction',{transactionId:tx.transactionId}])
  send([3,req[1],{status:'Accepted'}])
  await call('StopTransaction',{transactionId:tx.transactionId,meterStop:550,timestamp:stamp()})
  // The EVC121 can end the transaction without a usable connector
  // notification before Home's deadline. Only request fresh status.
  const refresh=await next()
  assert.deepEqual(refresh.slice(2),['TriggerMessage',{requestedMessage:'StatusNotification',connectorId:1}])
  send([3,refresh[1],{status:'Accepted'}])
  await call('Heartbeat',{})
  assert.equal(p.connection.station.read().pending,'stop')
  assert.equal(p.connection.station.read().status,'Unknown')
  assert.ok(h.messages.includes('Session stop confirmed.'))
  await status('Finishing')
  await stop
  assert.deepEqual(await tile.read(),[false,false])
  await status('Available')
  await status('Preparing')
  const local=await call('StartTransaction',{connectorId:1,idTag:'SCHEDULE',meterStart:551,timestamp:stamp()})
  assert.equal(local.idTagInfo.status,'Accepted')
  await status('SuspendedEV')
  assert.deepEqual(await tile.read(),[true,false])
  await status('Charging')
  assert.deepEqual(await tile.read(),[true,true])
  const closed=once(ws,'close')
  ws.close()
  await closed
  await new Promise(r=>setTimeout(r,25))
  await assert.rejects(tile.read())
  await assert.rejects(tile.write(false,paired),unavailable)
  for (const secret of [password,passwordHash,serial,idTag,identity]) assert.ok(!h.messages.join('').includes(secret))
  h.close()
  // A configuration editor alone cannot change the host permission.
  const changed=await runtime()
  assert.equal(changed.launch({...config,mode:'inspect'}).connection,undefined)
  // Inspect must distinguish an unplugged station from an idle car even
  // when both states produce precisely the same two HomeKit booleans.
  const inspect={...config,mode:'inspect'}
  fs.writeFileSync(file,JSON.stringify({...inspect,serial,identity,passwordHash,allowedTags:[]}))
  const probe=await runtime()
  t.after(probe.close)
  const listener=probe.launch(inspect)
  await listener.connection.ready
  const readOnly=probe.home(probe.accessories[0])
  const mock=client()
  t.after(()=>mock.terminate())
  await once(mock,'open')
  async function notify(name,payload) {
    const callId='p'+(++seq)
    mock.send(JSON.stringify([2,callId,name,payload]))
    const [data]=await once(mock,'message',{signal:AbortSignal.timeout(2500)})
    const message=JSON.parse(data.toString())
    assert.deepEqual(message.slice(0,2),[3,callId])
    return message[2]
  }
  await notify('BootNotification',boot)
  for (const state of ['Available','Preparing','Preparing']) {
    await notify('StatusNotification',{connectorId:1,status:state,errorCode:'NoError',timestamp:stamp(),
      info:'UNTRUSTED'})
    assert.deepEqual(await readOnly.read(),[false,false])
  }
  assert.deepEqual(probe.messages.filter(line=>line.startsWith('Inspection · connector')),
    ['Inspection · connector 1 · Available','Inspection · connector 1 · Preparing'])
  for (const state of ['SuspendedEVSE','SuspendedEV']) {
    await notify('StatusNotification',{connectorId:1,status:state,errorCode:'NoError',timestamp:stamp()})
    assert.deepEqual(await readOnly.read(),[false,false])
    assert.deepEqual([readOnly.on.value,readOnly.use.value],[false,false])
    await assert.rejects(readOnly.write(false))
    await assert.rejects(readOnly.write(true))
  }
  assert.equal((await notify('Authorize',{idTag:'SCHEDULE'})).idTagInfo.status,'Invalid')
  await assert.rejects(readOnly.write(true,paired),code=>code===probe.api.hap.HAPStatus.READ_ONLY_CHARACTERISTIC)
  for (const secret of [password,passwordHash,serial,'SCHEDULE','UNTRUSTED',identity])
    assert.ok(!probe.messages.join('').includes(secret))
  const finished=once(mock,'close')
  mock.close()
  await finished
  probe.close()
  fs.chmodSync(file,0o644)
  const permissive=await runtime()
  assert.equal(permissive.launch(inspect).connection,undefined)
  changed.close(); permissive.close()
})

test('Native mode uses a short-lived private permit once, over TLS, then admits a local plug', {timeout:18000},async t=>{
  const {tmp,dir,password,passwordHash,serial,identity,ca}=credentials(t)
  const port=await freePort()
  const config={mode:'manual',bindAddress:'127.0.0.1',port}
  const key='PlugAndChargeNoAuth'
  const file=join(dir,'connection.json'),permit=join(dir,'enable-no-auth.json')
  fs.writeFileSync(file,JSON.stringify({...config,serial,identity,passwordHash,nativeNoAuth:true}),{mode:0o600})
  const messages=[],record=msg=>messages.push(msg)
  const {readBinding,openServer}=require(join(process.env.TELTO_PACKAGE || join(__dirname,'..'),'lib','server.js'))
  const active=readBinding(tmp,config)
  const server=openServer(active,()=>{},{info:record,warn:record,error:record})
  t.after(server.close)
  await server.ready
  const b=server.station
  const data={created:Date.now(),serial,identity,key,from:'0',to:'1'}
  for(const invalid of [{serial:'OTHER'},{identity:'Other'},{created:Date.now()-301000},{key:'Other'},{to:'0'}]){
    fs.writeFileSync(permit,JSON.stringify({...data,...invalid}),{mode:0o600})
    assert.equal(active.consumeNativePermit('0'),false)
  }
  fs.writeFileSync(permit,JSON.stringify(data),{mode:0o600})
  const ws=new WebSocket('wss://127.0.0.1:'+port+'/ocpp/'+identity,'ocpp1.6',{ca,auth:identity+':'+password})
  t.after(()=>ws.terminate())
  await once(ws,'open')
  const next=async()=>JSON.parse((await once(ws,'message',{signal:AbortSignal.timeout(4200)}))[0])
  const send=frame=>ws.send(JSON.stringify(frame))
  send([2,'boot','BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',chargePointSerialNumber:serial}])
  assert.equal((await next())[2].status,'Accepted')
  send([2,'ready','StatusNotification',{connectorId:1,status:'Available',errorCode:'NoError',timestamp:new Date().toISOString()}])
  assert.deepEqual(await next(),[3,'ready',{}])
  const first=await next()
  assert.deepEqual(first.slice(2),['GetConfiguration',{key:[key]}])
  send([3,first[1],{configurationKey:[{key,readonly:false,value:'0'}]}])
  const change=await next()
  assert.deepEqual(change.slice(2),['ChangeConfiguration',{key,value:'1'}])
  assert.equal(fs.existsSync(permit),false)
  assert.equal(fs.existsSync(join(dir,'native-permit-used.json')),true)
  send([3,change[1],{status:'Accepted'}])
  const check=await next()
  assert.deepEqual(check.slice(2),first.slice(2))
  assert.equal(b.plugAndCharge,false)
  send([3,check[1],{configurationKey:[{key,readonly:false,value:'1'}]}])
  const report=async (id,status)=>{
    send([2,id,'StatusNotification',{connectorId:1,status,errorCode:'NoError'}])
    assert.deepEqual(await next(),[3,id,{}])
  }
  await report('idle','Finishing')
  const meter=await next()
  assert.deepEqual(meter.slice(2),['TriggerMessage',{requestedMessage:'MeterValues',connectorId:1}])
  send([3,meter[1],{status:'Accepted'}])
  send([2,'sample','MeterValues',{connectorId:1,transactionId:76543210,meterValue:[]}])
  assert.deepEqual(await next(),[3,'sample',{}])
  assert.equal(b.read().canStop,false)
  assert.equal(b.read().canStart,false)
  assert.equal(messages.some(line=>line.includes('76543210')),false)
  await report('free','Available')
  await report('next','Preparing')
  send([2,'auto','StartTransaction',{connectorId:1,idTag:'AUTO',timestamp:new Date().toISOString(),meterStart:0}])
  assert.equal((await next())[2].idTagInfo.status,'Accepted')
  assert.equal(b.read().canStop,true)
  assert.equal(messages.some(line=>line.includes('AUTO')),false)
  fs.writeFileSync(permit,JSON.stringify(data),{mode:0o600})
  assert.equal(active.consumeNativePermit('0'),false)
  ws.close()
  await once(ws,'close')
})

test('A pilot permit copied after restart still needs a creation time within the listener lifetime',t=>{
  const {tmp,dir,passwordHash,serial,identity}=credentials(t)
  const {readBinding}=require(join(process.env.TELTO_PACKAGE || join(__dirname,'..'),'lib','server.js'))
  const config={mode:'manual',bindAddress:'127.0.0.1',port:9443}
  fs.writeFileSync(join(dir,'connection.json'),JSON.stringify({...config,serial,identity,
    passwordHash,nativeNoAuth:true}),{mode:0o600})
  const started=Date.now()
  t.mock.method(Date,'now',()=>started)
  const active=readBinding(tmp,config)
  const record=JSON.stringify({serial,identity,from:'0',to:'1',key:'PlugAndChargeNoAuth',created:started})
  Date.now.mock.mockImplementation(()=>started+1000)
  active.beginListener()
  fs.writeFileSync(join(dir,'enable-no-auth.json'),record,{mode:0o600})
  assert.equal(active.consumeNativePermit('0'),false)
  assert.equal(fs.existsSync(join(dir,'native-permit-used.json')),false)
})

test('A pilot permit already on disk at startup cannot authorize a restored listener',t=>{
  const {tmp,dir,passwordHash,serial,identity}=credentials(t)
  const {readBinding}=require(join(process.env.TELTO_PACKAGE || join(__dirname,'..'),'lib','server.js'))
  const config={mode:'manual',bindAddress:'127.0.0.1',port:9443}
  fs.writeFileSync(join(dir,'connection.json'),JSON.stringify({...config,serial,identity,
    passwordHash,nativeNoAuth:true,allowDefaultId:true}),{mode:0o600})
  for (const [name,from,to] of [['enable-no-auth','0','1'],['try-default-id','1','2'],['restore-no-auth','2','1']]) {
    const file=join(dir,name+'.json')
    const record=JSON.stringify({serial,identity,from,to,key:'PlugAndChargeNoAuth',created:Date.now()})
    fs.writeFileSync(file,record,{mode:0o600})
    const restarted=readBinding(tmp,config)
    assert.equal(restarted.nextNativeMode(from),null)
    assert.equal(restarted.consumeNativePermit(from,to),false)
    assert.equal(fs.readFileSync(file,'utf8'),record)
  }
})

test('Default ID and rollback need matching one-use permissions for this station',t=>{
  const {tmp,dir,passwordHash,serial,identity}=credentials(t)
  const {readBinding}=require(join(process.env.TELTO_PACKAGE || join(__dirname,'..'),'lib','server.js'))
  const config={mode:'manual',bindAddress:'127.0.0.1',port:9443}
  function bind(allowDefaultId,nativeNoAuth=true){
    fs.writeFileSync(join(dir,'connection.json'),JSON.stringify({...config,serial,identity,
      passwordHash,nativeNoAuth,allowDefaultId}),{mode:0o600})
    return readBinding(tmp,config)
  }
  function permit(name,from,to,fields={}){
    fs.writeFileSync(join(dir,name+'.json'),JSON.stringify({serial,identity,from,to,
      key:'PlugAndChargeNoAuth',created:Date.now(),...fields}),{mode:0o600})
  }
  assert.throws(()=>bind(true,false))
  const trial='try-default-id',restore='restore-no-auth'
  permit(trial,'1','2')
  assert.equal(bind(false).consumeNativePermit('1','2'),false)
  fs.unlinkSync(join(dir,trial+'.json'))
  const b=bind(true)
  permit(restore,'2','1')
  assert.equal(b.consumeNativePermit('2','1'),false)
  assert.equal(b.consumeNativePermit('1','0'),false)
  assert.equal(b.consumeNativePermit('0','2'),false)
  for(const invalid of [{serial:'WRONG'},{created:Date.now()-400000},{key:'OTHER'},{to:'1'},{from:'2'}]){
    permit(trial,'1','2',invalid)
    assert.equal(b.consumeNativePermit('1','2'),false)
  }
  permit(trial,'1','2')
  assert.equal(b.consumeNativePermit('1','2'),true)
  permit(trial,'1','2')
  assert.equal(b.consumeNativePermit('1','2'),false)
  permit(restore,'2','1',{identity:'OTHER'})
  assert.equal(b.consumeNativePermit('2','1'),false)
  permit(restore,'2','1')
  assert.equal(b.consumeNativePermit('2','1'),true)
  permit(restore,'2','1')
  assert.equal(b.consumeNativePermit('2','1'),false)
})
