'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {tmpdir}=require('node:os')
const fs=require('node:fs')
const {on,once}=require('node:events')
const {randomBytes,createHash}=require('node:crypto')
const WebSocket=require('ws')

const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {issueCertificate}=require(join(root,'lib','certificates.js'))
const {readBinding,openServer}=require(join(root,'lib','server.js'))
const {createSetup}=require(join(root,'lib','setup.js'))
const {readCommission,commission}=require(join(root,'lib','commission.js'))

test('Synthetic WSS station requires owner consent, a confirmed reboot and a fresh read before rollback',
  {timeout:40000},async t=>{
    const storage=fs.mkdtempSync(join(tmpdir(),'telto-native-wire-'))
    const dir=join(storage,'teltocharge')
    fs.mkdirSync(dir,{mode:0o700})
    const messages=[],requests=[]
    const record=m=>messages.push(m)
    let server,ws,inbox,sequence=0
    t.after(()=>{
      ws?.terminate()
      server?.close()
      fs.rmSync(storage,{recursive:true,force:true})
    })
    const bindAddress='127.0.0.1'
    const {key,cert,root:ca}=issueCertificate(bindAddress,storage)
    const save=(file,bytes)=>fs.writeFileSync(join(dir,file),bytes,{mode:0o600})
    save('key.pem',key);save('cert.pem',cert);save('root.pem',ca)
    const identity='WIRE-TEST',serial='WIRE-SAMPLE'
    const password=randomBytes(20).toString('hex')
    const passwordHash=createHash('sha256').update(password).digest('hex')
    const config={mode:'manual',bindAddress,port:9443}
    save('connection.json',JSON.stringify({...config,setupVersion:1,setupRevision:'test',
      identity,serial,passwordHash,nativeNoAuth:true,allowDefaultId:true,allowedTags:[]}))
    const setup=createSetup(storage,{networkInterfaces:()=>({})})
    const snapshot=()=>readCommission(storage,setup.state())
    const live=()=>snapshot().live
    function stage(operation,fields) {
      const state=setup.state()
      commission(storage,state,operation,{confirm:true,revision:state.revision,...fields})
    }
    const request=(from,to)=>stage('request',{from,to,allowCableAccess:true})
    async function connect() {
      // Keep the authenticated private binding. Only the kernel-selected
      // port changes, so concurrent test runners cannot fight over 9443.
      server=openServer({...readBinding(storage,config),port:0},()=>{},
        {info:record,warn:record,error:record})
      const port=await server.ready
      ws=new WebSocket('wss://'+bindAddress+':'+port+'/ocpp/'+identity,'ocpp1.6',
        {ca,auth:identity+':'+password,handshakeTimeout:3000})
      await once(ws,'open')
      inbox=on(ws,'message',{signal:AbortSignal.timeout(25000)})
    }
    const send=frame=>ws.send(JSON.stringify(frame))
    async function next() {
      const {value}=await inbox.next()
      const frame=JSON.parse(value[0].toString())
      if(frame[0]===2) requests.push(frame[2])
      return frame
    }
    async function call(action,payload={}) {
      const id='test-'+(++sequence)
      send([2,id,action,payload])
      const reply=await next()
      assert.deepEqual(reply.slice(0,2),[3,id])
      return reply[2]
    }
    const status=name=>call('StatusNotification',{connectorId:1,status:name,errorCode:'NoError',timestamp:new Date().toISOString()})
    const boot=async()=>assert.equal((await call('BootNotification',{chargePointSerialNumber:serial,
      chargePointVendor:'Teltonika',chargePointModel:'EVC121'})).status,'Accepted')
    const modeKey='PlugAndChargeNoAuth'
    async function read(value) {
      const frame=await next()
      assert.deepEqual(frame.slice(2),['GetConfiguration',{key:[modeKey]}])
      send([3,frame[1],{configurationKey:[{key:modeKey,readonly:false,value}]}])
    }
    async function write(value,result) {
      const frame=await next()
      assert.deepEqual(frame.slice(2),['ChangeConfiguration',{key:modeKey,value}])
      assert.equal(live().native.state,'writing')
      assert.equal(live().native.writeAttempted,true)
      assert.equal(live().nativeActive,false)
      assert.equal(snapshot().queued,null)
      assert.equal(snapshot().guard.to,value)
      send([3,frame[1],{status:result}])
      await read(value)
      await call('Heartbeat')
    }

    await connect()
    await boot()
    await status('Available')
    await read('0')
    await call('Heartbeat')
    assert.equal(live().identified,true)
    assert.equal(live().connector,'Available')
    assert.deepEqual(live().native,{state:'verified',value:'0',readOnly:false,verified:true,
      rebootRequired:false,writeAttempted:false})
    assert.deepEqual(requests,['GetConfiguration'])
    // A backup can contain a still-fresh request that the owner subsequently
    // cancelled. Restore it alongside the same binding on a new listener.
    request('0','1')
    const pending=fs.readFileSync(join(dir,'native-request.json'))
    stage('cancel',{attempt:snapshot().queued.attempt})
    assert.equal(snapshot().queued,null)
    await inbox.return()
    const disconnected=once(ws,'close')
    ws.close()
    await disconnected
    server.close()
    requests.length=0
    save('native-request.json',pending)
    await connect()
    await boot()
    await status('Available')
    await read('0')
    // Wait through the normal command tick until the read-only diagnostic.
    const first=await next()
    assert.equal(first[2],'GetConfiguration','Restoring an old request must never write to the wallbox')
    assert.ok(first[3].key.includes('LocalAuthorizeOffline'))
    send([3,first[1],{unknownKey:first[3].key}])
    await call('Heartbeat')
    assert.equal(snapshot().queued.expired,true)
    assert.equal(snapshot().original,null)
    assert.equal(snapshot().guard,null)
    stage('cancel',{attempt:snapshot().queued.attempt})
    assert.deepEqual(requests,['GetConfiguration','GetConfiguration'])
    request('0','1')
    await write('1','RebootRequired')
    assert.equal(snapshot().original,'0')
    assert.equal(live().nativeActive,false)
    assert.deepEqual(live().native,{state:'rebootRequired',value:'1',readOnly:false,verified:false,
      rebootRequired:true,writeAttempted:true})
    assert.throws(()=>request('1','0'))

    // Replace all protocol and storage objects to model a process restart.
    await inbox.return()
    const closed=once(ws,'close')
    ws.close()
    await closed
    server.close()
    await connect()
    await boot()
    await status('Available')
    await read('1')
    await call('Heartbeat')
    assert.equal(live().nativeActive,false)
    assert.equal(live().native.rebootRequired,true)
    assert.equal(live().native.verified,false)
    const attempt=snapshot().guard.attempt
    assert.throws(()=>stage('ack',{actual:'0',rebootConfirmed:true,attempt}))
    stage('ack',{actual:'1',rebootConfirmed:true,attempt})
    await call('Heartbeat')
    assert.equal(snapshot().guard.acknowledged,true)
    assert.equal(live().nativeActive,false)

    await boot()
    await status('Preparing')
    send([2,'early','Authorize',{idTag:'TEST-TAG'}])
    await read('1')
    assert.deepEqual(await next(),[3,'early',{idTagInfo:{status:'Accepted'}}])
    await status('Available')
    assert.equal(live().nativeActive,true)
    assert.equal(live().native.verified,true)
    assert.equal(snapshot().guard,null)
    request('1','0')
    await write('0','Accepted')
    assert.deepEqual(live().native,{state:'verified',value:'0',readOnly:false,verified:true,
      rebootRequired:false,writeAttempted:true})
    assert.equal(live().nativeActive,false)
    assert.equal(snapshot().guard,null)
    assert.equal(snapshot().original,'0')
    assert.throws(()=>request('0','1'))
    assert.deepEqual(requests,['GetConfiguration','GetConfiguration','ChangeConfiguration','GetConfiguration',
      'GetConfiguration','GetConfiguration','ChangeConfiguration','GetConfiguration'])
    const observed=live().connectorAt
    assert.ok(Number.isSafeInteger(observed) && observed<=live().at)
    const diagnostic=await next()
    const keys=['LocalAuthorizeOffline','AllowOfflineTxForUnknownId','AuthorizationCacheEnabled',
      'LocalAuthListEnabled','LocalPreAuthorize']
    assert.deepEqual(diagnostic.slice(2),['GetConfiguration',{key:keys}])
    const data={configurationKey:[
      {key:keys[0],readonly:false,value:'true'},{key:keys[1],readonly:false,value:'0'},
      {key:keys[2],readonly:false,value:'false'},{key:keys[2],readonly:true,value:'true'},
      {key:'AuthorizationKey',readonly:false,value:'PRIVATE-SETTING'}
    ],unknownKey:[keys[4]]}
    send([3,'unrelated',data])
    await call('Heartbeat')
    assert.ok(Object.values(live().offlineSettings).every(v=>v===null))
    send([3,diagnostic[1],data])
    await call('Heartbeat')
    assert.deepEqual(Object.values(live().offlineSettings),[true,false,null,null,null])
    assert.equal(live().connectorAt,observed)
    assert.equal(live().nativeActive,false)
    assert.doesNotMatch(JSON.stringify([messages,snapshot()]),/PRIVATE-SETTING|AuthorizationKey/)
    await boot()
    assert.equal(live().connectorAt,null)
    assert.ok(Object.values(live().offlineSettings).every(v=>v===null))
    const exposed=JSON.stringify([messages,snapshot()])
    for(const secret of [identity,serial,password,passwordHash,'TEST-TAG'])
      assert.equal(exposed.includes(secret),false)
    await inbox.return()
  })
