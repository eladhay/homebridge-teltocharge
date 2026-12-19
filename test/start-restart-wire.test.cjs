'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {tmpdir}=require('node:os')
const {join}=require('node:path')
const {once,on}=require('node:events')
const {randomBytes,createHash}=require('node:crypto')
const WebSocket=require('ws')
const source=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {openServer,readBinding}=require(join(source,'lib','server.js'))
const {issueCertificate}=require(join(source,'lib','certificates.js'))

function defaultIdWire(t,now) {
  const storage=fs.mkdtempSync(join(tmpdir(),'telto-start-restart-'))
  const dir=join(storage,'teltocharge')
  let server,ws,inbox,modeRead,sequence=0
  t.after(()=>{
    ws?.terminate()
    server?.close()
    fs.rmSync(storage,{recursive:true,force:true})
  })
  fs.mkdirSync(dir,{mode:0o700})
  const config={mode:'manual',bindAddress:'127.0.0.1',port:9443}
  const identity='RESTART-TEST',serial='TEST-SERIAL'
  const password=randomBytes(20).toString('hex')
  const passwordHash=createHash('sha256').update(password).digest('hex')
  const {key,cert,root:ca}=issueCertificate(config.bindAddress,storage)
  const save=(file,bytes)=>fs.writeFileSync(join(dir,file),bytes,{mode:0o600})
  save('key.pem',key);save('cert.pem',cert);save('root.pem',ca)
  save('connection.json',JSON.stringify({...config,setupVersion:1,setupRevision:'test',
    identity,serial,passwordHash,nativeNoAuth:true,allowDefaultId:true,allowedTags:[]}))
  const logs=[],requests=[],record=line=>logs.push(line)
  const send=frame=>ws.send(JSON.stringify(frame))
  const modeKey='PlugAndChargeNoAuth'
  // Read-only polls may interleave with any request or reply on the wire.
  async function next(waitFor) {
    for (;;) {
      const {value}=await inbox.next()
      const frame=JSON.parse(value[0].toString())
      const [type,id,action,payload]=frame
      if (type===2) requests.push(action)
      if (type===2 && action==='GetConfiguration') {
        if (payload.key.includes(modeKey)) {
          assert.deepEqual(payload.key,[modeKey])
          send([3,id,{configurationKey:[{key:modeKey,readonly:false,value:'2'}]}])
          modeRead=true
          if (waitFor==='mode') return
        } else send([3,id,{unknownKey:payload.key}])
      } else if (type===2 && action==='TriggerMessage') {
        if (waitFor==='refresh' && payload.requestedMessage==='StatusNotification') return frame
        send([3,id,{status:'NotImplemented'}])
      } else return frame
    }
  }
  async function call(action,payload) {
    const id='test-'+(++sequence)
    send([2,id,action,payload])
    const reply=await next()
    assert.deepEqual(reply.slice(0,2),[3,id])
    return reply[2]
  }
  async function connect() {
    modeRead=false
    server=openServer({...readBinding(storage,config),port:0,now},()=>{},
      {info:record,warn:record,error:record})
    const port=await server.ready
    ws=new WebSocket('wss://127.0.0.1:'+port+'/ocpp/'+identity,'ocpp1.6',
      {ca,auth:identity+':'+password,handshakeTimeout:3000})
    await once(ws,'open')
    inbox=on(ws,'message',{signal:AbortSignal.timeout(10000)})
    return server.station
  }
  async function raw() {
    const {value}=await inbox.next()
    return JSON.parse(value[0].toString())
  }
  async function launch(prepare=true) {
    await connect()
    const boot=await call('BootNotification',{chargePointVendor:'Teltonika',
      chargePointModel:'EVC121',chargePointSerialNumber:serial})
    assert.equal(boot.status,'Accepted')
    if (prepare) await call('StatusNotification',{connectorId:1,status:'Preparing',errorCode:'NoError'})
    if (!modeRead) assert.equal(await next('mode'),undefined)
    await call('Heartbeat',{})
    assert.equal(server.station.nativePlug,true)
    if (prepare) assert.equal(server.station.read().canStart,true)
    return server.station
  }
  async function disconnect() {
    await inbox.return()
    const closed=once(ws,'close')
    ws.close()
    await closed
    server.close()
  }
  return {launch,connect,raw,disconnect,call,send,next,logs,requests,dir,serial}
}

