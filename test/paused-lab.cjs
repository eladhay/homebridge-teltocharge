'use strict'

const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {Station}=require(join(root,'lib/station'))
const {pausedRecovery}=require(join(root,'lib/paused'))

// Real Station and recovery driver. Only the OCPP transport, time and
// private disk are simulated. Can also use an already commissioned outlet.
function fixture(station,options={}){
  let elapsed=0,seq=0,id=300,tag=0,allowed=true,saved=null,history=null
  const startTime=Math.max(Date.now(),(station?.now()||0)+1000),sent=[],logs=[]
  const s=station || new Station({serial:'SAMPLE',manual:true})
  s.detach()
  s.tags.clear()
  s.makeTransaction=()=>++id
  s.makeTag=()=>'HOME'+(++tag)
  s.plugAndCharge=true
  s.now=()=>startTime+elapsed
  s.clock=()=>elapsed
  s.bindingCurrent=()=>allowed
  s.recovery={readHistory:()=>history,loadHistory:stop=>history?.stop===stop?history:null,
    saveHistory:value=>{history=value},receipt:(id,p)=>id+'-'+p,homeTagKey:t=>t.toUpperCase(),
    save:v=>{saved=v;if(v.issued && s.pending?.resume)elapsed+=options.slow||0}}
  s.defaultIdCurrent=()=>true
  function connect(){
    const send=frame=>sent.push(frame)
    s.attach(send)
    s.paused=pausedRecovery({manual:true,allowDefaultId:true,nativeNoAuth:true},s,send,
      {debug:line=>logs.push(line),info:line=>logs.push(line)},{snapshot:()=>({state:'verified',verified:true,value:'2'})})
  }
  connect()
  function receive(frame){
    const replay=frame[0]===2 && s.replies.has(frame[1])
    const reply=s.receive(frame)
    s.paused?.receive(frame,reply,replay)
    return reply?.[2]
  }
  const call=(a,p)=>receive([2,'x'+(++seq),a,p])
  const tick=(n=1000)=>{elapsed+=n;s.tick();s.paused?.tick(false)}
  const status=(status='SuspendedEVSE')=>call('StatusNotification',{connectorId:1,status,errorCode:'NoError',timestamp:s.iso()})
  const start=(idTag='DEFAULT')=>call('StartTransaction',{connectorId:1,idTag,meterStart:120,timestamp:s.iso()})
  const stop=(transactionId=302)=>call('StopTransaction',{transactionId,meterStop:120,timestamp:s.iso()})
  const reply=(data,frame=sent.at(-1))=>receive([3,frame[1],data])
  const ack=()=>reply({status:'Accepted'})
  const cfg=(value='2',frame=sent.at(-1))=>{
    assert.equal(frame[2],'GetConfiguration')
    reply({configurationKey:[{key:frame[3].key[0],readonly:false,value}]},frame)
  }
  const actions=()=>sent.filter(x=>x[2].startsWith('Remote'))
  const sample=(transactionId=302,power='0',wh='120')=>call('MeterValues',{connectorId:1,transactionId,
    meterValue:[{timestamp:s.iso(),sampledValue:[
      {measurand:'Current.Import',phase:'L1',unit:'A',value:'0.1'},
      {measurand:'Power.Active.Import',unit:'W',value:power},
      {measurand:'Energy.Active.Import.Register',unit:'Wh',value:wh}]}]})
  const boot=()=>call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',chargePointSerialNumber:'SAMPLE'})
  boot();tick();status('Available');tick();status('Preparing');tick()
  assert.equal(start().idTagInfo.status,'Accepted')
  status('SuspendedEV');tick()
  stop(301);tick();status('Preparing');tick()
  if(options.legacy)s.history=history=null
  else if(!options.stoppedOnly)assert.equal(start().idTagInfo.status,'Invalid')
  tick();status();tick();sample()
  tick(16000);sample();tick();status();tick(15000);sample();tick()
  if(!options.legacy && !options.stoppedOnly){
    assert.equal(sent.at(-1)?.[3].key[0],'StopTransactionOnInvalidId')
    if(!options.unanswered)cfg(options.policy??'0')
  }
  return {s,actions,sent,call,tick,cfg,ack,sample,start,stop,status,reply,boot,
    logs,connect,revoke:()=>{allowed=false},lose:()=>{history=null},get saved(){return saved}}
}
module.exports={fixture}
