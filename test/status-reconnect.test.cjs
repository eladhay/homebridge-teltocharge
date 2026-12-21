'use strict'

// A single synthetic charger on authenticated loopback WSS. Only the
// scheduler and clocks advance virtually. No controller is advertised.
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {tmpdir}=require('node:os')
const {join,resolve}=require('node:path')
const {once,on}=require('node:events')
const {randomBytes,createHash}=require('node:crypto')
const {setImmediate:turn}=require('node:timers/promises')
const source=resolve(process.env.TELTO_PACKAGE || join(__dirname,'..'))
const WebSocket=require('node:module').createRequire(join(source,'package.json'))('ws')
const listener=require(join(source,'lib/server'))
const {issueCertificate}=require(join(source,'lib/certificates'))

async function wire(t,withHome=false){
  const storage=fs.mkdtempSync(join(tmpdir(),'telto-status-'))
  const dir=join(storage,'teltocharge')
  let server,ws,inbox,down,home,expected
  let elapsed=0,connectedAt=0,seq=0,statusReplies=[]
  const triggers=[],commands=[],log=[],sync=[],meterReads=[],configuration=[]
  let holdSettings=false,heldSettings
  let meterResponse='Accepted'
  const reporting={MeterValueSampleInterval:'15',MeterValuesSampledData:
    'Energy.Active.Import.Register,Current.Import,Current.Offered,Temperature,Voltage,Power.Active.Import'}
  const record=line=>log.push(line)
  const config={mode:'manual',bindAddress:'127.0.0.1',port:9443}
  const identity='LAB-RETURN',serial='LAB-SERIAL',secret=randomBytes(20)
  const passwordHash=createHash('sha256').update(secret).digest('hex')
  const authorization='Basic '+Buffer.concat([Buffer.from(identity+':'),secret]).toString('base64')
  fs.mkdirSync(dir,{mode:0o700})
  const {key,cert,root:ca}=issueCertificate(config.bindAddress,storage)
  const save=(file,data)=>fs.writeFileSync(join(dir,file),data,{mode:0o600})
  save('key.pem',key);save('cert.pem',cert);save('root.pem',ca)
  save('connection.json',JSON.stringify({...config,identity,serial,setupVersion:1,passwordHash,
    allowedTags:[],nativeNoAuth:true,allowDefaultId:true}))
  const read=listener.readBinding
  function localBinding(){
    const b=read(storage,config)
    return {...b,port:0,clock:()=>elapsed,publishStatus(value){
      b.publishStatus(value)
      if(value.error==='disconnected')down?.()
    }}
  }
  let bridge,matter,platform
  if(withHome){
    // The real platform still opens its real listener. Inject only the lab
    // binding with an ephemeral port, the fake clock and a teardown signal.
    const override=t.mock.method(listener,'readBinding',localBinding)
    try{bridge=await require('./host.cjs').runtime(source)}
    finally{override.mock.restore()}
    bridge.api.user={storagePath:()=>storage}
    // Drain the real endpoint's offline update before the host tears down
    // its in-memory node. A client close alone does not await publication.
    t.after(async()=>{await platform?.matter?.close()})
    if(bridge.api.versionGreaterOrEqual('2.5.1'))
      matter=await require('./matter-host.cjs').fixture(t,bridge)
    else t.after(bridge.close)
  }
  t.after(async()=>{
    await inbox?.return()
    ws?.terminate()
    server?.close()
    fs.rmSync(storage,{recursive:true,force:true})
  })
  const epoch=Date.now()
  t.mock.method(Date,'now',()=>epoch+elapsed)
  t.mock.timers.enable({apis:['setInterval']})
  if(bridge){
    platform=bridge.launch({...config,matterOutlet:!!matter})
    server=platform.connection
    const hap=bridge.home(bridge.accessories[0])
    let delivered,device
    if(matter){
      const outlet=platform.matter
      assert.equal(await outlet.ready,true)
      const update=outlet.update
      outlet.update=(...args)=>(delivered=update(...args))
      device=matter.server.accessories.values().next().value
    }
    const paired={isAuthenticated:()=>true}
    home={
      async check(value,power=null){
        if(value===null)await assert.rejects(hap.on.handleGetRequest(),
          code=>code===bridge.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
        else assert.deepEqual(await hap.read(),[value,false])
        if(!matter)return
        await delivered
        const cluster=name=>bridge.api.matter.getAccessoryState(device.UUID,name)
        assert.equal((await cluster('bridgedDeviceBasicInformation')).reachable,value!==null)
        if(value!==null)assert.equal((await cluster('onOff')).onOff,value)
        assert.equal((await cluster('electricalPowerMeasurement')).activePower,power)
      },
      async checkBlocked(){
        const H=bridge.api.hap.HAPStatus
        await assert.rejects(hap.write(true,paired),code=>code===H.SERVICE_COMMUNICATION_FAILURE)
        if(matter)await assert.rejects(matter.invoke(device.endpoint,'off'),bridge.api.matter.status.InvalidInState)
        else await assert.rejects(hap.write(false,paired),code=>code===H.SERVICE_COMMUNICATION_FAILURE)
        await turn()
      },
      start:()=>hap.write(true,paired),
      stop:()=>matter?matter.invoke(device.endpoint,'off'):hap.write(false,paired)
    }
  }else server=listener.openServer(localBinding(),()=>{},
    {info:record,warn:record,debug:record,error:record})
  const port=await server.ready
  const station=server.station
  const live=()=>JSON.parse(fs.readFileSync(join(dir,'live.json'),'utf8'))
  const stamp=()=>new Date(Date.now()).toISOString()
  const send=frame=>ws.send(JSON.stringify(frame))
  async function connect(boot,replies=[],firstEnd){
    if(ws){
      const detached=new Promise(resolve=>{down=resolve})
      const closed=once(ws,'close')
      ws.close()
      await Promise.all([closed,detached])
      down=null
      await inbox.return()
      elapsed+=3000
    }
    connectedAt=elapsed
    statusReplies=[...replies]
    triggers.length=meterReads.length=sync.length=0
    ws=new WebSocket('wss://127.0.0.1:'+port+'/ocpp/'+identity,'ocpp1.6',
      {ca,headers:{Authorization:authorization},handshakeTimeout:2500})
    inbox=on(ws,'message',{signal:AbortSignal.timeout(10000)})
    await once(ws,'open')
    if(boot){
      const reply=await call('BootNotification',{chargePointVendor:'Teltonika Energy',
        chargePointModel:'EVC121',chargePointSerialNumber:serial,firmwareVersion:'1.16.6'})
      assert.equal(reply.status,'Accepted')
    }else if(firstEnd)assert.deepEqual(await call('StopTransaction',firstEnd),{})
    else await call('Heartbeat')
    assert.equal(live().identified,true)
    assert.equal(live().recognized,boot?undefined:true)
  }
  async function call(action,payload={}){
    const id='lab-'+(++seq)
    send([2,id,action,payload])
    for(;;){
      const {value}=await inbox.next()
      const [type,ref,kind,data]=JSON.parse(value[0].toString())
      if(type!==2){
        assert.deepEqual([type,ref],[3,id],action)
        return kind
      }
      if(kind==='GetConfiguration'){
        configuration.push({at:elapsed-connectedAt,key:data.key})
        if(data.key.some(key=>Object.hasOwn(reporting,key))){
          assert.deepEqual([...data.key].sort(),Object.keys(reporting).sort())
          const answer=[3,ref,{configurationKey:data.key.map(key=>({key,value:reporting[key],readonly:false}))}]
          if(holdSettings&&!heldSettings)heldSettings=answer
          else send(answer)
          continue
        }
        const key='PlugAndChargeNoAuth'
        send([3,ref,{configurationKey:data.key.includes(key)?[{key,value:'2',readonly:false}]:[],
          unknownKey:data.key.filter(item=>item!==key)}])
      }else if(kind===ordinary || kind===extended){
        if(kind===extended)assert.deepEqual(data,primary,'only connector 1 status may be extended')
        assert.ok(['StatusNotification','MeterValues','Heartbeat'].includes(data.requestedMessage),
          'Never trigger a new BootNotification')
        if(data.requestedMessage==='MeterValues'){
          assert.equal(data.connectorId,1)
          meterReads.push(kind)
          send([3,ref,{status:meterResponse}])
          continue
        }
        else if(data.requestedMessage==='Heartbeat'){
          assert.deepEqual(data,{requestedMessage:'Heartbeat'})
          sync.push(elapsed-connectedAt)
        }else{
          triggers.push({at:elapsed-connectedAt,ref,kind,data})
          // Replies are scripted independently of station reports. A real
          // call ID is reused only to exercise a stale duplicate response.
          const response=statusReplies.shift()??'Accepted'
          if(response==='silent')continue
          if(response==='error')send([4,ref,'NotSupported','PRIVATE-DETAIL',{}])
          else if(response==='unrelated')send([3,'PRIVATE-REF',{status:'Rejected'}])
          else if(response==='duplicate')send([3,triggers[0].ref,{status:'Rejected'}])
          else send([3,ref,{status:response}])
          continue
        }
        send([3,ref,{status:'Accepted'}])
      }else{
        assert.equal(kind,expected?.kind,'unexpected OCPP write: '+kind)
        if(kind==='RemoteStopTransaction')assert.deepEqual(data,{transactionId:expected.id})
        else assert.equal(data.connectorId,1)
        expected=null
        commands.push({kind,data})
        send([3,ref,{status:'Accepted'}])
      }
    }
  }
  async function advance(seconds=1){
    for(let i=0;i<seconds;i++){
      elapsed+=1000
      t.mock.timers.tick(1000)
      await call('Heartbeat')
    }
    // A reply to a read may cross the first heartbeat in flight.
    await call('Heartbeat')
  }
  const status=(status,connectorId=1,timestamp=stamp())=>
    call('StatusNotification',{connectorId,status,errorCode:'NoError',timestamp})
  const sample=transactionId=>call('MeterValues',{connectorId:1,transactionId,
    meterValue:[{timestamp:stamp(),sampledValue:[{measurand:'Power.Active.Import',unit:'W',value:'0'},
      {measurand:'Energy.Active.Import.Register',unit:'Wh',value:'32000'}]}]})
  async function start(idTag){
    assert.equal((await call('Authorize',{idTag})).idTagInfo.status,'Accepted')
    await advance()
    const result=await call('StartTransaction',{connectorId:1,idTag,meterStart:32000,timestamp:stamp()})
    assert.equal(result.idTagInfo.status,'Accepted')
    await advance()
    await status('SuspendedEV')
    assert.equal(station.read().canStop,true)
    return result.transactionId
  }
  async function tap(on,id){
    expected={kind:on?'RemoteStartTransaction':'RemoteStopTransaction',id}
    let settled=false
    const done=(on?home.start():home.stop()).then(()=>true,error=>error).finally(()=>{settled=true})
    await turn()
    await advance(0)
    assert.equal(expected,null,'only the requested command should have been sent')
    assert.equal(settled,false,'Accepted is still awaiting station confirmation')
    return {done,data:commands.at(-1).data}
  }
  function unconfirmed(prior=[]){
    const view=live()
    assert.equal(view.connector,'Unknown')
    assert.equal(view.connectorAt,null)
    assert.equal(view.session,false)
    assert.equal(view.canStart,false)
    assert.equal(view.canStop,false)
    assert.equal(view.meter,null)
    assert.deepEqual(commands,prior)
  }
  const expanded=()=>triggers.filter(f=>!Object.hasOwn(f.data,'connectorId'))
  await connect(true)
  await advance(2)
  assert.equal(live().nativeActive,true)
  return {call,connect,advance,status,sample,start,tap,live,stamp,home,unconfirmed,
    triggers,expanded,commands,log,sync,meterReads,configuration,
    holdSettings(){holdSettings=true},
    releaseSettings(){assert.ok(heldSettings);send(heldSettings);holdSettings=false},
    refuseSnapshot(){
      configuration.length=0
      meterResponse='Rejected'
      read(storage,config).meterStore.saveMeterRecord({
        list:'Energy.Active.Import.Register',interval:'3600',stage:'enabled'})
    }}
}

const ordinary='TriggerMessage',extended='ExtendedTriggerMessage'
const primary={requestedMessage:'StatusNotification',connectorId:1}
const all={requestedMessage:'StatusNotification'}
const requests=f=>f.triggers.map(({kind,data})=>[kind,data])
const quietSequence=[[ordinary,primary],[ordinary,all],[extended,primary]]

async function doubleRejection(f,reply){
  const prior=f.commands.slice()
  await f.connect(false,['Rejected','Rejected',reply])
  await f.advance(28)
  assert.deepEqual(requests(f),quietSequence.slice(0,2))
  f.unconfirmed(prior)
  await f.advance(2)
  assert.deepEqual(requests(f),quietSequence)
  const [first,second,third]=f.triggers
  assert.ok(second.at-first.at>=12000)
  assert.ok(third.at-second.at>=12000)
  assert.equal(new Set(f.triggers.map(x=>x.ref)).size,3)
  f.unconfirmed(prior)
}

for(const result of ['Accepted','Rejected','silent','error']){
  test('Only one extended status read without a usable report · '+result,
    {timeout:15000},async t=>{
      const f=await wire(t)
      const prior=f.stamp()
      await doubleRejection(f,result)
      if(result==='Accepted'){
        await f.status('Available',0)
        await f.status('Preparing',1,prior)
      }
      await f.advance(120)
      f.unconfirmed()
      assert.ok(f.triggers.length>3,'regular reads must continue')
      assert.ok(f.triggers.slice(3).every(x=>x.kind===ordinary && x.data.connectorId===1))
      assert.ok(f.log.every(line=>!line.includes('PRIVATE')&&!f.triggers.some(x=>line.includes(x.ref))))
    })
}

for(const replies of [
  ['Accepted','Rejected'],['Rejected','Accepted'],['silent','Rejected'],
  ['Rejected','unrelated'],['Rejected','duplicate'],['error','Rejected'],['Rejected','NotImplemented']
]){
  test('Extended status needs two distinct, explicit rejections · '+replies.join(' / '),
    {timeout:15000},async t=>{
      const f=await wire(t)
      await f.connect(false,replies)
      await f.advance(90)
      assert.deepEqual(requests(f).slice(0,2),quietSequence.slice(0,2))
      assert.ok(f.triggers.every(x=>x.kind===ordinary))
      f.unconfirmed()
    })
}

for(const at of [2,9,21]){
  test('A station-only report at '+at+'s disqualifies a quiet reconnect without granting control',
    {timeout:15000},async t=>{
      const f=await wire(t)
      await f.connect(false,['Rejected','Rejected'])
      await f.advance(at)
      await f.status('Available',0)
      await f.advance(90-at)
      assert.deepEqual(requests(f).slice(0,2),quietSequence.slice(0,2))
      assert.ok(f.triggers.every(x=>x.kind===ordinary))
      f.unconfirmed()
    })
}

test('A missing connector on a resumed socket gets one all-connector read, never synthetic status',
  {timeout:15000},async t=>{
    const f=await wire(t)
    await f.status('Preparing')
    const before=f.stamp()
    await f.connect(false)
    await f.advance(5)
    assert.deepEqual(f.triggers.map(x=>x.data),[primary])
    await f.status('Available',0)
    await f.status('Preparing',1,before)
    await f.advance(11)
    assert.equal(f.triggers.length,1)
    f.unconfirmed()
    await f.advance(5)
    assert.deepEqual(f.triggers.map(x=>x.data),[primary,all])
    const [first,second]=f.triggers
    assert.ok(second.at-first.at>=12000)
    assert.notEqual(first.ref,second.ref)
    await f.status('Available',0)
    await f.advance(120)
    f.unconfirmed()
    assert.equal(f.sync.length,1)
    assert.equal(f.expanded().length,1)
    assert.ok(f.triggers.length>=3,'routine connector checks continue')
    const warnings=f.log.filter(line=>line.includes('status request on reconnect'))
    assert.equal(warnings.length,2)
    assert.match(warnings[0],/Connector 1 .*accepted, report before reconnect/)
    assert.match(warnings[1],/All connectors .*accepted, station only/)
    assert.ok(f.log.every(line=>!line.includes('LAB-')&&!line.includes(first.ref)&&!line.includes(second.ref)))
    await f.status('Preparing')
    assert.equal(f.live().canStart,true)
    assert.equal(f.live().canStop,false)
    assert.deepEqual(f.commands,[])
  })

for(const reason of ['real Boot','timely connector']){
  test('No all-connector fallback after '+reason,{timeout:15000},async t=>{
    const f=await wire(t)
    await f.connect(reason==='real Boot',['Rejected','Rejected'])
    await f.advance(5)
    assert.deepEqual(f.triggers.map(x=>x.data),[primary])
    if(reason==='timely connector')await f.status('Preparing')
    await f.advance(65)
    assert.equal(f.expanded().length,0)
    assert.deepEqual(f.sync,[])
    assert.ok(f.triggers.length>=2)
    assert.ok(f.triggers.every(x=>x.kind===ordinary))
    if(reason==='real Boot')f.unconfirmed()
    else assert.equal(f.live().canStart,true)
    assert.deepEqual(f.commands,[])
  })
}

for(const result of ['Rejected','silent']){
  test('Spontaneous connector evidence does not promote an unaccepted extended method · '+result,
    {timeout:15000},async t=>{
      const f=await wire(t)
      await doubleRejection(f,result)
      await f.status('Preparing')
      assert.equal(f.live().canStart,true)
      assert.equal(f.live().canStop,false)
      await f.advance(60)
      assert.deepEqual(requests(f),[...quietSequence,[ordinary,primary]])
      assert.deepEqual(f.commands,[])
    })
}

async function homeCycle(f,id){
  const stop=await f.tap(false,id)
  await f.advance()
  await f.call('StopTransaction',{transactionId:id,meterStop:32000,reason:'Remote',timestamp:f.stamp()})
  await f.advance()
  await f.status('Finishing')
  assert.equal(await stop.done,true)
  await f.home.check(false)
  const on=await f.tap(true)
  const fresh=await f.start(on.data.idTag)
  assert.notEqual(fresh,id)
  assert.equal(await on.done,true)
  await f.home.check(true)
  return fresh
}

test('Home needs fresh connector and issued meter evidence after all-connector and extended reads',
  {timeout:20000},async t=>{
    const f=await wire(t,true)
    await f.status('Preparing')
    await f.advance()
    const original=await f.start('LAB-DEFAULT')
    await f.home.check(true)
    await f.connect(false)
    await f.advance(21)
    assert.deepEqual(f.triggers.map(x=>x.data),[primary,all])
    await f.status('Available',0)
    await f.sample(original)
    f.unconfirmed()
    await f.home.check(null)
    await f.advance()
    await f.status('SuspendedEV')
    assert.equal(f.live().recovered,true)
    assert.equal(f.live().canStop,true)
    assert.equal(f.live().canStart,false)
    await f.home.check(true)
    const fresh=await homeCycle(f,original)
    const pair=['RemoteStopTransaction','RemoteStartTransaction']
    assert.deepEqual(f.commands.map(x=>x.kind),pair)

    // Revisit this same cable while the new session is still open. An
    // Accepted alternate read alone must not enable HAP or Matter control.
    const prior=f.commands.slice()
    await doubleRejection(f,'Accepted')
    await f.home.check(null)
    await f.home.checkBlocked()
    await f.advance(0)
    f.unconfirmed(prior)
    await f.status('SuspendedEV')
    assert.equal(f.live().canStop,false)
    assert.equal(f.live().session,false)
    await f.advance()
    assert.deepEqual(f.meterReads,[ordinary])
    await f.sample(fresh)
    assert.equal(f.live().recovered,true)
    assert.equal(f.live().canStop,true)
    await f.home.check(true)
    await f.advance(55)
    assert.deepEqual(requests(f),[...quietSequence,[extended,primary]])
    await f.status('SuspendedEV')
    assert.deepEqual(f.commands,prior)
    const another=await homeCycle(f,fresh)
    assert.notEqual(another,original)
    assert.deepEqual(f.commands.map(x=>x.kind),[...pair,...pair])

    // Preference and control are transport-local. No cached selection,
    // Stop, or Start may cross another no-Boot reconnect.
    await f.connect(false)
    await f.advance(5)
    assert.deepEqual(requests(f),[[ordinary,primary]])
    assert.equal(f.live().canStop,false)
    await f.home.check(null)

    // An interrupted Stop can return as the first queued frame. The end
    // alone cannot satisfy a pending Home write or show an idle outlet.
    await f.status('SuspendedEV')
    await f.sample(another)
    await f.home.check(true)
    const stopping=await f.tap(false,another)
    const end={transactionId:another,meterStop:32000,reason:'Remote',timestamp:f.stamp()}
    const sent=f.commands.slice()
    await f.connect(false,['Rejected','Rejected','Accepted'],end)
    assert.notEqual(await stopping.done,true)
    await f.advance(33)
    assert.deepEqual(requests(f),quietSequence)
    f.unconfirmed(sent)
    await f.home.check(null)
    await f.status('Preparing')
    await f.advance(3)
    await f.home.check(false)
    assert.equal(f.live().canStart,true)
    assert.equal(f.live().canStop,false)
    assert.deepEqual(f.commands,sent)

    // On the same cable, all three status reads and the meter read
    // fail. A clock reply and exact profile match still confer no control.
    const on=await f.tap(true)
    const id=await f.start(on.data.idTag)
    assert.equal(await on.done,true)
    f.refuseSnapshot()
    await doubleRejection(f,'Rejected')
    const issued=f.commands.slice()
    await f.advance(95)
    assert.deepEqual(requests(f),quietSequence)
    assert.deepEqual(f.meterReads,[ordinary])
    assert.deepEqual(f.configuration.map(row=>row.key),[['PlugAndChargeNoAuth']])
    assert.deepEqual(f.live().reconnect,{status:'rejected',meter:'rejected',phase:'quiet',heartbeat:true})
    await f.home.check(null)
    f.unconfirmed(issued)
    await f.advance(28)
    assert.deepEqual(requests(f),[...quietSequence,[ordinary,primary]])
    assert.equal(f.live().reconnect.phase,'checking')
    assert.equal(f.live().reporting.state,'enabled')
    assert.equal(f.live().monitoring,false)
    assert.equal(f.configuration.filter(row=>row.key.includes('MeterValueSampleInterval')).length,1)
    assert.ok(f.configuration.slice(1).every(row=>row.at>=f.triggers[3].at+12000))
    await f.home.check(null)
    f.unconfirmed(issued)
    await f.status('SuspendedEV')
    assert.equal(f.live().reconnect,undefined)
    assert.equal(f.live().canStop,false)
    await f.sample(id)
    await f.advance(3)
    await f.sample(id)
    assert.equal(f.live().meter?.powerW,0)
    await f.home.check(true,0)
    assert.equal(f.live().canStop,true)
    assert.deepEqual(f.commands,issued)
    await homeCycle(f,id)
    assert.deepEqual(f.commands.slice(issued.length).map(c=>c.kind),pair)
  })

for(const outcome of ['Rejected','Accepted']){
  test('Queued Stop first on a recognized reconnect retains bounded status reads · '+outcome,
    {timeout:20000},async t=>{
      const f=await wire(t)
      await f.status('Preparing')
      await f.advance()
      const original=await f.start('LAB-DEFAULT')
      const end={transactionId:original,meterStop:32000,reason:'Remote',timestamp:f.stamp()}
      const prior=[]
      await f.connect(false,['Rejected','Rejected',outcome],end)
      await f.advance(3)
      assert.deepEqual(requests(f),[[ordinary,primary]])
      f.unconfirmed(prior)
      await f.advance(30)
      assert.deepEqual(requests(f),quietSequence)
      assert.ok(f.triggers[1].at-f.triggers[0].at>=12000)
      assert.ok(f.triggers[2].at-f.triggers[1].at>=12000)
      f.unconfirmed(prior)
      if(outcome==='Rejected'){
        await f.advance(100)
        f.unconfirmed(prior)
        assert.equal(f.triggers.filter(x=>x.kind===extended).length,1)
        assert.equal(f.expanded().length,1)
      }else{
        await f.status('Preparing')
        await f.advance(3)
        assert.equal(f.live().canStart,true)
        assert.equal(f.live().canStop,false)
      }
      assert.deepEqual(f.commands,prior)
    })
}

for(const evidence of ['match','different','absent','none']){
  test('One reconnect meter check after three status refusals · '+evidence,{timeout:15000},async t=>{
    const f=await wire(t)
    await f.status('Preparing')
    await f.advance()
    const id=await f.start('LAB-DEFAULT')
    await doubleRejection(f,'Rejected')
    await f.advance(10)
    assert.deepEqual(f.meterReads,[])
    await f.advance(3)
    assert.deepEqual(f.meterReads,[ordinary])
    f.unconfirmed()
    if(evidence!=='none')await f.sample(evidence==='match'?id:evidence==='different'?id+1:undefined)
    await f.advance(13)
    f.unconfirmed()
    assert.deepEqual(f.meterReads,[ordinary])
    const entries=f.log.filter(line=>line.includes('Reconnect meter request'))
    assert.equal(entries.length,1)
    const label={match:'matching reference',different:'different reference',absent:'no reference',none:'no connector report'}[evidence]
    assert.ok(entries[0].includes('accepted, '+label+'.'),entries[0])
    assert.equal(entries[0].includes(String(id)),false)
    assert.equal(entries[0].includes('32000'),false)
    if(evidence==='match'){
      await f.status('SuspendedEV')
      assert.equal(f.live().recovered,true)
      assert.equal(f.live().canStop,true)
    }else{
      await f.advance(110)
      assert.deepEqual(f.meterReads,[ordinary])
      f.unconfirmed()
    }
    assert.deepEqual(f.commands,[])
  })
}

test('A delayed matching end cancels reads based on the prior session',{timeout:15000},async t=>{
  const f=await wire(t)
  await f.status('Preparing')
  await f.advance()
  const id=await f.start('LAB-DEFAULT')
  const end={transactionId:id,meterStop:32000,reason:'Remote',timestamp:f.stamp()}
  await f.connect(false,['Rejected','Rejected','Rejected'])
  await f.advance(7)
  await f.call('StopTransaction',end)
  await f.advance(75)
  assert.equal(f.expanded().length,0)
  assert.ok(f.triggers.every(t=>t.kind===ordinary))
  assert.deepEqual(f.meterReads,[])
  f.unconfirmed()
})

test('A new Available report retires a quiet profile check without overlapping optional reads',
  {timeout:15000},async t=>{
    const f=await wire(t)
    f.refuseSnapshot()
    f.holdSettings()
    await doubleRejection(f,'Rejected')
    await f.advance(115)
    const profiles=()=>f.configuration.filter(row=>row.key.includes('MeterValueSampleInterval'))
    assert.equal(profiles().length,1)
    assert.equal(f.live().reporting.state,'checking')
    assert.equal(f.live().monitoring,false)
    const count=f.triggers.length
    await f.status('Available')
    await f.advance(3)
    assert.equal(f.live().reconnect,undefined)
    assert.equal(f.live().monitoring,false)
    assert.equal(f.triggers.length,count)
    assert.equal(profiles().length,1)
    f.releaseSettings()
    await f.advance(0)
    assert.equal(f.live().monitoring,false)
    await f.advance(4)
    assert.equal(profiles().length,2)
    assert.equal(f.live().monitoring,true)
    assert.deepEqual(f.commands,[])
  })
