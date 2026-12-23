'use strict'

const {test}=require('node:test')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {finished}=require('node:stream/promises')
const {setImmediate:turn}=require('node:timers/promises')
const source=process.env.TELTO_PACKAGE||join(__dirname,'..')
const {Sender,Receiver}=require('node:module').createRequire(join(source,'package.json'))('ws')
const {socketDetail,connectionHistory}=require(join(source,'lib/diagnostics'))

// Real bundled ws framing and server receiver, with no network or private data.
// Use a predictable nonzero mask only in these synthetic fixtures.
function frame(opcode,data='',fin=true) {
  return Buffer.concat(Sender.frame(Buffer.from(data),{
    fin,opcode,mask:true,generateMask:key=>key.set([1,2,3,4]),readOnly:true
  }))
}
async function receive(bytes,width=bytes.length) {
  const receiver=new Receiver({isServer:true,maxPayload:65536})
  const events=[]
  receiver.on('message',(data,binary)=>events.push(binary?'binary':data.toString()))
  receiver.on('ping',()=>events.push('ping'))
  receiver.on('pong',()=>events.push('pong'))
  const result=finished(receiver).then(()=>({events}),error=>({events,error}))
  // ws can unmask in place. Copy the fixture for each input partition.
  for(let i=0;i<bytes.length;i+=width) {
    if(!receiver.write(Buffer.from(bytes.subarray(i,i+width)))) break
    if(i===0 && width<bytes.length) await turn()
  }
  receiver.end()
  return result
}

test('Split and coalesced reads preserve complete messages, fragments and interleaved controls',async()=>{
  const beat=JSON.stringify([2,'sample','Heartbeat',{}])
  const meter=JSON.stringify([2,'reading','MeterValues',{connectorId:1,meterValue:[
    {timestamp:'2026-01-01T10:00:00Z',sampledValue:[{measurand:'Power.Active.Import',unit:'W',value:'0'}]}
  ]}])
  const bytes=Buffer.concat([frame(1,beat),frame(1,meter.slice(0,6),false),
    frame(9),frame(0,meter.slice(6,15),false),frame(10),frame(0,meter.slice(15)),frame(1,beat)])
  for(const width of [bytes.length,1,2,7,64,127])
    assert.deepEqual(await receive(bytes,width),{events:[beat,'ping','pong',meter,beat]})
})

test('The three invalid opcode paths reject the message and select distinct fixed categories',async()=>{
  const history=connectionHistory()
  const first=frame(1,'partial',false)
  for(const [bytes,category] of [
    [frame(0),'unexpected continuation'],
    ...[1,2].map(op=>[Buffer.concat([first,frame(10),frame(op)]),'interrupted fragments']),
    ...[3,4,5,6,7,11,12,13,14,15].map(op=>[frame(op),'reserved opcode'])
  ]) for(const width of [bytes.length,1]) {
    const {events,error}=await receive(bytes,width)
    assert.deepEqual(events,category==='interrupted fragments'?['pong']:[])
    assert.equal(error?.code,'WS_ERR_INVALID_OPCODE')
    const detail=socketDetail(error)
    assert.equal(detail,category)
    history.receiver(detail)
  }
  assert.deepEqual(history.snapshot().counts,{frameContinuation:2,frameSequence:4,frameReserved:20})
})

test('Only exact receiver messages classify opcode failures and counters outlast the event ring',()=>{
  const history=connectionHistory()
  const prefix='Invalid WebSocket frame: invalid opcode '
  const object={toString(){throw Error('unexpected coercion')}}
  for(const message of [prefix+'0 PRIVATE',prefix+'1\n',prefix+'8',prefix+'10',prefix+'16',object,undefined]){
    const category=socketDetail({code:'WS_ERR_INVALID_OPCODE',message})
    assert.equal(category,'frame type')
    history.receiver(category)
  }
  assert.equal(socketDetail({code:'PRIVATE',message:prefix+'0'}),'')
  for(const detail of [object,'PRIVATE','__proto__','heartbeat','closed','frame masking',undefined])
    history.receiver(detail)
  for(let i=0;i<40;i++)history.receiver('unexpected continuation')
  const data=history.snapshot()
  assert.deepEqual(data.counts,{frameOther:7,frameContinuation:40})
  assert.equal(data.events.length,32)
  assert.ok(data.events.every(e=>e.stage==='frameContinuation'))
  assert.doesNotMatch(JSON.stringify(data),/PRIVATE|opcode|WS_ERR/)
})

