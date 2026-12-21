'use strict'

// One synthetic wallbox. TLS, HTTP auth, the OCPP dispatcher and durable
// history are real. "restart" recreates all listener objects from disk.
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {join,resolve}=require('node:path')
const {once,on}=require('node:events')
const {createHash,randomBytes}=require('node:crypto')
const source=resolve(process.env.TELTO_PACKAGE||join(__dirname,'..'))
const WebSocket=require('node:module').createRequire(join(source,'package.json'))('ws')
const {issueCertificate}=require(join(source,'lib/certificates'))
const {readBinding,openServer}=require(join(source,'lib/server'))
const {homeValue}=require(join(source,'lib/station'))

async function charger(t,{idle=false,firstCheck=false}={}) {
  const storage=fs.mkdtempSync(join(require('node:os').tmpdir(),'one-charger-'))
  const dir=join(storage,'teltocharge')
  let server,binding,ws,inbox,disconnected,outlet,expected
  t.after(async()=>{
    await inbox?.return()
    ws?.terminate()
    server?.close()
    fs.rmSync(storage,{recursive:true,force:true})
  })
  fs.mkdirSync(dir,{mode:0o700})
  const config={mode:'manual',bindAddress:'127.0.0.1',port:9443}
  const identity='LAB-ONE',serial='LAB-EVC121'
  let password
  const {key,cert,root:ca}=issueCertificate(config.bindAddress,storage)
  const write=(name,data)=>fs.writeFileSync(join(dir,name),data,{mode:0o600})
  write('key.pem',key);write('cert.pem',cert);write('root.pem',ca)
  function rotate() {
    password=randomBytes(20)
    const passwordHash=createHash('sha256').update(password).digest('hex')
    write('connection.json',JSON.stringify({...config,setupVersion:1,identity,serial,passwordHash,
      nativeNoAuth:true,allowDefaultId:true,allowedTags:[]}))
  }
  rotate()
  // Use a known millisecond offset to distinguish a precise earlier report
  // from a wallbox that represents timestamps at whole-second precision.
  const epoch=Math.floor(Date.now()/1000)*1000+500
  const commands=[],settings={PlugAndChargeNoAuth:'2',StopTransactionOnInvalidId:'0'}
  let elapsed=0,seq=0
  t.mock.method(Date,'now',()=>epoch+elapsed)
  t.mock.timers.enable({apis:['setInterval']})
  const stamp=()=>new Date(Date.now()).toISOString()
  const state=()=>server.station.read()
  const live=()=>JSON.parse(fs.readFileSync(join(dir,'live.json'),'utf8'))
  const stored=()=>binding.recovery.load()
  const ended=()=>binding.recovery.readHistory()?.ended||[]
  const send=frame=>ws.send(JSON.stringify(frame))
  const logger={info(){},warn(){},error(){},debug(){}}
  async function connect(restart=false) {
    if(!server || restart){
      server?.close()
      binding=readBinding(storage,config)
      function publishStatus(s) {
        binding.publishStatus(s)
        if(s.error==='disconnected')disconnected?.()
      }
      server=openServer({...binding,port:0,clock:()=>elapsed,publishStatus},()=>{},logger,
        state=>{outlet=homeValue(state,'on')})
    }
    const port=await server.ready
    ws=new WebSocket('wss://127.0.0.1:'+port+'/ocpp/'+identity,'ocpp1.6',
      {ca,headers:{Authorization:'Basic '+Buffer.concat([Buffer.from(identity+':'),password]).toString('base64')},
        handshakeTimeout:2500})
    inbox=on(ws,'message',{signal:AbortSignal.timeout(10000)})
    await once(ws,'open')
  }
  async function disconnect() {
    const down=new Promise(resolve=>{disconnected=resolve})
    const closed=once(ws,'close')
    ws.close()
    await Promise.all([down,closed])
    disconnected=null
    await inbox.return()
    elapsed+=3000
  }
  async function call(action,payload={},{error,beforeModeReply}={}) {
    const id='station-'+(++seq)
    send([2,id,action,payload])
    for(;;){
      const {value}=await inbox.next()
      const [type,ref,kind,data]=JSON.parse(value[0].toString())
      if(type!==2){
        if(error) {
          assert.deepEqual([type,ref,kind],[4,id,error],action+' must be refused before identification')
          return
        }
        assert.deepEqual([type,ref],[3,id],action+' received '+(type===3?'result':kind))
        return kind
      }
      if(kind==='GetConfiguration'){
        const known=data.key.filter(key=>Object.hasOwn(settings,key))
        if(known.includes('PlugAndChargeNoAuth'))beforeModeReply?.()
        send([3,ref,{configurationKey:known.map(key=>({key,value:settings[key],readonly:false})),
          unknownKey:data.key.filter(key=>!known.includes(key))}])
      }else if(kind==='TriggerMessage'){
        // A reconnect does not imply a reboot. A boot probe cannot help.
        send([3,ref,{status:'NotImplemented'}])
      }else{
        assert.equal(kind,expected?.kind,'unrequested command or replay: '+kind)
        if(expected.on){
          assert.equal(data.connectorId,1)
          assert.ok(data.idTag && data.idTag!=='LAB-DEFAULT')
        }else assert.equal(data.transactionId,expected.id)
        commands.push({kind,data})
        expected=null
        send([3,ref,{status:'Accepted'}])
      }
    }
  }
  async function advance(seconds=1) {
    for(let i=0;i<seconds;i++){
      elapsed+=1000
      t.mock.timers.tick(1000)
      await call('Heartbeat')
    }
    // The first heartbeat can cross a GetConfiguration triggered by the
    // timer. This FIFO barrier makes the peer consume our reply before we
    // inspect mode, without advancing either clock or faking a connector.
    await call('Heartbeat')
  }
  const status=value=>call('StatusNotification',{connectorId:1,status:value,errorCode:'NoError',timestamp:stamp()})
  const sample=(transactionId,time=stamp())=>call('MeterValues',{connectorId:1,transactionId,
    meterValue:[{timestamp:time,sampledValue:[
      {measurand:'Power.Active.Import',unit:'W',value:'0',context:'Sample.Periodic'},
      {measurand:'Energy.Active.Import.Register',unit:'Wh',value:'12345',context:'Sample.Periodic'}]}]})
  const end=transactionId=>({transactionId,meterStop:12345,reason:'Remote',timestamp:stamp()})
  const authorize=idTag=>call('Authorize',{idTag})
  async function start(idTag) {
    assert.equal((await authorize(idTag)).idTagInfo.status,'Accepted')
    await advance()
    const result=await call('StartTransaction',{connectorId:1,idTag,meterStart:12345,timestamp:stamp()})
    assert.equal(result.idTagInfo.status,'Accepted')
    assert.equal(stored().issued.id,result.transactionId)
    await advance()
    await status('SuspendedEV')
    assert.equal(state().canStop,true)
    return result.transactionId
  }
  async function tap(on,id) {
    expected={on,id,kind:on?'RemoteStartTransaction':'RemoteStopTransaction'}
    const done=server.station.write(on).then(()=>true,()=>false)
    await call('Heartbeat')
    await call('Heartbeat')
    assert.equal(expected,null,'explicit write must emit exactly one command')
    return {done,data:commands.at(-1).data}
  }
  async function finish(id) {
    const {done}=await tap(false,id)
    await advance()
    await call('StopTransaction',end(id))
    await advance()
    await status('Finishing')
    assert.equal(await done,true)
    await advance(3)
    assert.equal(outlet,false)
    assert.equal(live().session,false)
    assert.equal(stored().issued,null)
    assert.ok(ended().includes(id))
  }
  async function identify() {
    const boot=await call('BootNotification',{chargePointVendor:'Teltonika Energy',chargePointModel:'EVC121',
      chargePointSerialNumber:serial,firmwareVersion:'1.16.6'})
    assert.equal(boot.status,'Accepted')
  }
  async function mismatchedBoot() {
    const closed=once(ws,'close')
    const boot=await call('BootNotification',{chargePointVendor:'Teltonika Energy',chargePointModel:'EVC121',
      chargePointSerialNumber:'LAB-OTHER',firmwareVersion:'1.16.6'})
    assert.equal(boot.status,'Rejected')
    assert.equal((await closed)[0],1008)
    await inbox.return()
    elapsed+=3000
  }
  function access(mode) {
    config.mode=mode
    const setting=JSON.parse(fs.readFileSync(join(dir,'connection.json'),'utf8'))
    const enabled=mode==='manual'
    write('connection.json',JSON.stringify({...setting,mode,setupRevision:randomBytes(16).toString('hex'),
      nativeNoAuth:enabled,allowDefaultId:enabled}))
  }
  await connect()
  if(firstCheck){
    await call('Authorize',{idTag:'LAB-DEFAULT'},{error:'SecurityError'})
    assert.equal(state().canStart,false)
    assert.equal(state().canStop,false)
  }
  await identify()
  await advance(2)
  assert.equal(live().nativeActive,true)
  await status('Preparing')
  await advance()
  let original
  if(!idle){
    original=await start('LAB-DEFAULT')
    await advance()
    await sample(original)
    assert.equal(outlet,true)
  }
  assert.deepEqual(commands,[])
  return {original,commands,call,advance,access,connect,disconnect,identify,status,sample,authorize,start,tap,finish,
    end,stored,ended,state,live,rotate,mismatchedBoot,stamp,outlet:()=>outlet,offline:seconds=>{elapsed+=seconds*1000},
    setMode:value=>{settings.PlugAndChargeNoAuth=value},
    refuseStart:()=>assert.rejects(server.station.write(true)),refuseStop:()=>assert.rejects(server.station.write(false))}
}