test('A transaction before identification prompts a single boot check before refusal', {timeout:12000},async t=>{
  const {connect,raw,send,call,next,logs,requests,serial}=defaultIdWire(t)
  const station=await connect()
  const tx={connectorId:1,idTag:'LAB-UNVERIFIED',meterStart:0,timestamp:new Date().toISOString()}
  const start=[2,'early','StartTransaction',tx]
  send(start)
  const probe=await raw()
  assert.equal(probe[0],2)
  assert.deepEqual(probe.slice(2),['TriggerMessage',{requestedMessage:'BootNotification'}])
  const denial=[4,'early','SecurityError','',{}]
  assert.deepEqual(await raw(),denial)
  send([3,probe[1],{status:'Accepted'}])
  send(start)
  assert.deepEqual(await raw(),denial)
  assert.equal(station.verified,false)
  assert.equal(station.transaction,null)
  assert.equal(station.read().canStop,false)
  assert.equal((await call('BootNotification',{chargePointVendor:'Teltonika',
    chargePointModel:'EVC121',chargePointSerialNumber:serial})).status,'Accepted')
  await next('mode')
  await call('Heartbeat',{})
  assert.equal(station.nativePlug,true)
  send([2,'repeat','StartTransaction',tx])
  assert.deepEqual(await next(),[4,'repeat','SecurityError','',{}])
  assert.equal(station.issued,null)
  assert.equal(station.transaction,null)
  assert.ok(logs.some(line=>line.includes('before identification')))
  assert.ok(!logs.some(line=>line.includes(tx.idTag)||line.includes(serial)))
  assert.ok(requests.every(action=>['GetConfiguration','TriggerMessage'].includes(action)))
})

test('Default ID after a TLS listener restart cannot reuse a refused Home Start tag',
  {timeout:25000},async t=>{
    const {launch,disconnect,call,send,next,logs,dir}=defaultIdWire(t)
    let station=await launch()
    const pending=station.write(true)
    pending.catch(()=>{})
    const request=await next()
    assert.equal(request[0],2)
    assert.equal(request[2],'RemoteStartTransaction')
    assert.equal(request[3].connectorId,1)
    const refused=request[3].idTag
    assert.match(refused,/^[A-F0-9]{20}$/)
    send([3,request[1],{status:'Rejected'}])
    await assert.rejects(pending,/rejected/)
    await disconnect()

    // Fresh binding, server, WebSocket, boot, message IDs and transaction timestamp.
    station=await launch()
    async function attempt(idTag) {
      const auth=await call('Authorize',{idTag})
      const start=await call('StartTransaction',{connectorId:1,idTag,meterStart:12,timestamp:new Date().toISOString()})
      return [auth.idTagInfo.status,start.idTagInfo.status]
    }
    assert.deepEqual(await attempt(refused),['Invalid','Invalid'])
    assert.equal(station.transaction,null)
    // A different station-originated 20-hex Default ID remains valid.
    const fresh=refused==='0123456789ABCDEF0123'?'FEDCBA9876543210FEDC':'0123456789ABCDEF0123'
    assert.deepEqual(await attempt(fresh),['Accepted','Accepted'])
    assert.equal(station.read().canStop,true)
    const records=fs.readdirSync(dir).filter(f=>f.endsWith('.json')).map(f=>fs.readFileSync(join(dir,f),'utf8'))
    for (const tag of [refused,fresh]) assert.equal([...logs,...records].join('\n').includes(tag),false)
  })

test('A direct Default ID Start on tied cable reports waits for a newer Preparing over TLS',
  {timeout:20000},async t=>{
    // Keep wall timestamps deterministic while the real TLS listener and poll timer run.
    let wall=Math.floor(Date.now()/1000)*1000
    const {launch,call,send,next,requests,logs}=defaultIdWire(t,()=>wall)
    const station=await launch(false)
    const stamp=()=>new Date(Math.floor(wall/1000)*1000).toISOString()
    const status=value=>({connectorId:1,status:value,errorCode:'NoError',timestamp:stamp()})
    await call('StatusNotification',status('Available'))
    wall+=200
    await call('StatusNotification',status('Preparing'))
    wall+=200
    assert.equal(station.needsStatusRefresh,true)
    const start=[2,'direct-start','StartTransaction',{connectorId:1,idTag:'LAB-DEFAULT',meterStart:5,timestamp:stamp()}]
    send(start)
    // The trigger, its acknowledgement and a repeated tie are insufficient.
    const probe=await next('refresh')
    assert.equal(probe[0],2,'Start returned '+probe[2]?.idTagInfo?.status+' before a fresh connector report')
    assert.equal(probe[2],'TriggerMessage')
    assert.deepEqual(probe[3],{requestedMessage:'StatusNotification',connectorId:1})
    send([3,probe[1],{status:'Accepted'}])
    wall+=300
    await call('StatusNotification',status('Preparing'))
    await call('Heartbeat',{})
    assert.equal(station.transaction,null)
    assert.equal(station.read().canStop,false)

    // Either reply can arrive first once real connector evidence is newer.
    wall+=500
    send([2,'new-status','StatusNotification',status('Preparing')])
    const replies=[await next(),await next()]
    assert.deepEqual(replies.find(r=>r[1]==='new-status'),[3,'new-status',{}])
    const receipt=replies.find(r=>r[1]===start[1])
    assert.ok(receipt)
    assert.deepEqual(receipt.slice(0,2),[3,start[1]])
    assert.equal(receipt[2].idTagInfo.status,'Accepted')
    const transaction=station.transaction
    assert.equal(transaction.id,receipt[2].transactionId)
    assert.equal(station.read().canStop,true)
    send(start)
    assert.deepEqual(await next(),receipt)
    await call('Heartbeat',{})
    assert.equal(station.transaction,transaction)
    assert.equal(requests.includes('RemoteStartTransaction'),false)
    assert.equal(logs.filter(line=>line==='Session start confirmed.').length,1)
    assert.equal(logs.filter(line=>line==='Start receipt repeated. No new session was authorized.').length,1)
    assert.ok(!logs.join(' ').includes('LAB-DEFAULT'))
  })

