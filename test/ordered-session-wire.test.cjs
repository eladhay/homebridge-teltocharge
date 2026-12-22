'use strict'

// A returning, registered EVC121. Only the clocks and device are simulated.
// Use the package's actual listener, private store and WSS message dispatcher.
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {once}=require('node:events')
const {tmpdir}=require('node:os')
const {join,resolve}=require('node:path')
const {createHash,randomBytes}=require('node:crypto')
const root=resolve(process.env.TELTO_PACKAGE||join(__dirname,'..'))
const WebSocket=require('node:module').createRequire(join(root,'package.json'))('ws')
const {openServer,readBinding}=require(join(root,'lib/server'))
const {issueCertificate}=require(join(root,'lib/certificates'))
const {homeValue}=require(join(root,'lib/station'))
const {createSetup}=require(join(root,'lib/setup'))

async function fixture(t){
  const storage=fs.mkdtempSync(join(tmpdir(),'telto-order-'))
  const dir=join(storage,'teltocharge')
  let server,socket,binding,outlet,disconnected,elapsed=0,seq=0,stopReply='Accepted'
  t.after(()=>{
    socket?.terminate()
    server?.close()
    fs.rmSync(storage,{recursive:true,force:true})
  })
  fs.mkdirSync(dir,{mode:0o700})
  const config={mode:'manual',bindAddress:'127.0.0.1',port:9443}
  const identity='LAB-ORDERS',serial='LAB-EVC121',password=randomBytes(20)
  const passwordHash=createHash('sha256').update(password).digest('hex')
  const {key,cert,root:ca}=issueCertificate(config.bindAddress,storage)
  const save=(name,data)=>fs.writeFileSync(join(dir,name),data,{mode:0o600})
  save('key.pem',key)
  save('cert.pem',cert)
  save('root.pem',ca)
  save('connection.json',JSON.stringify({...config,setupVersion:1,identity,serial,passwordHash,
    nativeNoAuth:true,allowDefaultId:true,allowedTags:[]}))
  const start=Date.now()
  t.mock.method(Date,'now',()=>start+elapsed)
  t.mock.timers.enable({apis:['setInterval']})
  const replies=new Map(),commands=[]
  const stamp=(offset=0)=>new Date(Date.now()+offset).toISOString()
  const state=()=>server.station.read()
  const live=()=>JSON.parse(fs.readFileSync(join(dir,'live.json'),'utf8'))
  const store=()=>binding.recovery
  const settings={PlugAndChargeNoAuth:'2',StopTransactionOnInvalidId:'0'}
  async function connect(restart){
    if(socket){
      const down=new Promise(resolve=>{disconnected=resolve})
      const closed=once(socket,'close')
      socket.close()
      await Promise.all([closed,down])
      disconnected=undefined
      elapsed+=3000
    }
    if(!server || restart){
      server?.close()
      binding=readBinding(storage,config)
      const publishStatus=s=>{
        binding.publishStatus(s)
        if(s.error==='disconnected')disconnected?.()
      }
      server=openServer({...binding,port:0,clock:()=>elapsed,publishStatus},()=>{},
        {debug(){},info(){},warn(){},error(){}},s=>{outlet=homeValue(s,'on')})
    }
    const port=await server.ready
    const peer=new WebSocket('wss://127.0.0.1:'+port+'/ocpp/'+identity,'ocpp1.6',{
      ca,headers:{Authorization:'Basic '+Buffer.concat([Buffer.from(identity+':'),password]).toString('base64')},
      handshakeTimeout:3000})
    socket=peer
    peer.on('message',bytes=>{
      const [type,id,action,p]=JSON.parse(bytes.toString())
      if(type!==2){replies.set(id,[type,action]);return}
      let result
      if(action==='GetConfiguration'){
        result={configurationKey:p.key.filter(k=>Object.hasOwn(settings,k))
          .map(key=>({key,value:settings[key],readonly:false})),unknownKey:p.key.filter(k=>!Object.hasOwn(settings,k))}
      }else if(['TriggerMessage','ExtendedTriggerMessage'].includes(action)){
        result={status:'Rejected'}
      }else{
        commands.push([action,p])
        if(action==='RemoteStopTransaction' && ['InternalError','NotSupported'].includes(stopReply)){
          peer.send(JSON.stringify([4,id,stopReply,'',{}]))
          return
        }
        result={status:action==='RemoteStopTransaction'?stopReply:'Accepted'}
      }
      peer.send(JSON.stringify([3,id,result]))
    })
    await once(peer,'open')
  }
  // The second pong fences responses to server reads. Neither ping supplies
  // an OCPP heartbeat, fresh status, authorization or transaction evidence.
  async function sync(){
    for(let i=0;i<2;i++){
      const pong=once(socket,'pong',{signal:t.signal})
      socket.ping()
      await pong
    }
  }
  async function advance(seconds=1){
    for(let i=0;i<seconds;i++){
      elapsed+=1000
      t.mock.timers.tick(1000)
      await sync()
    }
  }
  async function call(action,data){
    const id='call-'+(++seq)
    socket.send(JSON.stringify([2,id,action,data]))
    await sync()
    const reply=replies.get(id)
    replies.delete(id)
    assert.equal(reply?.[0],3,action)
    return reply[1]
  }
  const status=(status,timestamp=stamp())=>call('StatusNotification',{connectorId:1,status,errorCode:'NoError',timestamp})
  const meter=(transactionId,power=0,energy=12345,timestamp=stamp())=>call('MeterValues',{connectorId:1,transactionId,
    meterValue:[{timestamp,sampledValue:[
      {measurand:'Power.Active.Import',context:'Sample.Periodic',unit:'W',value:String(power)},
      {measurand:'Energy.Active.Import.Register',context:'Sample.Periodic',unit:'Wh',value:String(energy)}]}]})
  const end=transactionId=>call('StopTransaction',{transactionId,meterStop:12345,reason:'Remote',timestamp:stamp()})
  const begin=()=>call('StartTransaction',{connectorId:1,idTag:'LAB-DEFAULT',meterStart:12345,timestamp:stamp()})
  async function restart(recreate=true){
    await connect(recreate)
    await advance(3)
    assert.ok(live().recognized && live().nativeActive)
    assert.equal(state().canStop,false)
  }
  async function clearPrevious(){
    await status('Preparing')
    await advance()
    const old=await begin()
    assert.equal(old.idTagInfo.status,'Accepted')
    await advance()
    await status('SuspendedEV')
    await advance()
    await end(old.transactionId)
    assert.ok(store().load().stoppedAt)
    await advance()
    await status('Available')
    await advance()
    await status('Preparing')
    assert.equal(store().load().stoppedAt,null)
    assert.equal(store().load().issued,null)
    assert.deepEqual(store().readHistory().ended,[old.transactionId])
    return old.transactionId
  }
  async function stopCurrent(id){
    assert.equal(state().canStop,true)
    assert.equal(outlet,true)
    assert.deepEqual(commands,[])
    const result=server.station.write(false).then(()=>true,()=>false)
    await sync()
    await advance()
    assert.deepEqual(commands,[['RemoteStopTransaction',{transactionId:id}]])
    await end(id)
    await advance()
    await status('Finishing')
    assert.equal(await result,true)
    assert.equal(live().session,false)
    assert.equal(outlet,false)
    assert.equal(store().load().issued,null)
    await restart()
    assert.equal(commands.length,1)
  }
  async function failedStop(id,reply){
    assert.equal(state().canStop,true)
    assert.equal(outlet,true)
    assert.deepEqual(commands,[])
    const prior=state().status
    stopReply=reply
    const outcome=server.station.write(false).then(()=>'success',err=>err.message)
    await sync()
    // No terminal event, even if the station acknowledged the request.
    await advance(8)
    assert.equal(await outcome,reply==='Rejected'?'rejected':reply==='NotSupported'?'unsupported':'unknown')
    assert.deepEqual(commands,[['RemoteStopTransaction',{transactionId:id}]])
    assert.equal(store().load().issued.id,id)
    if(prior==='Charging'){
      assert.equal(state().status,prior)
      assert.equal(outlet,true)
    }
  }
  async function blockedStop(){
    const result=server.station.write(false).then(()=>'success',err=>err.message)
    await advance(8)
    assert.deepEqual(commands,[])
    assert.equal(await result,'unconfirmed')
  }
  await connect()
  const boot=await call('BootNotification',{chargePointVendor:'Teltonika Energy',chargePointModel:'EVC121',
    chargePointSerialNumber:serial,firmwareVersion:'1.16.6'})
  assert.equal(boot.status,'Accepted')
  await advance(3)
  const damageRecord=(file='session')=>save(file+'.json','{"version":1,')
  return {storage,store,live,state,restart,clearPrevious,status,meter,advance,stamp,stopCurrent,failedStop,commands,damageRecord,begin,
    outlet:()=>outlet,blockedStop}
}

