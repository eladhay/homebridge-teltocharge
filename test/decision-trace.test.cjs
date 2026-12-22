'use strict'

const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {once}=require('node:events')
const fs=require('node:fs')
const {createHash,randomBytes}=require('node:crypto')
const source=process.env.TELTO_PACKAGE||join(__dirname,'..')
const {cleanHistory,connectionHistory}=require(join(source,'lib/diagnostics'))
const {Station}=require(join(source,'lib/station'))
const {nativeMode}=require(join(source,'lib/native'))
const {openServer}=require(join(source,'lib/server'))
const {issueCertificate}=require(join(source,'lib/certificates'))
const WebSocket=require('node:module').createRequire(join(source,'package.json'))('ws')

test('Decision history coalesces retries across reconnects and survives normal traffic',()=>{
  const h=connectionHistory(),first=h.socket(),next=h.socket()
  assert.match(first.decision('MeterValues','ended'),/ended/)
  assert.equal(first.decision('MeterValues','waiting'),undefined)
  assert.equal(next.decision('MeterValues','ended'),undefined)
  next.decision('Authorize','hold')
  next.decision('MeterValues','confirmed')
  next.decision('MeterValues','ended')
  for(let n=0;n<100;n++) next.incoming([2,'PRIVATE-'+n,'Heartbeat',{}])
  const data=h.snapshot()
  assert.equal(data.events.length,32)
  assert.deepEqual(data.decisions.map(r=>r.reason),['ended','hold','ended'])
  for(let n=0;n<30;n++) next.decision('MeterValues',n%2?'stale':'denied')
  assert.equal(h.snapshot().decisions.length,8)
  assert.equal(data.decisions.length,3)
})

test('Decision history accepts only local action and reason pairs, without raw fields',()=>{
  const at=Date.now(),row={at,action:'MeterValues',reason:'conflict'}
  const trace=cleanHistory({since:at,events:[],counts:{},decisions:[
    {...row,ref:123456789,idTag:'PRIVATE',raw:{message:'PRIVATE'}},
    {...row,action:['MeterValues']},{...row,action:'PRIVATE'},{...row,reason:'__proto__'},
    {...row,reason:'after-stop'},{...row,reason:['conflict']},{...row,at:at-1},{...row,at:at+60000}
  ]})
  assert.deepEqual(trace.decisions,[row])
  const h=connectionHistory(),socket=h.socket()
  for(const reason of ['PRIVATE','__proto__','toString',undefined,null,{},['permission']])
    assert.equal(socket.decision('Authorize',reason),undefined)
  assert.equal(h.snapshot().decisions,undefined)
})

test('Station describes the actual refusal, a retransmission and the next clean request independently',()=>{
  let elapsed=0,id=0,seq=0
  const s=new Station({serial:'SAMPLE',manual:true,plugAndCharge:true,
    now:()=>1800000000000+elapsed,clock:()=>elapsed,makeTransaction:()=>++id})
  s.attach(()=>assert.fail('no commands'))
  s.beginConnection(true,false)
  s.defaultIdCurrent=()=>true
  const call=(action,p,key='test'+(++seq))=>s.receive([2,key,action,p])[2]
  const preparing=()=>call('StatusNotification',{connectorId:1,timestamp:s.iso(),errorCode:'NoError',status:'Preparing'})
  const start=()=>({connectorId:1,timestamp:s.iso(),meterStart:2,idTag:'LOCAL'})
  elapsed+=1000
  preparing()
  const first=call('StartTransaction',start())
  assert.equal(first.idTagInfo.status,'Accepted')
  assert.equal(s.accessDecision,undefined)
  assert.equal(call('Authorize',{idTag:'LOCAL'}).idTagInfo.status,'Invalid')
  assert.equal(s.accessDecision,'existing')
  elapsed+=1000
  call('StopTransaction',{transactionId:first.transactionId,timestamp:s.iso(),meterStop:2})
  elapsed+=1000
  preparing()
  const attempt=start(),refusal=call('StartTransaction',attempt,'again')
  assert.equal(refusal.idTagInfo.status,'Invalid')
  assert.equal(s.accessDecision,'after-stop')
  assert.deepEqual(call('StartTransaction',attempt,'again'),refusal)
  assert.equal(s.accessDecision,'duplicate')
  call('Heartbeat',{})
  assert.equal(s.accessDecision,undefined)
  assert.equal(s.transaction,null)
})

