'use strict'

const {isDeepStrictEqual}=require('node:util')
const {randomBytes}=require('node:crypto')
const {timestamp,stoppedSample,measurement,triggeredSample}=require('./measurements')

const POLICY='StopTransactionOnInvalidId', MODE='PlugAndChargeNoAuth'
const nonce=()=>randomBytes(16).toString('hex')
const PAUSE='SuspendedEVSE'
const second=t=>Math.floor(t/1000)*1000
function setting(data,key) {
  const entries=data?.configurationKey
  if (!Array.isArray(entries) || entries.length!==1 || entries[0]?.key!==key ||
      typeof entries[0].readonly!=='boolean' ||
      (data.unknownKey!==undefined && (!Array.isArray(data.unknownKey)||data.unknownKey.length)))return
  return entries[0].value
}

// One connector, no pending actions on disk. The authoritative active
// session, last closed IDs, refused Start and untrusted stream are distinct.
// Reconciliation can request settings and observe events. Only a new paired
// On opens the short command window. Its first refusal cannot be retried.
function pausedRecovery(binding,s,send,log,native){
  const enabled=binding.manual===true && binding.nativeNoAuth===true &&
    binding.allowDefaultId===true && !!s.recovery?.loadHistory && !!s.recovery?.saveHistory
  let policy,checkedAt,query,attempt,witness,failed=false
  let probe,probeAt
  // Only local categories, once each per connection. No charger-supplied
  // fields, identifiers, tags or meter readings in diagnostics.
  const notices=new Set()
  function note(reason){
    if(notices.has(reason))return
    notices.add(reason)
    log.debug?.('Paused session check: '+reason+'.')
  }
  function cancel(reason='unconfirmed'){
    const a=attempt
    if(!a)return
    clearTimeout(a.timer)
    attempt=undefined
    if(a.phase==='closing'){
      // A lost close reply cannot authorize a later Start, or another
      // automatic attempt. Preserve the original Stop across reconnections.
      failed=true
      reason='unknown'
    }
    a.reject(Error(reason))
    s.publish()
  }
  function boot(){
    cancel()
    query=policy=checkedAt=witness=probe=probeAt=undefined
    failed=false
  }
  function modeVerified(){
    const n=native.snapshot()
    return enabled && s.nativePlug && !s.changingMode && !s.stationFault && s.bindingCurrent() &&
      n.verified && n.state==='verified' && n.value==='2' && !n.rebootRequired
  }
  function bindingOK(){
    return modeVerified() && !s.pending && !s.transaction && !s.issued && !s.hold &&
      !s.late && !s.blocked && !s.historyFailed && !s.recoveryFailed &&
      s.plugStoppedAt!==null && s.unpluggedAt===null
  }
  function receipt(){
    if(!s.history || s.history.stop!==s.plugStoppedAt)return null
    return s.history.refused
  }
  // Only Station.stop's matching issued/live ID path can create this
  // short-lived witness. A persisted lastEvent can advance on boot, so
  // check the actual Stop timestamp too. Never reconstruct it from disk.
  function knownStop(p,t){
    witness=undefined
    const h=s.history,now=s.now()
    if(!enabled || !s.verified || !s.bindingCurrent() || s.stationFault || s.transportUncertain ||
        s.recoveryFailed || s.historyFailed || s.unpluggedAt!==null ||
        h?.stop!==t || h.ended[0]!==p.transactionId || h.refused || t!==s.plugStoppedAt ||
        t!==timestamp(p.timestamp) || t<second(s.bootWall) || t>now || now-t>=30000 ||
        ![undefined,'Other','Local','Remote'].includes(p.reason))return
    witness={history:structuredClone(h),meter:p.meterStop,wall:now,at:s.clock(),epoch:s.grantEpoch}
  }
  function freshStop(w){
    const now=s.now(),at=s.clock()
    return w.history.stop===s.plugStoppedAt && now>=w.wall && now-w.history.stop<30000 &&
      at>=w.at && at-w.at<30000
  }
  function observeStop(action,p){
    const w=witness
    if(!w)return
    if(!freshStop(w)){
      witness=undefined
      return
    }
    if(action==='StatusNotification' && p.connectorId===1){
      const row=s.last
      if(row?.timestamped && !row.disputed && p.errorCode==='NoError' &&
          ['Preparing','Finishing',PAUSE].includes(row.status) && row.status===p.status &&
          row.timestamp===timestamp(p.timestamp) && row.timestamp>=w.history.stop &&
          row.timestamp<=row.received && row.received>=w.wall && row.at>=w.at &&
          s.grantEpoch===w.epoch+(row.status==='Finishing'?1:0)){
        w.row=row
        w.epoch=s.grantEpoch
        return
      }
    }else if(action==='StopTransaction'){
      if(p.transactionId===w.history.ended[0] && w.meter===p.meterStop &&
          timestamp(p.timestamp)===w.history.stop)return
    }else if(!['StartTransaction','MeterValues'].includes(action) && w.epoch===s.grantEpoch)return
    witness=undefined
  }
  function declined(id,p,t){
    const w=witness,now=s.now(),at=s.clock()
    witness=undefined
    const row=s.last
    if(!enabled)return
    if(!bindingOK() || s.transportUncertain || !s.defaultIdCurrent?.())
      return note('decline excluded by station or mode checks')
    if(s.meterReference || attempt)return note('decline conflicts with existing evidence')
    if(!p.idTag.trim() || p.reservationId!==undefined || s.homeTags.has(s.recovery.homeTagKey(p.idTag)))
      return note('decline is not a native request')
    if(t!==timestamp(p.timestamp) || t<=s.plugStoppedAt || t<s.bootWall || t>now || now-t>=30000 ||
        (row && (!row.timestamped || row.disputed || row.timestamp>row.received ||
          t<row.timestamp || row.received>now || now-row.timestamp>=30000 ||
          row.at>at || at-row.at>=30000)))
      return note('decline lacks fresh ordered timestamps')
    const preparing=row?.status==='Preparing' && row.timestamp>s.plugStoppedAt && row.timestamp>=s.bootWall
    // Some stations skip Preparing or round it to the Stop second. Require
    // the very next Start, a matching register and the same live Stop. An
    // intervening connector report must also belong to this interval.
    if(!preparing){
      if(!w || !freshStop(w) || w.epoch!==s.grantEpoch || t<second(w.wall) ||
          (row ? row!==w.row : !s.justStopped || w.row))
        return note('decline lacks a recent matching Stop or Preparing')
      if(w.meter!==p.meterStart)return note('decline register changed after Stop')
      if(!stored({type:'new',stop:w.history.stop,history:w.history}) ||
          !freshStop(w) || !bindingOK() || !s.defaultIdCurrent?.())
        return note('decline conflicts with stored Stop')
    }
    // This fresh native request lacked proof of renewed access.
    // Its fingerprint cannot be replayed as an accepted authorization.
    const ended=[...new Set([s.history?.refused?.id,...(s.history?.ended??[])])]
      .filter(Number.isSafeInteger).slice(0,8)
    s.storeHistory({stop:s.plugStoppedAt,ended,
      refused:{id,t,key:s.receipt(id,p)}})
    if(!s.historyFailed)note(preparing?'decline recorded after Preparing':'decline recorded after a known Stop')
  }
  // A terminal report is evidence that an ID ended, never ownership
  // of it. In both cases wait for another status before offering Start.
  function ended(p,t){
    if(attempt || !bindingOK() || t<s.bootWall || t>s.now()+5000 || s.now()-t>=30000)return false
    const r=receipt()
    if(r)return p.transactionId===r.id && t>=r.t &&
      (!s.meterReference || s.pauseEvidence?.ref===r.id) &&
      ['Preparing',PAUSE,'Finishing'].includes(s.read().status)
    // Older Stop-only history. Accept only the wallbox's own exact end
    // AFTER a verified pause. Never send Stop, create a transaction,
    // release the cable interlock or act on a pending Home request.
    const b=proof()
    if(!s.history || route(b)!=='new' || s.transportUncertain || !s.defaultIdCurrent?.() ||
        p.transactionId!==b.ref || p.meterStop!==b.energy || t!==timestamp(p.timestamp) ||
        t<=b.t || t<=s.last.timestamp || t>s.now() ||
        ![undefined,'Local','Other'].includes(p.reason) || p.transactionData!==undefined)return false
    return stored({type:'new',stop:s.plugStoppedAt,history:s.history}) && proof()===b
  }
  function proof(){return bindingOK()?freshProof():undefined}
  // Preparing can follow an authenticated reconnect with no meter stream
  // on that socket. Never let it authorize an end, native grant or Stop.
  function requestProof(){
    if(!s.reconnecting)return freshProof()
    const r=s.preparingProof()
    if(r && isDeepStrictEqual(s.history,r.history))return r
  }
  function freshProof(){
    const b=s.pauseEvidence,row=s.last
    if(!b?.flat || !b.stream || !s.meterReference || !s.canObserveStop() ||
        s.now()<b.received || s.clock()<b.at || s.now()-b.t>=30000 || s.clock()-b.at>=30000 ||
        s.clock()<row.at || s.now()-row.timestamp>=90000 || s.clock()-row.at>=90000 ||
        s.history?.ended.includes(b.ref))return
    return b
  }
  function route(b){
    if(!b || failed)return
    const r=receipt()
    // StopTransactionOnInvalidId describes how the station handles a
    // refusal. It cannot identify an unknown stream or authorize Start.
    // A previous release may have recorded the Stop but missed the
    // subsequent refusal. An exact Stop-only record allows the same
    // fresh Start as a legacy installation. Neither can ever send Stop.
    if(!r){
      const h=s.history
      if(h===null || (h.stop===s.plugStoppedAt && h.refused===null &&
          h.ended.length && s.recovery.readHistory))return 'new'
      return
    }
    if(r.id===b.ref && r.t<b.t && r.t<s.last.timestamp)return 'matched'
  }
  function kind(){
    const type=bindingOK()?route(requestProof()):undefined
    if(type && s.reconnecting?.declined && s.hasBlockingMeter())return
    if(type==='matched' && policy!==false)return
    return type
  }
  function read(key){
    const id=nonce()
    send([2,id,'GetConfiguration',{key:[key]}])
    return {id,at:s.clock()}
  }
  function current(){
    const a=attempt
    if(!a || !bindingOK() || s.now()<a.wall || s.now()-a.wall>=a.limit ||
        s.clock()<a.at || s.clock()>=a.deadline || s.send!==send)return false
    try{return a.authorized()===true}catch{return false}
  }
  function begin(type,deadline,authorized){
    if(attempt || kind()!==type || !authorized())throw Error('unconfirmed')
    const b=requestProof(),at=s.clock(),limit=deadline-at
    if(!b || limit<=0)throw Error('unconfirmed')
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>cancel('unknown'),limit)
      attempt={type,phase:'verify',resolve,reject,authorized,deadline,timer,limit,at,
        history:structuredClone(s.history),
        wall:s.now(),stop:s.plugStoppedAt,stream:b.stream,ref:b.ref,energy:b.energy}
      s.publish()
      if(!current())return cancel()
      attempt.refresh=type==='matched' && (s.clock()-checkedAt>=30000 || s.clock()<checkedAt)
      try{attempt.check=read(attempt.refresh?POLICY:MODE)}catch{cancel()}
    })
  }
  // Re-read the same Stop and ordered history before writing the tag
  // and again immediately before dispatch. Do not carry this check past
  // dispatch, as a successful Start replaces the Stop on disk.
  function stored(a){
    try{
      if(s.reconnecting?.declined && s.hasBlockingMeter())return false
      const session=s.recovery.load?.()
      if(s.recovery.load && (!session || session.stoppedAt!==a.stop || session.issued ||
          session.hold || session.availableAt!=null))return false
      return a.type!=='new' || (isDeepStrictEqual(s.history,a.history) &&
        isDeepStrictEqual(s.recovery.readHistory?.()??null,a.history))
    }catch{return false}
  }
  function start(){
    const a=attempt
    if(!current() || a.deadline-s.clock()<1000)return cancel()
    clearTimeout(a.timer)
    attempt=undefined
    const beforeSend=a.type==='new'?()=>stored(a) && s.plugStoppedAt===a.stop &&
      requestProof()?.stream===a.stream:undefined
    const {authorized:owner,stream}=a
    const authorized=s.reconnecting?()=>owner() && s.send===send && modeVerified() &&
      requestProof()?.stream===stream:owner
    try{a.resolve(s.command(true,a.deadline,a.type,authorized,beforeSend))}
    catch(e){a.reject(e);s.publish()}
  }
  // A station can carry on reporting a transaction after the old
  // listener lost the Start. Re-read the actual connector on this socket.
  // A stored ID, a TriggerMessage acknowledgment or a periodic sample on its
  // own cannot supply a target. These are exclusively read-only requests.
  function eligible(b){
    return b && !s.endedHere.has(b.ref) && b.ref!==s.lastDenial?.id && !attempt && !failed && !s.transportUncertain && !s.waitingRead &&
      !s.interrupted && !s.renewal && s.enrolled() && s.send===send &&
      !s.history?.refused && s.refusalCurrent() && route(b)==='new' && s.history?.ended.length &&
      s.history.stop===s.plugStoppedAt
  }
  function validProbe(a,b){
    const now=s.now(),at=s.clock()
    return eligible(b) && a.stream===b.stream && a.ref===b.ref && a.energy===b.energy &&
      s.grantEpoch===a.epoch && now>=a.wall && now-a.wall<12000 && at>=a.at && at-a.at<12000
  }
  function inspect(busy,b){
    if(probe && !validProbe(probe,b))probe=undefined
    if(busy || query || !eligible(b))return
    if(!probe){
      if(probeAt!==undefined && s.clock()-probeAt<90000)return
      probeAt=s.clock()
      probe={...read(MODE),wall:s.now(),stage:'mode',epoch:s.grantEpoch,stream:b.stream,
        history:structuredClone(s.history),stop:s.plugStoppedAt,energy:b.energy,ref:b.ref,type:'new'}
    }else if(probe.stage==='ready'){
      probe.stage='sample'
      probe.id=nonce()
      probe.sent=s.now()
      probe.floor=b.t
      send([2,probe.id,'TriggerMessage',{connectorId:1,requestedMessage:'MeterValues'}])
    }
  }
  // An acknowledged diagnostic read can report a whole-second time
  // just before dispatch. Ignore that one matching, unchanged response.
  // It is too old for direct recovery, and is not a periodic observation.
  function consumeLateProbe(p){
    const a=probe
    if(!a?.accepted || a.stage!=='sample' || a.sample)return false
    const point=triggeredSample(p),prev=s.stream
    if(!point || point.power!==0 || point.ref!==a.ref || point.energy!==a.energy ||
        point.t<=a.floor || point.t>=second(a.sent) || second(a.sent)-point.t>3000 ||
        !prev || prev.ref!==point.ref || prev.t!==a.floor || prev.energy!==point.energy ||
        prev.epoch!==a.epoch || prev.power!==0)return false
    const b=proof()
    if(!validProbe(a,b) || stoppedSample(p).current!==b.current || !stored(a))return false
    probe=undefined
    return true
  }
  function inspectReply(frame,reply){
    const a=probe,[type,id,action,p]=frame
    if(!a)return
    const b=proof()
    if(!validProbe(a,b)){probe=undefined;return}
    if(type!==2){
      if(id!==a.id)return
      if(type!==3){probe=undefined;return}
      if(a.stage==='mode'){
        if(setting(action,MODE)!=='2')probe=undefined
        else a.stage='ready'
      }else if(a.stage==='sample' && action?.status==='Accepted')a.accepted=true
      else probe=undefined
    }else if(action==='MeterValues' && a.stage==='sample'){
      const row=p?.meterValue?.[0]
      if(reply?.[0]!==3 || p?.connectorId!==1 || p.transactionId!==a.ref ||
          !row?.sampledValue?.length || b.t!==timestamp(row.timestamp) || b.t<=a.floor ||
          (b.t<a.sent && b.t!==second(a.sent)) || !row.sampledValue.every(v=>v?.context==='Trigger' && measurement(v))){
        probe=undefined
        return
      }
      a.sample=b
    }else if(!['Heartbeat','StatusNotification','MeterValues'].includes(action))probe=undefined
    if(probe!==a || !a.sample || !a.accepted)return
    probe=undefined
    if(a.sample!==b || !stored(a) || !validProbe(a,proof()) || a.sample!==proof())return
    // This timestamp is a lower bound from the station, never a fabricated
    // Start event or a reusable Start receipt. On the next socket recovery
    // still requires both a newer active status and a corroborating sample.
    const entry={id:b.ref,t:b.t,unsupportedStop:false,verifyAfter:b.t,inferred:true}
    if(!s.saveSession(entry,null))return
    s.plugStoppedAt=null
    s.plugFloor=Math.max(s.plugFloor,b.t)
    s.meterReference=false
    s.waitingBlocked=true
    if(!modeVerified() || !s.enrolled() || s.clock()-a.at>=12000 || s.now()-a.wall>=12000)return
    s.streamFloor=b.t
    s.transaction={...entry,recovered:true,inferred:true}
    s.priorSampleAt=b.t
    s.publish()
    log.info('Current session confirmed by the wallbox after a fresh meter request.')
  }
  function tick(busy){
    if(!enabled)return
    if(attempt){
      if(!current())cancel('unknown')
      return
    }
    if(query && (s.clock()<query.at || s.clock()-query.at>=8000)){
      policy=null
      query=undefined
      note('close policy read timed out')
    }
    if(!s.meterReference || !s.pauseEvidence?.confirmed || s.pending || s.transaction){
      probe=undefined
      return
    }
    const b=proof(),type=route(b)
    inspect(busy,b)
    if(!b){
      if(s.historyFailed || s.recoveryFailed)note('session history unavailable')
      else if(s.history?.ended.includes(s.pauseEvidence.ref))note('meter references an ended session')
      else if(!s.pauseEvidence.flat)note('waiting for stable power and energy evidence')
      else if(s.now()-s.pauseEvidence.t>=30000 || s.now()-s.last?.timestamp>=90000)
        note('waiting for fresh meter and connector reports')
      else note('station or session checks incomplete')
    }else if(!type)note(failed?'previous close unconfirmed':'no matching refusal in session history')
    else if(type==='new')note('only a new Home Start can be requested')
    else if(!busy && !query && policy===undefined)query=read(POLICY)
  }
  function receive(frame,reply,replay){
    if(!enabled || replay)return
    const [type,id,action,p]=frame
    if(type===2 && reply?.[0]===3 && (action==='StartTransaction' || action==='StopTransaction') &&
        s.declinedRetry?.(action,p))return
    if(type===2 && action==='BootNotification')return boot()
    if(type===2 && action==='MeterValues' && p?.connectorId===0)return
    if(type===2)observeStop(action,p)
    inspectReply(frame,reply)
    if(query && type!==2 && id===query.id){
      const v=type===3 && s.clock()>=query.at && s.clock()-query.at<8000?setting(action,POLICY):null
      policy=['0','false',false,0].includes(v)?false:null
      if(policy===false)note('close policy verified')
      else if(['1','true',true,1].includes(v))note('station handles refused sessions')
      else note('close policy unavailable')
      checkedAt=s.clock()
      query=undefined
      s.publish()
    }
    const a=attempt
    if(!a)return
    if(!current() || (type===2 && ['StartTransaction','Authorize'].includes(action)))return cancel()
    if(a.phase==='verify'){
      if(requestProof()?.stream!==a.stream || kind()!==a.type || s.plugStoppedAt!==a.stop ||
          (type===2 && action==='StopTransaction'))return cancel()
      if(type===2 || id!==a.check.id)return
      if(a.refresh){
        if(type!==3 || !['0','false',0,false].includes(setting(action,POLICY))){
          policy=null
          note('close policy no longer verified')
          return cancel()
        }
        checkedAt=s.clock()
        a.refresh=false
        try{a.check=read(MODE)}catch{cancel()}
        return
      }
      if(type!==3 || setting(action,MODE)!=='2'){
        note('Default ID could not be reconfirmed')
        return cancel()
      }
      if(!stored(a))return cancel()
      if(a.type==='new')return start()
      // Only a refusal recorded by this bridge is closable. Revalidate
      // from disk immediately before the sole physical close.
      const saved=s.recovery.loadHistory(a.stop)?.refused
      if(saved?.id!==a.ref || saved.key!==receipt()?.key || saved.t!==receipt()?.t ||
          !current() || kind()!=='matched' || a.deadline-s.clock()<2000)return cancel()
      a.phase='closing'
      a.id=nonce()
      a.sent=s.now()
      try{send([2,a.id,'RemoteStopTransaction',{transactionId:saved.id}])}catch{return cancel('unknown')}
      log.info('Home On requested closure of a matched declined transaction. Waiting for confirmation.')
      return
    }
    if(a.phase==='status'){
      if(type===2 && ['StopTransaction','MeterValues'].includes(action))return cancel()
      if(type!==2 || action!=='StatusNotification' || p.connectorId!==1)return
      const row=s.last
      if(!row?.timestamped || row.disputed || row.timestamp>s.now() || row.received<a.closed ||
          timestamp(p.timestamp)!==row.timestamp || p.errorCode!=='NoError' ||
          !['Finishing','Preparing',PAUSE].includes(row.status))return cancel()
      if(row.timestamp<=a.stopTime)return
      if(s.meterReference || s.plugStoppedAt!==a.stopTime)return cancel()
      return start()
    }
    if(s.plugStoppedAt!==a.stop || !s.meterReference ||
        ![PAUSE,'Finishing'].includes(s.read().status))return cancel()
    if(type===2){
      if(action==='MeterValues'){
        const b=stoppedSample(p)
        if(p.connectorId!==1 || p.transactionId!==a.ref || b.energy!==a.energy ||
            !Number.isFinite(b.time) || b.time>s.now() || s.now()-b.time>=30000)return cancel()
      }
      if(action==='StopTransaction'){
        const t=timestamp(p.timestamp)
        if(reply?.[0]!==3 || p.transactionId!==a.ref || !Number.isFinite(t) ||
            t<second(a.sent) || t>s.now()+5000 || (a.event!==undefined && a.event!==t))return cancel()
        a.event=t
      }
    }else if(id===a.id){
      if(type!==3 || action?.status!=='Accepted')return cancel()
      a.accepted=true
    }
    if(a.accepted && a.event!==undefined){
      if(!s.closeReportedPause(a.event,a.ref))return cancel()
      a.phase='status'
      a.closed=s.now()
      a.stopTime=s.plugStoppedAt
      return true
    }
  }
  return {tick,receive,boot,ready:kind,begin,cancel,knownStop,declined,ended,modeVerified,consumeLateProbe,
    get active(){return !!attempt},
    get closed(){return attempt?.accepted && attempt.event!==undefined && s.clock()<attempt.deadline},
    get busy(){return !!query || !!probe || attempt?.phase==='verify'}}
}
module.exports={pausedRecovery}
