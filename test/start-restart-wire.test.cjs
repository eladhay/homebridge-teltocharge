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
  const logs=[],ordinary=[],requests=[],record=line=>{logs.push(line);ordinary.push(line)}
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
  async function connect({autoPong=true,stoppedAt}={}) {
    modeRead=false
    const binding=readBinding(storage,config)
    if(stoppedAt)binding.recovery.save({issued:null,stoppedAt,hold:false})
    server=openServer({...binding,port:0,now},()=>{},
      {info:record,warn:record,error:record,debug:line=>logs.push(line)})
    const port=await server.ready
    ws=new WebSocket('wss://127.0.0.1:'+port+'/ocpp/'+identity,'ocpp1.6',
      {ca,auth:identity+':'+password,handshakeTimeout:3000,autoPong})
    await once(ws,'open')
    inbox=on(ws,'message',{signal:AbortSignal.timeout(10000)})
    return server.station
  }
  async function raw() {
    const {value}=await inbox.next()
    return JSON.parse(value[0].toString())
  }
  // Flush earlier frames over TLS without adding OCPP traffic.
  async function ping() {
    const pong=once(ws,'pong')
    ws.ping()
    await pong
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
    for(let i=0;i<100 && server.station.verified;i++)await new Promise(resolve=>setTimeout(resolve,5))
    assert.equal(server.station.verified,false,'listener did not retire the test connection')
    server.close()
  }
  return {launch,connect,raw,ping,disconnect,call,send,next,logs,ordinary,requests,dir,serial,get socket(){return ws}}
}

for(const [replyAt,name] of [
  [15,'A timely pong needs no retry and does not refresh charger status'],
  [23,'A recovered pong keeps the socket open without refreshing charger status or sending commands'],
  [30,'A delayed pong after two missed pings preserves a verified socket without renewing status'],
  [null,'Missing pongs on a verified socket cause one write lock then a bounded close despite OCPP traffic']
]){
  test(name,{timeout:12000},async t=>{
    const epoch=Date.now()
    let seconds=0
    const wire=defaultIdWire(t,()=>epoch+seconds*1000)
    t.mock.timers.enable({apis:['setInterval']})
    const station=await wire.connect({autoPong:false})
    station.clock=()=>seconds*1000
    const {socket,call,logs,requests,serial}=wire
    const pings=[]
    socket.on('ping',payload=>{
      pings.push(seconds)
      if(replyAt && seconds>=replyAt)socket.pong(payload)
    })
    const timeouts=()=>logs.filter(line=>line==='OCPP connection closed: heartbeat timeout.').length
    const boot=await call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',
      chargePointSerialNumber:serial})
    assert.equal(boot.status,'Accepted')
    await call('StatusNotification',{connectorId:1,status:'Preparing',errorCode:'NoError',
      timestamp:new Date(epoch).toISOString()})
    const tick=()=>{seconds++;t.mock.timers.tick(1000)}
    async function until(target){
      // The real TLS round trip flushes all prior frames. This incoming OCPP
      // traffic must not satisfy the independent WebSocket pong deadline.
      while(seconds<target){
        tick()
        await call('Heartbeat',{})
      }
    }
    await until(29)
    assert.deepEqual(pings,replyAt===15?[15]:[15,23])
    assert.equal(timeouts(),0)
    assert.equal(station.verified,true)
    assert.equal(station.read().canStart,true)
    if(!replyAt || replyAt===30){
      await until(32)
      assert.deepEqual(pings,[15,23,30])
      assert.equal(logs.filter(l=>l.startsWith('WebSocket heartbeat delayed')).length,1)
      assert.equal(station.read().canStart,!!replyAt)
      const live=JSON.parse(fs.readFileSync(join(wire.dir,'live.json'),'utf8'))
      assert.equal(live.uncertain,!replyAt,'Configuration requires a responsive transport')
      assert.equal(station.read().uncertain,false,'A heartbeat delay cannot alter the session evidence')
      assert.equal(station.verified,true)
    }
    if(replyAt===null){
      await assert.rejects(station.write(true),/unconfirmed/)
      // A mismatched pong and solicited read replies cannot clear the lock.
      socket.pong('UNRELATED')
      await call('StatusNotification',{connectorId:1,status:'Available',errorCode:'NoError'})
      await until(43)
      await call('StatusNotification',{connectorId:1,status:'Preparing',errorCode:'NoError'})
      await until(44)
      assert.equal(station.read().canStart,false)
      assert.equal(station.verified,true)
      assert.ok(requests.includes('TriggerMessage'))
      assert.equal(timeouts(),0)
      const closed=once(socket,'close')
      tick()
      await closed
      assert.deepEqual(pings,[15,23,30])
      assert.equal(timeouts(),1)
      assert.ok(logs.includes('WebSocket heartbeat expired (ping 30s+, previous pong none, status reply <15s, inbound <15s).'))
      assert.ok(logs.every(l=>!l.includes('UNRELATED')))
      assert.equal(station.verified,false)
    }else{
      await until(120)
      assert.deepEqual(pings.slice(replyAt===15?1:2),[30,45,60,75,90,105,120])
      assert.equal(logs.filter(l=>l.startsWith('WebSocket heartbeat recovered')).length,replyAt===30?1:0)
      assert.equal(timeouts(),0)
      assert.equal(socket.readyState,WebSocket.OPEN)
      assert.equal(station.verified,true)
      assert.equal(station.read().status,'Unknown')
    }
    assert.equal(station.read().canStart,false)
    assert.equal(station.read().canStop,false)
    assert.equal(station.transaction,null)
    assert.ok(requests.every(kind=>['GetConfiguration','TriggerMessage'].includes(kind)))
  })
}