for(const mode of ['same listener','recreated listener from disk','control with new Boot']){
  const restart=mode==='recreated listener from disk',control=mode==='control with new Boot'
  test(mode+' accepts first queued Stop'+(control?'':' without another Boot')+' and permits a fresh Default ID authorization or explicit Home On',
    {timeout:15000},async t=>{
      const f=await charger(t)
      const interrupted=await f.tap(false,f.original)
      // The remote request was accepted, but Home cannot infer a successful
      // stop until the exact matching station event arrives after reconnect.
      await f.disconnect()
      assert.equal(await interrupted.done,false)
      const queued=f.end(f.original)
      f.offline(9)
      await f.connect(restart)
      if(control)await f.identify()
      assert.equal(f.state().canStop,false)
      assert.equal(f.state().canStart,false)
      assert.deepEqual(await f.call('StopTransaction',queued),{})
      await f.advance(2)
      assert.equal(f.state().canStart,false,'an end alone cannot authorize another Start')
      assert.equal(f.state().canStop,false)
      await f.status('Preparing')
      await f.advance(16)
      assert.equal(f.stored().issued,null)
      assert.deepEqual(f.ended(),[f.original])
      assert.equal(f.live().session,false)
      assert.equal(f.outlet(),false)
      assert.equal(f.state().canStart,true)
      assert.equal(f.state().canStop,false)
      assert.equal((await f.authorize('LAB-DEFAULT')).idTagInfo.status,'Accepted')
      assert.equal(f.stored().issued,null)
      assert.equal(f.live().session,false)
      assert.equal(f.state().canStop,false)
      assert.equal(f.commands.length,1)
      const home=await f.tap(true)
      const fresh=await f.start(home.data.idTag)
      assert.notEqual(fresh,f.original)
      assert.equal(await home.done,true)
      assert.equal(f.outlet(),true)
      // Even a fresh OCPP message ID does not make an old end current.
      assert.deepEqual(await f.call('StopTransaction',queued),{})
      assert.equal(f.stored().issued.id,fresh)
      assert.equal(f.state().canStop,true)
      await f.finish(fresh)
      assert.deepEqual(f.commands.map(c=>c.kind),['RemoteStopTransaction','RemoteStartTransaction','RemoteStopTransaction'])
      assert.deepEqual(f.ended(),[fresh,f.original])
    })
  test(mode+' requires both fresh active status and the issued meter ID before restoring Stop',
    {timeout:15000},async t=>{
      const f=await charger(t)
      await f.disconnect()
      f.offline(9)
      await f.connect(restart)
      if(control)await f.identify()
      assert.equal(f.state().canStop,false)
      await f.advance(2)
      if(restart)await f.status('SuspendedEV')
      else await f.sample(f.original)
      assert.equal(f.state().canStop,false)
      assert.equal(f.state().canStart,false)
      await f.advance()
      if(restart)await f.sample(f.original)
      else await f.status('SuspendedEV')
      await f.advance(2)
      assert.equal(f.state().canStop,true)
      assert.equal(f.state().canStart,false)
      assert.equal(f.outlet(),true)
      assert.equal(f.live().session,true)
      assert.deepEqual(f.commands,[])
      await f.finish(f.original)
      assert.equal(f.commands.length,1)
    })
}

