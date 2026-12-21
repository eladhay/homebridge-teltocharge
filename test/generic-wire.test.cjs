'use strict'

// Independent OCPP 1.6J peer. Use only the public listener and its Home write
// path, never the plugin simulator, Station's internal fields or a real device.
const assert=require('node:assert/strict')
const {test}=require('node:test')
const {once,on}=require('node:events')
const {join,resolve}=require('node:path')
const {tmpdir}=require('node:os')
const fs=require('node:fs')
const {randomBytes,createHash}=require('node:crypto')
const root=resolve(process.env.TELTO_PACKAGE||join(__dirname,'..'))
const WebSocket=require('node:module').createRequire(join(root,'package.json'))('ws')
const {readBinding,openServer}=require(join(root,'lib/server'))
const {issueCertificate}=require(join(root,'lib/certificates'))
const {createSetup}=require(join(root,'lib/setup'))
const {checkServerIdentity}=require('node:tls')
const host='127.0.0.1'
const profile={chargerProfile:'ocpp16j',vendor:'Example Energy',model:'Sample AC 16',
  serial:'EXAMPLE-123',identity:'LAB-ONLY'}
const boot={chargePointVendor:profile.vendor,chargePointModel:profile.model,
  chargePointSerialNumber:profile.serial}
const stamp=(offset=0)=>new Date(Date.now()+offset).toISOString()

test('Generic WSS accepts only the provisioned Basic bytes after renewal and rollback',{timeout:15000},async t=>{
  const storage=fs.mkdtempSync(join(tmpdir(),'ocpp16j-signin-'))
  t.after(()=>fs.rmSync(storage,{recursive:true,force:true}))
  const address='192.168.42.15'
  const setup=createSetup(storage,{networkInterfaces:()=>({test:[{address,internal:false,netmask:'255.255.255.0'}]})})
  const consent=()=>({confirm:true,revision:setup.state().revision})
  async function verify(format,password,previous){
    const binding=readBinding(storage,{mode:'inspect',port:9443,bindAddress:address})
    // Wait for both ends to close before the following tests mock intervals.
    let signedIn=false
    const disconnected=Promise.withResolvers()
    function publishStatus(status) {
      binding.publishStatus(status)
      if(status.authenticated)signedIn=true
      else if(signedIn)disconnected.resolve()
    }
    const server=openServer({...binding,host,port:0,publishStatus},()=>{},{info(){},warn(){},debug(){},error(){}})
    let socket
    try {
      const port=await server.ready
      function connect(value,encoding) {
        const bytes=Buffer.concat([Buffer.from(profile.identity+':'),Buffer.from(value,encoding==='hex'?'hex':'utf8')])
        // Connect only on loopback, validating the real fixture address in the provisioned certificate.
        return new WebSocket('wss://'+host+':'+port+'/ocpp/'+profile.identity,'ocpp1.6',{
          ca:setup.root(),checkServerIdentity:(_,cert)=>checkServerIdentity(address,cert),
          headers:{Authorization:'Basic '+bytes.toString('base64')},handshakeTimeout:3000})
      }
      await assert.rejects(once(connect(password,format==='hex'?'text':'hex'),'open'),/403/)
      if(previous)await assert.rejects(once(connect(previous.passwordHex,previous.state.passwordFormat),'open'),/403/)
      socket=connect(password,format)
      await once(socket,'open')
      assert.equal(socket.protocol,'ocpp1.6')
      const closed=once(socket,'close')
      socket.close()
      await Promise.all([closed,disconnected.promise])
    } finally {
      socket?.terminate()
      server.close()
    }
  }
  const first=setup.provision({...consent(),...profile,address,port:9443,experimental:true,passwordFormat:'text'})
  await verify('text',first.passwordHex)
  const second=setup.rotate({...consent(),passwordFormat:'hex'})
  await verify('hex',second.passwordHex,first)
  setup.rollback(consent())
  await verify('text',first.passwordHex,second)
})