for(const silent of [true,false]){
  test(silent?'A verified but silent peer gets only one extra interval':
    'A malformed message closes the socket immediately during heartbeat recovery',{timeout:5000},async t=>{
    const epoch=Date.now()
    let seconds=0
    const wire=defaultIdWire(t,()=>epoch+seconds*1000)
    t.mock.timers.enable({apis:['setInterval']})
    const s=await wire.connect({autoPong:false})
    s.clock=()=>seconds*1000
    const {socket,call,logs,serial}=wire
    await call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',chargePointSerialNumber:serial})
    const advance=target=>{
      while(seconds<target){seconds++;t.mock.timers.tick(1000)}
    }
    advance(30)
    assert.equal(s.verified,true)
    assert.equal(s.transportUncertain,true)
    const closed=once(socket,'close')
    if(silent)advance(45)
    else socket.send('INVALID-JSON')
    await closed
    assert.equal(s.verified,false)
    assert.equal(logs.at(-1),'OCPP connection closed: '+(silent?'heartbeat timeout':'message processing failed')+'.')
    assert.ok(logs.every(l=>!l.includes('INVALID-JSON')))
  })
}

for(const first of ['write','message','tick']){
  test('A stalled timer cannot defer heartbeat suspension on a '+first,{timeout:5000},async t=>{
    const epoch=Date.now()
    let seconds=0
    const wire=defaultIdWire(t,()=>epoch+seconds*1000)
    t.mock.timers.enable({apis:['setInterval']})
    const s=await wire.connect({autoPong:false})
    s.clock=()=>seconds*1000
    const {socket,call,logs,ping,serial}=wire
    let count=0
    socket.on('ping',()=>count++)
    await call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',chargePointSerialNumber:serial})
    await call('StatusNotification',{connectorId:1,status:'Preparing',errorCode:'NoError'})
    while(seconds<15){
      seconds++
      t.mock.timers.tick(1000)
      await call('Heartbeat',{})
    }
    assert.equal(count,1)
    assert.equal(s.read().canStart,true)
    // The clock advances during a stalled event loop. Any of these paths
    // can run first when the loop resumes.
    seconds=31
    let write
    if(first==='write')write=s.write(true).then(()=>true,()=>false)
    if(first==='message')await call('Heartbeat',{})
    if(first==='tick')t.mock.timers.tick(1000)
    await ping()
    assert.equal(s.transportUncertain,true)
    assert.equal(s.read().canStart,false)
    if(write)assert.equal(await write,false)
    assert.equal(count,2)
    assert.equal(logs.filter(l=>l.startsWith('WebSocket heartbeat delayed')).length,1)
    seconds=45
    const closed=once(socket,'close')
    socket.pong()
    await closed
    assert.equal(s.verified,false)
    assert.equal(logs.at(-1),'OCPP connection closed: heartbeat timeout.')
    assert.ok(!logs.some(l=>l.startsWith('WebSocket heartbeat recovered')))
  })
}