test('a foreign queued end and meter ID cannot earn Stop or erase the real end history',
  {timeout:15000},async t=>{
    const f=await charger(t)
    const foreign=f.original===123456?123457:123456
    await f.disconnect()
    const queued=f.end(foreign)
    f.offline(9)
    await f.connect()
    await f.call('StopTransaction',queued)
    assert.equal(f.stored().issued.id,f.original)
    assert.deepEqual(f.ended(),[])
    await f.advance(2)
    await f.status('SuspendedEV')
    await f.advance()
    await f.sample(foreign)
    await f.advance(2)
    assert.equal(f.state().canStop,false)
    assert.equal(f.state().canStart,false)
    await f.refuseStop()
    await f.advance(2)
    assert.deepEqual(f.commands,[])
    assert.deepEqual(f.ended(),[])
  })

for(const reason of ['early mismatched Boot','later mismatched Boot','rotated password']){
  test(reason+' requires a real Boot on the next socket despite an exact saved ID',
    {timeout:15000},async t=>{
      const f=await charger(t)
      await f.disconnect()
      if(reason.includes('mismatched')){
        await f.connect()
        if(reason.startsWith('later')){
          await f.advance(2)
          await f.status('SuspendedEV')
          await f.sample(f.original)
          assert.equal(f.state().canStop,true)
        }
        await f.mismatchedBoot()
        assert.equal(f.state().canStop,false)
      }else if(reason==='rotated password')f.rotate()
      // Keep one listener on the early failure. For the other checks discard
      // all in-memory state so only the private records could authorize reuse.
      await f.connect(!reason.startsWith('early'))
      const blocked={error:'SecurityError'}
      await f.call('StopTransaction',f.end(f.original),blocked)
      await f.call('Authorize',{idTag:'LAB-DEFAULT'},blocked)
      await f.call('StatusNotification',{connectorId:1,status:'Preparing',errorCode:'NoError',timestamp:f.stamp()},blocked)
      assert.equal(f.live().identified,false)
      assert.equal(f.stored().issued.id,f.original)
      assert.deepEqual(f.ended(),[])
      assert.equal(f.state().canStart,false)
      assert.equal(f.state().canStop,false)
      await f.refuseStart()
      await f.refuseStop()
      assert.deepEqual(f.commands,[])
      await f.identify()
      await f.advance(2)
      assert.equal(f.live().identified,true)
      assert.equal(f.state().canStop,false,'boot alone cannot confirm the old session')
      assert.equal(f.stored().issued.id,f.original)
    })
}

