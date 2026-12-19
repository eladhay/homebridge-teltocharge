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

test('Default ID after a TLS listener restart cannot reuse a refused Home Start tag',
  {timeout:25000},async t=>{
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
    const logs=[],record=line=>logs.push(line)
    const send=frame=>ws.send(JSON.stringify(frame))
    const modeKey='PlugAndChargeNoAuth'
    // Read-only polls may interleave with any request or reply on the wire.
    async function next(waitForMode=false) {
      for (;;) {
        const {value}=await inbox.next()
        const frame=JSON.parse(value[0].toString())
        const [type,id,action,payload]=frame
        if (type===2 && action==='GetConfiguration') {
          if (payload.key.includes(modeKey)) {
            assert.deepEqual(payload.key,[modeKey])
            send([3,id,{configurationKey:[{key:modeKey,readonly:false,value:'2'}]}])
            modeRead=true
            if (waitForMode) return
          } else send([3,id,{unknownKey:payload.key}])
        } else if (type===2 && action==='TriggerMessage') {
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
    async function launch() {
      modeRead=false
      server=openServer({...readBinding(storage,config),port:0},()=>{},
        {info:record,warn:record,error:record})
      const port=await server.ready
      ws=new WebSocket('wss://127.0.0.1:'+port+'/ocpp/'+identity,'ocpp1.6',
        {ca,auth:identity+':'+password,handshakeTimeout:3000})
      await once(ws,'open')
      inbox=on(ws,'message',{signal:AbortSignal.timeout(10000)})
      const boot=await call('BootNotification',{chargePointVendor:'Teltonika',
        chargePointModel:'EVC121',chargePointSerialNumber:serial})
      assert.equal(boot.status,'Accepted')
      await call('StatusNotification',{connectorId:1,status:'Preparing',errorCode:'NoError'})
      if (!modeRead) assert.equal(await next(true),undefined)
      await call('Heartbeat',{})
      assert.equal(server.station.nativePlug,true)
      assert.equal(server.station.read().canStart,true)
    }
    await launch()
    const pending=server.station.write(true)
    pending.catch(()=>{})
    const request=await next()
    assert.equal(request[0],2)
    assert.equal(request[2],'RemoteStartTransaction')
    assert.equal(request[3].connectorId,1)
    const refused=request[3].idTag
    assert.match(refused,/^[A-F0-9]{20}$/)
    send([3,request[1],{status:'Rejected'}])
    await assert.rejects(pending,/rejected/)
    await inbox.return()
    const closed=once(ws,'close')
    ws.close()
    await closed
    server.close()

    // Fresh binding, server, WebSocket, boot, message IDs and transaction timestamp.
    await launch()
    async function attempt(idTag) {
      const auth=await call('Authorize',{idTag})
      const start=await call('StartTransaction',{connectorId:1,idTag,meterStart:12,timestamp:new Date().toISOString()})
      return [auth.idTagInfo.status,start.idTagInfo.status]
    }
    assert.deepEqual(await attempt(refused),['Invalid','Invalid'])
    assert.equal(server.station.transaction,null)
    // A different station-originated 20-hex Default ID remains valid.
    const fresh=refused==='0123456789ABCDEF0123'?'FEDCBA9876543210FEDC':'0123456789ABCDEF0123'
    assert.deepEqual(await attempt(fresh),['Accepted','Accepted'])
    assert.equal(server.station.read().canStop,true)
    const records=fs.readdirSync(dir).filter(f=>f.endsWith('.json')).map(f=>fs.readFileSync(join(dir,f),'utf8'))
    for (const tag of [refused,fresh]) assert.equal([...logs,...records].join('\n').includes(tag),false)
  })