for(const autoPong of [true,false]){
  test(autoPong?'A single refusal and silence never trigger a third identity request':
    'An unidentified socket gets no heartbeat grace despite an extended boot deadline',
  {timeout:12000},async t=>{
    const wire=defaultIdWire(t)
    t.mock.timers.enable({apis:['setInterval']})
    const s=await wire.connect({autoPong})
    const {socket,raw,send,ping,logs}=wire
    const cutoff=autoPong?60:30
    for(let i=1;i<cutoff;i++){
      t.mock.timers.tick(1000)
      if(i===3 || i===20){
        const [,id,action]=await raw()
        assert.equal(action,'TriggerMessage')
        if(i===3)send([3,id,{status:'Rejected'}])
      }
      if(i%5===0)await ping()
    }
    assert.equal(logs.filter(l=>l.includes('sent for BootNotification')).length,2)
    assert.equal(s.verified,false)
    const closed=once(socket,'close')
    t.mock.timers.tick(1000)
    await closed
    assert.ok(logs.every(l=>!l.startsWith('WebSocket heartbeat delayed')))
    assert.equal(logs.at(-1),'OCPP connection closed: '+(autoPong?'identity':'heartbeat')+' timeout.')
  })
}

for(const intent of ['start','resume','stop']){
  test('Heartbeat delay guards '+intent+' without replay or stale permission',{timeout:12000},async t=>{
    const epoch=Date.now()
    let seconds=0
    const wire=defaultIdWire(t,()=>epoch+seconds*1000)
    t.mock.timers.enable({apis:['setInterval']})
    const s=await wire.connect({autoPong:false,stoppedAt:intent==='resume'?epoch-1000:undefined})
    s.clock=()=>seconds*1000
    const {socket,call,serial,requests,logs,next,raw,send,ping}=wire
    const stamp=()=>new Date(epoch+seconds*1000).toISOString()
    const status=value=>call('StatusNotification',{connectorId:1,status:value,errorCode:'NoError',timestamp:stamp()})
    const start=idTag=>call('StartTransaction',{connectorId:1,idTag,meterStart:1,timestamp:stamp()})
    const tick=()=>{seconds++;t.mock.timers.tick(1000)}
    await call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',chargePointSerialNumber:serial})
    await status(intent==='resume'?'SuspendedEVSE':'Preparing')
    while(seconds<29){
      tick()
      await call('Heartbeat',{})
      if(intent==='resume'){
        if([5,15,25].includes(seconds))
          await call('MeterValues',{connectorId:1,transactionId:20488,meterValue:[{
            timestamp:stamp(),sampledValue:[
              {measurand:'Power.Active.Import',value:'0',unit:'W'},
              {measurand:'Energy.Active.Import.Register',value:'1',unit:'Wh'}
            ]}]})
        if(seconds===20)await status('SuspendedEVSE')
      }
      if(intent==='stop' && seconds===5){
        assert.equal((await start('LAB-DEFAULT')).idTagInfo.status,'Accepted')
        await status('Charging')
      }
    }
    if(intent==='resume')assert.equal(s.read().resume,'new')
    const stopping=intent==='stop'
    assert.equal(stopping?s.read().canStop:s.read().canStart,true)
    const write=s.write(!stopping).then(()=>true,()=>false)
    const [,id,action,data]=intent==='resume'?await raw():await next()
    assert.equal(action,({start:'RemoteStartTransaction',stop:'RemoteStopTransaction',resume:'GetConfiguration'})[intent])
    if(intent!=='resume')send([3,id,{status:'Accepted'}])
    await ping()
    tick()
    await ping()
    assert.equal(s.transportUncertain,true)
    assert.equal(s.read().canStop,false)
    assert.equal(s.read().canStart,false)
    if(stopping){
      // The one command sent before the delay can still complete by direct evidence.
      assert.equal(s.read().pending,'stop')
      await call('StopTransaction',{transactionId:data.transactionId,meterStop:1,timestamp:stamp()})
      await status('Finishing')
      assert.equal(await write,true)
    }else{
      assert.equal(await write,false)
      if(intent==='resume')send([3,id,{configurationKey:[{key:'PlugAndChargeNoAuth',readonly:false,value:'2'}]}])
      await call('Heartbeat',{})
      assert.equal(s.read().pending,null)
    }
    socket.pong()
    await ping()
    assert.equal(s.transportUncertain,false)
    if(intent==='start')assert.equal((await start(data.idTag)).idTagInfo.status,'Invalid')
    await call('Heartbeat',{})
    assert.equal(s.transaction,null)
    assert.equal(s.issued,null)
    assert.equal(requests.filter(a=>a.startsWith('Remote')).length,intent==='resume'?0:1)
    assert.ok(logs.every(l=>!l.includes('20488') && !l.includes(serial) && !l.includes(id)))
  })
}