test('pre-reconnect and undated active reports cannot replace current status or meter evidence',
  {timeout:15000},async t=>{
    const f=await charger(t)
    const previous=f.stamp()
    await f.disconnect()
    await f.connect()
    await f.advance(2)
    const row={connectorId:1,status:'SuspendedEV',errorCode:'NoError'}
    await f.sample(f.original)
    for(const positive of [{...row,timestamp:previous},row]){
      await f.call('StatusNotification',positive)
      assert.equal(f.state().status,'Unknown')
      assert.equal(f.state().canStop,false)
      assert.equal(f.live().session,false)
    }
    await f.sample(f.original,previous)
    await f.status('SuspendedEV')
    assert.equal(f.state().canStop,false,'a stale meter cannot join a fresh status')
    await f.sample(f.original,null)
    assert.equal(f.state().canStop,false,'an undated meter cannot join a fresh status')
    assert.deepEqual(f.commands,[])
    await f.advance()
    await f.sample(f.original)
    assert.equal(f.state().canStop,true)
    assert.equal(f.live().session,true)
  })

test('a recognized station can authorize only after mode confirmation and gains no Home authority from it',
  {timeout:15000},async t=>{
    const f=await charger(t,{idle:true,firstCheck:true})
    await f.disconnect()
    const stale=f.stamp()
    f.offline(5)
    await f.connect()
    let checked=0
    const beforeModeReply=()=>{
      checked++
      assert.equal(f.state().canStart,false)
      assert.equal(f.state().canStop,false)
      assert.equal(f.live().nativeActive,false)
    }
    const auth=await f.call('Authorize',{idTag:'LAB-DEFAULT'},{beforeModeReply})
    assert.equal(checked,1,'a new connection must re-read the mode')
    assert.equal(auth.idTagInfo.status,'Accepted')
    assert.equal(f.live().nativeActive,true)
    assert.equal(f.live().session,false)
    assert.equal(f.state().status,'Unknown')
    assert.equal(f.state().canStart,false)
    assert.equal(f.state().canStop,false)
    assert.deepEqual(f.commands,[])
    // An undated or stale connector observation cannot supply missing
    // evidence or reuse the pre-status grant after the sequence changes.
    const row={connectorId:1,status:'Preparing',errorCode:'NoError'}
    for(const old of [{...row,timestamp:stale},row]){
      await f.call('StatusNotification',old)
      assert.equal(f.state().status,'Unknown')
      assert.equal(f.state().canStart,false)
      assert.equal((await f.authorize('LAB-DEFAULT')).idTagInfo.status,'Invalid')
    }
    await f.refuseStart()
    const unsolicited=await f.call('StartTransaction',{connectorId:1,idTag:'LAB-DEFAULT',meterStart:12345,timestamp:f.stamp()})
    assert.equal(unsolicited.idTagInfo.status,'Invalid')
    assert.equal(f.live().session,false)
    assert.equal(f.state().canStop,false)
    assert.deepEqual(f.commands,[])
    await f.disconnect()
    await f.connect()
    await f.status('Preparing')
    assert.equal(f.state().canStart,false,'the old connection’s mode must not leak')
    await f.refuseStart()
    const allowed=await f.call('Authorize',{idTag:'LAB-DEFAULT'},{beforeModeReply})
    assert.equal(checked,2)
    assert.equal(allowed.idTagInfo.status,'Accepted')
    assert.equal(f.live().nativeActive,true)
    assert.equal(f.live().session,false)
    assert.equal(f.state().canStop,false)
    assert.deepEqual(f.commands,[])
  })

