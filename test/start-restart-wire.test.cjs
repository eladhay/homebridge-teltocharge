'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {tmpdir}=require('node:os')
const {join}=require('node:path')
const {once,on}=require('node:events')
const {setTimeout:waitForIO}=require('node:timers/promises')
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
        assert.notEqual(payload.requestedMessage,'BootNotification','registration must remain station-initiated')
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
  async function connect({autoPong=true,stoppedAt,issued}={}) {
    modeRead=false
    const binding=readBinding(storage,config)
    if(issued)binding.recovery.save({issued,stoppedAt:null,hold:false})
    if(stoppedAt)binding.recovery.save({issued:null,stoppedAt,hold:false})
    server=openServer({...binding,port:0,now},()=>{},
      {info:record,warn:record,error:record,debug:line=>logs.push(line)})
    const port=await server.ready
    connect.peer=(secret=password)=>new WebSocket('wss://127.0.0.1:'+port+'/ocpp/'+identity,'ocpp1.6',
      {ca,auth:identity+':'+secret,handshakeTimeout:3000,autoPong})
    ws=connect.peer()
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
    // TLS shutdown runs on real time even when a test controls the read deadline.
    for(let i=0;i<100 && server.station.verified;i++)await waitForIO(5)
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
      assert.equal(live.link.counts.pongDelayed,1)
      assert.equal(live.link.counts.pongRecovered,replyAt===30?1:undefined)
      assert.equal(station.read().uncertain,false,'A heartbeat delay cannot alter the session evidence')
      assert.equal(station.verified,true)
    }
    if(replyAt===null){
      await assert.rejects(station.write(true),/unconfirmed/)
      // Neither a mismatched pong nor a connector report clears the lock.
      const before=requests.length
      socket.pong('UNRELATED')
      await call('StatusNotification',{connectorId:1,status:'Available',errorCode:'NoError'})
      await until(43)
      await call('StatusNotification',{connectorId:1,status:'Preparing',errorCode:'NoError'})
      await until(44)
      assert.equal(station.read().canStart,false)
      assert.equal(station.verified,true)
      assert.equal(requests.length,before,'No optional polls during heartbeat suspension')
      assert.equal(timeouts(),0)
      const closed=once(socket,'close')
      tick()
      await closed
      assert.deepEqual(pings,[15,23,30])
      assert.equal(timeouts(),1)
      const {counts}=JSON.parse(fs.readFileSync(join(wire.dir,'live.json'),'utf8')).link
      assert.equal(counts.timeout,1)
      assert.equal(counts.timeoutTraffic,1,'OCPP messages arrived without a qualifying pong')
      assert.equal(counts.timeoutQuiet,undefined)
      assert.equal(counts.timeoutTimerLag,undefined)
      assert.equal(counts.timeoutLatePong,undefined)
      assert.ok(logs.includes('WebSocket heartbeat expired (ping 30s+, previous pong none, status reply none, inbound <15s).'))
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
    const {counts}=JSON.parse(fs.readFileSync(join(wire.dir,'live.json'),'utf8')).link
    assert.equal(counts.timeoutQuiet,silent?1:undefined)
    assert.equal(counts.timeoutTraffic,undefined)
    assert.equal(counts.timeoutTimerLag,undefined)
    assert.equal(counts.timeoutLatePong,undefined)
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
    const {counts}=JSON.parse(fs.readFileSync(join(wire.dir,'live.json'),'utf8')).link
    assert.equal(counts.timeoutTraffic,1)
    assert.equal(counts.timeoutTimerLag,1)
    assert.equal(counts.timeoutLatePong,1)
    assert.equal(counts.pongRecovered,undefined)
  })
}

