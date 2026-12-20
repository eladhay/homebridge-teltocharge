'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {join}=require('node:path')
const {tmpdir}=require('node:os')
const {on,once}=require('node:events')
const {randomBytes,createHash}=require('node:crypto')
const WebSocket=require('ws')
const source=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {issueCertificate}=require(join(source,'lib/certificates'))
const {readBinding,openServer}=require(join(source,'lib/server'))
const {createSetup}=require(join(source,'lib/setup'))
const {readCommission}=require(join(source,'lib/commission'))

const cases={
  ordinary:'One Home On closes the exact declined transaction, then starts a fresh controllable session',
  restart:'After a listener restart, the remembered declined ID still needs fresh pause evidence for Home On',
  paused:'A later dated charger-side pause can confirm closure before the Home Start',
  wrong:'A StopTransaction for another ID cannot advance Home On',
  mismatch:'Meter samples for a different ID do not qualify against a recorded declined Start',
  missing:'An accepted Stop without StopTransaction cannot advance Home On',
  noStatus:'A matching Stop without a later dated status cannot advance Home On',
  sameTime:'A status dated at the same time as the Stop cannot advance Home On',
  noStart:'A fresh RemoteStart acknowledgement alone cannot complete Home On',
  otherTag:'A StartTransaction using a different tag cannot complete Home On',
  late:'A correct tag after the original Home deadline cannot start a new session',
  load:'Power arriving before the Home tap disqualifies the pause',
  legacy:'A Home tap with legacy history can request a fresh Start but never target the unknown ID',
  rejected:'Rejection of a direct Home Start never falls back to closing an unknown transaction',
  terminal:'A delayed terminal meter sample cannot resurrect a stopped session'
}
for(const [scenario,name] of Object.entries(cases)){
  test(name,{timeout:20000},async t=>{
    const legacy=['legacy','rejected'].includes(scenario)
    const storage=fs.mkdtempSync(join(tmpdir(),'telto-paused-'))
    const dir=join(storage,'teltocharge'),configPath=join(storage,'config.json')
    let server,ws,inbox
    t.after(async()=>{
      await inbox?.return()
      ws?.terminate()
      server?.close()
      fs.rmSync(storage,{recursive:true,force:true})
    })
    fs.mkdirSync(dir,{mode:0o700})
    const config={mode:'manual',bindAddress:'127.0.0.1',port:9443}
    const child={platform:'TeltoCharge',...config,_bridge:{username:'C2:00:00:00:00:03',matter:true},
      matterOutlet:true}
    fs.writeFileSync(configPath,JSON.stringify({platforms:[{platform:'config',auth:'form'},child]}),{mode:0o600})
    const identity='LAB-PAUSED',serial='LAB-EVC121',defaultTag='SYNTHETIC-DEFAULT'
    const password=randomBytes(20).toString('hex')
    const passwordHash=createHash('sha256').update(password).digest('hex')
    const {key,cert,root:ca}=issueCertificate(config.bindAddress,storage)
    const save=(name,data)=>fs.writeFileSync(join(dir,name),data,{mode:0o600})
    save('key.pem',key);save('cert.pem',cert);save('root.pem',ca)
    save('connection.json',JSON.stringify({...config,setupVersion:legacy?undefined:1,identity,serial,passwordHash,
      nativeNoAuth:true,allowDefaultId:true,allowedTags:[]}))
    const setup=createSetup(storage,{networkInterfaces:()=>({})})
    const initial=setup.state()
    const live=()=>readCommission(storage,initial).live
    let binding,disconnected
    const logs=[],commands=[],requests=[]
    const record=line=>logs.push(line)
    let elapsed=0,seq=0,tx=840000000,current,reportDue=false,manualStatus=false
    const epoch=Date.now()
    t.mock.method(Date,'now',()=>epoch+elapsed)
    t.mock.timers.enable({apis:['setInterval']})
    const stamp=()=>new Date(Date.now()).toISOString()
    const send=frame=>ws.send(JSON.stringify(frame))
    const settings=legacy?{PlugAndChargeNoAuth:'2'}:{StopTransactionOnInvalidId:'0',PlugAndChargeNoAuth:'2'}
    async function call(action,payload={}){
      const id='fixture-'+(++seq)
      send([2,id,action,payload])
      for(;;){
        const {value}=await inbox.next()
        const [type,ref,kind,data]=JSON.parse(value[0].toString())
        if(type!==2){
          assert.deepEqual([type,ref],[3,id])
          return kind
        }
        if(kind==='GetConfiguration'){
          requests.push(data.key)
          const keys=data.key,known=keys.filter(key=>Object.hasOwn(settings,key))
          send([3,ref,{configurationKey:known.map(key=>({key,value:settings[key],readonly:false})),
            unknownKey:keys.filter(key=>!known.includes(key))}])
        }else if(kind==='TriggerMessage'){
          const status=data.requestedMessage==='StatusNotification'
          if(status && !manualStatus)reportDue=true
          send([3,ref,{status:status?'Accepted':'NotImplemented'}])
        }else{
          assert.ok(['RemoteStartTransaction','RemoteStopTransaction'].includes(kind),kind)
          commands.push({kind,data})
          send([3,ref,{status:scenario==='rejected'?'Rejected':'Accepted'}])
        }
      }
    }
    async function status(value){
      current=value
      await call('StatusNotification',{connectorId:1,errorCode:'NoError',status:value,timestamp:stamp()})
    }
    // Advance both station clocks. A real TLS round trip per tick lets pongs
    // and read-only replies arrive before their simulated deadlines.
    async function advance(seconds=1){
      for(let i=0;i<seconds;i++){
        elapsed+=1000
        t.mock.timers.tick(1000)
        if(reportDue && !manualStatus){
          reportDue=false
          await status(current)
        }
        await call('Heartbeat')
      }
    }
    const start=idTag=>call('StartTransaction',{connectorId:1,idTag,meterStart:12345,timestamp:stamp()})
    const stop=transactionId=>call('StopTransaction',{transactionId,meterStop:12345,timestamp:stamp(),reason:'Remote'})
    async function connect(){
      if(ws){
        const down=new Promise(resolve=>{disconnected=resolve})
        const closed=once(ws,'close')
        ws.close()
        await Promise.all([closed,down])
        await inbox.return()
        server.close()
        reportDue=false
        elapsed+=1000
      }
      binding=readBinding(storage,config)
      function publishStatus(status){
        binding.publishStatus(status)
        if(status.error==='disconnected')disconnected?.()
      }
      server=openServer({...binding,port:0,clock:()=>elapsed,publishStatus},()=>{},
        {info:record,warn:record,error:record})
      t.mock.method(server.station,'makeTransaction',()=>++tx)
      const port=await server.ready
      ws=new WebSocket('wss://127.0.0.1:'+port+'/ocpp/'+identity,'ocpp1.6',
        {ca,auth:identity+':'+password,handshakeTimeout:3000})
      await once(ws,'open')
      inbox=on(ws,'message',{signal:AbortSignal.timeout(12000)})
      const boot=await call('BootNotification',{chargePointVendor:'Teltonika Energy',
        chargePointModel:'EVC121',chargePointSerialNumber:serial,firmwareVersion:'1.16.6'})
      assert.equal(boot.status,'Accepted')
      await advance(2)
      assert.equal(live().nativeActive,true)
    }
    // Recreate an old v1 session with a recorded Stop but no decline history.
    // No listener on this path has seen the new reference before these reports.
    const history=join(dir,'history.json')
    if(legacy){
      readBinding(storage,config).recovery.save({issued:null,stoppedAt:epoch-2000,hold:false})
      assert.equal(fs.existsSync(history),false)
    }
    await connect()
    let firstId,reference,stopped
    if(legacy){
      await connect()
      assert.equal(fs.existsSync(history),false)
      assert.equal(binding.recovery.load().stoppedAt,epoch-2000)
      reference=840010000
    }else{
      await status('Preparing')
      await advance()
      const first=await start(defaultTag)
      assert.equal(first.idTagInfo.status,'Accepted')
      firstId=first.transactionId
      await status('SuspendedEV')
      await advance()
      stopped=stamp()
      await stop(firstId)
      assert.equal(binding.recovery.load().issued,null)
      await advance()
      if(scenario==='terminal'){
        await status('Finishing')
        reference=firstId
      }else{
        await status('Preparing')
        await advance()
        const refused=await start(defaultTag)
        assert.equal(refused.idTagInfo.status,'Invalid')
        assert.notEqual(firstId,refused.transactionId)
        reference=refused.transactionId
        await status('SuspendedEV')
        if(scenario==='mismatch')reference+=1000
        if(scenario==='restart'){
          assert.ok(fs.existsSync(history))
          const saved=binding.recovery.load()
          await connect()
          assert.deepEqual(binding.recovery.load(),saved)
          assert.equal(live().displayStopped,false)
          assert.equal(live().canStart,false)
        }
      }
    }
    const sample=(power='0',timestamp=stamp(),context='Sample.Periodic')=>call('MeterValues',
      {connectorId:1,transactionId:reference,meterValue:[{timestamp,sampledValue:[
        {context,measurand:'Power.Active.Import',unit:'W',value:power},
        {context,measurand:'Current.Import',phase:'L1',unit:'A',value:'0.12'},
        {context,measurand:'Energy.Active.Import.Register',unit:'Wh',value:'12345'}]}]})
    if(scenario==='terminal'){
      await advance(5)
      await sample('0',stopped,'Transaction.End')
      await advance(2)
      assert.equal(live().session,false)
      assert.equal(live().recovered,false)
      assert.equal(live().canStop,false)
      assert.ok(!live().resume)
      assert.equal(binding.recovery.load().issued,null)
      assert.deepEqual(commands,[])
      return
    }

    // Three real periodic readings at zero W with a flat register are needed
    // because the station reports a small current. Bracket a fresh pause.
    await advance()
    await status('SuspendedEVSE')
    await advance()
    await sample()
    await advance(16)
    await sample()
    assert.equal(live().canStart,false)
    await advance(8)
    await status('SuspendedEVSE')
    await advance(8)
    await sample()
    await advance(3)
    assert.equal(live().canStop,false)
    assert.equal(live().session,false)
    assert.equal(binding.recovery.load().issued,null)
    assert.deepEqual(commands,[])
    if(scenario!=='mismatch'){
      assert.equal(live().displayStopped,true)
      assert.equal(live().resume,legacy?'new':'matched')
      assert.equal(live().canStart,true)
      assert.equal(requests.some(keys=>keys.includes('StopTransactionOnInvalidId')),!legacy)
    }
    if(scenario==='load')await sample('200')
    if(scenario==='load' || scenario==='mismatch'){
      assert.equal(live().canStart,false)
      await assert.rejects(server.station.write(true))
      await advance(8)
      assert.deepEqual(commands,[])
      return
    }

    // Reply to status triggers, but deliver notifications manually so an
    // Accepted response alone can never advance the write.
    manualStatus=true
    requests.length=0
    const tapped=elapsed
    const home=server.station.write(true).then(()=>({ok:true}),e=>({ok:false,error:e.message}))
    // Each Heartbeat also drains any earlier frames over the TLS connection.
    async function drain(){
      await call('Heartbeat')
      await call('Heartbeat')
    }
    async function failed(expected){
      await advance(8)
      assert.equal((await home).ok,false)
      assert.equal(commands.length,expected)
      assert.equal(binding.recovery.load().issued,null)
      assert.equal(live().session,false)
      assert.equal(live().canStop,false)
    }
    await drain()
    assert.deepEqual(requests[0],['PlugAndChargeNoAuth'])
    if(!legacy){
      assert.deepEqual(commands,[{kind:'RemoteStopTransaction',data:{transactionId:reference}}])
      if(scenario==='missing'){
        await advance()
        await status('Finishing')
        return failed(1)
      }
      await advance()
      await stop(scenario==='wrong'?firstId:reference)
      await drain()
      assert.equal(commands.length,1)
      if(scenario==='noStatus')return failed(1)
      if(scenario==='sameTime'){
        await status('Finishing')
        return failed(1)
      }
      await advance()
      await status(scenario==='paused'?'SuspendedEVSE':scenario==='restart'?'Preparing':'Finishing')
      await drain()
      if(scenario==='wrong')return failed(1)
    }
    const count=legacy?1:2
    assert.equal(commands.length,count)
    const {kind,data}=commands.at(-1)
    assert.equal(kind,'RemoteStartTransaction')
    assert.equal(data.connectorId,1)
    assert.ok(data.idTag && data.idTag!==defaultTag)
    if(scenario==='rejected' || scenario==='noStart'){
      await failed(count)
      const refusals=logs.filter(x=>x.includes('Station rejected remote'))
      assert.deepEqual(refusals,scenario==='rejected'?['Station rejected remote Start. No automatic retry.']:[])
      assert.ok(!logs.join('\n').includes(data.idTag))
      return
    }
    const grant=await call('Authorize',{idTag:data.idTag})
    assert.equal(grant.idTagInfo.status,'Accepted')
    if(scenario==='otherTag' || scenario==='late'){
      // Five seconds after RemoteStart is seven seconds from the original
      // tap. The matching Stop must not grant another full write deadline.
      await advance(scenario==='late'?5:1)
      const invalid=await start(scenario==='late'?data.idTag:defaultTag)
      assert.equal(invalid.idTagInfo.status,'Invalid')
      return failed(count)
    }
    await advance()
    const fresh=await start(data.idTag)
    assert.equal(fresh.idTagInfo.status,'Accepted')
    assert.ok(![firstId,reference].includes(fresh.transactionId))
    await status('Charging')
    assert.deepEqual(await home,{ok:true})
    assert.ok(elapsed-tapped<6500)
    assert.equal(live().canStop,true)
    assert.equal(binding.recovery.load().issued.id,fresh.transactionId)
    await Promise.all([server.station.write(false),(async()=>{
      await drain()
      assert.deepEqual(commands[count],{kind:'RemoteStopTransaction',data:{transactionId:fresh.transactionId}})
      await advance()
      await stop(fresh.transactionId)
      await status('Finishing')
    })()])
    await advance(3)
    assert.equal(commands.length,count+1)
    assert.equal(live().session,false)
    assert.equal(binding.recovery.load().issued,null)
    const output=logs.join('\n')+JSON.stringify(live())
    for(const hidden of [identity,serial,password,passwordHash,defaultTag,data.idTag,
      firstId,reference,fresh.transactionId].filter(Boolean))assert.equal(output.includes(String(hidden)),false)
  })
}