test('a deferred Default ID request is denied when the current mode read says disabled',
  {timeout:15000},async t=>{
    const f=await charger(t,{idle:true})
    await f.disconnect()
    f.setMode('0')
    await f.connect()
    await f.status('Preparing')
    let reads=0
    await f.call('Authorize',{idTag:'LAB-DEFAULT'},{error:'SecurityError',beforeModeReply(){
      reads++
      assert.equal(f.state().canStart,false)
      assert.equal(f.state().canStop,false)
    }})
    assert.equal(reads,1)
    assert.equal(f.live().nativeActive,false)
    assert.equal((await f.authorize('LAB-DEFAULT')).idTagInfo.status,'Invalid')
    assert.equal(f.live().session,false)
    assert.deepEqual(f.commands,[])
  })

test('a precise Preparing from just before reconnect cannot grant Start in the same second',
  {timeout:15000},async t=>{
    const f=await charger(t,{idle:true})
    await f.disconnect()
    const stale=new Date(Date.now()-225).toISOString()
    await f.connect()
    await f.call('StatusNotification',{connectorId:1,status:'Preparing',errorCode:'NoError',timestamp:stale})
    await f.advance(2)
    assert.equal(f.state().canStart,false)
    assert.equal((await f.authorize('LAB-DEFAULT')).idTagInfo.status,'Invalid')
    await f.status('Preparing')
    assert.equal(f.state().canStart,true)
    assert.deepEqual(f.commands,[])
  })

