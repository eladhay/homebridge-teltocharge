'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {once}=require('node:events')
const {join}=require('node:path')
const fs=require('node:fs')
const https=require('node:https')
const {createHash,randomBytes}=require('node:crypto')
const {setTimeout:wait}=require('node:timers/promises')
const source=process.env.TELTO_PACKAGE||join(__dirname,'..')
const WebSocket=require('node:module').createRequire(join(source,'package.json'))('ws')
const {openServer}=require(join(source,'lib/server'))
const {issueCertificate}=require(join(source,'lib/certificates'))
test('See a timeout, immediate reconnect, rejected upgrade and TLS failure without collecting credentials', {timeout:25000},async t=>{
  const dir=fs.mkdtempSync(join(require('node:os').tmpdir(),'lab-'))
  const host='127.0.0.1',identity='SIM-ONLY',serial='LAB-SERIAL'
  const secret=randomBytes(20),hash=createHash('sha256').update(secret).digest()
  const headers={Authorization:'Basic '+Buffer.concat([Buffer.from(identity+':'),secret]).toString('base64')}
  const {key,cert,root:ca}=issueCertificate(host,dir)
  let marked=false,state,elapsed=0
  const peers=[],logs=[]
  const capture=line=>logs.push(line)
  t.mock.timers.enable({apis:['setInterval']})
  const bridge=openServer({host,port:0,identity,serial,hash,key,cert,allowedTags:[],manual:false,
    recovery:{recognition:{remember(){marked=true},forget(){marked=false},matches(){return marked}},
      load(){return {issued:null,stoppedAt:null,hold:false}},save(){}},
    clock:()=>elapsed,publishStatus(s){state=s}},()=>{},
    {info:capture,error:capture,warn:capture,debug:capture})
  t.after(()=>{
    for(const p of peers)if(p.readyState!==WebSocket.CLOSED)p.terminate()
    bridge.close()
    fs.rmSync(dir,{recursive:true,force:true})
  })
  const port=await bridge.ready
  const path='/ocpp/'+identity
  async function connect(suffix=''){
    const w=new WebSocket('wss://'+host+':'+port+path+suffix,'ocpp1.6',
      {ca,headers,autoPong:false,handshakeTimeout:2000,maxVersion:'TLSv1.2'})
    peers.push(w)
    await once(w,'open')
    return w
  }
  async function call(w,id,name,data){
    const reply=once(w,'message',{signal:AbortSignal.timeout(2000)})
    w.send(JSON.stringify([2,id,name,data]))
    const frame=JSON.parse((await reply)[0])
    assert.deepEqual(frame.slice(0,2),[3,id])
    return frame[2]
  }
  function request(extra={}){
    return new Promise((resolve,reject)=>{
      const query=https.get({host,port,path,ca,agent:false,maxVersion:'TLSv1.2',...extra},res=>{
        res.resume()
        res.once('end',()=>resolve(res.statusCode))
      })
      query.once('error',reject)
    })
  }
  function tick(seconds){
    for(let i=0;i<seconds;i++){elapsed+=1000;t.mock.timers.tick(1000)}
  }
  const first=await connect()
  const boot=await call(first,'1','BootNotification',{chargePointVendor:'Teltonika',
    chargePointModel:'EVC121',chargePointSerialNumber:serial})
  assert.equal(boot.status,'Accepted')
  assert.equal(marked,true)
  assert.deepEqual(state.link.events.slice(0,5).map(x=>x.stage),['tcp','tls','upgrade','accepted','boot'])
  tick(30)
  assert.equal(state.authenticated,true)
  assert.equal(bridge.station.transportUncertain,true)
  await assert.rejects(connect(),/409/)
  assert.equal(state.error,undefined)
  const oldClose=once(first,'close')
  tick(15)
  assert.equal(state.authenticated,false)
  assert.equal(state.error,'disconnected')
  assert.equal(state.listening,true)
  assert.equal(logs.filter(s=>s.includes('closed: heartbeat timeout')).length,1)
  const next=await connect()
  await oldClose
  await call(next,'2','Heartbeat',{})
  assert.equal(state.authenticated,true)
  assert.equal(state.recognized,true)
  assert.equal(state.error,undefined)
  for (const [key,n] of Object.entries({tcp:3,upgrade:3,conflict:1,timeout:1,accepted:2,recognized:1,heartbeat:1}))
    assert.equal(state.link.counts[key],n,key)
  const end=once(next,'close')
  next.close()
  await end
  for(let i=0;i<30&&state.authenticated;i++)await wait(10)
  assert.equal(state.error,'disconnected')
  assert.equal(await request(),404)
  assert.equal(state.error,'disconnected')
  assert.equal(await request({headers:{...headers,Connection:'Upgrade',Upgrade:'websocket',
    'Sec-WebSocket-Protocol':'ocpp1.6','Sec-WebSocket-Version':'13'}}),400)
  assert.equal(state.error,'disconnected')
  await assert.rejects(request({ca:[]}),/certificate|issuer/i)
  // OpenSSL may report a peer abort before or after the client rejects
  // the server certificate. Neither result can authenticate the peer.
  await wait(25)
  assert.equal(state.authenticated,false)
  assert.ok(['disconnected','tls'].includes(state.error))
  await assert.rejects(connect('/'),/403/)
  assert.equal(state.error,'credentials')
  await assert.rejects(request({ciphers:'ECDHE-ECDSA-AES128-GCM-SHA256'}),/handshake failure|cipher/i)
  for(let i=0;i<30&&state.error!=='tls';i++)await wait(10)
  assert.equal(state.error,'tls')
  tick(5)
  for(const key of ['tcp','tls','upgrade','denied','conflict','invalidUpgrade','closed','timeout','http','tlsFailed'])
    assert.ok(state.link.counts[key],key)
  const visible=JSON.stringify([logs,state.link])
  for(const text of [headers.Authorization,serial,identity,host,path,secret.toString('hex')])assert.ok(!visible.includes(text))
  assert.equal(state.link.counts.accepted,2)
})