test('A queued authorization can expire before Station dispatch, with no invented Start',()=>{
  let ms=0
  const h=connectionHistory(),frames=[]
  const s={verified:true,clock:()=>ms,read:()=>({status:'Preparing'})}
  const n=nativeMode({manual:true,nativeNoAuth:true,allowDefaultId:true},s,
    frame=>frames.push(frame),{info(){},warn(){}},()=>assert.fail('no dispatch'),h.socket().decision)
  n.boot()
  n.tick()
  const packet=[2,'PRIVATE','Authorize',{idTag:'PRIVATE'}]
  assert.equal(n.defer(packet),true)
  assert.equal(h.snapshot().decisions,undefined)
  ms=12000
  n.tick()
  assert.equal(n.defer(packet),true)
  assert.deepEqual(h.snapshot().decisions.map(r=>r.reason),['expired','duplicate'])
  assert.doesNotMatch(JSON.stringify(h.snapshot()),/PRIVATE/)
  assert.deepEqual(frames.map(f=>f[2]),['GetConfiguration','SecurityError','SecurityError'])
})

test('A bound listener reports one de-identified reason per refusal transition', {timeout:25000},async t=>{
  const dir=fs.mkdtempSync(join(require('node:os').tmpdir(),'decision-'))
  const host='127.0.0.1',identity='PRIVATE-ID',serial='PRIVATE-SERIAL'
  const secret=randomBytes(20),hash=createHash('sha256').update(secret).digest()
  const headers={Authorization:'Basic '+Buffer.concat([Buffer.from(identity+':'),secret]).toString('base64')}
  const {key,cert,root:ca}=issueCertificate(host,dir)
  const logs=[],collect=line=>logs.push(line)
  let state,w
  t.mock.timers.enable({apis:['setInterval']})
  const bridge=openServer({host,port:0,identity,serial,hash,key,cert,allowedTags:[],manual:true,
    publishStatus(s){state=s}},()=>{},{info:collect,warn:collect,error:collect,debug:collect})
  t.after(()=>{
    w?.terminate()
    bridge.close()
    fs.rmSync(dir,{recursive:true,force:true})
  })
  const port=await bridge.ready
  w=new WebSocket('wss://'+host+':'+port+'/ocpp/'+identity,'ocpp1.6',{ca,headers,handshakeTimeout:3000})
  await once(w,'open')
  let seq=0
  async function call(action,p) {
    const next=once(w,'message')
    w.send(JSON.stringify([2,'PRIVATE-'+(++seq),action,p]))
    return JSON.parse((await next)[0].toString())[2]
  }
  await call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',chargePointSerialNumber:serial})
  await call('StatusNotification',{connectorId:1,status:'Preparing',errorCode:'NoError',timestamp:new Date().toISOString()})
  for(let i=0;i<10;i++) assert.equal((await call('Authorize',{idTag:'PRIVATE-TAG'})).idTagInfo.status,'Invalid')
  assert.equal(state.link.counts.authDenied,10)
  assert.deepEqual(state.link.decisions.map(r=>[r.action,r.reason]),[['Authorize','permission']])
  assert.equal(logs.filter(m=>m.includes('No matching access permission')).length,1)
  const visible=JSON.stringify([logs,state.link])
  for(const value of ['PRIVATE',headers.Authorization,secret.toString('hex')]) assert.ok(!visible.includes(value))
})