test('a precise Available from before reconnect cannot erase the issued ID ahead of a queued Stop',
  {timeout:15000},async t=>{
    const f=await charger(t)
    await f.disconnect()
    const queued=f.end(f.original)
    f.offline(5)
    const stale=new Date(Date.now()-225).toISOString()
    await f.connect()
    await f.call('StatusNotification',{connectorId:1,status:'Available',errorCode:'NoError',timestamp:stale})
    assert.equal(f.stored().issued?.id,f.original)
    assert.equal(f.state().status,'Unknown')
    await f.call('StopTransaction',queued)
    await f.advance(2)
    await f.status('Preparing')
    assert.deepEqual(f.ended(),[f.original])
    assert.equal(f.state().canStart,true)
    assert.equal(f.state().canStop,false)
    assert.deepEqual(f.commands,[])
  })

test('An exact Default ID retry after listener restart repeats only the receipt before the first status',
  {timeout:15000},async t=>{
    const f=await charger(t)
    const retry={connectorId:1,idTag:'LAB-DEFAULT',meterStart:12345,
      timestamp:new Date(f.stored().issued.t).toISOString()}
    await f.disconnect()
    await f.connect(true)
    await f.advance(2)
    assert.equal(f.live().nativeActive,true)
    const prior=f.stored()
    const early=await f.call('StartTransaction',retry)
    assert.equal(early.transactionId,f.original)
    assert.equal(early.idTagInfo.status,'Accepted')
    assert.deepEqual(await f.call('StartTransaction',retry),early)
    assert.deepEqual(f.stored(),prior)
    assert.equal(f.live().session,false)
    assert.equal(f.state().canStop,false)
    await f.status('SuspendedEV')
    const same=await f.call('StartTransaction',retry)
    assert.equal(same.transactionId,f.original)
    assert.equal(f.state().canStop,false)
    await f.sample(f.original)
    assert.equal(f.state().canStop,true)
    assert.deepEqual(f.commands,[])
  })

for(const reason of ['mode','expired','changed event','station unavailable']){
  test('An early receipt retry cannot override '+reason,{timeout:15000},async t=>{
    const f=await charger(t)
    const retry={connectorId:1,idTag:'LAB-DEFAULT',meterStart:12345,
      timestamp:new Date(f.stored().issued.t).toISOString()}
    await f.disconnect()
    if(reason==='mode')f.setMode('1')
    if(reason==='expired')f.offline(30)
    if(reason==='changed event')retry.meterStart++
    await f.connect(true)
    await f.advance(2)
    if(reason==='station unavailable')await f.call('StatusNotification',{connectorId:0,status:'Unavailable',
      errorCode:'NoError',timestamp:new Date(Date.now()-2500).toISOString()})
    const result=await f.call('StartTransaction',retry)
    assert.equal(result.idTagInfo.status,'Invalid')
    assert.equal(f.stored().issued.id,f.original)
    assert.equal(f.state().canStop,false)
    assert.equal(f.live().session,false)
    assert.deepEqual(f.commands,[])
  })
}