for(const [metering,refused,name] of [
  [false,false,'An accepted second boot request needs no third probe and cannot grant control'],
  [false,true,'Two quiet explicit refusals get one final boot probe but never authorize a session'],
  [true,true,'Two refusals and a meter frame get one final boot probe but never authorize a session']
]){
  test(name,
  {timeout:12000},async t=>{
    let elapsed=0
    const epoch=Date.now()
    const {connect,raw,ping,send,call,next,logs,requests,serial}=defaultIdWire(t,()=>epoch+elapsed)
    t.mock.timers.enable({apis:['setInterval']})
    const station=await connect()
    station.clock=()=>elapsed
    function advance(seconds) {
      for(let i=0;i<seconds;i++){
        elapsed+=1000
        t.mock.timers.tick(1000)
      }
    }
    const probes=()=>logs.filter(line=>/^Identity probe \d+ sent for BootNotification/.test(line)).length
    async function bootProbe(){
      const frame=await raw()
      assert.equal(frame[0],2)
      assert.deepEqual(frame.slice(2),['TriggerMessage',{requestedMessage:'BootNotification'}])
      return frame[1]
    }
    async function noControl(){
      assert.equal(station.read().canStart,false)
      assert.equal(station.read().canStop,false)
      assert.equal(station.transaction,null)
      await assert.rejects(station.write(true),/unconfirmed/)
    }
    advance(3)
    const first=await bootProbe()
    advance(4)
    send([3,first,{status:'Rejected'}])
    await ping()
    if(metering){
      send([2,'pre-boot','MeterValues',{connectorId:1,transactionId:8345678,meterValue:[
        {timestamp:new Date(epoch+elapsed).toISOString(),sampledValue:[{value:'9012345'}]}]}])
      assert.deepEqual(await raw(),[4,'pre-boot','SecurityError','',{}])
    }
    advance(12)
    await ping()
    assert.equal(probes(),1)
    assert.equal(station.verified,false)
    await noControl()
    advance(1)
    assert.equal(probes(),2)
    const second=await bootProbe()
    assert.notEqual(second,first)
    let last=second
    if(refused){
      send([3,second,{status:'Rejected'}])
      await ping()
      for(const step of [11,10,5]){
        advance(step)
        await ping()
        await noControl()
        assert.equal(probes(),2)
      }
      advance(1)
      last=await bootProbe()
      assert.equal(new Set([first,second,last]).size,3)
      assert.ok(logs.every(l=>!l.includes('8345678')&&!l.includes('9012345')))
    }
    if(refused)advance(2)
    send([3,last,{status:'Accepted'}])
    await ping()
    // A final acceptance at 49 seconds can precede a much later boot.
    // Keep the authenticated connection through second 85, with no controls.
    for(const step of refused?[11,12,13]:[11]){
      advance(step)
      await ping()
      await noControl()
    }
    assert.equal(probes(),refused?3:2)
    assert.equal(station.verified,false)
    await noControl()

    const boot=await call('BootNotification',{chargePointVendor:'Teltonika',
      chargePointModel:'EVC121',chargePointSerialNumber:serial})
    assert.equal(boot.status,'Accepted')
    advance(1)
    await next('mode')
    await call('Heartbeat',{})
    assert.equal(station.verified,true)
    assert.equal(station.nativePlug,true)
    await noControl()
    await call('StatusNotification',{connectorId:1,status:'Preparing',errorCode:'NoError',
      timestamp:new Date(epoch+elapsed).toISOString()})
    assert.equal(station.read().canStart,true)
    assert.equal(station.read().canStop,false)
    assert.deepEqual(requests,['GetConfiguration'])
  })
}