async function lab(t,mode='manual') {
  const dir=fs.mkdtempSync(join(tmpdir(),'ocpp16j-peer-')),privateDir=join(dir,'teltocharge')
  let server,socket,inbox,port,summary,seq=0,elapsed=0
  const logs=[],capture=line=>logs.push(line),commands=[],reads=[]
  t.after(async()=>{
    await inbox?.return()
    socket?.terminate()
    server?.close()
    fs.rmSync(dir,{recursive:true,force:true})
  })
  fs.mkdirSync(privateDir,{mode:0o700})
  const save=(file,value)=>fs.writeFileSync(join(privateDir,file),value,{mode:0o600})
  const {root:ca,key,cert}=issueCertificate(host,dir)
  save('root.pem',ca)
  save('key.pem',key)
  save('cert.pem',cert)
  const password=randomBytes(20).toString('hex')
  const config={mode,port:9443,bindAddress:host}
  const passwordHash=createHash('sha256').update(password).digest('hex')
  const binding={...config,...profile,setupVersion:1,outletKey:'EXAMPLE-OUTLET',passwordHash,allowedTags:[]}
  save('connection.json',JSON.stringify(binding))
  const epoch=Date.now()
  t.mock.method(Date,'now',()=>epoch+elapsed)
  t.mock.timers.enable({apis:['setInterval']})
  function advance(ms) { elapsed+=ms }
  function poll(seconds) {
    for(let i=0;i<seconds;i++) { advance(1000); t.mock.timers.tick(1000) }
  }
  const live=()=>JSON.parse(fs.readFileSync(join(privateDir,'live.json')))
  const write=value=>server.station.write(value)
  const state=()=>server.station.read()
  async function launch(changes={}) {
    server?.close()
    if(Object.keys(changes).length)save('connection.json',JSON.stringify({...binding,...changes}))
    const options=readBinding(dir,config)
    server=openServer({...options,port:0,clock:()=>elapsed},()=>{},
      {info:capture,warn:capture,debug:capture,error:capture},(state,meter)=>{summary={state,meter}})
    port=await server.ready
  }
  const client=({secret=password,path=profile.identity,protocol='ocpp1.6',autoPong=true}={})=>
    new WebSocket('wss://'+host+':'+port+'/ocpp/'+path,protocol,
      {ca,auth:profile.identity+':'+secret,handshakeTimeout:3000,autoPong})
  async function connect(options) {
    socket=client(options)
    inbox=on(socket,'message',{signal:AbortSignal.timeout(10000)})
    await once(socket,'open')
    assert.equal(socket.protocol,'ocpp1.6')
    return socket
  }
  async function disconnect() {
    await inbox.return()
    const closed=once(socket,'close')
    socket.close()
    await closed
    advance(3000)
  }
  const send=frame=>socket.send(JSON.stringify(frame))
  async function next() {
    for (;;) {
      const {value}=await inbox.next()
      const frame=JSON.parse(value[0].toString())
      if(frame[0]!==2)return frame
      const [,id,action,payload]=frame
      if(action==='TriggerMessage'){
        assert.ok(['Heartbeat','MeterValues','StatusNotification'].includes(payload.requestedMessage))
        reads.push(payload.requestedMessage)
        send([3,id,{status:'NotImplemented'}])
        continue
      }
      // An incompatible charger can decline all optional reads. No native
      // policy request, configuration change, or other write is permitted.
      assert.ok(['RemoteStartTransaction','RemoteStopTransaction'].includes(action),
        'Unexpected server call '+action)
      commands.push(action)
      return frame
    }
  }
  async function call(action,payload={},error) {
    const id='wallbox-'+(++seq)
    send([2,id,action,payload])
    const reply=await next()
    assert.deepEqual(reply.slice(0,2),[error?4:3,id],action)
    if(error)assert.equal(reply[2],error)
    return reply[2]
  }
  async function status(status) {
    advance(100)
    return call('StatusNotification',{connectorId:1,status,errorCode:'NoError',timestamp:stamp()})
  }
  async function sample(transactionId,power='7.25',offset=0) {
    advance(100)
    return call('MeterValues',{connectorId:1,transactionId,meterValue:[{
      timestamp:stamp(offset),sampledValue:[{value:'1075'},
        {measurand:'Power.Active.Import',unit:'kW',value:power}]}]})
  }
  async function identify() {
    assert.equal((await call('BootNotification',boot)).status,'Accepted')
    assert.equal(live().identified,true)
  }
  function command(value) {
    // Capture errors immediately, including during cleanup after a failed assertion.
    const done=write(value).then(()=>null,error=>error)
    return async()=>assert.equal(await done,null)
  }
  async function start(ackFirst=true) {
    advance(100)
    assert.equal(live().canStart,true)
    const done=command(true)
    const [type,id,action,payload]=await next()
    assert.deepEqual([type,action,payload.connectorId],[2,'RemoteStartTransaction',1])
    const {idTag}=payload
    assert.ok(typeof idTag==='string' && idTag.length>0 && idTag.length<=20)
    await assert.rejects(write(true),/busy/)
    if(ackFirst){
      send([3,id,{status:'Accepted'}])
      const auth=await call('Authorize',{idTag})
      assert.equal(auth.idTagInfo.status,'Accepted')
      assert.equal(live().session,false)
    }
    // Other firmware sends StartTransaction directly with the Home idTag.
    advance(100)
    const receipt=await call('StartTransaction',{connectorId:1,idTag,meterStart:1000,timestamp:stamp()})
    assert.equal(receipt.idTagInfo.status,'Accepted')
    assert.ok(Number.isSafeInteger(receipt.transactionId) && receipt.transactionId>0)
    if(!ackFirst)send([3,id,{status:'Accepted'}])
    await status('Charging')
    await done()
    assert.equal(live().canStop,true)
    assert.equal(state().on,true)
    return receipt.transactionId
  }
  async function end(transactionId,ackFirst=true) {
    advance(100)
    const done=command(false)
    const [type,id,action,payload]=await next()
    assert.deepEqual([type,action,payload],[2,'RemoteStopTransaction',{transactionId}])
    if(ackFirst)send([3,id,{status:'Accepted'}])
    advance(100)
    const stop={transactionId,meterStop:1120,reason:'Remote',timestamp:stamp()}
    await call('StopTransaction',stop)
    if(!ackFirst)send([3,id,{status:'Accepted'}])
    await status('Finishing')
    await done()
    assert.equal(state().on,false)
    assert.equal(live().session,false)
    assert.equal(live().meter,null)
    assert.equal(summary.meter,null)
    return stop
  }
  function noLeaks() {
    const visible=JSON.stringify([logs,live()])
    for(const privateValue of [profile.identity,profile.serial,password,passwordHash,'LAB-TAG'])
      assert.ok(!visible.includes(privateValue),'Private peer data in reports or logs')
  }
  await launch()
  return {client,connect,disconnect,launch,identify,live,state,write,call,status,sample,start,end,
    advance,poll,commands,reads,next,noLeaks,summary:()=>summary}
}