for(const second of ['same listener','new process','new process and status','changed id','expired','contradiction']){
  test('Two consecutive disconnects preserve only a bounded exact end · '+second,{timeout:15000},async t=>{
    const f=await charger(t)
    const end=f.end(f.original)
    await f.disconnect()
    await f.connect()
    await f.advance(2)
    await f.status('Preparing')
    assert.equal(f.stored().hold,true)
    if(second==='contradiction')await f.status('Charging')
    await f.disconnect()
    f.offline(second==='expired'?125:4)
    await f.connect(second!=='same listener')
    await f.advance(2)
    assert.equal(f.live().recognized,true)
    assert.equal(f.state().canStop,false)
    assert.equal(f.state().canStart,false)
    if(second==='new process and status')await f.status('Preparing')
    if(second==='changed id')end.transactionId+=1
    await f.call('StopTransaction',end)
    assert.equal(f.state().canStop,false)
    assert.equal(f.state().canStart,false)
    await f.advance(2)
    await f.status('Preparing')
    const closed=!['expired','changed id','contradiction'].includes(second)
    assert.equal(f.stored().hold,!closed)
    assert.equal(f.state().canStart,closed)
    assert.deepEqual(f.ended(),closed?[f.original]:[])
    assert.deepEqual(f.commands,[])
  })
}
test('An old Start retry retains its ID after recovering the same paused session',async t=>{
  const f=await charger(t)
  const retry={connectorId:1,idTag:'LAB-DEFAULT',meterStart:12345,
    timestamp:new Date(f.stored().issued.t).toISOString()}
  await f.disconnect()
  f.offline(32)
  await f.connect(true)
  await f.advance(2)
  await f.status('SuspendedEV')
  await f.sample(f.original)
  assert.equal(f.state().canStop,true)
  const receipt=await f.call('StartTransaction',retry)
  assert.equal(receipt.transactionId,f.original)
  assert.equal(receipt.idTagInfo.status,'Invalid')
  assert.equal(f.state().canStop,true)
  assert.deepEqual(f.commands,[])
})

test('Disk restart without Boot rejects an end older than the last active sample, with the same ID',
  {timeout:15000},async t=>{
    const f=await charger(t)
    const stale=f.end(f.original)
    await f.advance(12)
    await f.sample(f.original)
    const real=f.end(f.original)
    await f.disconnect()
    await f.connect(true)
    await f.call('StopTransaction',stale)
    assert.equal(f.live().recognized,true)
    assert.equal(f.stored().issued.id,f.original)
    assert.equal(f.state().canStop,false)
    await f.call('StopTransaction',real)
    await f.advance(2)
    await f.status('Preparing')
    assert.deepEqual(f.ended(),[f.original])
    assert.equal(f.state().canStart,true)
    assert.deepEqual(f.commands,[])
  })


test('Long absence preserves enrollment but cannot revive expired session control',{timeout:15000},async t=>{
  const f=await charger(t)
  await f.disconnect()
  f.offline(60*24*3600)
  await f.connect(true)
  await f.advance(3)
  assert.equal(f.live().recognized,true)
  assert.equal(f.state().canStart,false)
  assert.equal(f.state().canStop,false)
  await f.status('SuspendedEV')
  await f.sample(f.original)
  assert.equal(f.state().canStop,false)
  await f.refuseStop()
  assert.deepEqual(f.commands,[])
})


test('Inspection and manual share registration only, with fresh settings at each listener',async t=>{
  const f=await charger(t,{idle:true})
  await f.disconnect()
  f.access('inspect')
  await f.connect(true)
  await f.advance(2)
  assert.equal(f.live().recognized,true)
  await f.status('Preparing')
  await f.refuseStart()
  await f.refuseStop()
  await f.identify()
  await f.status('Available')
  await f.disconnect()
  f.access('manual')
  await f.connect(true)
  await f.advance(2)
  assert.equal(f.live().recognized,true)
  assert.equal(f.live().nativeActive,true)
  assert.equal(f.state().canStart,false)
  assert.equal(f.state().canStop,false)
  await f.status('Preparing')
  await f.advance(2)
  assert.equal(f.state().canStart,true)
  assert.deepEqual(f.commands,[])
})