test('A new cable after a persisted Stop can skip Preparing and recover a deliberate Stop over TLS',
  {timeout:25000},async t=>{
    let wall=Math.floor(Date.now()/1000)*1000
    const {launch,disconnect,call,requests,send,next,logs}=defaultIdWire(t,()=>wall)
    const stamp=()=>new Date(wall).toISOString()
    const status=value=>call('StatusNotification',{connectorId:1,status:value,errorCode:'NoError',timestamp:stamp()})
    const start=meterStart=>call('StartTransaction',{connectorId:1,idTag:'LAB-ONLY',meterStart,timestamp:stamp()})
    const stop=transactionId=>call('StopTransaction',{transactionId,meterStop:40,timestamp:stamp()})
    await launch()
    const previous=await start(10)
    assert.equal(previous.idTagInfo.status,'Accepted')
    wall+=1000
    await stop(previous.transactionId)
    wall+=1000
    await status('Available')
    await disconnect()

    wall+=1000
    const station=await launch(false)
    await status('Available')
    wall+=2000
    await status('SuspendedEV')
    assert.equal(station.read().canStop,false)
    const fresh=await start(41)
    assert.equal(fresh.idTagInfo.status,'Accepted')
    await status('Charging')
    assert.equal(station.read().canStop,true)
    await disconnect()

    wall+=3000
    const recovered=await launch(false)
    await status('Charging')
    assert.equal(recovered.read().canStop,false)
    const {transactionId}=fresh
    await call('MeterValues',{connectorId:1,transactionId,
      meterValue:[{timestamp:stamp(),sampledValue:[{value:'43',context:'Trigger'}]}]})
    assert.equal(recovered.transaction?.recovered,true)
    assert.equal(recovered.read().canStop,true)
    const pending=recovered.write(false)
    pending.catch(()=>{})
    const command=await next()
    assert.deepEqual(command.slice(2),['RemoteStopTransaction',{transactionId}])
    send([3,command[1],{status:'Accepted'}])
    wall+=1000
    await call('StopTransaction',{transactionId,meterStop:44,timestamp:stamp()})
    await status('Finishing')
    await pending
    assert.equal(recovered.read().on,false)
    assert.deepEqual(requests.filter(a=>a.startsWith('Remote')),['RemoteStopTransaction'])
    assert.ok(!logs.join('').includes('LAB-ONLY'))
  })

test('An authenticated Default ID peer can wait for Authorize before sending its first Preparing', {timeout:20000},async t=>{
  let wall=Math.floor(Date.now()/1000)*1000
  const {launch,call,requests,logs}=defaultIdWire(t,()=>wall)
  const station=await launch(false)
  const stamp=()=>new Date(wall).toISOString()
  const status=status=>call('StatusNotification',{connectorId:1,status,errorCode:'NoError',timestamp:stamp()})
  await status('Available')
  wall+=500
  const idTag='LAB-DEFAULT-EARLY'
  const auth=await call('Authorize',{idTag})
  assert.equal(auth.idTagInfo.status,'Accepted')
  assert.equal(station.transaction,null)
  assert.equal(station.read().on,false)
  await assert.rejects(station.write(true),/unconfirmed/)
  wall+=1000
  await status('Preparing')
  const start=await call('StartTransaction',{connectorId:1,idTag,meterStart:10,timestamp:stamp()})
  assert.equal(start.idTagInfo.status,'Accepted')
  await status('Charging')
  assert.equal(station.read().canStop,true)
  assert.equal(station.read().inUse,true)
  assert.equal(logs.filter(l=>l==='Session start confirmed.').length,1)
  assert.ok(!logs.join('').includes(idTag))
  assert.ok(requests.every(action=>['GetConfiguration','TriggerMessage'].includes(action)))
})