test('Generic WSS inspection verifies credentials, path, protocol and registered hardware, then denies charging',
  {timeout:22000},async t=>{
  const p=await lab(t,'inspect')
  for(const changes of [{secret:'0'.repeat(40)},{path:'WRONG-IDENTITY'},{protocol:'ocpp2.0.1'}])
    await assert.rejects(once(p.client(changes),'open'),/403/)
  for(const wrong of [{chargePointVendor:'Other'},{chargePointModel:'Other'},
    {chargePointSerialNumber:'OTHER'},{chargePointVendor:'Teltonika',chargePointModel:'EVC121'}]){
    await p.connect()
    assert.equal((await p.call('BootNotification',{...boot,...wrong})).status,'Rejected')
    assert.equal(p.live().identified,false)
  }
  await p.connect()
  await p.call('Authorize',{idTag:'LAB-TAG'},'SecurityError')
  await p.identify()
  await p.status('Preparing')
  p.poll(6)
  assert.equal((await p.call('Authorize',{idTag:'LAB-TAG'})).idTagInfo.status,'Invalid')
  assert.equal((await p.call('StartTransaction',{idTag:'LAB-TAG',connectorId:1,
    meterStart:0,timestamp:stamp()})).idTagInfo.status,'Invalid')
  await assert.rejects(p.write(true),/disabled/)
  assert.equal(p.live().canStart,false)
  assert.equal(p.live().session,false)
  assert.deepEqual(p.commands,[])
  await p.disconnect()
  await p.launch({model:'Other AC 16'})
  await p.connect()
  await p.call('StatusNotification',{connectorId:1,status:'Preparing',
    errorCode:'NoError',timestamp:stamp()},'SecurityError')
  assert.equal(p.live().identified,false)
  p.noLeaks()
})

