'use strict'
const {isGeneric}=require('./profile')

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

// Generic chargers choose their own reporting settings. This monitor has
// no send callback, write engine, permit reader or original-settings store.
// Retain only samples for the current, positively identified transaction.
function passiveMonitor(binding,station) {
  const {collector}=require('./meters')
  let meter,tx,status
  function boot() {
    tx=status=undefined
    meter=binding.manual?collector(()=>station.now(),()=>station.clock()):undefined
  }
  function boundary() {
    if (!meter) return false
    const current=station.read()
    const live=station.verified && binding.bindingCurrent() && !station.transportUncertain &&
      !current.uncertain && current.inUse!==null && activeStates.has(current.status)
    const next=live?station.transaction?.id:undefined
    if (next!==tx || current.status!==status)
      meter.clear(Math.max(station.bootWall??0,station.transaction?.t??0,station.last?.timestamp??0))
    tx=next
    status=current.status
    return tx!==undefined
  }
  function receive(frame,reply) {
    if (boundary() && frame[0]===2 && frame[2]==='MeterValues' && reply?.[0]===3 &&
        reply[1]===frame[1] && frame[3]?.transactionId===tx) meter.sample(frame[3])
  }
  return {boot,receive,tick:boundary,cancelWrites(){},busy:false,comparing:false,initialRead:false,
    read:()=>({monitoring:!!meter && station.verified && binding.bindingCurrent(),
      meter:boundary()?meter.read():null})}
}

