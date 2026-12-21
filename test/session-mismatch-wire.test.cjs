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
const {openServer,readBinding}=require(join(source,'lib/server'))
const {issueCertificate}=require(join(source,'lib/certificates'))
const {readCommission}=require(join(source,'lib/commission'))
const {createSetup}=require(join(source,'lib/setup'))

test('Ended IDs and streams conflicting with a recorded refusal cannot restore control before a new plug-in',
  {timeout:20000},async t=>{
    const storage=fs.mkdtempSync(join(tmpdir(),'telto-mismatch-'))
    const dir=join(storage,'teltocharge')
    let server,ws,inbox,disconnected,sequence=0
    t.after(()=>{
      ws?.terminate()
      server?.close()
      fs.rmSync(storage,{recursive:true,force:true})
    })
    fs.mkdirSync(dir,{mode:0o700})
    const config={mode:'manual',bindAddress:'127.0.0.1',port:9443}
    const identity='TEST-STATION',serial='TEST-SERIAL',idTag='LAB-DEFAULT'
    const password=randomBytes(20).toString('hex')
    const passwordHash=createHash('sha256').update(password).digest('hex')
    const {key,cert,root:ca}=issueCertificate(config.bindAddress,storage)
    const save=(name,data)=>fs.writeFileSync(join(dir,name),data,{mode:0o600})
    save('key.pem',key);save('cert.pem',cert);save('root.pem',ca)
    save('connection.json',JSON.stringify({...config,setupVersion:1,identity,serial,passwordHash,
      nativeNoAuth:true,allowDefaultId:true,allowedTags:[]}))
    const setup=createSetup(storage,{networkInterfaces:()=>({})}).state()
    const live=()=>readCommission(storage,setup).live
    const logs=[],warnings=[],snapshots=[],requests=[]
    const record=line=>logs.push(line)
    const warn=line=>{record(line);warnings.push(line)}
    const count=()=>warnings.filter(line=>line.includes('Meter reference without a confirmed session')).length
    const binding=readBinding(storage,config)
    function publishStatus(status) {
      binding.publishStatus(status)
      if (status.listening) snapshots.push(fs.readFileSync(join(dir,'live.json'),'utf8'))
      if(status.error==='disconnected') disconnected?.()
    }
    // Keep TLS and OCPP real. Advance the listener ticks and both station
    // clocks together, with distinct IDs to detect leaks even for a denial.
    let elapsed=0,transaction=810000000
    const epoch=Date.now()
    t.mock.method(Date,'now',()=>epoch+elapsed)
    t.mock.timers.enable({apis:['setInterval']})
    function advance() {
      elapsed+=1000
      t.mock.timers.tick(1000)
    }
    server=openServer({...binding,port:0,clock:()=>elapsed,publishStatus},()=>{},
      {debug:record,info:record,warn,error:record})
    t.mock.method(server.station,'makeTransaction',()=>++transaction)
    const port=await server.ready
    const send=frame=>ws.send(JSON.stringify(frame))
    async function next(waitForMode=false) {
      for (;;) {
        const {value}=await inbox.next()
        const frame=JSON.parse(value[0].toString())
        if (frame[0]!==2) return frame
        // Permit read-only polling. Any control or configuration write fails.
        const [,request,kind,data]=frame
        requests.push(kind)
        if (kind==='TriggerMessage') send([3,request,{status:'NotImplemented'}])
        else {
          assert.equal(kind,'GetConfiguration')
          const key='PlugAndChargeNoAuth'
          if (data.key.includes(key)) {
            send([3,request,{configurationKey:[{key,value:'2',readonly:false}]}])
            if (waitForMode) return
          } else send([3,request,{unknownKey:data.key}])
        }
      }
    }
    async function call(action,payload={}) {
      const id='sim-'+(++sequence)
      send([2,id,action,payload])
      const reply=await next()
      assert.deepEqual(reply.slice(0,2),[3,id])
      return reply[2]
    }
    async function connect() {
      if (ws) {
        await call('Heartbeat')
        const down=new Promise(resolve=>{disconnected=resolve})
        const closed=once(ws,'close')
        ws.close()
        await Promise.all([closed,down])
        await inbox.return()
        assert.equal(live().canStop,false)
      }
      ws=new WebSocket('wss://127.0.0.1:'+port+'/ocpp/'+identity,'ocpp1.6',
        {ca,auth:identity+':'+password,handshakeTimeout:3000})
      await once(ws,'open')
      inbox=on(ws,'message',{signal:AbortSignal.timeout(10000)})
      const boot=await call('BootNotification',{chargePointVendor:'Teltonika Energy',
        chargePointModel:'EVC121',chargePointSerialNumber:serial})
      assert.equal(boot.status,'Accepted')
      advance()
      await next(true)
      await call('Heartbeat')
      assert.equal(live().nativeActive,true)
    }
    const stamp=()=>new Date(Date.now()).toISOString()
    const status=status=>call('StatusNotification',{connectorId:1,status,errorCode:'NoError',timestamp:stamp()})
    const start=()=>call('StartTransaction',{connectorId:1,idTag,meterStart:10,timestamp:stamp()})
    const meter=transactionId=>call('MeterValues',{connectorId:1,transactionId,meterValue:[{
      timestamp:stamp(),sampledValue:[{value:'0',measurand:'Power.Active.Import',unit:'W'}]}]})
    const clear=()=>assert.ok([false,undefined].includes(live().sessionMismatch))
    async function mismatch(reference) {
      advance()
      await meter(reference)
      const s=live()
      assert.ok(s.authenticated && s.identified)
      assert.equal(s.connector,'SuspendedEVSE')
      assert.equal(s.sessionMismatch,true)
      assert.equal(s.uncertain,true)
      assert.equal(s.session,false)
      assert.equal(s.recovered,false)
      assert.equal(s.canStart,false)
      assert.equal(s.canStop,false)
      assert.equal(binding.recovery.load().issued,null)
      for (const value of [true,false]) await assert.rejects(server.station.write(value),/unconfirmed/)
    }

    await connect()
    await status('Preparing')
    advance()
    const prior=await start()
    assert.equal(prior.idTagInfo.status,'Accepted')
    await status('SuspendedEV')
    assert.equal(live().canStop,true)
    await connect()
    await status('SuspendedEV')
    assert.equal(live().canStop,false)
    await meter(prior.transactionId)
    assert.equal(live().recovered,true)
    assert.equal(live().canStop,true)
    clear()

    // A new BootNotification can still match a Stop against the known ID.
    // There is no Available notification before the next native Start.
    await connect()
    await call('StopTransaction',{transactionId:prior.transactionId,meterStop:10,timestamp:stamp()})
    assert.equal(binding.recovery.load().issued,null)
    advance()
    await status('Preparing')
    advance()
    const declined=await start()
    assert.equal(declined.idTagInfo.status,'Invalid')
    await status('SuspendedEV')
    advance()
    await status('SuspendedEVSE')
    clear()
    assert.equal(count(),0)
    const unrelated=970000001
    for (const ref of [prior.transactionId,declined.transactionId,unrelated,unrelated]) {
      await mismatch(ref)
      assert.equal(count(),1)
    }
    await connect()
    await status('SuspendedEVSE')
    await mismatch(unrelated)
    await mismatch(unrelated)
    assert.ok(count()<=2)
    assert.equal(live().displayStopped,false)
    advance()
    await status('SuspendedEVSE')
    await mismatch(unrelated)
    assert.equal(live().displayStopped,true)
    assert.equal(live().meter,null)
    assert.ok(logs.includes('Post-stop display check: confirmed pause.'))
    assert.equal(logs.filter(l=>l==='Post-stop display check: confirmed pause.').length,1)

    // A changed stream requires its own pause. Power remains zero with
    // simultaneous non-zero measured current and flat cumulative energy.
    const flat=async(wh='12345')=>{
      // Let real socket ping/pong and polling replies run while the
      // synthetic clock crosses the 15-second keepalive interval.
      for(let i=0;i<16;i++){
        advance()
        if(i%5===4)await call('Heartbeat')
      }
      await call('MeterValues',{connectorId:1,transactionId:prior.transactionId,meterValue:[{
        timestamp:stamp(),sampledValue:[
          {measurand:'Current.Import',phase:'L1',unit:'A',value:'0.12'},
          {measurand:'Power.Active.Import',unit:'W',value:'0'},
          {measurand:'Energy.Active.Import.Register',unit:'Wh',value:wh}
        ]}]})
      const s=live()
      assert.equal(s.sessionMismatch,true)
      assert.equal(s.meter,null)
      assert.equal(binding.recovery.load().issued,null)
      for(const value of [true,false])await assert.rejects(server.station.write(value),/unconfirmed/)
      return s.displayStopped
    }
    assert.equal(await flat(),false)
    assert.equal(await flat(),false)
    advance()
    await status('SuspendedEVSE')
    assert.equal(await flat(),true)
    assert.equal(await flat(),true)
    assert.ok(logs.includes('Post-stop display check: confirmed pause with flat register.'))
    assert.equal(await flat('12346'),false)

    advance()
    await status('Available')
    clear()
    assert.equal(live().displayStopped,false)
    assert.equal(live().uncertain,false)
    assert.equal(server.station.read().on,false)
    advance()
    await status('Preparing')
    advance()
    const fresh=await start()
    assert.equal(fresh.idTagInfo.status,'Accepted')
    await status('SuspendedEV')
    assert.equal(live().canStop,true)
    assert.equal(live().recovered,false)
    clear()
    await call('Heartbeat')
    await inbox.return()
    assert.ok(requests.every(action=>['GetConfiguration','TriggerMessage'].includes(action)))
    const output=[...logs,...snapshots].join('\n')
    assert.doesNotMatch(output,/transactionId|idTag|sampledValue|sim-/)
    for (const hidden of [identity,serial,idTag,password,passwordHash,prior.transactionId,
      declined.transactionId,unrelated,fresh.transactionId]) assert.equal(output.includes(String(hidden)),false)
  })