for(const autoPong of [true,false]){
  test(autoPong?'A responsive unidentified TLS peer stays connected without any registration request':
    'An unidentified socket with missing pongs closes for heartbeat loss despite OCPP traffic',
  {timeout:12000},async t=>{
    const epoch=Date.now()
    let seconds=0
    const wire=defaultIdWire(t,()=>epoch+seconds*1000)
    t.mock.timers.enable({apis:['setInterval']})
    const s=await wire.connect({autoPong})
    s.clock=()=>seconds*1000
    const {socket,raw,send,logs}=wire
    const pings=[]
    socket.on('ping',()=>pings.push(seconds))
    const warnings=()=>logs.filter(l=>l.startsWith('Waiting for the charger to register.'))
    const until=autoPong?180:29
    for(seconds=1;seconds<=until;seconds++){
      t.mock.timers.tick(1000)
      // A real OCPP reply flushes previous frames. Every one of these calls
      // must be refused directly, without a CSMS-initiated registration read.
      const id='heartbeat-'+seconds
      send([2,id,'Heartbeat',{}])
      assert.deepEqual(await raw(),[4,id,'SecurityError','',{}])
      assert.equal(warnings().length,seconds<20?0:1)
    }
    assert.equal(s.verified,false)
    assert.equal(s.read().canStart,false)
    assert.equal(s.read().canStop,false)
    assert.equal(socket.readyState,WebSocket.OPEN)
    assert.match(warnings()[0],/Plugin Config/)
    assert.ok(logs.every(l=>!/identity timeout|Identity probe|heartbeat delayed/i.test(l)))
    if(autoPong){
      assert.deepEqual(pings,Array.from({length:12},(_,i)=>(i+1)*15))
      await wire.disconnect()
    }else{
      assert.deepEqual(pings,[15,23])
      const closed=once(socket,'close')
      t.mock.timers.tick(1000)
      await closed
      assert.equal(logs.at(-1),'OCPP connection closed: heartbeat timeout.')
    }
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

for(const waiting of ['quiet','metering','status','revoked registration evidence']){
  test('A late unsolicited Boot after 185 seconds unlocks normal verification · '+waiting,
    {timeout:12000},async t=>{
      let elapsed=0
      const epoch=Date.now()
      const wire=defaultIdWire(t,()=>epoch+elapsed)
      const {connect,raw,ping,send,call,next,logs,requests,serial}=wire
      t.mock.timers.enable({apis:['setInterval']})
      if(waiting==='revoked registration evidence'){
        // A previous Boot was accepted. Revocation of this listener's local
        // proof cannot justify requesting another one (1.6 errata §3.40).
        const first=await connect()
        const boot=await call('BootNotification',{chargePointVendor:'Teltonika',
          chargePointModel:'EVC121',chargePointSerialNumber:serial})
        assert.equal(boot.status,'Accepted')
        await wire.disconnect()
        assert.equal(first.recovery.recognition.matches(epoch),true)
        first.recovery.recognition.forget()
        assert.equal(first.recovery.recognition.matches(epoch),false)
        elapsed+=5000
      }
      const station=await connect()
      station.clock=()=>elapsed
      const stamp=()=>new Date(epoch+elapsed).toISOString()
      async function noControl(){
        assert.equal(station.read().canStart,false)
        assert.equal(station.read().canStop,false)
        assert.equal(station.transaction,null)
        await assert.rejects(station.write(true),/unconfirmed/)
      }
      // Keep websocket ping/pong flowing well beyond all former identity
      // deadlines. Neither connector traffic nor a stray reply confers trust.
      for(let second=1;second<=185;second++){
        elapsed+=1000
        t.mock.timers.tick(1000)
        if(second%5)continue
        await ping()
        if(waiting!=='quiet'){
          const id='PRIVATE-'+second
          send([3,'PRIVATE-REPLY',{status:'Accepted'}])
          if(waiting==='metering')send([2,id,'MeterValues',{connectorId:1,transactionId:8345678,meterValue:[
            {timestamp:stamp(),sampledValue:[{value:'9012345'}]}]}])
          else send([2,id,'StatusNotification',{connectorId:1,status:'Preparing',errorCode:'NoError',timestamp:stamp()}])
          assert.deepEqual(await raw(),[4,id,'SecurityError','',{}])
        }
        assert.equal(station.verified,false)
        assert.equal(station.read().status,'Unknown')
        await noControl()
      }
      assert.equal(wire.socket.readyState,WebSocket.OPEN)
      assert.equal(logs.filter(l=>l.startsWith('Waiting for the charger to register.')).length,1)
      assert.ok(logs.every(l=>!/identity timeout|Identity probe|8345678|9012345|PRIVATE/i.test(l)))
      if(waiting==='metering')assert.equal(logs.filter(l=>l.startsWith('MeterValues before identification')).length,1)
      // Read the raw reply so no unexpected frame can hide in the fixture's
      // normal read-only request handler, even in the completely quiet case.
      send([2,'late-boot','BootNotification',{chargePointVendor:'Teltonika',
        chargePointModel:'EVC121',chargePointSerialNumber:serial}])
      const boot=await raw()
      assert.deepEqual(boot.slice(0,2),[3,'late-boot'])
      assert.equal(boot[2].status,'Accepted')
      await noControl()
      elapsed+=1000
      t.mock.timers.tick(1000)
      await next('mode')
      await call('Heartbeat',{})
      assert.equal(station.verified,true)
      assert.equal(station.nativePlug,true)
      await noControl()
      await call('StatusNotification',{connectorId:1,status:'Preparing',errorCode:'NoError',timestamp:stamp()})
      assert.equal(station.read().canStart,true)
      assert.equal(station.read().canStop,false)
      assert.deepEqual(requests,['GetConfiguration'])
    })
}

for(const completes of [true,false]){
  test('An early Authorize burst is refused without probing or replay, boot='+completes,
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
      await denied('PRIVATE-FIRST')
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
        while(seconds<120){
          tick()
          if(seconds%5===0)await ping()
        }
        assert.equal(station.verified,false)
        assert.equal(wire.socket.readyState,WebSocket.OPEN)
        send([2,'last','Heartbeat',{}])
        await denied('last')
        const closed=once(wire.socket,'close')
        wire.socket.close()
        await closed
        // The client close event can precede server-side teardown and
        // its diagnostic summary. Wait for both ends to retire this socket.
        for(let n=0;n<100 && station.send;n++)await new Promise(resolve=>setTimeout(resolve,5))
        assert.equal(station.send,null)
      }
      assert.ok(logs.every(l=>!/identity timeout|Identity probe/i.test(l)))
      assert.equal(logs.filter(l=>l==='Observed 76 Authorize calls before identification. 38 used cached call IDs.').length,1)
      assert.ok(logs.every(l=>!l.includes('PRIVATE') && !l.includes(serial)))
      assert.equal(station.transaction,null)
      assert.equal(station.issued,null)
    })
}

test('A transaction before identification is refused directly and a later Boot never promotes its retry', {timeout:12000},async t=>{
  const {connect,raw,send,call,next,logs,requests,serial}=defaultIdWire(t)
  const station=await connect()
  const tx={connectorId:1,idTag:'LAB-UNVERIFIED',meterStart:0,timestamp:new Date().toISOString()}
  const start=[2,'early','StartTransaction',tx]
  send(start)
  const denial=[4,'early','SecurityError','',{}]
  assert.deepEqual(await raw(),denial)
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

test('A queued Stop is refused directly until a real Boot and a verified repeat settles after Preparing over TLS',
  {timeout:12000},async t=>{
    let elapsed=0
    const epoch=Date.now()
    const wire=defaultIdWire(t,()=>epoch+elapsed)
    const {connect,raw,ping,send,call,next,logs,requests,serial}=wire
    t.mock.timers.enable({apis:['setInterval']})
    const issued={id:910237482,t:epoch-80000,unsupportedStop:false}
    const s=await connect({issued})
    s.clock=()=>elapsed
    const stamp=()=>new Date(epoch+elapsed).toISOString()
    async function advance(seconds){
      for(let i=0;i<seconds;i++){
        elapsed+=1000
        t.mock.timers.tick(1000)
        if(elapsed%5000===0)await ping()
      }
    }
    const end={transactionId:issued.id,timestamp:new Date(epoch-25000).toISOString(),meterStop:63142,reason:'Remote'}
    send([2,'early','StopTransaction',end])
    assert.deepEqual(await raw(),[4,'early','SecurityError','',{}])
    await advance(120)
    send([2,'still-early','StopTransaction',end])
    assert.deepEqual(await raw(),[4,'still-early','SecurityError','',{}])
    assert.equal(logs.filter(l=>l.includes('Reference matches the saved session.')).length,1)
    assert.equal(s.verified,false)
    assert.equal(s.issued.id,issued.id)
    assert.equal(s.read().canStart,false)
    assert.equal(s.read().canStop,false)
    assert.equal((await call('BootNotification',{chargePointVendor:'Teltonika',
      chargePointModel:'EVC121',chargePointSerialNumber:serial})).status,'Accepted')
    await advance(1)
    await next('mode')
    await call('Heartbeat',{})
    assert.equal(s.nativePlug,true)
    const row={connectorId:1,status:'Preparing',errorCode:'NoError',timestamp:stamp()}
    await call('StatusNotification',row)
    assert.equal(s.read().canStop,false)
    assert.equal(s.read().canStart,false)
    assert.equal(s.hold,true)
    assert.deepEqual(await call('StopTransaction',end),{})
    assert.equal(s.hold,false)
    assert.equal(s.read().canStart,false)
    assert.equal(s.read().canStop,false)
    assert.deepEqual(s.recovery.readHistory().ended,[issued.id])
    await advance(1)
    await call('StatusNotification',{...row,timestamp:stamp()})
    assert.equal(s.read().canStart,true)
    assert.equal(s.read().canStop,false)
    assert.ok(logs.some(l=>l.includes('Reference matches the saved session.')))
    assert.ok(logs.some(l=>l.includes('Queued session end matched')))
    assert.ok(logs.every(l=>!l.includes(String(issued.id)) && !l.includes(serial) && !l.includes('63142')))
    assert.ok(requests.every(a=>a==='GetConfiguration'||a==='TriggerMessage'))
  })

for(const outcome of ['reply','error','unanswered Stop','revoked','cancelled','disconnected','cable changed','expired']){
  test('Home during an optional OCPP read · '+outcome,{timeout:5000},async t=>{
    let ms=0
    const epoch=Date.now(),wire=defaultIdWire(t,()=>epoch+ms)
    // Keep the optional read's 500 ms timeout on the same clock as the
    // station. A slow TLS round trip must not advance only the timeout.
    t.mock.timers.enable({apis:['setInterval','setTimeout']})
    const s=await wire.connect()
    s.clock=()=>ms
    const {call,send,raw,serial}=wire
    const tick=(elapsed=1000)=>{ms+=elapsed;t.mock.timers.tick(elapsed)}
    const report=status=>call('StatusNotification',{connectorId:1,status,errorCode:'NoError',timestamp:s.iso()})
    await call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',chargePointSerialNumber:serial})
    await report('Preparing')
    tick()
    await wire.next('mode')
    await wire.ping()
    const stop=outcome==='unanswered Stop'
    let tx
    if(stop){
      const tag='CAR'
      assert.equal((await call('Authorize',{idTag:tag})).idTagInfo.status,'Accepted')
      const start=await call('StartTransaction',{connectorId:1,idTag:tag,meterStart:15,timestamp:s.iso()})
      assert.equal(start.idTagInfo.status,'Accepted')
      tx=start.transactionId
      await report('Charging')
    }
    while(ms<4000)tick()
    const read=await raw()
    assert.equal(read[2],'GetConfiguration')
    assert.ok(!read[3].key.includes('PlugAndChargeNoAuth'))
    const deadline=ms+6500
    let allowed=true
    const tap=s.write(!stop,()=>allowed).then(()=>'ok',e=>e.message)
    send([4,'unrelated','NotSupported','',{}])
    // Neither this peer CALL nor an unrelated error frees our outgoing slot.
    await call('Heartbeat',{})
    assert.ok(!s.pending)
    tick(100)
    if(outcome==='revoked')allowed=false
    if(outcome==='cancelled')await assert.rejects(s.write(false),/unconfirmed/)
    if(outcome==='cable changed')await report('Available')
    if(outcome==='expired')ms=deadline
    if(outcome==='disconnected')await wire.disconnect()
    else if(outcome==='error')send([4,read[1],'NotSupported','',{}])
    else if(!stop)send([3,read[1],{unknownKey:read[3].key}])
    if(stop){
      tick(399)
      await wire.ping()
      assert.ok(!s.pending)
      tick(1)
    }
    if(stop || ['reply','error'].includes(outcome)){
      const command=await raw()
      assert.equal(command[2],stop?'RemoteStopTransaction':'RemoteStartTransaction')
      if(stop)assert.deepEqual(command[3],{transactionId:tx})
      assert.equal(s.pending.deadline,deadline)
      send([3,command[1],{status:'Rejected'}])
      assert.equal(await tap,'rejected')
      if(stop)send([3,read[1],{unknownKey:read[3].key}])
    }else assert.equal(await tap,'unconfirmed')
    if(outcome!=='disconnected')await call('Heartbeat',{})
    assert.ok(!s.pending)
  })
}

// The server pings at t=15. Keep the data path silent across the original
// t=45 deadline, without mocking the TLS socket, the station or its journal.
for(const scenario of ['late pong','data then pong','no pong','data only','busy link','late timer',
    'registration lost during wait','binding lost during wait','timer stalled during wait',
    'new connection','upgrade before timer','bad credentials','revoked registration','new ping']){
  test('One quiet interval for a verified session · '+scenario,{timeout:7000},async t=>{
    let ms=0
    const epoch=Date.now(),wire=defaultIdWire(t,()=>epoch+ms)
    t.mock.timers.enable({apis:['setInterval']})
    const s=await wire.connect({autoPong:false})
    s.clock=()=>ms
    const {socket,call,serial,ping,dir}=wire
    const counts=()=>JSON.parse(fs.readFileSync(join(dir,'live.json'),'utf8')).link.counts
    const pings=[],commands=[],reads=[]
    socket.on('ping',()=>pings.push(ms))
    socket.on('message',data=>{
      const [type,,action]=JSON.parse(data.toString())
      if(type===2)(['TriggerMessage','ExtendedTriggerMessage','GetConfiguration'].includes(action)?reads:commands).push(ms)
    })
    const advance=target=>{
      while(ms+1000<=target){ms+=1000;t.mock.timers.tick(1000)}
    }
    await call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',chargePointSerialNumber:serial})
    const status=state=>call('StatusNotification',{connectorId:1,status:state,errorCode:'NoError',timestamp:s.iso()})
    await status('Preparing')
    advance(1000)
    await wire.next('mode')
    const idTag='QUIET'
    assert.equal((await call('Authorize',{idTag})).idTagInfo.status,'Accepted')
    const tx=(await call('StartTransaction',{connectorId:1,idTag,meterStart:15,timestamp:s.iso()})).transactionId
    await status('SuspendedEV')
    assert.equal(s.read().canStop,true)
    advance(14000)
    await call('Heartbeat',{})
    // next() answered the optional reads while waiting for the Heartbeat.
    // Flush those replies before starting the deliberately silent interval.
    await ping()
    for(const target of [15000,23000,30000]){
      advance(target)
      await ping()
    }
    assert.equal(s.transportUncertain,true)
    assert.equal(s.read().canStop,false)
    assert.deepEqual(pings,[15000,23000,30000])
    const before=reads.length
    if(scenario==='busy link')await call('Heartbeat',{})
    if(scenario==='revoked registration')s.enrolled=()=>false
    const closed=once(socket,'close')
    if(scenario==='late timer'){
      ms=45000
      socket.pong()
    }else if(scenario==='upgrade before timer'){
      advance(44000)
      ms=45000
    }else advance(45000)
    if(['busy link','late timer','revoked registration'].includes(scenario)){
      await closed
      assert.equal(counts().timeout,1)
      assert.equal(counts().quietWait,undefined)
      assert.deepEqual(commands,[])
      return
    }
    assert.equal(s.verified,true)
    assert.equal(s.transportUncertain,true)
    assert.equal(s.transaction.id,tx)
    assert.equal(s.read().canStop,false)
    if(scenario!=='upgrade before timer')await assert.rejects(s.write(false),/unconfirmed/)
    if(scenario.endsWith('during wait')){
      if(scenario==='registration lost during wait')s.enrolled=()=>false
      else if(scenario==='binding lost during wait')s.bindingCurrent=()=>false
      else ms=50000
      socket.pong()
      await closed
      assert.equal(s.verified,false)
      assert.equal(s.read().canStop,false)
      assert.equal(counts().quietReturn,undefined)
      assert.equal(counts().pongRecovered,undefined)
      if(scenario==='timer stalled during wait')assert.equal(counts().timeoutTimerLag,1)
      else assert.equal(counts().closed,1)
      assert.deepEqual(commands,[])
      return
    }
    if(scenario==='new connection' || scenario==='upgrade before timer'){
      const peer=wire.connect.peer()
      t.after(()=>peer.terminate())
      await once(peer,'open')
      await closed
      assert.equal(counts().accepted,2)
      assert.equal(counts().replaced,1)
      for(const counter of ['timeout','timeoutQuiet','timeoutTraffic','closed','quietReturn'])
        assert.equal(counts()[counter],undefined,counter)
      assert.ok(!s.read().canStop)
      assert.deepEqual(commands,[])
      return
    }
    if(scenario==='bad credentials'){
      const peer=wire.connect.peer('not-the-test-password')
      t.after(()=>peer.terminate())
      const [error]=await once(peer,'error')
      assert.match(error.message,/403/)
      assert.equal(socket.readyState,WebSocket.OPEN)
    }
    advance(50000)
    socket.pong('wrong')
    if(scenario.startsWith('data'))await call('Heartbeat',{})
    await ping()
    assert.equal(s.read().canStop,false)
    advance(59000)
    await ping()
    assert.equal(s.transportUncertain,true)
    assert.equal(counts().quietWait,1)
    assert.equal(reads.length,before)
    assert.deepEqual(commands,[])
    assert.deepEqual(pings,[15000,23000,30000])
    if(scenario==='no pong' || scenario==='data only'){
      advance(60000)
      await closed
      assert.equal(counts().timeout,1)
      assert.equal(counts().quietReturn,undefined)
      assert.equal(counts()[scenario==='no pong'?'timeoutQuiet':'timeoutTraffic'],1)
      assert.equal(s.read().canStop,false)
      return
    }
    ms=59999
    socket.pong()
    await ping()
    assert.equal(s.transportUncertain,false)
    assert.equal(s.transaction.id,tx)
    assert.equal(s.read().canStop,true)
    assert.equal(counts().quietReturn,1)
    assert.equal(counts().timeout,undefined)
    assert.deepEqual(commands,[])
    if(scenario==='new ping'){
      // A new interval must not inherit any extra time from its predecessor.
      ms=60000
      t.mock.timers.tick(1000)
      await ping()
      assert.equal(pings.at(-1),60000)
      await call('Heartbeat',{})
      await ping()
      advance(90000)
      assert.equal(s.verified,false)
      await closed
      assert.equal(counts().timeoutTraffic,1)
      assert.equal(counts().quietWait,1)
    }
  })
}

for(const scenario of ['no settings reply','one read reply','repeated reply','unrelated reply','heartbeat',
    'registration lost','storage changed','no receipt','no pong','new connection','timer lag']){
  test('Registered return with a delayed first pong · '+scenario,{timeout:7000},async t=>{
    let ms=0
    const epoch=Date.now(),wire=defaultIdWire(t,()=>epoch+ms)
    t.mock.timers.enable({apis:['setInterval']})
    const {call,connect,serial,dir,send,ping}=wire
    await connect()
    await call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',chargePointSerialNumber:serial})
    await wire.disconnect()
    const issued={id:175,t:epoch-80000,unsupportedStop:false}
    if(scenario!=='no receipt')issued.receipt='1'.repeat(64)
    const s=await connect({autoPong:false,issued})
    s.clock=()=>ms
    const {socket}=wire
    const pings=[],queries=[]
    socket.on('ping',()=>pings.push(ms))
    socket.on('message',data=>{
      const frame=JSON.parse(data.toString())
      if(frame[0]===2)queries.push(frame)
    })
    const advance=to=>{
      while(ms+1000<=to){ms+=1000;t.mock.timers.tick(1000)}
    }
    const counts=()=>JSON.parse(fs.readFileSync(join(dir,'live.json'),'utf8')).link.counts
    await call('Heartbeat',{})
    assert.ok(s.resumed && s.needsRecovery)
    advance(15000)
    await ping()
    const read=queries.find(f=>f[3].requestedMessage==='StatusNotification')
    assert.ok(read)
    assert.ok(queries.some(f=>f[2]==='GetConfiguration'))
    advance(18000)
    const reply=[3,read[1],{status:'Accepted'}]
    if(scenario==='one read reply' || scenario==='repeated reply')send(reply)
    if(scenario==='repeated reply')send(reply)
    if(scenario==='unrelated reply')send([3,'unrelated',{status:'Accepted'}])
    if(scenario==='heartbeat'){
      send([2,'incoming','Heartbeat',{}])
    }
    await ping()
    advance(23000)
    await ping()
    advance(30000)
    await ping()
    assert.equal(s.transportUncertain,true)
    assert.equal(s.read().canStop,false)
    await assert.rejects(s.write(true),/unconfirmed/)
    assert.deepEqual(pings,scenario==='no receipt'?[15000,23000,30000]:[15000,30000])
    assert.ok(queries.every(f=>['GetConfiguration','TriggerMessage','ExtendedTriggerMessage'].includes(f[2])))
    const before=queries.length
    const closed=once(socket,'close')
    if(scenario==='registration lost')s.recovery.recognition.forget()
    advance(45000)
    if(['registration lost','repeated reply','unrelated reply','heartbeat','no receipt'].includes(scenario)){
      await closed
      assert.equal(counts().timeout,1)
      assert.equal(counts().quietWait,undefined)
      return
    }
    if(scenario==='new connection'){
      const peer=connect.peer()
      t.after(()=>peer.terminate())
      await once(peer,'open')
      await closed
      assert.equal(counts().accepted,2)
      assert.equal(counts().replaced,1)
      for(const counter of ['timeout','timeoutQuiet','timeoutTraffic','closed'])
        assert.equal(counts()[counter],undefined,counter)
      assert.equal(s.read().canStop,false)
      return
    }
    advance(scenario==='timer lag'?60000:74000)
    await ping()
    assert.equal(s.transportUncertain,true)
    assert.equal(counts().quietWait,1)
    assert.equal(s.read().on,null)
    assert.equal(queries.length,before)
    assert.deepEqual(pings,[15000,30000])
    if(scenario==='no pong' || scenario==='timer lag'){
      if(scenario==='timer lag'){
        // Simulate a five-second stall before a late socket callback.
        ms+=5000
        socket.pong()
      }else advance(75000)
      await closed
      assert.equal(counts().timeout,1)
      assert.equal(counts().quietReturn,undefined)
      if(scenario==='timer lag')assert.equal(counts().timeoutTimerLag,1)
      return
    }
    if(scenario==='storage changed'){
      s.recovery.save({issued:null,stoppedAt:null,hold:false})
      socket.pong()
      await closed
      assert.equal(counts().quietReturn,undefined)
      assert.equal(s.read().canStop,false)
      return
    }
    ms=74999
    socket.pong()
    await ping()
    assert.equal(counts().quietReturn,1)
    assert.equal(s.transportUncertain,false)
    assert.equal(s.read().on,null)
    assert.equal(s.read().canStart,false)
    assert.equal(s.read().canStop,false)
    assert.equal(s.issued.receipt,issued.receipt)
    assert.equal(s.transaction,null)
    advance(88000)
    await ping()
    assert.deepEqual(pings,[15000,30000])
    assert.ok(queries.every(f=>['GetConfiguration','TriggerMessage','ExtendedTriggerMessage'].includes(f[2])))
  })
}

test('Interleaved controls do not hide fragmented text or postpone a probe beyond one tick',
  {timeout:12000},async t=>{
    const epoch=Date.now()
    let seconds=0
    const wire=defaultIdWire(t,()=>epoch+seconds*1000)
    t.mock.timers.enable({apis:['setInterval']})
    const station=await wire.connect({autoPong:false})
    station.clock=()=>seconds*1000
    const {socket,ping,call,serial,next}=wire
    const pings=[]
    socket.on('ping',()=>pings.push(seconds))
    const boot=await call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',
      chargePointSerialNumber:serial})
    assert.equal(boot.status,'Accepted')
    await call('StatusNotification',{connectorId:1,status:'Preparing',errorCode:'NoError',
      timestamp:new Date(epoch).toISOString()})
    async function until(target) {
      while(seconds<target){seconds++;t.mock.timers.tick(1000)}
      await ping()
    }
    await until(14)
    await call('Heartbeat',{})
    // A valid control frame between fragments can consume the latest
    // bytesRead hint. The receiver is still waiting for a continuation.
    const text=JSON.stringify([2,'split','Heartbeat',{}])
    socket.send(text.slice(0,11),{fin:false})
    await ping()
    await until(15)
    assert.deepEqual(pings,[])
    await until(16)
    assert.deepEqual(pings,[16])
    await until(31)
    assert.deepEqual(pings,[16],'No extra probe into an unfinished message')
    assert.equal(station.transportUncertain,true)
    socket.send(text.slice(11),{fin:true})
    assert.deepEqual((await next()).slice(0,2),[3,'split'])
    assert.equal(station.transportUncertain,true,'An OCPP reply cannot satisfy a WebSocket ping')
    socket.pong()
    await ping()
    assert.equal(station.transportUncertain,false)
  })

// A returning Default ID session is identified by fresh data on this socket.
// The client's ping is a TLS barrier. Only a pong answers the server's ping.
async function recoveredWire(t) {
  let ms=0
  const epoch=Date.now(),wire=defaultIdWire(t,()=>epoch+ms)
  t.mock.timers.enable({apis:['setInterval']})
  await wire.connect()
  await wire.call('BootNotification',{chargePointVendor:'Teltonika',
    chargePointModel:'EVC121',chargePointSerialNumber:wire.serial})
  await wire.disconnect()
  const issued={id:175,t:epoch-80000,unsupportedStop:false,receipt:'3'.repeat(64)}
  const station=await wire.connect({autoPong:false,issued})
  station.clock=()=>ms
  const advance=target=>{
    const ticks=Math.floor(target/1000)-Math.floor(ms/1000)
    for(let n=0;n<ticks;n++){
      ms=(Math.floor(ms/1000)+1)*1000
      t.mock.timers.tick(1000)
    }
    ms=target
  }
  const commands=[],socket=wire.socket
  socket.on('message',data=>{
    const [type,,action]=JSON.parse(data.toString())
    if(type===2 && !['GetConfiguration','TriggerMessage','ExtendedTriggerMessage'].includes(action))commands.push(action)
  })
  const counts=()=>JSON.parse(fs.readFileSync(join(wire.dir,'live.json'),'utf8')).link.counts
  const status=()=>wire.call('StatusNotification',{connectorId:1,status:'SuspendedEV',
    errorCode:'NoError',timestamp:station.iso()})
  const meter=()=>wire.call('MeterValues',{connectorId:1,transactionId:issued.id,meterValue:[
    {timestamp:station.iso(),sampledValue:[{value:'120',measurand:'Energy.Active.Import.Register',unit:'Wh'},
      {value:'0',measurand:'Power.Active.Import',unit:'W'}]}]})
  await wire.call('Heartbeat',{})
  advance(2000)
  await wire.next('mode')
  await wire.ping()
  advance(4000)
  await status()
  advance(6000)
  await meter()
  advance(14000)
  await wire.call('Heartbeat',{})
  await wire.ping()
  assert.ok(station.transaction?.recovered && station.read().canStop)
  const ping=once(socket,'ping')
  advance(15000)
  await ping
  return {wire,socket,station,counts,advance,commands,issued,status,meter}
}

for(const message of ['heartbeat','meter','status'])for(const offset of [-1,1]){
  test('Recovered session with '+message+' at the pong deadline '+offset+' ms',{timeout:8000},async t=>{
    const {wire,socket,station,advance,commands,counts,issued,status,meter}=await recoveredWire(t)
    advance(45000+offset)
    if(message==='heartbeat')assert.ok((await wire.call('Heartbeat',{})).currentTime)
    else if(message==='meter')await meter()
    else await status()
    assert.equal(station.read().canStop,false)
    advance(47000)
    assert.equal(station.verified,true)
    assert.equal(counts().quietWait,1)
    assert.equal(station.read().canStop,false)
    socket.pong()
    await wire.ping()
    assert.equal(counts().pongRecovered,1)
    assert.equal(station.transaction.id,issued.id)
    assert.equal(station.read().canStop,true)
    assert.deepEqual(commands,[])
  })
}

test('A responsive application without a pong cannot move the absolute timeout',{timeout:8000},async t=>{
  const {wire,socket,station,advance,commands,counts}=await recoveredWire(t)
  const closed=once(socket,'close')
  for(const at of [23000,40000,50000,65000,74999]){
    advance(at)
    assert.ok(station.verified)
    await wire.call('Heartbeat',{})
    if(at>=30000)assert.equal(station.read().canStop,false)
  }
  advance(75000)
  await closed
  assert.equal(counts().timeoutTraffic,1)
  assert.equal(counts().timeout,1)
  assert.equal(station.read().canStop,false)
  assert.deepEqual(commands,[])
})

test('Only a valid upgrade can supersede a silent, suspended and recovered session early',{timeout:8000},async t=>{
  const {wire,socket,station,advance,counts,commands}=await recoveredWire(t)
  const refused=async(secret,reason)=>{
    const offer=wire.connect.peer(secret)
    t.after(()=>offer.terminate())
    await assert.rejects(once(offer,'open'),reason)
    assert.equal(socket.readyState,WebSocket.OPEN)
  }
  advance(29999)
  await refused(undefined,/409/)
  const retry=once(socket,'ping')
  advance(30000)
  await retry
  assert.ok(station.transportUncertain)
  await refused('unrelated',/403/)
  const closed=once(socket,'close')
  const next=wire.connect.peer()
  t.after(()=>next.terminate())
  await once(next,'open')
  await closed
  assert.equal(counts().replaced,1)
  assert.equal(counts().accepted,2)
  assert.equal(counts().timeout,undefined)
  assert.equal(station.read().canStop,false)
  assert.equal(station.transaction,null)
  assert.deepEqual(commands,[])
})

for(const signal of ['An application message','A peer ping']){
  test(signal+' on a suspended session prevents early takeover',{timeout:8000},async t=>{
    const {wire,station,advance,socket,commands}=await recoveredWire(t)
    advance(31000)
    if(signal==='A peer ping')await wire.ping()
    else await wire.call('Heartbeat',{})
    const next=wire.connect.peer()
    t.after(()=>next.terminate())
    await assert.rejects(once(next,'open'),/409/)
    assert.equal(socket.readyState,WebSocket.OPEN)
    assert.equal(station.read().canStop,false)
    socket.pong()
    await wire.ping()
    assert.equal(station.read().canStop,true)
    assert.deepEqual(commands,[])
  })
}

test('A missed late refresh recovers the same paused session over TLS without replaying a command',{timeout:10000},async t=>{
  const {wire,socket,station,advance,commands,counts,issued,status}=await recoveredWire(t)
  const requests=[]
  let at=15000
  socket.on('message',data=>{
    const [kind,,action,p]=JSON.parse(data.toString())
    if(kind===2 && action==='TriggerMessage' && p.requestedMessage==='StatusNotification'){
      assert.equal(p.connectorId,1)
      requests.push(at)
    }
  })
  // Use ordinary responses until the ping that overlaps the last spaced
  // refresh opportunity. A delayed pong cannot refresh the connector.
  const answer=async()=>{socket.pong();await wire.ping()}
  await answer()
  for(at=16000;at<=182000;at+=1000){
    advance(at)
    if(at===55000)await status()
    if(at>=150000)await wire.ping()
    if((at<150000 && at%15000===0) || at===168000)await answer()
    if(at===166000)assert.equal(station.read().canStop,false)
    if(at===171000)assert.equal(station.read().canStop,true)
    if(at===175000)assert.equal(station.read().canStop,false)
  }
  await wire.ping()
  assert.deepEqual(requests.filter(v=>v>=150000),[170000,182000])
  assert.equal(counts().deferredStatus,1)
  assert.equal(station.read().canStop,false)
  await status()
  assert.equal(station.read().canStop,true)
  assert.equal(station.transaction.id,issued.id)
  assert.deepEqual(commands,[])
})