for(const pause of ['SuspendedEVSE','SuspendedEV']){
  for(const order of ['before','after','absent','prior']){
    const timing=order==='absent'?'withheld':order==='prior'?'from the prior socket':order+' sample four'
    test('Returning wallbox with '+pause+' status '+timing+' recovers a single Stop target',
      {timeout:15000},async t=>{
        const f=await fixture(t)
        const previous=await f.clearPrevious()
        const previousStamp=f.stamp()
        await f.restart()
        const id=previous===501?502:501
        if(order==='prior')await f.status(pause,previousStamp)
        // Same measurement and status timestamps regardless of delivery order.
        const source=f.stamp(44000)
        for(let i=0;i<8;i++){
          if(i===3 && order==='before'){
            await f.advance(14)
            await f.status(pause,source)
            await f.advance()
          }else if(i===4 && order==='after'){
            await f.advance()
            await f.status(pause,source)
            await f.advance(14)
          }else if(i)await f.advance(15)
          if(i===6 && (order==='before'||order==='after'))await f.status(pause)
          await f.meter(id)
          assert.equal(f.state().canStart,false)
          if(i<3)assert.equal(f.state().canStop,false)
        }
        assert.equal(f.state().canStop,true)
        assert.equal(f.store().load().issued.id,id)
        assert.equal(f.store().load().issued.inferred,true)
        assert.ok(f.live().session && f.live().recovered)
        assert.deepEqual(f.commands,[])
        // A socket reconnect is independent of the earlier process restart.
        await f.restart(false)
        await f.meter(id)
        assert.equal(f.state().canStop,false)
        await f.advance()
        await f.status(pause)
        await f.stopCurrent(id)
      })
  }
}

