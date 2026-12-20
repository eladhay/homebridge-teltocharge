'use strict'

const {randomBytes}=require('node:crypto')
const {timestamp,stoppedSample}=require('./measurements')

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
  let policy,checkedAt,query,attempt,failed=false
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
    query=policy=checkedAt=undefined
    failed=false
  }
  function bindingOK(){
    const n=native.snapshot()
    return enabled && s.nativePlug && !s.stationFault && s.bindingCurrent() &&
      n.verified && n.state==='verified' && n.value==='2' && !n.rebootRequired &&
      !s.changingMode && !s.pending && !s.transaction && !s.issued && !s.hold &&
      !s.late && !s.blocked && !s.historyFailed && !s.recoveryFailed &&
      s.plugStoppedAt!==null && s.unpluggedAt===null
  }
  function receipt(){
    if(!s.history || s.history.stop!==s.plugStoppedAt)return null
    return s.history.refused
  }
  function declined(id,p,t){
    const row=s.last
    if(!bindingOK() || s.meterReference || attempt || !s.defaultIdCurrent?.() ||
        !p.idTag.trim() || p.reservationId!==undefined ||
        s.homeTags.has(s.recovery.homeTagKey(p.idTag)) ||
        row?.status!=='Preparing' || !row.timestamped || row.disputed ||
        row.timestamp<=s.plugStoppedAt || row.timestamp<s.bootWall ||
        row.timestamp>row.received || t<row.timestamp || t>s.now() ||
        s.now()-row.timestamp>=30000 || s.clock()-row.at>=30000)return
    // This fresh native request was refused by the same-cable interlock.
    // Its fingerprint cannot be replayed as an accepted authorization.
    const ended=[...new Set([s.history?.refused?.id,...(s.history?.ended??[])])]
      .filter(Number.isSafeInteger).slice(0,8)
    s.storeHistory({stop:s.plugStoppedAt,ended,
      refused:{id,t,key:s.receipt(id,p)}})
  }
  // If the station itself ends the refused transaction, retire that exact
  // receipt and let a fresh connector status restore normal availability.
  function ended(p,t){
    const r=receipt()
    return !!(r && p.transactionId===r.id && !attempt && bindingOK() &&
      t>=r.t && t>=s.bootWall && t<=s.now()+5000 && s.now()-t<30000 &&
      (!s.meterReference || s.pauseEvidence?.ref===r.id) &&
      ['Preparing',PAUSE,'Finishing'].includes(s.read().status))
  }
  function proof(){
    const b=s.pauseEvidence,row=s.last
    if(!b?.flat || !b.stream || !s.meterReference || !s.canObserveStop() || !bindingOK() ||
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
    // With no history there is no close, only a new, uniquely tagged Start.
    if(!r)return s.history===null?'new':undefined
    if(r.id===b.ref && r.t<b.t && r.t<s.last.timestamp)return 'matched'
  }
  function kind(){
    const type=route(proof())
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
    const b=proof(),at=s.clock(),limit=deadline-at
    if(!b || limit<=0)throw Error('unconfirmed')
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>cancel('unknown'),limit)
      attempt={type,phase:'verify',resolve,reject,authorized,deadline,timer,limit,at,
        wall:s.now(),stop:s.plugStoppedAt,stream:b.stream,ref:b.ref,energy:b.energy}
      s.publish()
      if(!current())return cancel()
      attempt.refresh=type==='matched' && (s.clock()-checkedAt>=30000 || s.clock()<checkedAt)
      try{attempt.check=read(attempt.refresh?POLICY:MODE)}catch{cancel()}
    })
  }
  function start(){
    const a=attempt
    if(!current() || a.deadline-s.clock()<1000)return cancel()
    clearTimeout(a.timer)
    attempt=undefined
    try{a.resolve(s.command(true,a.deadline,a.type,a.authorized))}
    catch(e){a.reject(e);s.publish()}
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
    if(!s.meterReference || !s.pauseEvidence?.confirmed || s.pending || s.transaction)return
    const b=proof(),type=route(b)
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
    if(type===2 && action==='BootNotification')return boot()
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
      if(s.pauseEvidence?.stream!==a.stream || kind()!==a.type || s.plugStoppedAt!==a.stop ||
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
      try {
        const session=s.recovery.load?.()
        if(s.recovery.load && (!session || session.stoppedAt!==a.stop || session.issued ||
            session.hold || session.availableAt!=null))return cancel()
        if(a.type==='new' && s.recovery.readHistory?.()!=null)return cancel()
      } catch {return cancel()}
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
  return {tick,receive,boot,ready:kind,begin,cancel,declined,ended,
    get active(){return !!attempt},
    get closed(){return attempt?.accepted && attempt.event!==undefined && s.clock()<attempt.deadline},
    get busy(){return !!query || attempt?.phase==='verify'}}
}
module.exports={pausedRecovery}