// An opt-in belongs to one station. Each verified boot creates a fresh
// state machine. A saved original permits only a read on reconnect.
function createMonitor(binding,station,send) {
  if (isGeneric(binding)) return passiveMonitor(binding,station)
  const {createMeters,pausedMeter}=require('./meters')
  const {timestamp}=require('./measurements')
  const {isDeepStrictEqual}=require('node:util')
  const store=binding.meterStore
  const delays=[5000,15000,45000]
  const clock=()=>station.clock?.()??Date.now()
  const now=()=>station.now?.()??Date.now()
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
  let quiet,quietAttempted,retiring,connector
  function boot(){
    engine=record=tx=status=retryAt=retryState=undefined
    quiet=retiring=connector=undefined
    quietAttempted=false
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
  // A returning wallbox can answer configuration reads while refusing
  // connector requests. Keep this one descriptive check separate from the
  // normal verifier, its retry budget, meter samples and editor actions.
  function quietEligible(state){
    return verify && !failed && station.resumed===true && state.status==='Unknown' && !state.stopDisplay &&
      !station.last && !station.transaction && !state.pending && !station.stationFault &&
      !station.changingMode && !station.nativeReadFailed && !station.transportUncertain &&
      !station.recoveryFailed && record?.stage==='enabled' && !record.restoring
  }
  function sameProfile(){
    try{return binding.bindingCurrent() && isDeepStrictEqual(store.loadMeterRecord(),record)}
    catch{return false}
  }
  // A new charge can be visible before Stop is safe. Only the same
  // observed positive watts may reach Home here. Do not seed the session
  // meter, copy cumulative energy or publish a provisional editor sample.
  function observedPower(state){
    const b=station.stream
    if(!b || !b.steadyLoad || !(b.power>0) || state?.displayLoadAt!==b.t ||
        !state.uncertain || state.status!=='Charging' || state.inUse!==true ||
        !station.verified || failed || quiet || retiring || !engine || engine.busy ||
        record?.stage!=='enabled' || record.restoring ||
        engine.read().reporting.state!=='enabled' || !sameProfile() ||
        station.read().displayLoadAt!==b.t || b!==station.stream)return null
    return {at:b.t,powerW:b.power,observed:true}
  }
  // Station alone recognizes the pause. Retain its exact proof object
  // only while this sample, stream, connection and opt-in still match.
  function connectorProof(state){
    const b=station.pauseEvidence
    if(!b?.flat || !b.stream || !b.confirmed || !Number.isFinite(b.energy) ||
        !station.verified || failed || quiet || station.transportUncertain ||
        station.needsRecovery || station.recoveryFailed || station.changingMode ||
        station.issued || station.transaction || station.history?.ended.includes(b.ref) ||
        state.status!=='SuspendedEVSE' || !state.sessionMismatch || !state.displayStopped ||
        !state.uncertain || state.pending || state.canStop!==false ||
        record?.stage!=='enabled' || record.restoring || engine.busy ||
        engine.read().reporting.state!=='enabled')return
    const wall=now(),mono=clock()
    if(b.t>=station.bootWall && b.t<=b.received && b.received<=wall && wall-b.t<30000 &&
        mono>=b.at && mono-b.at<30000 && sameProfile())return b
  }
  // Hide the comparison at once on a change of state. If its read is
  // still on the wire, let the reply or the original deadline release
  // the slot. Nothing from this object can become a live measurement.
  function retireQuiet(){
    if(quiet?.busy)retiring=quiet
    quiet=undefined
  }
  function boundary(){
    const current=station.read()
    if(connector && connector.proof!==connectorProof(current))connector=undefined
    if(quiet && !quietEligible(current))retireQuiet()
    const active=record && station.verified && station.transaction && current.inUse!==null &&
      !current.uncertain && (activeStates.has(current.status) || current.meterBacked) && binding.bindingCurrent()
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
  function tick(busy,allowUnconfirmedRead=false){
    if(!engine || !station.verified)return
    if(station.transportUncertain)engine.cancelWrites()
    const state=boundary()
    if(retiring){
      retiring.tick({busy:true,verifyOnly:true})
      if(retiring.busy)return
      retiring=undefined
    }
    if(quiet)quiet.tick({busy:true,verifyOnly:true}) // expire only
    if(allowUnconfirmedRead===true && !busy && !engine.busy && !quietAttempted && quietEligible(state)){
      quietAttempted=true
      if(sameProfile()){
        quiet=createMeters({record,send(frame){
          if(frame[2]!=='GetConfiguration' || !binding.bindingCurrent())return false
          send(frame)
        }})
        if(quiet.request('verify'))quiet.tick({verifyOnly:true})
        else quiet=undefined
      }
    }
    // Checking the saved reporting profile is independent of transaction
    // ownership. A verified profile alone cannot expose a sample.
    const verifyOnly=state.meterBacked===true || state.uncertain && state.sessionMismatch && !station.transaction &&
      ((state.displayStopped && state.status==='SuspendedEVSE') ||
        (state.displayLoadAt!==undefined && state.status==='Charging')) && record?.stage==='enabled' &&
      !record.restoring && binding.bindingCurrent()
    const occupied=busy || station.transportUncertain || !!state.pending || !!state.stopDisplay ||
      (state.uncertain && !verifyOnly) || state.inUse===null ||
      station.needsRecovery || station.recoveryFailed || station.changingMode
    if(!occupied && !engine.busy){
      try {
        if(verify){
          verify=false
          engine.request('verify')
        }else if(verifyOnly)retry()
        else{
          const action=store.takeMeterRequest()
          if(action) {
            retryAt=retryState=undefined
            engine.clear()
            engine.request(action)
          }else retry()
        }
      }catch(e){if(e.code!=='BUSY')failed=true}
    }
    engine.tick({busy:occupied,verifyOnly})
  }
  function receive(frame,reply){
    if(!engine || !station.verified)return
    engine.receive(frame)
    const state=boundary()
    if(retiring){
      retiring.receive(frame)
      if(!retiring.busy)retiring=undefined
    }
    if(quiet?.busy){
      quiet.receive(frame)
      if(!quiet.busy && !sameProfile())quiet=undefined
    }
    if(frame[0]===2 && frame[2]==='MeterValues' && frame[3]?.connectorId===1){
      connector=undefined
      const proof=reply?.[0]===3 && reply[1]===frame[1] && connectorProof(state)
      const sample=proof && pausedMeter(frame[3],proof,now,clock)
      if(sample)connector={proof,sample}
    }
    if(!record || tx===undefined || frame[0]!==2 || frame[2]!=='MeterValues' || reply?.[0]!==3 ||
        frame[3]?.transactionId!==tx || engine.read().reporting.state!=='enabled')return
    // A delayed point can constrain the next register without being a
    // display sample. Keep the prior reading with its original expiry.
    if(state.meterBacked && (station.transportUncertain || (station.stream?.delayed &&
        station.stream.delayed.t===timestamp(frame[3].meterValue?.[0]?.timestamp))))return
    engine.sample(frame[3])
  }
  function read(){
    if(failed)return {reporting:{state:'storage'},monitoring:false,meter:null}
    if(!engine || !station.verified){
      connector=undefined
      return {meter:null,monitoring:false}
    }
    const current=boundary()
    if(quiet && !sameProfile())retireQuiet()
    if(quiet)return {reporting:quiet.read().reporting,monitoring:false,meter:null}
    const {meter,reporting}=engine.read()
    if(retryState && reporting.state==='timeout')reporting.retry=retryState
    const monitoring=!!record && reporting.state==='enabled'
    return {reporting,monitoring,meter:monitoring && tx!==undefined &&
      (!current.meterBacked || current.meterAt===meter?.at)?meter:null,
      ...(connector?{connectorMeter:cleanMeter(connector.sample,now())}:{})}
  }
  const comparing=()=>!!quiet?.busy || !!retiring?.busy
  return {boot,tick,receive,read,observedPower,cancelWrites:()=>engine?.cancelWrites(),
    get initialRead(){return verify && !failed && record?.stage==='enabled' && !record.restoring},
    get comparing(){return comparing()},get busy(){return !!engine?.busy || comparing()}}
}
module.exports.createMonitor=createMonitor
