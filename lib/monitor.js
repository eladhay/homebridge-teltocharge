'use strict'

// Only numeric, freshness-checked meter values may cross into the editor.
// Never pass a raw OCPP field, identifier, setting or message to UI clients.
const names=['powerW','energyWh','currentA','offeredA','voltageV','temperatureC']
const states=new Set(['idle','unverified','checking','writing','verifying','enabled','restored',
  'unsupported','conflict','rejected','timeout','rebootRequired','storage','failed'])
const phases=['L1','L2','L3','N','L1-N','L2-N','L3-N','L1-L2','L2-L3','L3-L1']
const values=data=>Object.fromEntries(names.map(key=>[key,
  Number.isFinite(data[key]) && (data[key]>=0 || key==='temperatureC') ? data[key] : null]))

function cleanMeter(data,now=Date.now()){
  if(!Number.isSafeInteger(data?.at)||now<data.at||now-data.at>=45000)return null
  const meter={at:data.at,...values(data)}
  const valid=row=>names.some(k=>row[k]!==null)
  const rows={}
  for(const key of phases){
    if(data.phases?.[key]){
      const row=values(data.phases[key])
      if(valid(row))rows[key]=row
    }
  }
  if(Object.keys(rows).length)meter.phases=rows
  return meter.phases||valid(meter)?meter:null
}
function cleanReporting(input){
  const retry=input?.state==='timeout' && ['waiting','ended'].includes(input.retry)?input.retry:undefined
  return {state:states.has(input?.state)?input.state:'idle',busy:input?.busy===true,
    ...(retry?{retry}:{}),
    canRestore:input?.canRestore===true,readOnly:typeof input?.readOnly==='boolean'?input.readOnly:null}
}
const activeStates=new Set(['Charging','SuspendedEV','SuspendedEVSE'])
const idleStates=new Set(['Available','Preparing','Finishing'])
const consistent=(session,status)=>(session?activeStates:idleStates).has(status)
function settled(live){
  return live?.listening===true && live.authenticated===true && live.identified===true &&
    !live.error && !live.pending && !live.uncertain && Number.isSafeInteger(live.connectorAt) &&
    Date.now()-live.connectorAt>=0 && Date.now()-live.connectorAt<90000 &&
    consistent(live.session===true,live.connector)
}
module.exports={cleanMeter,cleanReporting,settled}

// An opt-in belongs to one station. Each verified boot creates a fresh
// state machine. A saved original permits only a read on reconnect.
function createMonitor(binding,station,send) {
  const {createMeters}=require('./meters')
  const store=binding.meterStore
  const delays=[5000,15000,45000]
  const clock=()=>station.clock?.()??Date.now()
  let retries,retryAt,retryState
  // Only a timed-out reconnect read can schedule another read. A timeout
  // may be observed by receive() before the interval callback runs.
  function onVerifyTimeout(){
    if(record?.stage!=='enabled' || record.restoring)return
    retryState=retries<delays.length?'waiting':'ended'
    if(retryState==='waiting')retryAt=clock()+delays[retries++]
  }
  function retry(){
    if(retryAt===undefined || clock()<retryAt)return
    retryAt=undefined
    retryState='ended'
    if(!binding.bindingCurrent())return
    const saved=store.loadMeterRecord()
    if(saved?.stage==='enabled' && !saved.restoring && saved.list===record.list &&
        saved.interval===record.interval)engine.request('verify')
  }
  let engine,record,failed=false,verify=false,tx,status
  function boot(){
    engine=record=tx=status=retryAt=retryState=undefined
    retries=0
    verify=failed=false
    if(!binding.manual || !store)return
    try {
      store.beginMeter()
      record=store.loadMeterRecord()
      verify=!!record
      engine=createMeters({record,onVerifyTimeout,save(next){
        store.saveMeterRecord(next)
        record=next
      },send(frame){
        if(!station.verified || !binding.bindingCurrent())return false
        if(frame[2]==='ChangeConfiguration'){
          const now=station.read()
          if(station.transportUncertain || now.pending || now.uncertain || now.inUse===null ||
              !consistent(!!station.transaction,now.status))return false
        }
        send(frame)
      }})
    }catch{failed=true}
  }
  function boundary(){
    const current=station.read()
    const active=record && station.verified && station.transaction && current.inUse!==null &&
      !current.uncertain && activeStates.has(current.status) && binding.bindingCurrent()
    const next=active?station.transaction.id:undefined
    if(tx!==next || current.status!==status){
      // A delayed packet from a previous connector state can still be fresh
      // by age. Keep the transition time even if an identical status repeats.
      engine?.clear(Math.max(station.bootWall??0,station.transaction?.t??0,station.last?.timestamp??0))
    }
    tx=next
    status=current.status
    return current
  }
  function tick(busy){
    if(!engine || !station.verified)return
    if(station.transportUncertain)engine.cancelWrites()
    const state=boundary()
    const occupied=busy || station.transportUncertain || !!state.pending || state.uncertain || state.inUse===null ||
      station.needsRecovery || station.recoveryFailed || station.changingMode
    if(!occupied && !engine.busy){
      try {
        if(verify){
          verify=false
          engine.request('verify')
        }else{
          const action=store.takeMeterRequest()
          if(action) {
            retryAt=retryState=undefined
            engine.clear()
            engine.request(action)
          }else retry()
        }
      }catch(e){if(e.code!=='BUSY')failed=true}
    }
    engine.tick({busy:occupied})
  }
  function receive(frame,reply){
    if(!engine || !station.verified)return
    engine.receive(frame)
    boundary()
    if(!record || tx===undefined || frame[0]!==2 || frame[2]!=='MeterValues' || reply?.[0]!==3 ||
        frame[3]?.transactionId!==tx || engine.read().reporting.state!=='enabled')return
    engine.sample(frame[3])
  }
  function read(){
    if(failed)return {reporting:{state:'storage'},monitoring:false,meter:null}
    if(!engine || !station.verified)return {meter:null,monitoring:false}
    boundary()
    const {meter,reporting}=engine.read()
    if(retryState && reporting.state==='timeout')reporting.retry=retryState
    const monitoring=!!record && reporting.state==='enabled'
    return {reporting,monitoring,meter:monitoring && tx!==undefined?meter:null}
  }
  return {boot,tick,receive,read,cancelWrites:()=>engine?.cancelWrites(),get busy(){return !!engine?.busy}}
}
module.exports.createMonitor=createMonitor
