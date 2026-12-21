'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {join}=require('node:path')
const {tmpdir}=require('node:os')
const {once,on}=require('node:events')
const {randomBytes,createHash}=require('node:crypto')
const WebSocket=require('ws')
const source=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {issueCertificate}=require(join(source,'lib/certificates'))
const {readBinding,openServer}=require(join(source,'lib/server'))
const {homeValue}=require(join(source,'lib/station'))

const cases={
  accepted:'After a 0.2.1 Stop with no refusal receipt, Home can start and stop a new metered session without unplugging',
  full:'A full car can confirm a fresh session at 0 W and Home can stop that session without unplugging',
  rejected:'A rejected post-charge Home Start never closes the unknown ID or retries across restart',
  preparing:'After rejection and a new socket, repeated Preparing permits only a fresh Home request',
  delayed:'An authorized recovery Start at seven seconds restores control after Home times out',
  drift:'If the paused ID appears in ended history during Home verification, no command leaves the listener'
}
for(const [scenario,name] of Object.entries(cases)){
  test(name,{timeout:20000},async t=>{
    const delayed=scenario==='delayed'
    const preparing=scenario==='preparing'||delayed
    const storage=fs.mkdtempSync(join(tmpdir(),'telto-post-charge-'))
    const dir=join(storage,'teltocharge')
    let server,ws,inbox,binding,disconnected,outlet
    function report(state,meter){outlet={on:homeValue(state,'on'),meter}}
    t.after(async()=>{
      await inbox?.return()
      ws?.terminate()
      server?.close()
      fs.rmSync(storage,{recursive:true,force:true})
    })
    fs.mkdirSync(dir,{mode:0o700})
    const config={mode:'manual',bindAddress:'127.0.0.1',port:9443}
    const identity='LAB-POST',serial='LAB-EVC121',password=randomBytes(20).toString('hex')
    const passwordHash=createHash('sha256').update(password).digest('hex')
    const {key,cert,root:ca}=issueCertificate(config.bindAddress,storage)
    const save=(name,data)=>fs.writeFileSync(join(dir,name),data,{mode:0o600})
    save('key.pem',key);save('cert.pem',cert);save('root.pem',ca)
    save('connection.json',JSON.stringify({...config,setupVersion:1,identity,serial,passwordHash,
      nativeNoAuth:true,allowDefaultId:true,allowedTags:[]}))

    // A completed transaction is on disk. The station is still plugged in,
    // and the listener has no receipt for the next ID it sees on the wire.
    const ended=830000001,unknown=830000002,epoch=Date.now(),stoppedAt=epoch-120000
    const history={stop:stoppedAt,ended:[ended],refused:null}
    const initial=readBinding(storage,config)
    initial.recovery.save({issued:null,stoppedAt,availableAt:null,hold:false,
      homeTags:[initial.recovery.homeTagKey('OLD-HOME-TAG')]})
    initial.recovery.saveHistory(history)
    initial.meterStore.saveMeterRecord({list:'Energy.Active.Import.Register',interval:'3600',stage:'enabled'})
    const settings={PlugAndChargeNoAuth:'2',MeterValueSampleInterval:'15',
      MeterValuesSampledData:'Energy.Active.Import.Register,Current.Import,Current.Offered,Temperature,Voltage,Power.Active.Import'}
    const live=()=>JSON.parse(fs.readFileSync(join(dir,'live.json'),'utf8'))
    const commands=[],requests=[],logs=[],record=line=>logs.push(line)
    let elapsed=0,seq=0,tx=ended-1,changeHistory=false
    t.mock.method(Date,'now',()=>epoch+elapsed)
    t.mock.timers.enable({apis:['setInterval']})
    const stamp=()=>new Date(Date.now()).toISOString()
    const send=frame=>ws.send(JSON.stringify(frame))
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
          if(changeHistory && data.key.includes('PlugAndChargeNoAuth')){
            binding.recovery.saveHistory({...history,ended:[unknown,ended]})
            changeHistory=false
          }
          const known=data.key.filter(key=>Object.hasOwn(settings,key))
          send([3,ref,{configurationKey:known.map(key=>({key,value:settings[key],readonly:false})),
            unknownKey:data.key.filter(key=>!known.includes(key))}])
        }else if(kind==='TriggerMessage'){
          send([3,ref,{status:'NotImplemented'}])
        }else{
          assert.ok(['RemoteStartTransaction','RemoteStopTransaction'].includes(kind),kind)
          if(preparing && kind==='RemoteStartTransaction')
            assert.deepEqual(requests,[['PlugAndChargeNoAuth']])
          commands.push({kind,data})
          const reject=scenario==='rejected' || (preparing && commands.length===1)
          send([3,ref,{status:reject?'Rejected':'Accepted'}])
        }
      }
    }
    const status=value=>call('StatusNotification',{connectorId:1,errorCode:'NoError',status:value,timestamp:stamp()})
    const sample=(transactionId=unknown,power='0',energy='12345')=>call('MeterValues',
      {connectorId:1,transactionId,meterValue:[{timestamp:stamp(),sampledValue:[
        {measurand:'Power.Active.Import',unit:'W',value:power},
        {measurand:'Current.Import',phase:'L1',unit:'A',value:power==='0'?'0.12':'10.4'},
        {measurand:'Energy.Active.Import.Register',unit:'Wh',value:energy}]}]})
    async function advance(seconds=1){
      for(let i=0;i<seconds;i++){
        elapsed+=1000
        t.mock.timers.tick(1000)
        await call('Heartbeat')
      }
    }
    async function connect(reconnect=false){
      if(ws){
        const down=new Promise(resolve=>{disconnected=resolve})
        const closed=once(ws,'close')
        ws.close()
        await Promise.all([closed,down])
        await inbox.return()
        elapsed+=1000
      }
      if(!reconnect){
        server?.close()
        binding=readBinding(storage,config)
        function publishStatus(state){
          binding.publishStatus(state)
          if(state.error==='disconnected')disconnected?.()
        }
        server=openServer({...binding,port:0,clock:()=>elapsed,publishStatus},()=>{},
          {info:record,warn:record,error:record},report)
        // Force the first two candidate IDs to collide with the ended and unknown IDs.
        t.mock.method(server.station,'makeTransaction',()=>++tx)
      }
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
      assert.deepEqual(binding.recovery.readHistory(),history)
      if(reconnect)return
      await status('SuspendedEVSE')
      await advance()
      await sample()
      assert.equal(live().canStart,false)
      assert.equal(live().meter,null)
    }
    async function confirmPause(){
      await advance(16)
      await sample()
      assert.equal(live().canStart,false)
      await advance(8)
      await status('SuspendedEVSE')
      await advance(8)
      await sample()
      await advance(3)
    }
    await connect()
    requests.length=0
    await connect()
    await confirmPause()
    assert.equal(live().session,false)
    assert.equal(live().displayStopped,true)
    assert.equal(live().canStop,false)
    assert.equal(live().meter,null)
    assert.deepEqual(outlet,{on:false,meter:null})
    assert.equal(binding.recovery.load().issued,null)
    assert.equal(live().canStart,true,'Verified post-charge pause should allow a fresh Home Start')
    assert.equal(live().resume,'new')
    // Verify the previous opt-in read-only, but never display the unmatched
    // stream as measurements from a session under our control.
    assert.equal(live().reporting.state,'enabled')
    assert.equal(live().monitoring,true)
    const reads=requests.filter(keys=>keys.includes('MeterValuesSampledData'))
    assert.equal(reads.length,1)
    assert.ok(reads[0].includes('MeterValueSampleInterval'))
    assert.ok(!requests.some(keys=>keys.includes('StopTransactionOnInvalidId')))
    await assert.rejects(server.station.write(false))
    assert.deepEqual(commands,[])

    requests.length=0
    changeHistory=scenario==='drift'
    const tap=()=>server.station.write(true).then(()=>({ok:true}),e=>({ok:false,error:e.message}))
    let home=tap()
    await call('Heartbeat')
    await call('Heartbeat')
    assert.deepEqual(requests[0],['PlugAndChargeNoAuth'])
    if(scenario==='drift'){
      assert.equal(changeHistory,false)
      await advance(8)
      assert.equal((await home).ok,false)
      assert.deepEqual(commands,[])
      assert.equal(binding.recovery.load().issued,null)
      assert.equal(live().canStop,false)
      return
    }
    assert.equal(commands.length,1)
    let {kind,data}=commands[0]
    assert.equal(kind,'RemoteStartTransaction')
    assert.equal(data.connectorId,1)
    assert.ok(data.idTag && data.idTag!=='OLD-HOME-TAG')
    assert.equal(live().session,false)
    assert.equal(live().canStop,false)
    if(scenario==='rejected' || preparing){
      await advance(10)
      assert.deepEqual(await home,{ok:false,error:'rejected'})
      assert.equal(binding.recovery.load().issued,null)
    }
    if(scenario==='rejected'){
      await connect()
      await confirmPause()
      await advance(10)
      assert.equal(commands.length,1)
      assert.equal(live().canStop,false)
      return
    }
    if(preparing){
      // The same listener must retain the Stop and distrust the old meter
      // ID. This socket sends no meter frames before the new transaction.
      requests.length=0
      await connect(true)
      assert.deepEqual(requests[0],['PlugAndChargeNoAuth'])
      const native=()=>call('Authorize',{idTag:'LAB-DEFAULT'})
      assert.equal((await native()).idTagInfo.status,'Invalid')
      await status('Preparing')
      assert.equal(live().canStart,false)
      // Cross the 120 s lifetime of the first reading while every new
      // pair still independently qualifies on the same socket.
      for(let i=2;i<=4;i++){
        await advance(55)
        await status('Preparing')
        await call('Heartbeat')
        assert.equal(live().canStart,true,'Expected Home control on Preparing report '+i)
      }
      assert.equal(live().sessionMismatch,false)
      assert.equal(live().meter,null)
      assert.equal(live().canStop,false)
      assert.deepEqual(outlet,{on:false,meter:null})
      assert.equal((await native()).idTagInfo.status,'Invalid')
      await assert.rejects(server.station.write(true,()=>false))
      await call('Heartbeat')
      assert.equal(commands.length,1)
      assert.equal(binding.recovery.load().issued,null)
      requests.length=0
      home=tap()
      await call('Heartbeat')
      await call('Heartbeat')
      assert.deepEqual(requests,[['PlugAndChargeNoAuth']])
      assert.equal(commands.length,2)
      assert.equal(commands[1].kind,'RemoteStartTransaction')
      data=commands[1].data
      assert.equal(data.connectorId,1)
      assert.ok(data.idTag && data.idTag!==commands[0].data.idTag && data.idTag!=='LAB-DEFAULT')
      assert.equal(live().canStop,false)
    }
    const starts=commands.length
    const grant=await call('Authorize',{idTag:data.idTag})
    assert.equal(grant.idTagInfo.status,'Accepted')
    await advance(delayed?7:1)
    if(delayed){
      assert.deepEqual(await home,{ok:false,error:'unknown'})
      assert.equal(live().canStop,false)
      assert.equal(binding.recovery.load().issued,null)
      assert.equal(commands.length,starts)
    }
    const fresh=await call('StartTransaction',{connectorId:1,idTag:data.idTag,meterStart:12345,timestamp:stamp()})
    assert.equal(fresh.idTagInfo.status,'Accepted')
    assert.ok(![ended,unknown].includes(fresh.transactionId))
    const full=scenario==='full'
    await status(full?'SuspendedEV':'Charging')
    if(!delayed)assert.deepEqual(await home,{ok:true})
    await advance(3)
    assert.equal(live().session,true)
    assert.equal(live().unconfirmed,undefined)
    assert.equal(live().sessionMismatch,false)
    assert.equal(live().canStop,true)
    assert.equal(binding.recovery.load().issued.id,fresh.transactionId)
    assert.equal(live().reporting.state,'enabled')
    await sample(unknown,'221')
    assert.equal(live().meter,null)
    await advance()
    await sample(fresh.transactionId,full?'0':'7200',full?'12345':'12353')
    assert.equal(live().meter.powerW,full?0:7200)
    assert.equal(live().meter.energyWh,full?12345:12353)
    assert.equal(outlet.on,true)
    assert.equal(outlet.meter.powerW,full?0:7200)
    assert.equal(commands.length,starts)
    await Promise.all([server.station.write(false),(async()=>{
      await call('Heartbeat')
      assert.deepEqual(commands[starts],{kind:'RemoteStopTransaction',data:{transactionId:fresh.transactionId}})
      await advance()
      await call('StopTransaction',{transactionId:fresh.transactionId,meterStop:full?12345:12355,timestamp:stamp(),reason:'Remote'})
      await status('Finishing')
    })()])
    await advance(3)
    assert.equal(commands.length,starts+1)
    assert.equal(live().session,false)
    assert.equal(live().meter,null)
    assert.deepEqual(outlet,{on:false,meter:null})
    assert.equal(binding.recovery.load().issued,null)
    const output=logs.join('\n')+JSON.stringify(live())
    for(const hidden of [identity,serial,password,passwordHash,data.idTag,ended,unknown,fresh.transactionId])
      assert.equal(output.includes(String(hidden)),false)
  })
}