for(const which of ['empty','missing','damaged','ended','refused','damaged refusal']){
  test('Paused station reattachment with '+which+' record', {timeout:15000},async t=>{
    const f=await fixture(t)
    const id=which==='ended'?await f.clearPrevious():802
    if(which==='empty'||which==='refused'||which==='damaged refusal'){
      f.store().save({issued:null,stoppedAt:null,availableAt:null,hold:false})
      if(which!=='empty')f.store().saveRefusal({id,t:Date.now(),key:'1'.repeat(64)})
      if(which==='damaged refusal')f.damageRecord('refusal')
    }
    const recoverable=which==='empty'||which==='missing'
    await f.restart()
    if(which==='missing')assert.equal(f.store().load(),null)
    // A record that becomes unreadable after enrollment isn't a vacant slot.
    if(which==='damaged')f.damageRecord()
    await f.status('SuspendedEVSE')
    for(let i=0;i<8;i++){
      await f.advance(15)
      if(i===2 || i===6)await f.status('SuspendedEVSE')
      await f.meter(id)
      if(!recoverable||i<3)assert.equal(f.state().canStop,false)
    }
    assert.deepEqual(f.commands,[])
    if(which==='ended'){
      const entries=f.live().link.decisions.filter(r=>r.action==='MeterValues' && r.reason==='ended')
      assert.equal(entries.length,1,'Repeated reports for an ended ID share one decision')
    }
    if(recoverable)await f.stopCurrent(id)
    else if(which==='damaged')assert.throws(()=>f.store().load(),SyntaxError)
    else assert.ok(!f.store().load()?.issued)
  })
}

for(const id of [701,802]){
  test('Meter-only recovery after unchanged access '+(id===701?'excludes a declined ID':'permits a distinct ID'),
    {timeout:15000},async t=>{
      const f=await fixture(t)
      f.store().save({issued:null,stoppedAt:null,availableAt:null,hold:false})
      f.store().saveRefusal({id:701,t:Date.now(),key:'a'.repeat(64)})
      const setup=createSetup(f.storage)
      const revision=setup.state().revision
      setup.configure({confirm:true,revision,mode:'manual',nativeNoAuth:true,allowDefaultId:true,allowWaitingStart:false})
      await f.restart()
      for(let i=0;i<8;i++){
        if(i)await f.advance(15)
        await f.meter(id)
        if(id===701 || i<3)assert.equal(f.state().canStop,false)
      }
      assert.deepEqual(f.commands,[])
      if(id===701){
        assert.ok(!f.store().load().issued)
        await f.blockedStop()
      }else await f.stopCurrent(id)
      assert.equal(f.store().checkedRefusal().id,701)
    })
}

