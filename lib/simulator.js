'use strict'
const {Station}=require('./station')

// Virtual charge point, with no sockets, pairing or access to host settings.
// The 01:00 event belongs to the simulated car. No scheduling logic exists
// in Station or in its real WebSocket transport.
function simulate(change=()=>{}) {
  let seq=0,tx=null,allocation=100,ready=false,connected=false,plugged=false
  const commands=[]
  const station=new Station({serial:'SAMPLE',manual:true,change,allowedTags:['CAR'],
    makeTag:()=> 'DEMO'+(++seq),makeTransaction:()=>++allocation})
  const stamp=()=>new Date().toISOString()
  const call=(action,payload)=>station.receive([2,String(++seq),action,payload])[2]
  const status=status=>call('StatusNotification',{connectorId:1,status,errorCode:'NoError',timestamp:stamp()})
  function begin(idTag) {
    const result=call('StartTransaction',{connectorId:1,idTag,meterStart:allocation,timestamp:stamp()})
    if (result.idTagInfo.status!=='Accepted') return
    tx=result.transactionId
    status(ready?'Charging':'SuspendedEV')
  }
  function stop() {
    if (tx!==null) call('StopTransaction',{transactionId:tx,meterStop:allocation,timestamp:stamp()})
    tx=null
    status(plugged?'Finishing':'Available')
  }
  function respond(frame) {
    const [,id,kind,p]=frame
    commands.push(kind)
    const start=kind==='RemoteStartTransaction'
    const ok=start ? plugged && !tx : kind==='RemoteStopTransaction' && tx && p.transactionId===tx
    station.receive([3,id,{status:ok?'Accepted':'Rejected'}])
    if (ok) start ? begin(p.idTag) : stop()
  }
  function boot() {
    station.attach(respond)
    connected=true
    call('BootNotification',{chargePointVendor:'Teltonika',chargePointModel:'EVC121',
      chargePointSerialNumber:'SAMPLE',firmwareVersion:'1.16.6'})
  }
  function scene(key) {
    if (key==='lost') { connected=false; station.detach(); return }
    if (!connected) boot()
    if (key==='unplugged') { plugged=false; stop(); return }
    if (key==='fault') { status('Faulted'); return }
    if (key==='ready') {
      if (tx) stop()
      plugged=true; ready=true; status('Preparing')
      return
    }
    if (!['waiting','charging'].includes(key)) throw Error('Unknown scene')
    plugged=true
    ready=key==='charging'
    if (tx && station.transaction) status(ready?'Charging':'SuspendedEV')
    else { tx=null; status('Preparing'); begin('CAR') }
  }
  scene('ready')
  function pulse() {
    if (connected && station.last) status(station.last.status)
  }
  return {station,scene,commands,pulse,close:()=>{connected=false; station.detach()}}
}
module.exports={simulate}
