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

test('TLS reconnect and restart need a matching live sample before an explicit Stop',{timeout:26000},async t=>{
  const storage=fs.mkdtempSync(join(tmpdir(),'telto-recovery-wire-'))
  const dir=join(storage,'teltocharge')
  fs.mkdirSync(dir,{mode:0o700})
  const host='127.0.0.1'
  const identity='RECOVERY-STATION', serial='RECOVERY-SERIAL', idTag='LAB-CARD'
  const password=randomBytes(20).toString('hex')
  const passwordHash=createHash('sha256').update(password).digest('hex')
  const config={mode:'manual',bindAddress:host,port:9443}
  const save=(name,data)=>fs.writeFileSync(join(dir,name),data,{mode:0o600})
  const logs=[],record=line=>logs.push(line)
  let server,ws,frames,port,sequence=0
  const snapshots=[],reports=[]
  t.after(()=>{
    ws?.terminate()
    server?.close()
    fs.rmSync(storage,{recursive:true,force:true})
  })
  const {cert,key,root}=issueCertificate(host,storage)
  save('cert.pem',cert)
  save('key.pem',key)
  save('connection.json',JSON.stringify({...config,identity,serial,passwordHash,allowedTags:[idTag]}))
  async function launch() {
    // Ask the OS for an unused port on loopback in this disposable fixture.
    const binding=readBinding(storage,config)
    function publishStatus(data) {
      reports.push(data)
      binding.publishStatus(data)
    }
    server=openServer({...binding,port:0,publishStatus},()=>{},{debug:record,info:record,warn:record,error:record})
    port=await server.ready
    assert.equal(live().recovered,false)
  }
  const send=frame=>ws.send(JSON.stringify(frame))
  async function next() {
    const {value}=await frames.next()
    return JSON.parse(value[0].toString())
  }
  function live() {
    const data=JSON.parse(fs.readFileSync(join(dir,'live.json'),'utf8'))
    assert.equal(data.recovered,reports.at(-1).recovered)
    snapshots.push(data)
    return data
  }
  async function call(action,payload,id='mock-'+(++sequence)) {
    send([2,id,action,payload])
    const reply=await next()
    assert.deepEqual(reply.slice(0,2),[3,id])
    live()
    return reply[2]
  }
  const stamp=()=>new Date().toISOString()
  const status=status=>call('StatusNotification',{connectorId:1,status,errorCode:'NoError',
    timestamp:stamp(),info:'PRIVATE-FRAME'})
  async function connect() {
    ws=new WebSocket('wss://'+host+':'+port+'/ocpp/'+identity,'ocpp1.6',
      {ca:root,auth:identity+':'+password,handshakeTimeout:2500})
    await once(ws,'open')
    frames=on(ws,'message',{signal:AbortSignal.timeout(6000)})
    const result=await call('BootNotification',{chargePointVendor:'Teltonika Energy',
      chargePointModel:'TeltoCharge_EVC121',chargePointSerialNumber:serial})
    assert.equal(result.status,'Accepted')
  }
  async function disconnect(shouldNotify=true) {
    await frames.return()
    const closed=once(ws,'close')
    const before=logs.length
    ws.close(1000,'PRIVATE-CLOSE-DETAIL')
    await closed
    for (let i=0;i<100 && server.station.verified;i++) await new Promise(resolve=>setTimeout(resolve,10))
    assert.equal(server.station.verified,false)
    assert.equal(live().canStop,false)
    assert.equal(live().recovered,false)
    assert.deepEqual(logs.slice(before).filter(l=>l.startsWith('OCPP connection closed:')),
      shouldNotify?['OCPP connection closed: close frame received.']:[])
    assert.ok(logs.every(l=>!l.includes('PRIVATE-CLOSE-DETAIL')))
  }
  await launch()
  await connect()
  await status('Preparing')
  assert.equal((await call('Authorize',{idTag})).idTagInfo.status,'Accepted')
  const start={connectorId:1,idTag,meterStart:15,timestamp:stamp()}
  const result=await call('StartTransaction',start,'mock-start')
  assert.equal(result.idTagInfo.status,'Accepted')
  assert.equal(logs.at(-1),'Session start confirmed.')
  async function retry() {
    assert.deepEqual(await call('StartTransaction',start,'mock-start'),result)
    assert.equal(logs.at(-1),'Start receipt repeated. No new session was authorized.')
  }
  const {transactionId}=result
  await retry()
  await status('Charging')
  assert.equal(live().canStop,true)
  assert.equal(live().recovered,false)
  for (const restart of [false,true]) {
    await disconnect(!restart)
    if (restart) {
      server.close()
      await launch()
    }
    await connect()
    // An identical receipt survives a fresh boot, but cannot restore authority.
    await retry()
    assert.equal(live().session,false)
    assert.equal(live().recovered,false)
    await status('Charging')
    assert.equal(live().canStop,false)
    assert.equal(live().recovered,false)
    await assert.rejects(server.station.write(false),/unconfirmed/)
    const probe=await next()
    assert.deepEqual(probe.slice(2),['TriggerMessage',{requestedMessage:'MeterValues',connectorId:1}])
    send([3,probe[1],{status:'Accepted'}])
    await call('Heartbeat',{})
    assert.equal(live().canStop,false)
    const sample=offset=>call('MeterValues',{connectorId:1,transactionId,meterValue:[{
      timestamp:new Date(Date.now()+offset).toISOString(),sampledValue:[{value:'27',context:'Trigger'}]}]})
    await sample(-60000)
    assert.equal(live().canStop,false)
    assert.equal(live().recovered,false)
    await sample(0)
    assert.equal(live().canStop,true)
    assert.equal(live().session,true)
    assert.equal(live().recovered,true)
    assert.equal(server.station.transaction.recovered,true)
  }
  // Interrupt the first explicit Stop before an acknowledgement. A new
  // connection can ask for evidence but must not issue another Stop.
  const lost=assert.rejects(server.station.write(false),/unknown/)
  assert.deepEqual((await next()).slice(2),['RemoteStopTransaction',{transactionId}])
  await disconnect() // First warning on the restarted listener.
  await lost
  assert.equal(live().unconfirmed,'stop')
  await connect()
  const check=await next()
  assert.deepEqual(check.slice(2),['TriggerMessage',{requestedMessage:'StatusNotification',connectorId:1}])
  send([3,check[1],{status:'Accepted'}])
  await status('SuspendedEV')
  assert.equal(live().unconfirmed,'stop')
  assert.equal(live().canStop,false)
  await call('MeterValues',{connectorId:1,transactionId,meterValue:[{
    timestamp:stamp(),sampledValue:[{value:'0',measurand:'Power.Active.Import',unit:'W'}]}]})
  assert.equal(live().unconfirmed,undefined)
  assert.equal(live().recovered,true)
  assert.equal(live().canStop,true)
  // Only this new controller request may issue the next command.
  const pending=server.station.write(false)
  pending.catch(()=>{})
  const request=await next()
  assert.deepEqual(request.slice(2),['RemoteStopTransaction',{transactionId}])
  send([3,request[1],{status:'Accepted'}])
  await call('StopTransaction',{transactionId,meterStop:28,timestamp:stamp()})
  assert.equal(live().recovered,false)
  await status('Finishing')
  await pending
  assert.equal(live().session,false)
  assert.equal(live().canStop,false)
  await disconnect(false) // Grouped with the interrupted Stop above.

  assert.equal(logs.filter(line=>line==='Session start confirmed.').length,1)
  for (const report of reports) {
    assert.equal(typeof report.recovered,'boolean')
    if (report.recovered) assert.ok(report.authenticated && report.identified && report.session)
  }
  for (const data of snapshots) {
    assert.equal(typeof data.at,'number')
    assert.match(data.revision,/^[0-9a-f]{64}$/)
    const {at,revision,...fields}=data
    const view=JSON.stringify(fields)
    assert.doesNotMatch(view,/transactionId|idTag|sampledValue|RemoteStopTransaction|StatusNotification|mock-/)
    assert.doesNotMatch(view,new RegExp('(?:^|[^0-9])'+transactionId+'(?:$|[^0-9])'))
  }
  const output=logs.join('\n')+JSON.stringify(snapshots)
  for (const hidden of [identity,serial,idTag,password,passwordHash,'PRIVATE-FRAME','PRIVATE KEY'])
    assert.equal(output.includes(hidden),false)
  // Transaction IDs are random and can even be 1, the connector number.
  assert.equal(logs.some(line=>line.replace('connector 1','connector').includes(String(transactionId))),false)
})