const {connectionHistory,cleanHistory,socketDetail}=require(join(source,'lib/diagnostics'))
test('A WebSocket failure adds only a fixed receiver category to the existing warning',()=>{
  for(const [category,codes] of [
    ['reserved bits',['UNEXPECTED_RSV_1','UNEXPECTED_RSV_2_3']],
    ['frame type',['INVALID_OPCODE']],
    ['control frame',['EXPECTED_FIN','INVALID_CONTROL_PAYLOAD_LENGTH']],
    ['frame masking',['EXPECTED_MASK','UNEXPECTED_MASK']],
    ['payload length',['UNSUPPORTED_DATA_PAYLOAD_LENGTH','UNSUPPORTED_MESSAGE_LENGTH']],
    ['buffer limit',['TOO_MANY_BUFFERED_PARTS']],
    ['close code',['INVALID_CLOSE_CODE']],
    ['text encoding',['INVALID_UTF8']]
  ]){
    for(const code of codes){
      const e=Object.assign(new Error('PRIVATE'),{code:'WS_ERR_'+code})
      assert.equal(socketDetail(e),category)
    }
  }
  for(const code of ['PRIVATE','__proto__','WS_ERR_INVALID_UTF8 PRIVATE','ECONNRESET',null,
    {toString(){throw new Error('never stringify unknown codes')}}])
    assert.equal(socketDetail({code,message:'PRIVATE',reason:'PRIVATE'}),'')
  assert.equal(socketDetail(),'')
})