async function meterOnlySession(f){
  const previous=await f.clearPrevious()
  const id=previous===830?831:830
  await f.restart()
  // No connector status or StartTransaction after the process restart.
  for(let i=0;i<5;i++){
    if(i)await f.advance(15)
    await f.meter(id,7200,12345+30*i)
  }
  assert.equal(f.state().meterBacked,true)
  return id
}

test('Logging an unsuccessful refusal write cannot erase an in-memory exclusion', {timeout:15000},async t=>{
  const f=await fixture(t)
  await f.status('SuspendedEVSE')
  await f.meter(556)
  await f.advance()
  const write=t.mock.method(f.store(),'saveRefusal',()=>{throw Error('storage unavailable')})
  const request=await f.begin()
  assert.equal(request.idTagInfo.status,'Invalid')
  assert.equal(write.mock.callCount(),1)
  write.mock.restore()
  await f.restart(false)
  await f.status('SuspendedEV')
  for(let i=0;i<6;i++){
    await f.advance(15)
    await f.meter(request.transactionId)
  }
  assert.deepEqual(f.commands,[])
  assert.equal(f.state().canStop,false)
  assert.ok(!f.store().load()?.issued)
})

test('An inferred Stop rechecks the refusal file at dispatch', {timeout:15000},async t=>{
  const f=await fixture(t)
  await meterOnlySession(f)
  assert.equal(f.state().canStop,true)
  f.damageRecord('refusal')
  await f.blockedStop()
})

test('A delayed pair from before a failed Stop cannot restore control', {timeout:15000},async t=>{
  const f=await fixture(t)
  const id=await meterOnlySession(f)
  await f.advance()
  const before=f.stamp()
  await f.advance()
  await f.failedStop(id,'Accepted')
  await f.status('Charging',before)
  await f.meter(id,7200,12467,before)
  assert.equal(f.state().canStop,false)
  assert.equal(f.state().unconfirmed,'stop')
  await f.advance(5)
  await f.status('Charging')
  await f.meter(id,7200,12495)
  assert.equal(f.state().canStop,true)
  assert.deepEqual(f.commands,[['RemoteStopTransaction',{transactionId:id}]])
})

for(const ref of ['same','different']){
  test('Meter-only recovery after an unconfirmed Stop · '+ref+' transaction ID', {timeout:15000},async t=>{
    const f=await fixture(t)
    const id=await meterOnlySession(f)
    await f.failedStop(id,'Accepted')
    assert.equal(f.state().unconfirmed,'stop')
    assert.equal(f.state().canStop,false)
    const next=ref==='same'?id:id+1
    for(let i=0;i<6;i++){
      await f.advance(i?15:7)
      await f.meter(next,7200,12495+30*i)
      assert.equal(f.state().canStart,false)
      if(i<3||next!==id)assert.equal(f.state().canStop,false,'pre-Stop samples do not count')
    }
    assert.deepEqual(f.commands,[['RemoteStopTransaction',{transactionId:id}]])
    if(next===id){
      assert.equal(f.state().canStop,true)
      assert.equal(f.state().unconfirmed,undefined)
      assert.equal(f.state().inUse,true)
      assert.equal(f.outlet(),true)
      assert.equal(f.store().load().issued.id,id)
    }else assert.notEqual(f.store().load().issued?.id,next)
  })
}

for(const reply of ['Rejected','Accepted','NotSupported','InternalError']){
  test('Charging continues after '+reply+' Stop reply without StopTransaction', {timeout:15000},async t=>{
    const f=await fixture(t)
    const previous=await f.clearPrevious()
    const id=previous===802?803:802
    await f.restart()
    for(let i=0;i<6;i++){
      if(i)await f.advance(15)
      if(i===2)await f.status('Charging')
      await f.meter(id,7200,12345+30*i)
    }
    assert.equal(f.state().inUse,true)
    await f.failedStop(id,reply)
    await f.advance(6)
    await f.status('Charging')
    await f.advance()
    await f.meter(id,7200,12525)
    assert.equal(f.live().session,true)
    assert.equal(f.state().canStart,false)
    assert.equal(f.outlet(),true)
    assert.equal(f.state().inUse,true)
    assert.equal(f.store().load().issued.id,id)
    assert.equal(f.commands.length,1,'a new Stop requires another Home action')
    assert.equal(f.state().canStop,reply!=='NotSupported')
    assert.equal(f.state().unconfirmed,undefined)
  })
}