for(const completes of [true,false]){
  test('An early Authorize burst gets a boot probe before refusal and never replays, boot='+completes,
    {timeout:12000},async t=>{
      const epoch=Date.now()
      let seconds=0
      const wire=defaultIdWire(t,()=>epoch+seconds*1000)
      const {connect,raw,send,ping,call,next,logs,requests,serial}=wire
      t.mock.timers.enable({apis:['setInterval']})
      const station=await connect()
      station.clock=()=>seconds*1000
      const request=id=>send([2,id,'Authorize',{idTag:completes?'PRIVATE-TAG':''}])
      const denied=async id=>assert.deepEqual(await raw(),[4,id,'SecurityError','',{}])
      request('PRIVATE-FIRST')
      const first=await raw()
      assert.equal(first[0],2)
      assert.deepEqual(first.slice(2),['TriggerMessage',{requestedMessage:'BootNotification'}])
      await denied('PRIVATE-FIRST')
      send([3,first[1],{status:completes?'Accepted':'Rejected'}])
      for(let n=1;n<=75;n++){
        const id=n%2?'PRIVATE-FIRST':'PRIVATE-'+n
        request(id)
        await denied(id)
      }
      assert.equal(station.verified,false)
      assert.equal(station.transaction,null)
      assert.equal(station.read().canStart,false)
      assert.equal(station.read().canStop,false)
      await assert.rejects(station.write(true),/unconfirmed/)
      assert.equal(logs.filter(line=>line.startsWith('Authorize before identification')).length,1)
      assert.equal(logs.filter(line=>line.startsWith('Authorization ')).length,0)
      const tick=()=>{seconds++;t.mock.timers.tick(1000)}
      if(completes){
        const boot=await call('BootNotification',{chargePointVendor:'Teltonika',
          chargePointModel:'EVC121',chargePointSerialNumber:serial})
        assert.equal(boot.status,'Accepted')
        tick()
        await next('mode')
        await call('Heartbeat',{})
        assert.equal(station.nativePlug,true)
        assert.equal(station.read().canStart,false)
        await call('StatusNotification',{connectorId:1,status:'Preparing',errorCode:'NoError',
          timestamp:new Date(epoch+1000).toISOString()})
        assert.equal(station.read().canStart,true)
        assert.deepEqual(requests,['GetConfiguration'])
      }else{
        while(seconds<59){
          tick()
          if(seconds===20 || seconds===47){
            const frame=await raw()
            assert.deepEqual(frame.slice(2),['TriggerMessage',{requestedMessage:'BootNotification'}])
            send([3,frame[1],{status:'Rejected'}])
          }
          if(seconds%10===0)await ping()
        }
        await ping()
        assert.equal(station.verified,false)
        const closed=once(wire.socket,'close')
        tick()
        await closed
        assert.ok(logs.includes('OCPP connection closed: identity timeout.'))
      }
      assert.equal(logs.filter(l=>l.includes('sent for BootNotification')).length,completes?1:3)
      assert.equal(logs.filter(l=>l==='Observed 76 Authorize calls before identification. 38 used cached call IDs.').length,1)
      assert.ok(logs.every(l=>!l.includes('PRIVATE') && !l.includes(serial) && !l.includes(first[1])))
      assert.equal(station.transaction,null)
      assert.equal(station.issued,null)
    })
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

test('Routine telemetry and repeated OCPP calls stay quiet without losing decisions or session results',
  {timeout:12000},async t=>{
    const wire=defaultIdWire(t)
    const s=await wire.launch()
    try {
      const {call,ordinary,logs,requests}=wire
      const status=name=>call('StatusNotification',{connectorId:1,status:name,errorCode:'NoError',timestamp:s.iso()})
      const idTag='PRIVATE-TAG'
      const data={idTag,connectorId:1,timestamp:s.iso(),meterStart:100}
      assert.equal((await call('Authorize',{idTag})).idTagInfo.status,'Accepted')
      const start=await call('StartTransaction',data)
      assert.equal(start.idTagInfo.status,'Accepted')
      await status('Charging')
      const first=ordinary.length
      for(let i=0;i<40;i++){
        await call('Heartbeat',{})
        await status('Charging')
        await call('MeterValues',{connectorId:1,transactionId:start.transactionId,
          meterValue:[{timestamp:s.iso(),sampledValue:[{measurand:'Power.Active.Import',value:'4100',unit:'W'}]}]})
        assert.deepEqual(await call('StartTransaction',data),start)
        assert.equal((await call('Authorize',{idTag})).idTagInfo.status,'Invalid')
      }
      assert.deepEqual(ordinary.slice(first),['Authorization declined.'])
      assert.equal(s.read().canStop,true)
      await call('StopTransaction',{transactionId:start.transactionId,timestamp:s.iso(),meterStop:101})
      await status('Finishing')
      assert.equal(ordinary.filter(line=>line==='Session start confirmed.').length,1)
      assert.equal(ordinary.filter(line=>line==='Session stop confirmed.').length,1)
      assert.equal(ordinary.some(line=>/Identity probe|verified value|receipt repeated|connector 1|Authorization granted/.test(line)),false)
      assert.ok(logs.some(line=>line.includes('Start receipt repeated')))
      assert.ok(logs.every(line=>!line.includes(idTag)&&!line.includes(wire.serial)))
      assert.ok(requests.every(action=>['GetConfiguration','TriggerMessage'].includes(action)))
    } finally {
      // Let both TLS close handlers clear their real connection timers
      // before another test replaces setInterval and clearInterval.
      await wire.disconnect()
    }
  })

test('A slow boot gets its own status window, one missing-status warning and a recovery notice',
  {timeout:12000},async t=>{
    const wire=defaultIdWire(t)
    t.mock.timers.enable({apis:['setInterval']})
    await wire.connect()
    const {call,ordinary,serial}=wire
    const count=pattern=>ordinary.filter(line=>line.includes(pattern)).length
    async function advance(n) {
      for(let i=0;i<n;i++){
        t.mock.timers.tick(1000)
        await call('Heartbeat',{})
      }
    }
    try {
      // OCPP Heartbeat is deliberately refused before identity. Advance only
      // the scheduler and flush pending TLS frames with a WebSocket ping.
      t.mock.timers.tick(12000)
      await wire.ping()
      await call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',chargePointSerialNumber:serial})
      await advance(10)
      assert.equal(count('Waiting for a fresh connector'),0)
      assert.equal(count('Identity probe'),0)
      await advance(15)
      assert.equal(count('Waiting for a fresh connector'),1)
      await call('StatusNotification',{connectorId:1,status:'Available',errorCode:'NoError'})
      await advance(3)
      assert.equal(count('Fresh connector status received'),1)
      assert.equal(count('connector 1'),0)
    } finally {
      if(wire.socket.readyState===WebSocket.OPEN)await wire.disconnect()
    }
  })

test('An idle Default ID read overlaps a connector poll without delaying a real TLS authorization',
  {timeout:10000},async t=>{
    let ms=0
    const epoch=Date.now()
    const wire=defaultIdWire(t,()=>epoch+ms)
    t.mock.timers.enable({apis:['setInterval']})
    const s=await wire.connect()
    s.clock=()=>ms
    const {call,raw,send,requests,serial}=wire
    await call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',
      chargePointSerialNumber:serial})
    const report=status=>call('StatusNotification',{connectorId:1,status,errorCode:'NoError',timestamp:s.iso()})
    const tick=()=>{ms+=1000;t.mock.timers.tick(1000)}
    await report('Available')
    // Complete the first read on the same clock tick. A Heartbeat
    // response alone can precede delivery of our configuration reply.
    tick()
    await wire.next('mode')
    await wire.ping()
    assert.equal(s.defaultIdCurrent(),true)
    while(ms<18000){
      tick()
      await call('Heartbeat',{})
      if(ms===10000)await report('Available')
    }
    const messages=wire.ordinary.length
    tick()
    const read=await raw()
    assert.deepEqual(read.slice(2),['GetConfiguration',{key:['PlugAndChargeNoAuth']}])
    tick()
    const poll=await raw()
    assert.deepEqual(poll.slice(2),['TriggerMessage',{requestedMessage:'StatusNotification',connectorId:1}])
    send([3,poll[1],{status:'Accepted'}])
    await report('Available')
    while(ms<30000){
      tick()
      if(ms===25000)send([3,read[1],{configurationKey:[{key:'PlugAndChargeNoAuth',value:'2',readonly:false}]}])
      await call('Heartbeat',{})
    }
    tick();ms+=510
    assert.equal(wire.ordinary.length,messages)
    const idTag='CAR'
    assert.equal((await call('Authorize',{idTag})).idTagInfo.status,'Accepted')
    assert.equal(s.transaction,null)
    assert.equal(s.read().canStart,false)
    await report('Preparing')
    const start=await call('StartTransaction',{connectorId:1,timestamp:s.iso(),idTag,meterStart:15})
    assert.equal(start.idTagInfo.status,'Accepted')
    await report('Charging')
    assert.equal(s.read().canStop,true)
    assert.ok(requests.every(name=>['GetConfiguration','TriggerMessage'].includes(name)))
    assert.equal(requests.filter(name=>name==='GetConfiguration').length,2)
  })