test('An inspecting station gets a refresh before the setup window expires, then backs off on silence',
  {timeout:22000},async t=>{
  const p=await lab(t,'inspect')
  const peer=await p.connect({autoPong:false})
  // Decline optional probes but keep WSS alive. A single long clock
  // jump could expire a queued Pong before the next real I/O turn.
  let pong
  peer.on('ping',bytes=>{
    pong=new Promise(resolve=>peer.pong(bytes,true,resolve))
  })
  async function online(seconds) {
    for(let n=0;n<seconds;n+=4){
      p.poll(Math.min(4,seconds-n))
      assert.equal(p.live().authenticated,true)
      await p.call('Heartbeat')
      assert.ifError(await pong)
    }
  }
  await p.identify()
  await p.status('Available')
  const evidence=p.live().connectorAt
  await online(11)
  assert.deepEqual(p.reads,['StatusNotification'])
  // A TriggerMessage reply alone does not refresh the connector. Only
  // a station that keeps reporting gets the short setup interval.
  await p.status('Available')
  assert.ok(p.live().connectorAt>evidence)
  const actual=p.live().connectorAt
  await online(11)
  assert.deepEqual(p.reads,['StatusNotification','StatusNotification'])
  await online(28)
  assert.ok(Date.now()-actual>15000)
  assert.equal(p.live().connectorAt,actual)
  assert.equal(p.reads.length,2)
  assert.deepEqual(p.commands,[])
})

test('Other connector and station-level reports cannot qualify a generic outlet for Start',
  {timeout:22000},async t=>{
  const p=await lab(t)
  await p.connect()
  await p.identify()
  await p.call('StatusNotification',{status:'Available',errorCode:'NoError',connectorId:0})
  assert.equal(p.live().canStart,false)
  await p.call('StatusNotification',{status:'Preparing',errorCode:'NoError',connectorId:2},'FormationViolation')
  assert.equal(p.live().canStart,false)
  assert.equal(p.live().session,false)
  await assert.rejects(p.write(true))
  assert.deepEqual(p.commands,[])
})

test('Generic manual Home cycles tolerate reordered receipts, old ends and absent or stale power',
  {timeout:22000},async t=>{
  const p=await lab(t)
  await p.connect()
  await p.identify()
  await p.status('Available')
  p.poll(6)
  await p.status('Preparing')
  assert.equal((await p.call('Authorize',{idTag:'LAB-TAG'})).idTagInfo.status,'Invalid')
  assert.equal((await p.call('StartTransaction',{idTag:'LAB-TAG',connectorId:1,
    meterStart:0,timestamp:stamp()})).idTagInfo.status,'Invalid')
  const first=await p.start()
  assert.equal(p.live().meter,null)
  await p.sample(first)
  assert.equal(p.live().meter?.powerW,7250)
  assert.equal(p.summary().meter?.powerW,7250)
  // A different reference cannot displace a transaction established by
  // this Home command or change the target of the subsequent Stop.
  await p.sample(first===1?2:1,'8')
  assert.equal(p.live().meter?.powerW,7250)
  p.advance(46000)
  await p.call('Heartbeat')
  assert.equal(p.live().meter,null)
  assert.equal(p.summary().meter,null)
  assert.equal(p.state().canStop,true)
  const ended=await p.end(first)
  await p.status('Preparing')
  const second=await p.start(false)
  assert.notEqual(second,first)
  await p.call('StopTransaction',ended)
  await p.sample(second,'0')
  assert.equal(p.summary().meter?.powerW,0)
  assert.equal(p.live().meter?.powerW,0)
  assert.equal(p.state().on,true)
  await p.end(second,false)
  await p.call('Heartbeat')
  assert.deepEqual(p.commands,['RemoteStartTransaction','RemoteStopTransaction',
    'RemoteStartTransaction','RemoteStopTransaction'])
  p.noLeaks()
})

