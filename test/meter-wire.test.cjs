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

test('An authenticated OCPP connection can enable, sample and reverse reporting without vehicle commands',{timeout:35000},async t=>{
  const storage=fs.mkdtempSync(join(tmpdir(),'telto-monitor-wire-'))
  const dir=join(storage,'teltocharge')
  fs.mkdirSync(dir,{mode:0o700})
  const host='127.0.0.1'
  const identity='RECOVERY-STATION', serial='RECOVERY-SERIAL', idTag='LAB-CARD'
  const password=randomBytes(20).toString('hex')
  const passwordHash=createHash('sha256').update(password).digest('hex')
  const config={mode:'manual',bindAddress:host,port:9443}
  const save=(name,data)=>fs.writeFileSync(join(dir,name),data,{mode:0o600})
  const logs=[],record=line=>logs.push(line)
  let server,ws,frames,port,sequence=0
  const snapshots=[],reports=[]
  t.after(()=>{
    ws?.terminate()
    server?.close()
    fs.rmSync(storage,{recursive:true,force:true})
  })
  const {cert,key,root}=issueCertificate(host,storage)
  save('cert.pem',cert)
  save('key.pem',key)
  save('connection.json',JSON.stringify({...config,identity,serial,passwordHash,allowedTags:[idTag]}))
  async function launch() {
    // Ask the OS for an unused port on loopback in this disposable fixture.
    const binding=readBinding(storage,config)
    function publishStatus(data) {
      reports.push(data)
      binding.publishStatus(data)
    }
    server=openServer({...binding,port:0,publishStatus,readOfflineSettings:false},()=>{},{info:record,warn:record,error:record})
    port=await server.ready
    assert.equal(live().recovered,false)
  }
  const send=frame=>ws.send(JSON.stringify(frame))
  async function next() {
    const {value}=await frames.next()
    return JSON.parse(value[0].toString())
  }
  function live() {
    const data=JSON.parse(fs.readFileSync(join(dir,'live.json'),'utf8'))
    assert.equal(data.recovered,reports.at(-1).recovered)
    snapshots.push(data)
    return data
  }
  async function call(action,payload,id='mock-'+(++sequence)) {
    send([2,id,action,payload])
    const reply=await next()
    assert.deepEqual(reply.slice(0,2),[3,id])
    live()
    return reply[2]
  }
  const stamp=()=>new Date().toISOString()
  const status=(status,time=stamp())=>call('StatusNotification',{connectorId:1,status,errorCode:'NoError',
    timestamp:time,info:'PRIVATE-FRAME'})
  async function connect() {
    ws=new WebSocket('wss://'+host+':'+port+'/ocpp/'+identity,'ocpp1.6',
      {ca:root,auth:identity+':'+password,handshakeTimeout:2500})
    await once(ws,'open')
    frames=on(ws,'message',{signal:AbortSignal.timeout(30000)})
    const result=await call('BootNotification',{chargePointVendor:'Teltonika Energy',
      chargePointModel:'TeltoCharge_EVC121',chargePointSerialNumber:serial})
    assert.equal(result.status,'Accepted')
  }
  const {createOnboarding}=require(join(source,'lib/onboarding'))
  const configPath=join(storage,'config.json')
  fs.writeFileSync(configPath,JSON.stringify({platforms:[{...config,platform:'TeltoCharge',
    _bridge:{username:'02:10:AB:BB:CC:77'}}]}))
  const ui=createOnboarding(storage,configPath)
  function approve(action){
    const {hostRevision,revision,live}=ui['/state']()
    ui['/meter']({action,hostRevision,revision,meterRevision:live.meterRevision,confirm:true})
  }
  await launch()
  await connect()
  await status('Preparing')
  await call('Authorize',{idTag})
  const {transactionId}=await call('StartTransaction',{connectorId:1,idTag,meterStart:1,timestamp:stamp()})
  await status('SuspendedEV')
  const sample=async(id,watts,time=stamp(),callId)=>call('MeterValues',{connectorId:1,transactionId:id,meterValue:[{
    timestamp:time,sampledValue:[{value:String(watts),measurand:'Power.Active.Import',unit:'W'},{value:'1234'}]}]},callId)
  await sample(transactionId,0)
  assert.equal(ui['/state']().live.meter,null)
  const initial={MeterValueSampleInterval:'3600',MeterValuesSampledData:'Energy.Active.Import.Register'}
  const actual={...initial}
  async function set(action,order) {
    approve(action)
    for(const field of [...order,null]){
      const get=await next()
      assert.equal(get[2],'GetConfiguration')
      assert.deepEqual(get[3].key.sort(),Object.keys(initial).sort())
      send([3,get[1],{configurationKey:Object.entries(actual).map(([key,value])=>({key,value,readonly:false}))}])
      if(!field)break
      const write=await next()
      assert.equal(write[2],'ChangeConfiguration')
      assert.equal(write[3].key,field)
      assert.ok(fs.existsSync(join(dir,'meter-original.json')))
      actual[field]=write[3].value
      send([3,write[1],{status:'Accepted'}])
    }
    await call('Heartbeat',{})
  }
  await set('enable',['MeterValuesSampledData','MeterValueSampleInterval'])
  assert.equal(actual.MeterValueSampleInterval,'15')
  assert.equal(actual.MeterValuesSampledData.split(',').length,6)
  assert.equal(live().reporting.state,'enabled')
  await sample(transactionId,0)
  assert.equal(ui['/state']().live.meter.powerW,0)
  await status('Charging')
  assert.equal(live().meter,null)
  const priorSample=stamp()
  await sample(transactionId,7400,priorSample,'first-report')
  assert.equal(ui['/state']().live.meter.powerW,7400)
  await sample(transactionId+1,50)
  assert.notEqual(live().meter?.powerW,50)
  // Even a recent delayed packet cannot cross a connector-state boundary.
  await new Promise(resolve=>setTimeout(resolve,5))
  // Whole-second wallbox stamps can coincide with the last power reading.
  await status('SuspendedEV',priorSample)
  assert.equal(live().meter,null)
  await sample(transactionId,7400,priorSample,'first-report')
  assert.equal(live().meter,null)
  await sample(transactionId,7400,priorSample)
  assert.equal(live().meter,null)
  await sample(transactionId,0)
  assert.equal(live().meter.powerW,0)
  await set('restore',['MeterValueSampleInterval','MeterValuesSampledData'])
  assert.deepEqual(actual,initial)
  assert.equal(live().meter,null)
  assert.equal(live().monitoring,false)
  assert.equal(live().reporting.state,'restored')
  assert.equal(live().canStop,true)
  assert.equal(fs.existsSync(join(dir,'meter-original.json')),false)
  assert.doesNotMatch(JSON.stringify([logs,reports]),/PRIVATE-FRAME|LAB-CARD|RECOVERY-SERIAL|RemoteStartTransaction|RemoteStopTransaction|transactionId|sampledValue/)
})