test('Local connection history uses fixed event names only, independent of OCPP input and control',()=>{
  const link=connectionHistory()
  const calls=link.socket()
  const trace=()=>cleanHistory(link.snapshot())
  assert.deepEqual(trace().events,[])
  link.add('PRIVATE')
  calls.incoming([2,'SECRET','StatusNotification',{connectorId:1,status:'PRIVATE'}])
  calls.incoming([2,'SECRET','StatusNotification',{connectorId:0}])
  calls.incoming([2,'SECRET','MeterValues',{transactionId:123456789}])
  calls.incoming([2,'SECRET','AuthorizationWhatever',{}])
  calls.incoming([2,'SECRET','toString',{}])
  calls.incoming([2,'SECRET','__proto__',{}])
  const cookie='REF-SENSITIVE'
  calls.request([2,cookie,'ExtendedTriggerMessage',{}])
  calls.incoming([3,'OTHER',{status:'Rejected'}])
  calls.incoming([3,cookie,{status:'Rejected'}])
  calls.incoming([3,cookie,{status:'Accepted'}])
  calls.request([2,'read','GetConfiguration',{}])
  calls.incoming([3,'read',{configurationKey:[{key:'PRIVATE'}]}])
  calls.request([2,cookie,'TriggerMessage',{}])
  link.socket().incoming([3,cookie,{status:'Accepted'}])
  calls.incoming([4,cookie,'SECRET','PRIVATE',{}])
  assert.deepEqual(trace().counts,{status:1,siteStatus:1,meter:1,otherCall:3,readRejected:1,settingsReply:1,callError:1})
  for(let i=0;i<100;i++)calls.incoming([2,'id'+i,'Heartbeat',{}])
  const previous=trace()
  assert.equal(previous.counts.heartbeat,100)
  assert.equal(previous.events.length,32)
  assert.ok(previous.events.every(x=>x.stage==='heartbeat'))
  link.add('timeout')
  assert.equal(previous.events.at(-1).stage,'heartbeat')
  assert.doesNotMatch(JSON.stringify(trace()),/PRIVATE|SECRET|SENSITIVE|123456789/)
})

test('Only sanitized counts and timestamps survive the bridge to editor boundary',()=>{
  const now=Date.now()
  const data=cleanHistory({since:now,counts:{tcp:3,denied:'SECRET',tls:-1,other:9,accepted:Infinity},
    events:[{at:now,stage:'tcp',raw:'SECRET'},{stage:'PRIVATE',at:now},{stage:'tls',at:now+1000},
      {stage:'tls',at:now-1},null,{stage:'__proto__',at:now}]})
  assert.deepEqual(data,{since:now,counts:{tcp:3},events:[{at:now,stage:'tcp'}]})
  assert.equal(cleanHistory({since:now+1000,events:[],counts:{}}),undefined)
  assert.equal(cleanHistory({since:now}),undefined)
})

test('Authorization outcome and confirmed ends retain only fixed categories',()=>{
  const link=connectionHistory(),socket=link.socket()
  socket.incoming([2,'PRIVATE','StopTransaction',{reason:'PowerLoss'}])
  assert.deepEqual(link.snapshot().counts,{stop:1})
  for(const r of ['PowerLoss','Reboot','Remote','Other','Local','PRIVATE',null,undefined,
    {reason:'PRIVATE'},['Remote'],'__proto__'])socket.ended(r)
  socket.authorization('Accepted',true)
  socket.authorization('Accepted',false)
  socket.authorization('Invalid',true)
  socket.authorization('Invalid',false)
  socket.authorization('PRIVATE',true)
  const data=link.snapshot()
  assert.deepEqual(data.counts,{stop:1,endPowerLoss:1,endReboot:1,endRemote:1,endOther:2,
    endUnspecified:6,authAccepted:2,authAfterStop:1,authDenied:2})
  assert.doesNotMatch(JSON.stringify(data),/PRIVATE|__proto__/)
})

test('A waiting connector can request one sample only with live monitoring, without commands',()=>{
  const {diagnostics}=require(join(source,'lib/diagnostics'))
  let clock=0,allowed=false
  const s={verified:true,nativePlug:true,clock:()=>clock,now:()=>clock,
    last:{status:'Preparing',timestamp:0,at:0},read:()=>({status:'Preparing',canStart:allowed})}
  const sent=[],d=diagnostics({},s,frame=>sent.push(frame))
  d.boot()
  clock=16000;d.tick({monitoring:true})
  allowed=true;d.tick({})
  d.tick({monitoring:true,meterBusy:true})
  s.renewal={};d.tick({monitoring:true})
  assert.deepEqual(sent,[])
  s.renewal=null
  d.tick({monitoring:true})
  clock+=12000;d.tick({monitoring:true})
  assert.deepEqual(sent.map(x=>x.slice(2)),[['TriggerMessage',{requestedMessage:'MeterValues',connectorId:1}]])
})