test('Generic restart without Boot needs active connector and matching fresh sample before Home Stop',
  {timeout:22000},async t=>{
  const p=await lab(t)
  await p.connect()
  await p.identify()
  await p.status('Preparing')
  const id=await p.start()
  await p.sample(id)
  await p.disconnect()
  await p.launch()
  await p.connect()
  await p.status('Charging')
  assert.equal(p.live().recognized,true)
  assert.equal(p.live().canStop,false)
  assert.equal(p.live().meter,null)
  await p.sample(id,'6.2',-60000)
  assert.equal(p.live().canStop,false)
  await assert.rejects(p.write(false),/unconfirmed/)
  await p.sample(id,'6.2')
  assert.equal(p.live().recovered,true)
  assert.equal(p.live().canStop,true)
  await p.end(id)
  assert.deepEqual(p.commands,['RemoteStartTransaction','RemoteStopTransaction'])
  p.noLeaks()
})

test('A foreign meter reference revokes recovered Stop without redirecting it to another transaction',
  {timeout:22000},async t=>{
  const p=await lab(t)
  await p.connect()
  await p.identify()
  await p.status('Preparing')
  const id=await p.start()
  await p.sample(id)
  await p.disconnect()
  await p.connect()
  await p.sample(id)
  assert.equal(p.live().canStop,false)
  await p.status('Charging')
  assert.equal(p.live().recovered,true)
  assert.equal(p.live().canStop,true)
  await p.sample(id)
  await p.sample(id===1?2:1)
  assert.equal(p.state().canStop,false)
  assert.equal(p.live().meter,null)
  await assert.rejects(p.write(false),/unconfirmed/)
  assert.deepEqual(p.commands,['RemoteStartTransaction'])
  p.noLeaks()
})

test('An interrupted generic Home Start stays unconfirmed without a replay or a reusable authorization',
  {timeout:22000},async t=>{
  const p=await lab(t)
  await p.connect()
  await p.identify()
  await p.status('Preparing')
  const pending=assert.rejects(p.write(true))
  const [, , action, {idTag}]=await p.next()
  assert.equal(action,'RemoteStartTransaction')
  await p.disconnect()
  await pending
  await p.connect()
  p.poll(6)
  await p.call('Heartbeat')
  assert.deepEqual(p.reads,['StatusNotification'])
  assert.equal(p.live().canStart,false)
  await p.status('Preparing')
  assert.equal((await p.call('Authorize',{idTag})).idTagInfo.status,'Invalid')
  assert.equal(p.live().session,false)
  assert.deepEqual(p.commands,['RemoteStartTransaction'])
  p.noLeaks()
})

test('Answers to optional OCPP reads never replace the missing connector or enable vendor probes',
  {timeout:22000},async t=>{
  const p=await lab(t,'inspect')
  await p.connect()
  await p.identify()
  await p.disconnect()
  await p.connect()
  // A returning charger can decline every poll. Its answers alone must
  // never enable Home or promote a Teltonika-specific probe.
  for(let seconds=0;seconds<45;seconds+=3) {
    p.poll(3)
    await p.call('Heartbeat')
  }
  assert.ok(p.reads.filter(action=>action==='StatusNotification').length>=2)
  assert.equal(p.state().status,'Unknown')
  assert.equal(p.live().canStart,false)
  assert.equal(p.live().canStop,false)
  assert.deepEqual(p.commands,[])
  p.noLeaks()
})