test('Only the first well-formed result of a local read on this socket is a reply',()=>{
  const history=connectionHistory(),socket=history.socket(),other=history.socket()
  const id='PRIVATE',ok=[3,id,{status:'Accepted'}]
  const settings={configurationKey:[{key:'Sample',readonly:true,value:'2'}]}
  function check(action,result,expected) {
    socket.request([2,id,action,{}],100)
    assert.equal(other.readReply(result,200),false)
    assert.equal(socket.readReply(result,200),expected)
    socket.incoming(result)
    assert.equal(socket.readReply(result,200),false)
  }
  for(const action of ['TriggerMessage','ExtendedTriggerMessage']){
    for(const status of ['Accepted','Rejected','NotImplemented'])
      check(action,[3,id,{status}],true)
    for(const result of [[4,id,'NotSupported','',{}],[3,id,settings],[3,id,{status:'Pending'}],
      [3,id,null],[3,id,[]],[3,id,{},{}],...['other',null].map(key=>[3,key,{status:'Accepted'}])])
      check(action,result,false)
  }
  for(const result of [settings,{unknownKey:['Sample']}])check('GetConfiguration',[3,id,result],true)
  for(const result of [{},{status:'Accepted'},{unknownKey:[1]},{configurationKey:[]},
    {configurationKey:[{key:'Sample'}]},{...settings,unknownKey:'invalid'},
    {configurationKey:[{key:'Sample',readonly:false,extra:1}]}])
    check('GetConfiguration',[3,id,result],false)
  check('RemoteStartTransaction',ok,false)
  socket.request([2,id,'TriggerMessage',{}],100)
  for(let i=0;i<16;i++)socket.request([2,'request-'+i,'TriggerMessage',{}],100)
  assert.equal(socket.readReply(ok,101),false)
  assert.equal(socket.readReply(null,101),false)
  assert.doesNotMatch(JSON.stringify(history.snapshot()),/PRIVATE|Sample|request-/)
})

test('Only a recent local read result with a monotonic receive time qualifies',()=>{
  const request=[2,'test','TriggerMessage',{}],reply=[3,'test',{status:'Rejected'}]
  for(const [start,end,valid] of [
    [0,0,true],[100,12099.99,true],[100,12100,false],[100,99.99,false],
    [NaN,0,false],[0,Infinity,false],[0,undefined,false],[undefined,0,false]
  ]){
    const socket=connectionHistory().socket()
    socket.request(request,start)
    assert.equal(socket.readReply(reply,end),valid)
    socket.incoming(reply)
    assert.equal(socket.readReply(reply,0),false)
  }
})

test('A split read result qualifies only when its complete frame arrives before expiry',async()=>{
  for(const delay of [11999,12000]){
    const socket=connectionHistory().socket()
    socket.request([2,'check','TriggerMessage',{}],0)
    const bytes=frame(1,JSON.stringify([3,'check',{status:'Accepted'}]))
    const receiver=new Receiver({isServer:true,maxPayload:65536})
    let elapsed=1000
    const results=[]
    receiver.on('message',data=>{
      const message=JSON.parse(data.toString())
      results.push(socket.readReply(message,elapsed))
      socket.incoming(message)
    })
    const done=finished(receiver)
    receiver.write(bytes.subarray(0,-1))
    await turn()
    assert.deepEqual(results,[])
    elapsed=delay
    receiver.end(bytes.subarray(-1))
    await done
    assert.deepEqual(results,[delay<12000])
  }
})
