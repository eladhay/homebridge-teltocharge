'use strict'

const sameRecord=(a,b)=>require('node:util').isDeepStrictEqual(a,b)
const {measurement,stoppedSample,periodicSample,timestamp:strictTime}=require('./measurements')
const {matchesModel}=require('./profile')

// OCPP 1.6-J subset for one connector. Transport, HomeKit and clocks are
// injected so that the demo and the bridge exercise the same decisions.
const MAX_AGE = 120000
const COMMAND_MS = 6500
const RECOVERY_START_MS = 10000
// Reserve the outbound lane briefly for local reads. Late replies can
// still inform their individual observers, but cannot hold up Home Stop.
const READ_SLOT_MS = 500
const AUTH_WINDOW_MS = 30000
const BOOT_SKEW_MS = 5000
const RECOVERY_AGE = 48*60*60*1000
const EVIDENCE_AGE = 30000
const INSERTION_WAIT_MS = 12000
const PAUSE_SAMPLE_MS = 45000
const STREAM_MS = 45000
const END_DISPLAY_MS = 90000
const second = t => Math.floor(t/1000)*1000
const STATUS = new Set(['Available','Preparing','Charging','SuspendedEV','SuspendedEVSE',
  'Finishing','Reserved','Unavailable','Faulted'])
const activeStates = new Set(['Charging','SuspendedEV','SuspendedEVSE'])
// Previous previews wrote the same lower bound for a meter reference and
// for a dispute at the exact start time. Apply the stricter checks to both.
const savedReference = tx => !!tx && (tx.inferred || (tx.verifyAfter===tx.t && !tx.receipt))
const badStates = new Set(['Faulted','Unavailable','Reserved'])
const callErrors = new Set(['NotImplemented','NotSupported','InternalError','ProtocolError',
  'SecurityError','FormationViolation','FormatViolation','PropertyConstraintViolation',
  'OccurenceConstraintViolation','OccurrenceConstraintViolation','TypeConstraintViolation','GenericError'])
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const short = (value, size) => typeof value === 'string' && value.length > 0 && value.length <= size
// OCPP 1.6 IdToken is case insensitive. Fold protocol tokens only. URL,
// credentials, serial, message IDs and duplicate request bytes stay exact.
const token = tag => typeof tag==='string'?tag.replace(/[a-z]/g,c=>c.toUpperCase()):tag
const sameTag = (a,b)=>typeof a==='string' && token(a)===token(b)
const eventKey = (p,raw=false) => JSON.stringify([p.connectorId,strictTime(p.timestamp),raw?p.idTag:token(p.idTag),p.meterStart,p.reservationId])
// A retry can have a new call ID or vary the tag's letter case. Keep just
// the physical event coordinates for this in-memory refusal.
const sampleKey = p => JSON.stringify([p.connectorId,strictTime(p.timestamp),p.meterStart])
const validStart = p => p.connectorId===1 && typeof p.idTag==='string' && p.idTag.length<=20 &&
  Number.isSafeInteger(p.meterStart) && p.meterStart>=0 && Number.isFinite(strictTime(p.timestamp)) &&
  (p.reservationId===undefined || Number.isSafeInteger(p.reservationId))
const remember = (map,key,value) => {
  if (map.size >= 128) map.delete(map.keys().next().value)
  map.set(key,value)
}
const info = accept => ({ status:accept ? 'Accepted' : 'Invalid' })
function check(condition) {
  if (!condition) throw new TypeError('Invalid OCPP message')
}

// A dated connector and a matching run of samples can describe the
// session before the bridge can safely target it. No command reads this
// projection. Live watts still require the separate monitoring opt-in.
function homeObservation(s,row,expired=false) {
  const b=s.stream
  if (!b || b.epoch!==s.grantEpoch || s.denialWriteFailed || s.waitingRead ||
      s.queuedEnd || s.justStopped || s.pending ||
      s.endedHere.has(b.ref) || s.history?.ended.includes(b.ref) ||
      s.history?.refused?.id===b.ref || s.lastDenial?.id===b.ref) return
  const load=!expired && row.status==='Charging' && b.steadyLoad && b.power>0
  const pause=b.steadyPause && b.power===0 && !s.blocked &&
    (row.status==='SuspendedEV' || (row.status==='SuspendedEVSE' && s.plugStoppedAt===null))
  const interrupted=load && s.interrupted?.type==='stop' && s.interrupted.tx===b.ref &&
    s.transaction?.id===b.ref && s.issued?.id===b.ref
  if ((!load && !pause) || !s.streamEligible(interrupted)) return
  if (expired) {
    // The connector has aged out while a confirmed paused session is
    // returning from a gap. Two spaced, fresh, unchanged zero reports on
    // this socket can show that session. Never renew the connector, infer
    // an ID, or shorten the four-report requirement for command authority.
    const tx=s.transaction,r=s.issued
    if (s.expectedModel.chargerProfile!==undefined || !s.resumed || !tx?.recovered ||
        tx.inferred || tx.unsupportedStop || tx.id!==b.ref || !r?.receipt || r.inferred || r.unsupportedStop ||
        r.id!==b.ref || r.t!==tx.t || r.receipt!==tx.receipt || r.t>=s.bootWall ||
        r.verifyAfter!==undefined || s.stopCheck || s.meterReference || s.plugStoppedAt!==null ||
        s.pauseRegister?.issued!==r || b.energy<s.pauseRegister.energy ||
        b.confirmed || b.delayed || b.count!==b.samples || b.t<s.priorSampleAt ||
        b.first.t<row.timestamp || b.first.at<row.at ||
        b.t-b.first.t<10000 || b.at-b.first.at<10000 || !s.referenceStored()) return
  }
  // The enrollment check may involve disk reads. Recheck both clocks.
  const now=s.now(),at=s.clock()
  if (now>=b.wall && now-b.t<EVIDENCE_AGE && at>=b.at && at-b.at<EVIDENCE_AGE &&
      now>=row.received && at>=row.at && (expired || (now-row.timestamp<MAX_AGE && at-row.at<MAX_AGE)))
    return load ? {displayLoadAt:b.t} : {displayPaused:true}
}

// Both Home transports present the same observations. Never feed this
// display value back into command handling or session recovery.
function homeValue(state,field) {
  if ((field==='on' || field==='inUse') && state.displayPaused===true && !state.uncertain &&
      !state.pending && !state.unconfirmed && state.status==='Unknown' &&
      state.on===null && state.inUse===null && !state.canStart && !state.canStop) return field==='on'
  if ((field==='on' || field==='inUse') && state.stopDisplay===true && !state.uncertain &&
      state.pending==='stop' && state.status==='Unknown' && state.on===null && state.inUse===null) return false
  if (field!=='on') return state[field]
  if (state.uncertain) {
    if (!state.pending && state.status==='Charging' && state.inUse===true && state.on===true) return true
    if ((!state.pending || state.resuming) && state.sessionMismatch && state.displayStopped &&
        state.status==='SuspendedEVSE' && state.inUse===false && state.on!==true) return false
    if (!state.pending && state.sessionMismatch && state.displayPaused &&
        (state.status==='SuspendedEV' || state.status==='SuspendedEVSE') &&
        state.inUse===false && state.on===null && !state.canStart && !state.canStop) return true
    return null
  }
  if (state.on===null && state.inUse===false && !state.pending &&
      ['SuspendedEVSE','SuspendedEV'].includes(state.status)) return false
  return state.on
}

class Station {
  constructor({serial,manual=false,allowedTags=[],allowWaitingStart=false,plugAndCharge=false,makeTag,makeTransaction,recovery,
    chargerProfile,vendor,model,bindingCurrent=()=>true,enrolled=()=>false,
    now=Date.now,clock=()=>performance.now(),change=()=>{}}) {
    this.serial=serial
    this.expectedModel={chargerProfile,vendor,model}
    this.manual=manual === true
    this.bindingCurrent=bindingCurrent
    this.enrolled=enrolled
    this.tags=new Set(allowedTags)
    this.allowWaitingStart=this.manual && allowWaitingStart===true && !this.tags.size
    this.plugAndCharge=plugAndCharge
    // A disk record is only a candidate. No pending operation or permission
    // to send a command survives a disconnect or a process restart.
    this.recovery=this.manual ? recovery : null
    this.recoveryFailed=false
    const saved=this.recovery?.load(serial)
    this.emptyJournal=saved===null
    this.issued=saved?.issued ?? null
    this.priorSampleAt=0
    if (this.issued) {
      try { this.priorSampleAt=this.recovery.meterTime?.(this.issued)??0 }
      catch { this.recoveryFailed=true }
    }
    this.hold=saved?.hold ?? false
    this.plugStoppedAt=saved?.stoppedAt ?? null
    // Preserve prior ID exclusions across a restart even when a different
    // session is active. A refusal can be acted on only at its exact Stop.
    // This is a duplicate receipt only. It never grants session authority.
    this.lastDenial=this.recovery?.readRefusal?.()??null
    this.history=null
    try { this.history=this.recovery?.readHistory?.()??null }
    catch { this.historyFailed=true }
    this.unpluggedAt=saved?.availableAt ?? null
    this.plugFloor=this.plugStoppedAt ?? 0
    this.waitingBlocked=!!this.issued || this.hold
    this.makeTag=makeTag
    this.makeTransaction=makeTransaction
    this.now=now
    this.clock=clock
    this.change=change
    this.counter=0
    this.transactions=new Map()
    // A live terminal event can precede the first sample of its stream.
    // This bounded exclusion can never create or authorize a transaction.
    this.endedHere=new Map()
    // This listener can outlive several socket attempts. An event refused
    // before identification is not a fresh insertion on the next socket,
    // even if its timestamp falls inside the boot clock-skew allowance.
    this.unidentifiedStarts=new Map()
    this.homeTags=new Map((saved?.homeTags??[]).map(key=>[key,true]))
    this.grantEpoch=0
    this.homeEpoch=0
    this.blocked=false
    this.unsupportedStart=false
    this.meterReference=false
    this.detach()
  }

  get nativePlug() {
    return this.verified && this.manual && !this.tags.size && this.plugAndCharge===true
  }

  get needsRecovery() {
    return this.verified && !!this.issued && !this.transaction && !this.hold &&
      this.now()>=this.issued.t && this.now()-this.issued.t<RECOVERY_AGE
  }

  // The transport may ask for a fresh status. A repeated frame with the
  // original timestamp is insufficient to resolve either ordering.
  get needsStatusRefresh() {
    const row=this.last
    return this.verified && (!!row?.disputed || (row?.status==='Preparing' &&
      (row.timestamp===row.insertion?.after ||
        (this.plugStoppedAt!==null && row.timestamp===this.unpluggedAt))))
  }

  receipt(id,p,raw=false) {
    return this.recovery?.receipt?.(id,eventKey(p,raw),[this.nativePlug,this.allowWaitingStart,[...this.tags].sort()])
  }

  receiptMatches(id,p,key) {
    // Read exact legacy receipts as well. Never renew a grant for a retry.
    return !!key && (this.receipt(id,p)===key ||
      (token(p.idTag)!==p.idTag && this.receipt(id,p,true)===key))
  }

  liveReceipt(result) {
    return this.transaction?.result===result && !this.changingMode && this.bindingCurrent()
  }

  // A lost response can cause the charger to retransmit the identical
  // StartTransaction on a new connection. Return its original receipt only.
  // This does not create a live session or substitute for recovery evidence.
  matchesReceipt(p) {
    const tx=this.issued
    if (!tx?.receipt || this.pending || this.changingMode || this.blocked || this.hold ||
        !this.verified || !this.manual || !this.bindingCurrent() || this.stationFault) return false
    if (!this.initialStatus && !activeStates.has(this.read().status)) {
      // A lost reply can be the first request after an authenticated return.
      // Recheck the exact durable issuance and current Default ID permission.
      // This path only repeats the reply. It cannot restore a Home session.
      if (!this.resumed || !this.awaitingConnector || this.last || this.transaction ||
          this.transportUncertain || this.interrupted || this.recoveryFailed || this.historyFailed ||
          this.meterReference || !this.nativePlug || !this.defaultIdCurrent?.() || !this.enrolled() ||
          !short(p.idTag,20) || !p.idTag.trim() || p.reservationId!==undefined ||
          this.homeTags.has(this.recovery?.homeTagKey?.(p.idTag) ?? p.idTag)) return false
      try {
        const saved=this.recovery.load()
        if (!require('node:util').isDeepStrictEqual(saved.issued,tx) || saved.hold ||
            saved.stoppedAt!==null || !this.bindingCurrent() || !this.enrolled() ||
            !this.defaultIdCurrent()) return false
      } catch { return false }
    }
    const age=this.now()-tx.t
    return age>=-BOOT_SKEW_MS && age<AUTH_WINDOW_MS && tx.t===strictTime(p.timestamp) &&
      this.receiptMatches(tx.id,p,tx.receipt)
  }

  retireReceipt() {
    if (this.transaction) this.transaction.result=undefined
    if (!this.issued?.receipt) return
    const {receipt,...candidate}=this.issued
    this.saveSession(candidate,null)
  }

  saveSession(issued,stoppedAt,{hold=false,availableAt=null,keepPause=false,ending}={}) {
    if (!hold && (!issued || issued.id!==this.issued?.id || issued.t!==this.issued?.t))
      this.priorSampleAt=0
    this.queuedEnd=null
    this.meterProof=null
    if (!keepPause) this.pauseEvidence=null
    try {
      const state={issued,stoppedAt,hold,availableAt}
      if (this.recovery?.homeTagKey && this.homeTags.size) state.homeTags=[...this.homeTags.keys()]
      this.recovery?.save(state,ending)
      this.emptyJournal=false
      this.recoveryFailed=false
      this.issued=issued
      this.unpluggedAt=availableAt
      this.hold=hold
      return true
    } catch {
      // Keep a confirmed live transaction stoppable. Do not grant another
      // session when the record cannot be safely written.
      this.issued=null
      this.recoveryFailed=this.hold=this.waitingBlocked=true
      return false
    }
  }

  conflict(row) {
    if (!this.issued || (this.transaction && !this.transaction.recovered)) return
    // A current status may overtake a queued Stop (OCPP 1.6 section 3.7).
    // A held ID may only match the station's own end. Never target it with
    // a command or infer that power stopped from this first report.
    const candidate=row && this.endCandidate(row)
    this.transaction=this.stopCheck=null
    this.waitingBlocked=true
    if (candidate) {
      // A queued end can settle a hold after a restart. Carry the exact
      // latest sample into that record, even within one charger second.
      if (this.meterProof?.beforeIdle)
        this.priorSampleAt=Math.max(this.priorSampleAt,this.meterProof.latest)
      candidate.floor=this.priorSampleAt
    }
    if (this.saveSession(null,this.plugStoppedAt,{hold:true,ending:candidate}) && candidate) {
      this.queuedEnd=candidate
      // The matching sample is now an ordering floor for the held end.
      // It cannot be used as evidence of a current controllable session.
      this.meterReference=false
    }
    this.finish('unknown','conflicting recovery evidence')
  }

  // Only authenticated, unchanged resumption can match an end that was
  // still queued across another disconnect. Never carry idle observations
  // forward, renew the deadline or create a second active session.
  restoreEnd() {
    if (!this.resumed || !this.hold || this.issued || this.recoveryFailed || this.historyFailed ||
        !this.bindingCurrent()) return
    try {
      const held=this.recovery.load(),q=held?.ending
      if (!q || q.bootOnly || !held.hold || held.issued || held.stoppedAt!=null || held.availableAt!=null ||
          this.now()<q.wall || this.now()-q.wall>=MAX_AGE || this.now()-q.t>=RECOVERY_AGE) return
      this.queuedEnd={...q,restored:true,at:this.clock()-(this.now()-q.wall),
        history:structuredClone(this.history),tags:held.homeTags}
      this.priorSampleAt=q.floor
    } catch { /* Keep the existing hold. */ }
  }

  cancelEnd() {
    if (!this.queuedEnd) return
    if (this.endCurrent(this.queuedEnd)) this.saveSession(null,null,{hold:true})
    this.queuedEnd=null
  }

  endCandidate(row) {
    // An outstanding mode read does not erase an end. Home control
    // and native authorization still require their separate mode checks.
    const id=this.issued.id
    const refusal=this.history?.refused
    const sameStop=this.interrupted?.type==='stop' && this.interrupted.tx===id
    // A current meter report for the saved ID can arrive before the first
    // connector status on this socket. Preserve the queued end only if the
    // entire verified report precedes the idle status. Keep all other holds.
    const m=this.meterProof
    const ordered=m?.beforeIdle && !this.last && row.timestamp>m.latest && row.timestamp>this.priorSampleAt &&
      row.at>=m.at && row.at-m.at<EVIDENCE_AGE && row.received>=m.timestamp &&
      row.received-m.timestamp<EVIDENCE_AGE
    // On an actual Boot the matching meter can preserve only an exact
    // terminal event on this connection, never an idle-only settlement.
    const bootOnly=!this.resumed && ordered
    if (bootOnly && (this.bootIssued!==this.issued || !this.enrolled())) return
    const exactOnly=this.issued.inferred && this.issued.verifyAfter===this.issued.t &&
      this.resumed && this.enrolled()
    if (!this.needsRecovery || this.transaction || this.pending || this.late ||
        ((this.blocked || this.interrupted) && !sameStop) || (this.issued.verifyAfter!==undefined && !exactOnly) ||
        this.transportUncertain || this.stationFault || (this.meterReference && !ordered) ||
        this.historyFailed || this.recoveryFailed || this.history?.ended.includes(id) ||
        (refusal && (refusal.id===id || refusal.t>=this.issued.t)) || row.warning || !row.timestamped || row.timestamp<second(this.bootWall) ||
        row.timestamp>row.received || row.timestamp<this.issued.t ||
        this.plugStoppedAt!==null || !this.bindingCurrent()) return
    try {
      const {isDeepStrictEqual}=require('node:util')
      const stored=this.recovery.load()
      if (!isDeepStrictEqual(stored.issued,this.issued) || stored.hold || stored.stoppedAt!=null ||
          !isDeepStrictEqual(this.recovery.readHistory(),this.history)) return
      return {id,t:this.issued.t,status:row.status,until:row.timestamp,wall:row.received,at:row.at,
        ...(bootOnly?{bootOnly:true}:{}),
        ...(exactOnly?{exactOnly:true}:{}),
        history:structuredClone(this.history),tags:structuredClone(stored.homeTags)}
    } catch { return }
  }

  // Preparing and Finishing both denote no current transaction (OCPP 1.6
  // §4.9). If an end was already consumed by an older server, allow the
  // station to retire this one stale record without a synthetic Stop. Two
  // independent, recent observations on one connection are required. A
  // third, newer status still gates a separate, explicit Home Start.
  confirmIdle(row) {
    const q=this.queuedEnd
    if (!q || q.bootOnly || q.exactOnly || q.status!==row.status || row.warning || !row.timestamped ||
        row.timestamp<this.bootWall || row.received-row.timestamp>15000) return false
    // The first frame can be rounded to just before reconnection. Keep its
    // original end-matching limit and deadline even if we need a new pair.
    if (q.restored && !q.first) {
      q.first={until:row.timestamp,wall:row.received,at:row.at}
      return false
    }
    const first=q.first??q
    if (first.until<this.bootWall || first.wall-first.until>15000) {
      q.first={until:row.timestamp,wall:row.received,at:row.at}
      return false
    }
    if (row.timestamp-first.until<15000 || row.received-first.wall<15000 || row.at-first.at<15000)
      return false
    return this.settleEnd(row.timestamp)
  }

  endCurrent(q) {
    try {
      const {isDeepStrictEqual:same}=require('node:util')
      const held=this.recovery.load()
      const {id,t,until,wall,status,floor}=q
      if (q.bootOnly && (this.bootIssued?.id!==id || this.bootIssued.t!==t || !this.enrolled())) return false
      if (q.exactOnly && (!this.resumed || !this.enrolled())) return false
      const ending={id,t,until,wall,status,floor,...(q.bootOnly?{bootOnly:true}:{}),
        ...(q.exactOnly?{exactOnly:true}:{})}
      return held?.hold && !held.issued && held.availableAt==null && held.stoppedAt==null &&
        (!this.recovery.recognition || same(held.ending,ending)) &&
        same(held.homeTags,q.tags) && same(this.history,q.history) &&
        same(this.recovery.readHistory(),q.history)
    } catch { return false }
  }

  settleEnd(t,event) {
    const q=this.queuedEnd
    if (!q || (q.exactOnly && !event) || (event && (event.transactionId!==q.id || t>q.until)) ||
        t<q.t || t<this.priorSampleAt || !this.verified || !this.hold || this.issued || this.transaction || this.pending ||
        (!(event && q.restored && !this.last) && (!this.last?.timestamped || this.last.status!==q.status)) ||
        this.stationFault || this.transportUncertain || this.meterReference ||
        this.recoveryFailed || this.historyFailed || !this.bindingCurrent()) return
    if (!this.endCurrent(q)) return
    const now=this.now(),at=this.clock()
    if (now<q.wall || now-q.wall>=MAX_AGE || at<q.at || at-q.at>=MAX_AGE ||
        now-q.t>=RECOVERY_AGE || !this.bindingCurrent()) return
    this.rememberEnd(q.id,t)
    if (this.historyFailed || !this.saveSession(null,t)) return
    // Preserve historical event time. No pre-existing status can authorize
    // another write. Any later permission must be established afresh.
    this.plugStoppedAt=t
    this.queuedFloor=Math.max(this.lastEvent,now)
    this.plugFloor=Math.max(this.plugFloor,this.queuedFloor)
    this.last=this.interrupted=this.stopCheck=null
    this.blocked=false
    this.initialStatus=false
    this.justStopped=true
    this.grantEpoch++
    return true
  }

  // An out-of-order unplug can share a wallbox timestamp with Charging.
  // Finishing can also arrive in advance of the matching StopTransaction.
  // Retain the ID solely to match that Stop or independently revalidate it.
  dispute(row) {
    const tx=this.transaction || this.issued
    this.grantEpoch++
    this.initialStatus=false
    this.waitingBlocked=true
    this.last={...row,disputed:true}
    this.lastEvent=this.boundary=row.timestamp
    this.plugFloor=Math.max(this.plugFloor,row.timestamp)
    this.transaction=this.late=this.stopCheck=null
    this.saveSession({id:tx.id,t:tx.t,unsupportedStop:!!tx.unsupportedStop,verifyAfter:row.timestamp,
      ...((savedReference(this.issued) || tx.inferred) && row.timestamp>tx.t?{inferred:true}:{})},null)
    if (this.pending?.type==='start') this.finish('unknown','conflicting connector status')
  }

  freshEvidence(timestamp) {
    return timestamp>=this.bootWall && timestamp>=this.boundary && timestamp>=this.issued.t &&
      (this.issued.verifyAfter===undefined || timestamp>this.issued.verifyAfter) &&
      timestamp<=this.now()+BOOT_SKEW_MS && this.now()-timestamp<EVIDENCE_AGE
  }

  // A meter ID alone never grants control. After a matched Stop
  // on this cable, look for two independent zero-power observations with a
  // newer station-side pause between them. Keep the stream identity in
  // memory only, separate from both the active and recoverable transactions.
  canObserveStop() {
    const row=this.last
    return this.nativePlug && !this.transaction && !this.issued &&
      (!this.pending || this.pending.resume==='new') && !this.late &&
      !this.hold && !this.blocked && !this.changingMode && !this.stationFault && !this.recoveryFailed &&
      this.plugStoppedAt!==null && this.unpluggedAt===null &&
      this.now()-this.plugStoppedAt<RECOVERY_AGE &&
      row?.status==='SuspendedEVSE' && !row.warning && row.timestamped && !row.disputed &&
      row.timestamp>this.plugStoppedAt && row.timestamp>=this.bootWall &&
      row.timestamp<=row.received && this.now()>=row.received &&
      this.now()-row.timestamp<MAX_AGE && this.clock()>=row.at && this.clock()-row.at<MAX_AGE
  }

  // A refused Start can still produce periodic samples. Remember only a
  // coherent zero-power series for that exact refusal after a known Stop.
  // A different, malformed or energised stream cannot qualify by sending
  // one more zero. This is volatile exclusion evidence, never a Stop target.
  noteDeclinedMeter(p) {
    const previous=this.declinedMeter,denied=this.lastDenial,h=this.history
    this.declinedMeter=null
    if (!denied || !h || h.stop!==this.plugStoppedAt || h.refused!==null ||
        this.issued || this.transaction || this.pending || this.hold || this.blocked ||
        this.unpluggedAt!==null || this.stationFault || this.transportUncertain ||
        this.historyFailed || this.recoveryFailed || this.denialWriteFailed ||
        this.expectedModel.chargerProfile!==undefined || !this.enrolled() || !this.bindingCurrent() ||
        !denied.key || !(this.recovery?.checkedRefusal || this.recovery?.readRefusal) ||
        this.last?.warning || this.last?.status==='Charging' ||
        denied.id!==p.transactionId || denied.t<=h.stop || !h.ended.length ||
        h.ended.includes(denied.id) || this.endedHere.has(denied.id)) return
    const b=periodicSample(p),now=this.now()
    const register=this.declinedRegister?.entry===denied?this.declinedRegister.meter:undefined
    if (!b || b.power!==0 || b.t<=denied.t || b.t>now || now-b.t>=EVIDENCE_AGE ||
        (register!==undefined && register!==b.energy) ||
        (this.lastSimpleEnd && this.lastSimpleEnd.meterStop!==b.energy) ||
        (this.meterReference && (!previous || previous.ref!==b.ref ||
         previous.stop!==h.stop || b.t<previous.t || previous.energy!==b.energy))) return
    // At rest this firmware can still report current. In that case, or
    // without the original register, require repeated, flat measurements.
    const at=this.clock(),extra=register===undefined || stoppedSample(p).current!==false
    const ordered=previous && b.t>previous.t && at>previous.at && now>=previous.received &&
      now-previous.t<PAUSE_SAMPLE_MS && at-previous.at<PAUSE_SAMPLE_MS
    const prior=ordered?{t:previous.t,at:previous.at,extra:previous.extra}:null
    const first=ordered && previous.prior
    const three=first && b.t-first.t>=15000 && at-first.at>=15000 &&
      now-first.t<PAUSE_SAMPLE_MS && at-first.at<PAUSE_SAMPLE_MS
    const confirmed=!!(three || (!extra && !previous?.extra && !previous?.prior?.extra))
    this.declinedMeter={...b,stop:h.stop,denial:denied,extra,at,received:now,prior,confirmed}
  }

  // Recheck the journal at an authorization boundary. A fresh Default ID
  // grant may precede connector status, but never approves the old Start.
  hasBlockingMeter() {
    if (!this.meterReference) return false
    const r=this.reconnecting
    if (!r?.declined || !this.declinedCurrent(r) || !this.refusalCurrent()) return true
    try {
      const saved=this.recovery.load()
      return !saved || saved.issued || saved.hold || saved.availableAt!=null ||
        saved.stoppedAt!==r.stop || !sameRecord(this.recovery.readHistory(),r.history)
    } catch { return true }
  }

  declinedCurrent(r) {
    const b=this.declinedMeter,h=this.history,now=this.now()
    return !!(b?.confirmed && r.declined===b && this.verified && this.enrolled() &&
      this.lastDenial===b.denial && !this.denialWriteFailed && !this.endedHere.has(b.ref) &&
      !this.historyFailed && !this.recoveryFailed && sameRecord(h,r.history) &&
      this.plugStoppedAt===b.stop && this.unpluggedAt===null &&
      now>=this.bootWall && this.bootWall>b.t && now-b.stop<RECOVERY_AGE && this.clock()>=this.bootAt)
  }

  // A queued call can have a new message ID on this socket. Acknowledge
  // only the identical recorded end or denial. Neither can grant access,
  // cancel a later Start or count as a new connector observation.
  declinedRetry(action,p) {
    const denied=this.lastDenial
    if (!denied?.key || !this.verified || !this.manual || this.tags.size ||
        this.expectedModel.chargerProfile!==undefined || this.issued || this.transaction ||
        !this.history || this.history.stop!==this.plugStoppedAt || this.history.refused!==null ||
        denied.t<=this.plugStoppedAt || this.unpluggedAt!==null ||
        !this.enrolled() || !this.bindingCurrent()) return
    if (action==='StopTransaction' && sameRecord(this.lastSimpleEnd,p) &&
        strictTime(p.timestamp)===this.plugStoppedAt && this.history.ended.includes(p.transactionId))
      return {}
    if (action!=='StartTransaction' || !validStart(p) || denied.t!==strictTime(p.timestamp)) return
    // This receipt is written only for a refused native Start. During
    // readback nativePlug is false. Reproduce its original policy solely
    // to repeat Invalid, even when the in-memory event cache is empty.
    const matches=raw=>this.recovery?.receipt?.(denied.id,eventKey(p,raw),[true,this.allowWaitingStart,[]])===denied.key
    if (matches(false) || (token(p.idTag)!==p.idTag && matches(true)))
      return {transactionId:denied.id,idTagInfo:info(false)}
  }

  cancelPreparing() {
    this.reconnecting=null
    if (this.late?.preparing) this.late=null
    if (this.pending?.preparing && !this.pending.observed)
      this.finish('unknown','reconnect evidence lost')
  }

  observePreparing(p) {
    const r=this.reconnecting,row=this.last
    if (!r?.boot || row.status!=='Preparing') return
    const t=strictTime(p.timestamp)
    if (t!==row.timestamp || t>row.received || row.received-t>=MAX_AGE ||
        (r.seen && t<r.seen.timestamp)) return this.cancelPreparing()
    // TeltoCharge can round its first report down to the boot second.
    // Ignore it. A duplicate never refreshes the last qualified pair.
    if (t<=this.bootWall) return
    const first=r.first
    if (!first || row.at-first.at>=90000 || row.received-first.timestamp>=90000) {
      r.first=row
      r.qualified=null
    } else if (t-first.timestamp>=15000 && row.at-first.at>=15000 &&
        row.received-first.received>=15000) {
      r.qualified=r.first=row
    }
    r.seen=row
  }

  preparingProof() {
    const r=this.reconnecting,q=r?.qualified,now=this.now(),at=this.clock()
    if (q && (!r.declined || this.declinedCurrent(r)) && r.seen===this.last && !this.last.disputed && !this.needsStatusRefresh &&
        now>=r.seen.received && now-q.timestamp<90000 && at>=r.seen.at && at-q.at<90000 &&
        (!this.interrupted || this.late?.interrupted===this.interrupted) &&
        !this.transportUncertain && this.meterReference && this.verified &&
        !this.stationFault && this.plugStoppedAt===r.stop && now>=r.stop && now-r.stop<RECOVERY_AGE)
      return r
  }

  // A stable pair can justify asking for a dated pause. It cannot supply it.
  // observeStop keeps a prior sample only for the same reference and register.
  needsPauseRefresh() {
    const b=this.pauseEvidence,prior=b?.prior
    return !!(prior && b.energy!==undefined && b.t-prior.t>=15000 && b.at-prior.at>=15000 &&
      this.now()>=b.received && this.now()-prior.t<PAUSE_SAMPLE_MS &&
      this.clock()>=b.at && this.clock()-prior.at<PAUSE_SAMPLE_MS &&
      this.meterReference && !this.transportUncertain && !this.pending && !this.paused?.active &&
      this.canObserveStop() && this.bindingCurrent())
  }

  observeStop(p) {
    const old=this.pauseEvidence
    this.pauseEvidence=null
    const now=this.now(),at=this.clock()
    this.pauseCheck=undefined
    if (this.transaction || this.issued || !this.nativePlug || this.plugStoppedAt===null) return
    const {time:t,issue,current,energy}=stoppedSample(p)
    if (!Number.isFinite(t) || t>now || !this.canObserveStop()) {
      // A delayed stream of zeros must not undo a newer load or a gap
      // in the evidence. Malformed reports have no trustworthy source time.
      this.pauseFloor=Math.max(this.pauseFloor,now)
      const row=this.last
      const status=!row?.timestamped?'no dated pause':row.timestamp>row.received?'pause clock ahead':
        row.timestamp<this.bootWall?'pause predates boot':!this.canObserveStop()?'pause ineligible':'dated pause'
      this.pauseCheck=status+', '+(issue || (t>now?'meter clock ahead':'zero observed'))
      return
    }
    if (t<=this.pauseFloor || t<this.last.timestamp || now-t>=PAUSE_SAMPLE_MS) {
      this.pauseCheck=t<=this.pauseFloor?'repeated or older sample':t<this.last.timestamp?'meter predates pause':'expired sample'
      return
    }
    this.pauseFloor=t
    const same=old && old.ref===p.transactionId && now>=old.received &&
      now-old.t<PAUSE_SAMPLE_MS && at>old.at && at-old.at<PAUSE_SAMPLE_MS
    if (same && old.energy!==undefined && old.energy!==energy) {
      this.pauseCheck='import register changed or missing'
      return
    }
    // Keep only the last pair. An EVSE may report current while active
    // power is zero. Require three explicit zeros and an unchanged import
    // register over at least one reporting interval in that case.
    const prior=same && old.energy===energy?{t:old.t,at:old.at,current:old.current}:null
    const three=!!(prior && old.prior && now-old.prior.t<PAUSE_SAMPLE_MS &&
      at-old.prior.at<PAUSE_SAMPLE_MS && t-old.prior.t>=15000 && at-old.prior.at>=15000)
    const extra=current || prior?.current
    const bracket=!!(same && old.t<this.last.timestamp && this.last.timestamp<t &&
      old.at<this.last.at && this.last.at<at)
    const ordered=same && (old.confirmed || bracket || (three && old.bracket))
    const confirmed=!!(ordered && (!extra || (energy!==undefined && three)))
    const flat=confirmed && three && energy!==undefined && (bracket || old.bracket || old.flat)
    // A single missing 15 s sample can push the oldest of three zeros out
    // of the window. A consistent zero may retain the *original* display
    // deadline, never the stream, command permission or a new deadline.
    let held=null
    if (!confirmed && prior && energy!==undefined) {
      const display=old.flat?old:old.held
      if (display && now-display.t<PAUSE_SAMPLE_MS && at-display.at<PAUSE_SAMPLE_MS)
        held={t:display.t,at:display.at}
    }
    this.pauseEvidence={ref:p.transactionId,t,at,received:now,confirmed,energy,current,prior,bracket,held,
      flat,stream:flat?(old.flat?old.stream:{}):null}
    this.pauseCheck=confirmed?(extra?'confirmed pause with flat register':'confirmed pause'):
      held?'retaining prior display until expiry':
      extra && !three?'zero power with current, checking register':same?'awaiting intervening pause':
      old && old.ref!==p.transactionId?'stream changed':'first zero'
  }

  // Some returning stations explicitly reject every status trigger while
  // sending current periodic readings. Treat the one connector as authoritative
  // for its live transaction, without inventing a connector enum or battery state.
  streamEligible(resolvingStop=false,retaining=false) {
    // A dated active connector corroborates the meter stream. Merely
    // receiving a status must never disable the meter-only recovery path.
    const row=this.last
    const compatible=row ? row.timestamped && !row.disputed && !row.warning &&
      activeStates.has(row.status) && row.timestamp>=this.bootWall && row.timestamp<=row.received &&
      this.now()>=row.received && this.clock()>=row.at :
      this.awaitingConnector || this.queuedActiveEpoch===this.grantEpoch
    const matched=resolvingStop && this.interrupted?.type==='stop' && this.interrupted.tx===this.issued?.id
    return compatible && this.verified && this.manual && this.nativePlug &&
      !this.stationFault && !this.hold && (!this.transportUncertain || retaining) &&
      (matched || (!this.blocked && !this.interrupted)) &&
      !this.historyFailed && !this.recoveryFailed && !this.changingMode &&
      !this.late && !this.renewal && !this.paused?.active && this.unpluggedAt===null &&
      this.paused?.modeVerified?.() && this.bindingCurrent() && this.enrolled()
  }

  // A tolerant boot read cannot distinguish an empty journal from an
  // unreadable one. Check the exclusion record before adopting an ID
  // and again before dispatch to a target learned from the meter.
  refusalCurrent() {
    if (this.denialWriteFailed) return false
    try {
      const read=this.recovery?.checkedRefusal??this.recovery?.readRefusal
      return !read || sameRecord(this.lastDenial,read.call(this.recovery)??null)
    } catch { return false }
  }

  referenceStored() {
    try {
      const state=this.recovery.load()
      return state && !state.hold && state.stoppedAt==null && state.availableAt==null &&
        sameRecord(state.issued,this.issued) &&
        sameRecord(state.homeTags??[],[...this.homeTags.keys()]) &&
        (!this.recovery.readHistory || sameRecord(this.history,this.recovery.readHistory())) &&
        this.refusalCurrent()
    } catch { return false }
  }

  referenceCurrent(dispatch=false) {
    const tx=this.transaction
    if (!tx?.inferred) return true
    try {
      if (dispatch && !this.referenceStored()) return false
      if (tx!==this.transaction || !this.verified || !this.issued || this.issued.id!==tx.id || this.issued.t!==tx.t ||
          this.hold || this.recoveryFailed || this.historyFailed || this.stationFault ||
          this.endedHere.has(tx.id) || !this.paused?.modeVerified?.() ||
          !this.bindingCurrent() || !this.enrolled()) return false
      if (!this.last || this.clock()-this.last.at>=MAX_AGE || this.now()-this.last.timestamp>=MAX_AGE)
        return !!this.currentStream()
      return !this.last.disputed && !this.last.warning && activeStates.has(this.last.status) &&
        this.last.timestamped && this.clock()-this.last.at<MAX_AGE &&
        this.now()-this.last.timestamp<MAX_AGE
    } catch {return false}
  }

  streamCurrent(b) {
    const wall=this.now(),at=this.clock()
    return b?.confirmed && this.transaction?.id===b.ref && this.grantEpoch===b.epoch &&
      wall>=b.wall && wall-b.t<STREAM_MS && at>=b.at && at-b.at<STREAM_MS
  }

  currentStream() {
    const b=this.stream
    // The original display can outlive a delayed pong. Command eligibility
    // is checked separately and remains false while writes are suspended.
    if (b?.confirmed && this.streamEligible(false,true) && this.streamCurrent(b)) return b
  }

  // Treat a periodic series as one account of the current connector. A
  // StatusNotification can contradict that account, never require a local
  // historical Stop simply because it arrived before the fourth sample.
  // Track the current run of power/energy separately from ID continuity.
  recordStream(b,prev,at,wall,gap) {
    const same=prev && b.ref===prev.ref && prev.epoch===this.grantEpoch &&
      at>=prev.at && at-prev.at<gap && wall>=prev.wall && b.t-prev.t<gap
    if (same && (b.t<=prev.t || b.energy<prev.energy)) return
    const start={t:b.t,at,energy:b.energy}
    const first=same?prev.first:start
    const count=same?prev.count+1:1
    const confirmed=count>=4 && at-first.at>=30000 && b.t-first.t>=30000
    const zero=b.power===0
    const steadyPause=!!(same && zero && prev.power===0 && b.energy===prev.energy)
    const steadyLoad=!!(same && !zero && prev.power>0 && b.energy>prev.energy)
    const continuing=steadyPause || (same && !zero && prev.power>0)
    const phase=continuing?prev.phase:start
    const samples=continuing?prev.samples+1:1
    const rise=steadyLoad?start:continuing?prev.rise:null
    return {...b,at,wall,first,count,confirmed,epoch:this.grantEpoch,
      steadyPause,steadyLoad,phase,samples,rise}
  }

  // A current Stop linked to a refusal is still a conflicting event.
  // An unrelated past cable's history is only a list of exclusions.
  corroborateStream(stream) {
    const {at,wall,t,phase,power,samples,rise}=stream
    const row=this.last
    if (this.denialWriteFailed || (this.history?.refused && this.history.stop===this.plugStoppedAt))
      return 'history'
    if (samples<4 || at-phase.at<30000 || t-phase.t<30000) return 'waiting'
    // streamEligible has already excluded warnings, faults, disputed,
    // undated and non-active reports. An old compatible report expires
    // just like a missing one. It must not permanently veto a live series.
    if (!row || wall-row.timestamp>=MAX_AGE || at-row.at>=MAX_AGE) return
    if (t<row.timestamp) return 'stale'
    if (row.status==='Charging')
      return power>0 && rise && t-rise.t<PAUSE_SAMPLE_MS && at-rise.at<PAUSE_SAMPLE_MS ? undefined : 'status'
    if (power!==0) return 'status'
    // A recent charger-side pause after a known Stop can still represent
    // the previous cable transaction. Wait for a refreshed status inside
    // the series, or for the old status to expire. Never close it here.
    if (row.status==='SuspendedEVSE' && this.plugStoppedAt!==null &&
        (row.timestamp<=phase.t || row.at<=phase.at)) return 'waiting'
  }

  // Compare the live store with the evidence at connection time. A first
  // run may have no session file. Losing an existing file during this
  // connection, corruption, or a conflicting writer cannot be ignored.
  streamRecordCurrent() {
    try {
      const saved=this.recovery.load()
      const intact=saved ? !saved.hold && saved.availableAt==null &&
        saved.stoppedAt===this.plugStoppedAt && sameRecord(saved.issued,this.issued) &&
        sameRecord(saved.homeTags??[],[...this.homeTags.keys()]) :
        saved===null && this.emptyJournal && !this.issued && this.plugStoppedAt===null
      return intact &&
        (!this.recovery.readHistory || sameRecord(this.history,this.recovery.readHistory())) &&
        this.refusalCurrent()
    } catch {return false}
  }

  observeStream(p) {
    const prev=this.stream
    this.stream=undefined
    const resolving=this.interrupted?.type==='stop' && this.interrupted.tx===this.issued?.id
    const decide=reason=>{this.streamDecision=reason}
    const active=!resolving && this.streamCurrent(prev)
    if (!this.streamEligible(resolving,active)) return decide('mode')
    // A user Stop can be waiting briefly for a read reply. While it waits,
    // keep only an already proven target. Never learn one during the wait.
    const waiting=active && this.waitingRead?.start===false && this.waitingRead===this.readSlot
    if ((this.waitingRead && !waiting) || this.pending || !this.recovery?.save ||
        this.queuedEnd || this.justStopped) return decide('busy')
    const b=periodicSample(p),wall=this.now(),at=this.clock()
    if (!b) return decide('invalid')
    if (this.endedHere.has(b.ref) || this.history?.ended.includes(b.ref)) return decide('ended')
    if (b.ref===this.lastDenial?.id || b.ref===this.history?.refused?.id) return decide('denied')
    if (b.t<this.bootWall || b.t<=this.plugStoppedAt || b.t<=this.history?.stop ||
        b.t>wall || (resolving && b.t<=this.interrupted.since)) return decide('stale')
    if ((this.issued && !this.transaction && !this.needsRecovery) ||
        (this.issued && (b.ref!==this.issued.id || b.t<this.issued.t)) ||
        (this.transaction && b.ref!==this.transaction.id)) return decide('conflict')
    // A burst of delayed periodic messages is common after a reconnect.
    // Keep an existing proof only on this connection, for its original
    // lifetime. Delayed data can contradict it but cannot renew it, count
    // toward acquisition, update displayed power or provide a Stop target.
    // In-flight reports during a delayed ping can veto the held proof.
    // They cannot acquire or renew it until this socket answers.
    const late=this.transportUncertain || wall-b.t>=10000
    const continuing=active && this.issued?.id===b.ref && !(this.issued.verifyAfter>this.issued.t)
    if ((waiting || this.transportUncertain) && !continuing) return decide('busy')
    if (continuing) {
      const floor=prev.delayed??prev
      if (waiting || late || prev.delayed || b.t===floor.t || at-prev.at>=35000 || b.t-prev.t>=35000) {
        if (!this.referenceStored()) return decide('storage')
        // Disk checks can consume the remaining lifetime of either sample.
        if (!this.streamCurrent(prev) || this.now()<wall || this.clock()<at ||
            (!late && this.now()-b.t>=10000)) return decide('stale')
      }
      if (b.t<floor.t || b.energy<floor.energy) return decide('stale')
      if (late || b.t===floor.t) {
        const compatible=b.t===floor.t ? b.energy===floor.energy && b.power===floor.power :
          b.power===0 ? prev.power===0 && b.energy===prev.energy : prev.power>0
        if (compatible) {
          // Remember a newer register only as a lower bound for the next
          // sample. The authoritative timestamps and count stay untouched.
          if (b.t>floor.t) prev.delayed=b
          this.stream=prev
        }
        return decide('stale')
      }
    }
    // A returning wallbox may queue one meter report just before the
    // fourth fresh sample. With a directly issued ID and no connector
    // report, keep only the prior three samples and a contradiction floor.
    if (prev?.count===3 && (late || prev.delayed)) {
      const floor=prev.delayed??prev
      if (!this.resumed || !this.awaitingConnector || this.last || !this.needsRecovery || !this.issued.receipt ||
          this.issued.inferred || this.issued.unsupportedStop || this.issued.verifyAfter!==undefined ||
          this.issued.t>=this.bootWall || this.interrupted || this.stopCheck || this.readBusy ||
          prev.epoch!==this.grantEpoch || prev.ref!==b.ref || prev.samples!==3 ||
          (late && prev.delayed) || floor.t<this.priorSampleAt || b.t<=floor.t ||
          b.energy<floor.energy ||
          (b.power===0 ? prev.power!==0 || b.energy!==prev.energy : prev.power===0))
        return decide('stale')
      // recordStream starts over at count one on a fresh packet outside
      // continuity. Only a skipped packet needs a separate lifetime check.
      if (late) {
        if (!this.referenceStored()) return decide('storage')
        const now=this.now(),clock=this.clock()
        if (now<wall || wall<prev.wall || now-prev.wall>=35000 || clock<at ||
            at<prev.at || clock-prev.at>=35000 || b.t-prev.t>=35000) return decide('stale')
        this.stream={...prev,delayed:b}
        return decide('stale')
      }
    }
    if (late) return decide('stale')
    if (b.t<=this.issued?.verifyAfter) return decide('conflict')
    // A gap resets the sample run. Keep only a same-socket veto against
    // displaying two matching zeros below the earlier register. Never use
    // this value for publishing watts, timing or authorizing a command.
    if (this.resumed && this.issued?.receipt && !this.issued.inferred &&
        (this.pauseRegister?.issued!==this.issued || b.energy>this.pauseRegister.energy))
      this.pauseRegister={issued:this.issued,energy:b.energy}
    const stream=this.stream=this.recordStream(b,prev,at,wall,continuing?STREAM_MS:35000)
    if (!stream) return decide('stale')
    if (!stream.confirmed) return decide('waiting')
    if (this.transaction && !resolving) {
      this.streamFloor=b.t
      return decide('confirmed')
    }
    if (this.issued) {
      // A disputed transaction needs a fresh matching status and meter.
      // An uncertain Stop requires wholly new evidence for that exact ID.
      if (this.issued.verifyAfter>this.issued.t) return decide('conflict')
      if (!resolving && this.last &&
          (wall-this.last.timestamp<MAX_AGE && at-this.last.at<MAX_AGE)) return decide('status')
    } else {
      const reason=this.corroborateStream(stream)
      if (reason) return decide(reason)
    }
    const current=()=>this.stream===stream && this.grantEpoch===stream.epoch &&
      this.streamEligible(resolving) && this.now()>=wall && this.now()-b.t<10000 &&
      this.clock()>=at && this.clock()-at<10000
    if (!this.streamRecordCurrent()) return decide('storage')
    if (!current()) return decide('stale')
    // Persist only the station's current reference and a time boundary.
    // No new Start receipt, grant or outbound command is produced.
    const entry=this.issued??{id:b.ref,t:b.t,verifyAfter:b.t,unsupportedStop:false,inferred:true}
    if (!this.issued && !this.saveSession(entry,null))return decide('storage')
    if (!current()) return decide('stale')
    this.plugStoppedAt=null
    this.plugFloor=Math.max(this.plugFloor,stream.first.t)
    this.priorSampleAt=Math.max(this.priorSampleAt,second(entry.t))
    this.meterReference=false
    this.waitingBlocked=true
    if (resolving) {
      this.interrupted=this.stopCheck=null
      this.blocked=false
    }
    this.streamFloor=b.t
    this.transaction={...entry,recovered:true,inferred:true}
    decide('confirmed')
  }

  // A single delayed periodic report can follow a current one before
  // the connector arrives. Preserve the existing proof only. Neither
  // the timestamp nor its 30-second lifetime may advance.
  keepCurrentMeter(p) {
    const m=this.meterProof,issue=this.issued
    if (!m?.point || m.reordered || !m.beforeIdle || !this.awaitingConnector || !this.resumed || !this.needsRecovery ||
        this.expectedModel.chargerProfile!==undefined || !this.manual || this.tags.size ||
        this.queuedEnd || this.interrupted || this.last || this.transportUncertain || this.pending ||
        this.blocked || this.stationFault || this.justStopped || this.recoveryFailed || this.historyFailed ||
        !issue.receipt || issue!==m.owner || issue.verifyAfter!==undefined || issue.inferred ||
        issue.unsupportedStop || issue.t>=this.bootWall || m.timestamp<this.bootWall ||
        m.timestamp<m.latest || m.timestamp<this.priorSampleAt || m.timestamp>m.received ||
        this.clock()<m.at || this.clock()-m.at>=EVIDENCE_AGE || this.now()<m.received ||
        !this.freshEvidence(m.timestamp)) return false
    const b=periodicSample(p)
    return !!b && b.ref===issue.id && b.t<this.bootWall && b.energy<=m.point.energy &&
      this.bindingCurrent() && this.enrolled() && this.referenceStored()
  }

  meter(p) {
    // Station-wide energy has no connector authority. Acknowledge it apart
    // from the session, including while waiting for a queued terminal event.
    if (p.connectorId===0) {
      check(Array.isArray(p.meterValue) && p.meterValue.length>0 &&
        p.meterValue.every(row=>Number.isFinite(strictTime(row?.timestamp)) &&
          Array.isArray(row.sampledValue) && row.sampledValue.length>0 &&
          row.sampledValue.every(v=>typeof v?.value==='string')))
      return {}
    }
    check(p.connectorId===1)
    // A known closing sample must not revive an ended session.
    if (this.history?.ended.includes(p.transactionId) && Array.isArray(p.meterValue) && p.meterValue.length &&
        p.meterValue.every(row=>strictTime(row?.timestamp)<=this.history.stop ||
          (Number.isFinite(strictTime(row?.timestamp)) && Array.isArray(row.sampledValue) &&
            row.sampledValue.length && row.sampledValue.every(v=>v?.context==='Transaction.End')))) return {}
    // A queued historical sample cannot override the wallbox's later dated
    // unplug. Mixed, current, malformed and ambiguous batches stay guarded.
    if (this.availableFloor && Array.isArray(p.meterValue) && p.meterValue.length &&
        p.meterValue.every(row=>strictTime(row?.timestamp)<this.availableFloor)) return {}
    // OCPP may deliver the previous transaction's samples before its end.
    // A strictly pre-connection sample of this ID cannot prove activity
    // now. Keep only the latest time as a lower bound for that end.
    const prior=this.queuedEnd || (this.needsRecovery && this.issued)
    if (prior && p.transactionId===prior.id && Array.isArray(p.meterValue) &&
        p.meterValue.length && p.meterValue.length<=128 && p.meterValue.every(row=>{
          const t=strictTime(row?.timestamp)
          return t>=prior.t && t<this.bootWall && Array.isArray(row.sampledValue) &&
            row.sampledValue.length && row.sampledValue.length<=128 && row.sampledValue.every(measurement)
        })) {
      if (this.keepCurrentMeter(p)) {
        // Do not use a retained point to settle an idle or closing event.
        this.meterProof.beforeIdle=false
        this.meterProof.reordered=true
        this.queuedMeterDecision='keptCurrentMeter'
      } else {
        this.meterProof=null
        this.queuedMeterDecision='queuedMeter'
      }
      for (const row of p.meterValue) this.priorSampleAt=Math.max(this.priorSampleAt,strictTime(row.timestamp))
      if (this.queuedEnd && this.queuedEnd.floor<this.priorSampleAt) {
        const q=this.queuedEnd
        if (!this.endCurrent(q)) { this.queuedEnd=null; return {} }
        q.floor=this.priorSampleAt
        if (this.saveSession(null,null,{hold:true,ending:q})) this.queuedEnd=q
      }
      return {}
    }
    this.noteDeclinedMeter(p)
    if(this.reconnecting)this.cancelPreparing()
    this.cancelEnd()
    if (this.pending?.resume && !this.pending.observed) {
      const b=stoppedSample(p)
      if (this.pending.resume!=='new' || p.transactionId!==this.pending.priorRef ||
          b.energy!==this.pending.priorWh || !Number.isFinite(b.time) ||
          b.time>this.now() || this.now()-b.time>=30000)
        this.finish('unknown','meter changed during recovery')
    }
    // A solicited, slightly backdated response may be neutral. It cannot
    // refresh the periodic stream, advance a proof or supply a transaction.
    if (this.paused?.consumeLateProbe?.(p)) return {}
    this.observeStop(p)
    this.observeStream(p)
    const previous=this.meterProof
    const beforeIdle=(this.resumed || (this.bootIssued && this.bootIssued===this.issued)) &&
      !this.last && (!this.meterReference || previous?.beforeIdle===true)
    this.meterProof=null
    check(Array.isArray(p.meterValue))
    if (p.transactionId==null) return {}
    if (!this.transaction) this.waitingBlocked=this.meterReference=true
    // An ill-typed reference cannot corroborate a session or erase its
    // saved issuance. A fresh, different integer still signals conflict.
    check(Number.isSafeInteger(p.transactionId))
    if (!this.issued) return {}
    // Historical samples, billing boundaries and empty reports are not
    // evidence of a current session. A meter ID can only corroborate ours.
    if (p.transactionId!==this.issued.id) {
      if (p.meterValue.some(row=>this.freshEvidence(strictTime(row?.timestamp)))) this.conflict()
      return {}
    }
    // Recovery grants control. Apply the same units, raw decimal, context
    // and calendar validation as the collector before granting Stop.
    const fresh=p.meterValue.length && p.meterValue.length<=128 && p.meterValue.every(row=>
      this.freshEvidence(strictTime(row?.timestamp)) && Array.isArray(row.sampledValue) &&
      row.sampledValue.length && row.sampledValue.length<=128 && row.sampledValue.every(measurement))
    if (fresh) {
      const times=p.meterValue.map(row=>strictTime(row.timestamp))
      // A strictly earlier terminal event cannot predate the last valid
      // transaction sample. Allow for whole-second wallbox precision.
      const newest=Math.max(...times)
      // Write at most once per advancing charger second. Never persist a
      // future sample, watts, phase data, tag or command in this guard.
      const at=second(newest)
      if (newest<=this.now() && at>=this.issued.t && at>this.priorSampleAt) {
        this.priorSampleAt=at
        try { this.recovery?.noteMeter?.(this.issued,at) }
        catch { this.recoveryFailed=true }
      }
      // The skipped point can constrain a later end, never corroborate
      // a connector report or provide a new deadline for recovery.
      if (this.needsRecovery && this.stream?.delayed && !this.stream.confirmed) {
        this.meterProof=previous
      } else if (this.needsRecovery) {
        // A delayed batch must never move the queued end boundary back.
        const latest=beforeIdle && previous?.beforeIdle ? Math.max(previous.latest,newest) : newest
        this.meterProof={at:this.clock(),received:this.now(),timestamp:Math.min(...times),latest,
          beforeIdle:beforeIdle && newest<=this.now() && this.priorSampleAt>=at}
        if (this.meterProof.beforeIdle && this.resumed && this.expectedModel.chargerProfile===undefined) {
          const point=periodicSample(p)
          if (point) {
            this.meterProof.point={energy:point.energy}
            this.meterProof.owner=this.issued
          }
        }
        this.reconcile()
      }
    }
    return {}
  }

  reconcile() {
    const status=this.last, meter=this.meterProof
    if (!this.needsRecovery || this.stationFault || this.pending || !meter || !this.bindingCurrent() ||
        !status?.timestamped || !activeStates.has(status.status) ||
        ![meter,status].every(row=>this.clock()-row.at<EVIDENCE_AGE && this.freshEvidence(row.timestamp))) return
    if (meter.reordered && (meter.owner!==this.issued || !this.resumed ||
        this.interrupted || this.blocked || this.queuedEnd || this.justStopped ||
        this.issued.verifyAfter!==undefined || this.issued.inferred || this.issued.unsupportedStop ||
        meter.latest<this.priorSampleAt || !this.streamEligible() || !this.referenceStored() ||
        !this.needsRecovery || ![meter,status].every(row=>this.now()>=row.received &&
          this.clock()>=row.at && this.clock()-row.at<EVIDENCE_AGE && this.freshEvidence(row.timestamp)))) return
    // Receiving a queued pair after a lost reply says nothing about
    // whether the charger processed that Stop.
    const inferred=savedReference(this.issued)
    if (this.interrupted?.type==='stop') {
      const {tx,since}=this.interrupted
      // On a new Boot an already issued transaction can have a pair
      // stamped at the boot boundary. An inferred ID needs later proof.
      const tie=!inferred && !this.resumed && this.bootWall===since
      if (status.warning || tx!==this.issued.id || [meter,status].some(row=>
          row.timestamp<since || (row.timestamp===since && !tie))) return
    }
    if (inferred && (meter.latest>meter.received || meter.latest<this.priorSampleAt ||
        this.endedHere.has(this.issued.id) || this.history?.ended.includes(this.issued.id) ||
        this.history?.refused?.id===this.issued.id || this.lastDenial?.id===this.issued.id ||
        !this.referenceStored() || !this.streamEligible(true) || !this.needsRecovery ||
        ![meter,status].every(row=>this.now()>=row.received && this.clock()>=row.at && this.clock()-row.at<EVIDENCE_AGE &&
          this.freshEvidence(row.timestamp)))) return
    this.transaction={...this.issued,recovered:true,...(inferred?{inferred:true}:{})}
    // This is independent evidence of an open session, never a successful
    // Stop. A trigger acknowledgement or a meter ID alone cannot resolve it.
    if (this.interrupted?.tx===this.transaction.id) this.interrupted=null
    this.blocked=this.meterReference=false
    this.meterProof=null
  }

  attach(send) {
    this.detach()
    this.send=send
  }

  sentRead(id) {
    this.finishRead(false)
    this.readSlot={id,at:this.clock()}
  }

  get readBusy() {
    return !!this.readSlot && this.clock()-this.readSlot.at<READ_SLOT_MS
  }

  finishRead(ready) {
    const slot=this.readSlot
    this.readSlot=null
    slot?.done?.(ready)
  }

  // Revalidate on both edges of a temporary suspension. Do not save a
  // second copy that could survive expiry, a conflict, a boot or a detach.
  storedStream() {
    const tx=this.transaction
    return tx && this.issued?.id===tx.id && this.issued.t===tx.t &&
      !this.queuedEnd && !this.justStopped && !this.meterReference && !this.endedHere.has(tx.id) &&
      this.referenceStored() && this.currentStream()
  }

  resumeWrites() {
    if (!this.transportUncertain) return
    if (this.stream && !this.storedStream()) this.stream=undefined
    this.transportUncertain=false
  }

  // Silence never confirms a write. Revoke unused grants before waiting
  // for a delayed pong, preserving an already observed transaction or Stop.
  suspendWrites() {
    this.remoteEnd=null
    if (this.stream && (this.pending?.attempted || !this.storedStream())) this.stream=undefined
    this.renewal=null
    this.finishRead(false)
    this.transportUncertain=true
    this.paused?.cancel('unknown')
    const starting=this.pending?.type==='start' && !this.pending.observed
    if (starting || this.late) {
      this.grantEpoch++
      this.late=null
      if (starting) this.finish(this.pending.attempted?'unknown':'unconfirmed','heartbeat timeout')
    }
    this.publish()
  }

  detach() {
    this.remoteEnd=null
    this.stream=this.streamFloor=this.pauseRegister=undefined
    this.renewal=null
    this.finishRead(false)
    this.queuedEnd=null
    // Take only an exclusion from the old socket. None of its readings
    // authorize a command or prove a session ended on the next socket.
    // attach() also calls detach() when the socket is already gone.
    // A quiet, unverified socket has no new evidence. It cannot reset
    // the original exclusion's lifetime or inherit any verified readings.
    const quiet=!this.verified && this.reconnecting && !this.reconnecting.boot
    if (this.send && !quiet) {
      if (this.declinedMeter && this.verified) this.declinedMeter.detached=true
      const b=this.pauseEvidence,h=this.history,now=this.now(),at=this.clock()
      this.reconnecting=this.verified && this.meterReference && b?.flat && b.stream &&
        !this.pending && !this.interrupted && !this.paused?.active && !this.blocked &&
        !this.issued && !this.transaction && !this.hold && !this.stationFault &&
        h?.stop===this.plugStoppedAt && h?.refused===null && !h.ended.includes(b.ref) &&
        now>=b.received && now-b.t<PAUSE_SAMPLE_MS && at>=b.at && at-b.at<PAUSE_SAMPLE_MS ?
        {ref:b.ref,stop:h.stop,history:structuredClone(h),wall:now,at,stream:{}} : null
    }
    this.paused?.cancel()
    this.paused=null
    this.pauseEvidence=null
    this.pauseFloor=0
    if (this.transaction) this.waitingBlocked=true
    if (this.pending) this.finish(this.pending.attempted?'unknown':'unconfirmed','disconnected')
    this.late=null
    this.stopCheck=null
    this.meterProof=null
    this.send=null
    this.transportUncertain=false
    this.availableFloor=0
    this.bootIssued=null
    this.verified=this.resumed=false
    this.stationFault=false
    this.stationTime=undefined
    this.justStopped=false
    this.lastEvent=0
    this.last=null
    this.transaction=null
    // Simulators without a recovery store do not retain session ownership.
    if (!this.recovery) this.issued=null
    this.replies=new Map()
    this.publish()
  }

  // One acknowledged remote Stop and its exact terminal event can settle
  // Off even if the station declines the connector refresh. This observation
  // is volatile. It never grants Start, supplies watts or invents a status.
  confirmedEndUntil() {
    const end=this.remoteEnd
    if (!end) return
    const bound=this.bindingCurrent(),at=this.clock(),now=this.now()
    if (!bound || !this.verified || !this.justStopped || this.plugStoppedAt!==end.t ||
        this.grantEpoch!==end.epoch || this.last || this.transaction || this.issued ||
        this.blocked || this.hold || this.stationFault || this.recoveryFailed || this.historyFailed ||
        this.meterReference || this.transportUncertain || this.changingMode ||
        now<end.wall || at<end.at || now-end.t>=END_DISPLAY_MS || at-end.at>=END_DISPLAY_MS) {
      this.remoteEnd=null
      return
    }
    if (end.confirmed) return end.t+END_DISPLAY_MS
  }

  // A matched StopTransaction can arrive just before the next connector
  // report. Keep this display attached to the original pending Stop only.
  // A failed check retires it even if the binding or clock later recovers.
  showStoppedSession() {
    const op=this.pending,row=op?.closing
    if (!row) return false
    // Binding validation can involve disk I/O. Read both clocks afterwards.
    const bound=this.bindingCurrent()
    const at=this.clock(),now=this.now()
    if (op.observed && this.justStopped && !this.last && !this.transaction && !this.issued &&
        this.verified && !this.stationFault && !this.hold && !this.blocked && !this.recoveryFailed &&
        bound && !this.changingMode && !this.transportUncertain && !this.meterReference &&
        at>=op.deadline-COMMAND_MS && at<op.deadline && now>=op.sentAt && now-op.sentAt<COMMAND_MS &&
        at>=row.at && at-row.at<MAX_AGE && now>=row.received && now-row.timestamp<MAX_AGE &&
        now>=this.plugStoppedAt) return true
    op.closing=null
    return false
  }

  read() {
    const until=this.confirmedEndUntil()
    const row=this.last
    const fresh=this.verified && row && !row.disputed && this.clock()-row.at < MAX_AGE &&
      this.now()-row.timestamp < MAX_AGE && this.now() >= row.timestamp-30000
    const status=fresh ? row.status : 'Unknown'
    const stream=!fresh && this.currentStream()
    const usable=fresh && !this.stationFault && !badStates.has(status)
    const known=!!this.transaction
    const idle=status==='Available' || status==='Finishing'
    const resuming=!!this.paused?.active || (this.pending?.resume==='new' && !this.pending.observed)
    // A confirmed close is a valid Off while the fresh connector report
    // is in flight. This does not confer permission to send Start.
    const closed=!!(this.justStopped && !row && this.verified && !this.stationFault &&
      !this.blocked && !this.hold && !this.recoveryFailed && this.paused?.closed)
    const lock=!!this.pending || this.blocked || this.changingMode===true || resuming || this.transportUncertain
    // Optional single paired request while this model is withholding power.
    // This does not infer an idle transaction or allow stopping an unknown one.
    const waiting=this.allowWaitingStart && !this.waitingBlocked && status==='SuspendedEVSE' &&
      this.clock()-this.bootAt>=12000
    // A suspended car may have a valid open transaction. Charging is
    // reported separately. No battery level is deduced from a wallbox.
    let on=known || status==='Charging'
    if (!usable || (idle && known) || (!on && (this.blocked || (activeStates.has(status) &&
        !(status==='SuspendedEVSE' && row.afterStop && !this.meterReference))))) on=null
    const sessionMismatch=!!(usable && this.meterReference && !known && !this.issued &&
      (!this.pending || resuming) && activeStates.has(status))
    const proof=this.pauseEvidence
    const display=proof?.confirmed?proof:proof?.held
    const displayStopped=!!(sessionMismatch && display && this.canObserveStop() &&
      this.now()>=proof.received && this.now()-display.t<PAUSE_SAMPLE_MS &&
      this.clock()>=proof.at && this.clock()-display.at<PAUSE_SAMPLE_MS && this.bindingCurrent())
    const preparing=usable && status==='Preparing' && this.meterReference && !!this.reconnecting
    const nativeGrant=this.reconnecting?.declined && this.renewalCurrent(this.renewal)
    const resume=!nativeGrant && !row?.warning && ((displayStopped && proof.confirmed) || preparing) && !lock && !this.unsupportedStart ?
      this.paused?.ready() : undefined
    return {
      status:this.stationFault ? 'Faulted' : status,
      sessionMismatch,displayStopped,
      ...((sessionMismatch && !displayStopped && !lock) ||
          (usable && known && this.blocked && status==='Charging') ? homeObservation(this,row) : {}),
      ...(!fresh && row && known && !stream && !lock && !until && !closed ? homeObservation(this,row,true) : {}),
      ...(until?{stopDisplay:true,stopDisplayUntil:until}:this.showStoppedSession()?{stopDisplay:true}:{}),
      ...(resume?{resume}:{}),
      ...(stream?{meterBacked:true,meterAt:stream.t}:{}),
      on:stream?true:until||closed?false:on, inUse:stream?stream.power>0:until||closed?false:usable ? status==='Charging' : null,
      canStart:!!resume || !!(usable && !row.warning && this.manual && !lock && !known && !this.issued && !this.hold && this.bindingCurrent() &&
        !this.unsupportedStart && !this.meterReference && !(this.nativePlug && this.needsStatusRefresh) &&
        (status==='Preparing' || waiting || (status==='Finishing' && (row.afterStop || this.nativePlug)) ||
          (row.afterStop && this.nativePlug && status==='SuspendedEVSE'))),
      // Failed native reads must never grant Start. A known current session
      // can still be stopped by the paired owner after a profile change.
      canStop:!!((usable || stream) && this.referenceCurrent() && this.manual && !this.pending && !this.blocked && !this.transportUncertain && known &&
        (!this.changingMode || this.nativeReadFailed) && !this.transaction.unsupportedStop && !idle),
      pending:this.pending?.type || (resuming?'start':null),
      ...(this.interrupted?{unconfirmed:this.interrupted.type}:{}),
      ...(resuming?{resuming:true}:{}),
      // A suspended car can still have a transaction that this bridge
      // cannot stop. Don't let Home turn this ambiguity into a normal Off.
      uncertain:this.blocked || this.hold || (!known && (!!this.issued ||
        (this.meterReference && activeStates.has(status))))
    }
  }

  publish() {
    const value=this.read()
    const key=JSON.stringify(value)
    if (key!==this.previous) {
      this.previous=key
      this.change(value)
    }
  }

  tick() {
    // Once expired, a meter-only grant cannot be revived by a status
    // alone. Keep its journal entry solely for fresh corroboration.
    if (this.transaction?.inferred && !this.pending && !this.referenceCurrent()) {
      this.transaction=this.meterProof=this.stopCheck=null
      this.stream=undefined
    }
    if (this.renewal && !this.renewalCurrent(this.renewal)) this.renewal=null
    if (this.pending && this.clock()>=this.pending.deadline) this.timeout()
    if (this.late && (this.clock()>=this.late.until ||
        (this.late.preparing && !this.lateCurrent(this.late)))) this.late=null
    this.publish()
  }

  // A timed-out Home call has already failed. Reconcile only an actual
  // transaction for its already authorized tag on the same Preparing stream.
  // Never use it for another Authorize, another command or a new connection.
  lateCurrent(g) {
    try {
      return this.late===g && this.blocked && !this.pending && !this.transaction && !this.hold &&
        this.nativePlug && !this.paused?.active && !this.transportUncertain && this.meterReference &&
        !this.historyFailed && !this.recoveryFailed && this.unpluggedAt===null &&
        this.grantEpoch===g.epoch && g.authorized()===true &&
        this.now()>=g.sentAt && this.now()-g.sentAt<RECOVERY_START_MS &&
        this.clock()>=g.until-RECOVERY_START_MS && this.clock()<g.until
    } catch { return false }
  }

  lateStored(g,issued=null) {
    try {
      const {isDeepStrictEqual}=require('node:util')
      const saved=this.recovery.load()
      return saved && !saved.hold && saved.availableAt==null &&
        saved.stoppedAt===(issued?null:this.plugStoppedAt) &&
        isDeepStrictEqual(this.issued,issued) && isDeepStrictEqual(saved.issued,issued) &&
        this.homeTags.has(this.recovery.homeTagKey(g.tag)) &&
        isDeepStrictEqual(saved.homeTags,[...this.homeTags.keys()]) &&
        isDeepStrictEqual(this.recovery.readHistory(),this.history) && this.lateCurrent(g)
    } catch { return false }
  }

  ordinaryGrant(g) {
    try {
      return this.late===g && !g.preparing && g.authorized()===true &&
        this.clock()>=g.until-AUTH_WINDOW_MS && this.clock()<g.until &&
        this.now()>=g.sentAt && this.now()-g.sentAt<AUTH_WINDOW_MS
    } catch { return false }
  }

  timeout() {
    const p=this.pending
    if (!p) return
    // Home's request can expire before the wallbox starts the accepted
    // transaction. Keep only the original one-use tag on this connection.
    // No timeout, recovery or retry code sends a command.
    if (!p.observed && p.accepted && p.type==='start' && !p.resume &&
        this.clock()<p.until && this.read().status!=='Unknown') {
      this.late={tag:p.tag,until:p.until,authorized:p.authorized,sentAt:p.sentAt}
    } else if (!p.observed && p.attempted && p.accepted && p.preparing &&
        p.auth==='matched' && !p.deniedLate) {
      const {tag,id,sentAt,until,priorRef,authorized}=p
      this.late={tag,id,sentAt,until,priorRef,authorized,preparing:true,epoch:this.grantEpoch}
    }
    this.finish('unknown',p.accepted?'acknowledged without confirmation':p.observed?'transaction without acknowledgement':'timeout')
  }

  // A confirmed empty connector can answer an outlet tap without entering
  // write(). Off alone can also mean a paused session or a pending Stop.
  isUnplugged() {
    const row=this.last
    if (row?.status!=='Available' || !row.timestamped || row.warning ||
        row.timestamp<this.bootWall || row.timestamp>row.received ||
        !this.manual || this.transportUncertain ||
        this.changingMode || this.waitingRead || this.late || this.meterReference ||
        this.recoveryFailed || this.historyFailed || this.denialWriteFailed ||
        this.unsupportedStart || !this.bindingCurrent()) return false
    const state=this.read()
    return state.status==='Available' && state.on===false && state.inUse===false &&
      !state.uncertain && !state.pending && !state.unconfirmed &&
      this.now()>=row.received && this.clock()>=row.at
  }

  // A command has exactly one send site and one deadline. Never infer that
  // power flows from a successful WebSocket send or an Accepted result.
  async write(value,authorized=()=>true) {
    this.tick()
    if (!this.manual || typeof value!=='boolean') throw Error('disabled')
    if (value && this.reconnecting?.declined && this.renewal) throw Error('busy')
    this.renewal=null
    this.homeEpoch++
    if (this.waitingRead) {
      if (!value && this.waitingRead.start) {
        this.waitingRead.cancelled=true
        this.waitingRead.done(false)
        throw Error('unconfirmed')
      }
      throw Error('busy')
    }
    if (this.paused?.active) {
      if (value) throw Error('busy')
      this.paused.cancel()
      throw Error('unconfirmed')
    }
    // Off revokes a pending grant even before the charger gives us a
    // transaction to stop. Never claim the car stopped in that case.
    if (!value && (this.pending?.type==='start' || this.late)) {
      this.grantEpoch++
      this.late=null
      // A process restart must not reinterpret the cancelled Home tag as
      // a charger-originated grant. Hold only until the next unplug.
      if (!this.transaction && !this.issued) this.saveSession(null,this.plugStoppedAt,{hold:true})
      this.finish('unknown','start cancelled by Home Stop')
      if (!this.transaction) throw Error('unconfirmed')
    }
    if (this.pending) throw Error('busy')
    const state=this.read()
    if (value===state.on && !state.uncertain) return
    // A Home request may be the first callback after a stalled event loop.
    // Let the transport suspend or detach before creating a new intent.
    if ((value ? !state.canStart : !state.canStop) || this.transportReady?.()===false)
      throw Error('unconfirmed')
    const at=this.clock(),deadline=at+COMMAND_MS,slot=this.readSlot
    if (this.readBusy) {
      if (at<slot.at || !authorized()) throw Error('unconfirmed')
      // Wait for the read, never enqueue a command frame. A reply, timeout,
      // unplug, permission change or socket change must not extend this tap.
      const tx=this.transaction,epoch=this.grantEpoch,send=this.send
      const stream=this.reconnecting?.stream??this.pauseEvidence?.stream
      this.waitingRead=slot
      slot.start=value
      const timer=setTimeout(()=>this.finishRead(true),READ_SLOT_MS-(at-slot.at))
      try {
        const ready=await new Promise(resolve=>{slot.done=resolve})
        if (!ready || slot.cancelled || send!==this.send || this.transportUncertain || this.readSlot ||
            this.grantEpoch!==epoch || tx!==this.transaction || (value && state.status!==this.last?.status) ||
            (state.resume && stream!==(this.reconnecting?.stream??this.pauseEvidence?.stream)) ||
            this.clock()<at || this.clock()-at>=1000 || !authorized() ||
            this.transportReady?.()===false) throw Error('unconfirmed')
      } finally {
        clearTimeout(timer)
        delete slot.done
        delete slot.cancelled
        this.waitingRead=null
      }
    }
    if (value && state.resume)
      return this.paused.begin(state.resume,deadline,authorized)
    return this.command(value,deadline,undefined,authorized)
  }

  command(value,deadline,resume,authorized=()=>true,beforeSend=()=>true) {
    const state=this.read()
    if (!authorized() || this.clock()>=deadline || this.pending ||
        (value?!state.canStart:!state.canStop) || state.resume!==(resume==='new'?'new':undefined))
      throw Error('unconfirmed')
    const preparing=resume==='new' && state.status==='Preparing'
    const priorRef=resume==='new'?(preparing?this.reconnecting?.ref:this.pauseEvidence?.ref):undefined
    const priorWh=resume==='new'?this.pauseEvidence?.energy:undefined
    const type=value ? 'start' : 'stop'
    const tag=value ? this.makeTag() : undefined
    if (value) {
      // Record before transmission. Even a rejected command or a lost reply
      // must not become a card-free start when the listener next boots.
      const key=this.recovery?.homeTagKey?.(tag) ?? tag
      remember(this.homeTags,key,true)
      if (this.recovery?.homeTagKey) {
        // Permissions or the age of the last report may change during fsync.
        if (!this.saveSession(null,this.plugStoppedAt,{availableAt:this.unpluggedAt,keepPause:resume==='new'}) ||
            !this.read().canStart || this.clock()>=deadline || !authorized()) {
          this.publish()
          throw Error('unconfirmed')
        }
      }
      if (state.status==='SuspendedEVSE') this.waitingBlocked=true
    } else {
      // A direct Start can also outlive its connector report. Check the
      // meter-only target before retiring its saved Start receipt.
      if (state.meterBacked && !this.storedStream()) throw Error('unconfirmed')
      this.retireReceipt()
    }
    const target=this.transaction,tx=target?.id
    const stopBasis=!value && (state.meterBacked ? this.stream : this.last)
    const frame=[2,'home-'+(++this.counter),value?'RemoteStartTransaction':'RemoteStopTransaction',
      value?{connectorId:1,idTag:tag}:{transactionId:tx}]
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>this.timeout(),Math.max(0,deadline-this.clock()))
      const op=this.pending={type,tag,tx,id:frame[1],resolve,reject,timer,deadline,accepted:false,observed:false,
        resume,preparing,priorRef,priorWh,authorized,stopBasis,sentAt:this.now(),
        until:this.clock()+(preparing?RECOVERY_START_MS:AUTH_WINDOW_MS)}
      this.publish()
      if (this.pending!==op) return
      if (this.transportUncertain) return this.finish('unconfirmed','heartbeat timeout')
      // A synchronous journal write or a Home callback can revoke the
      // controller between the initial permission check and dispatch.
      try {
        if ((resume && (!beforeSend() || !this.bindingCurrent())) || !authorized() ||
            (!value && (state.meterBacked || target?.inferred) && (this.transaction!==target ||
              this.blocked || this.transportUncertain ||
              !(state.meterBacked?this.storedStream():this.referenceCurrent(true)))) || this.clock()>=deadline)
          return this.finish('unconfirmed','permission expired before send')
        // The final check may itself cancel this operation. A command that
        // never reached send must not be treated as an interrupted Stop.
        const ready=this.transportReady?.()
        if (this.pending!==op) return
        if (ready===false || this.transportUncertain || this.clock()>=deadline)
          return this.finish('unconfirmed','heartbeat timeout')
      } catch {
        if (this.pending===op) this.finish('unconfirmed','permission check failed')
        return
      }
      op.attempted=true
      try { this.send(frame) } catch { this.finish('unknown','send failed') }
    })
  }

  finish(error,reason) {
    const p=this.pending
    if (!p) return
    clearTimeout(p.timer)
    this.pending=null
    if (error && this.remoteEnd?.command===p.id) this.remoteEnd=null
    if (error==='unknown') {
      this.blocked=!p.observed
      // Retain an observation to reconcile across sockets, never a request,
      // callback or authorization. The ordinary recovery record owns the ID.
      if (p.attempted && !p.observed) {
        this.interrupted={type:p.type,tx:p.tx}
        if (p.type==='stop') {
          // A lost reply and an ambiguous CALLERROR both require fresh
          // station evidence. Never retry the failed command.
          this.stream=undefined
          this.interrupted.since=this.now()
          this.stopCheck={tx:p.tx,since:this.interrupted.since}
        }
      }
      if (this.late?.id===p.id) this.late.interrupted=this.interrupted
    }
    this.publish()
    if (error) p.reject(Object.assign(Error(error),{reason,auth:p.auth||'none'}))
    else p.resolve()
  }

  confirm() {
    const p=this.pending
    if (!p || !p.accepted || !p.observed) return
    if (p.type==='stop' && this.remoteEnd?.command===p.id) this.remoteEnd.confirmed=true
    const state=this.read()
    if (this.clock()>=p.deadline) return this.finish('unknown','late confirmation')
    if (p.type==='start' && this.transaction && state.on===true) this.finish()
    if (p.type==='stop' && !this.transaction && state.on===false) this.finish()
  }

  // Both routes discard the old connector, grants, pending writes and
  // live transaction. Home control needs a new dated observation. A fresh
  // charger authorization can precede the first connector notification.
  beginConnection(verified,resumed) {
    this.remoteEnd=null
    this.stream=this.streamFloor=this.pauseRegister=undefined
    this.renewal=null
    // Check the existing enrollment before the server records this Boot.
    // Scope the exception to this exact saved issuance and this connection.
    this.bootIssued=verified && !resumed && (!this.verified || this.resumed) &&
      this.issued && this.enrolled() ? this.issued : null
    this.pauseEvidence=null
    this.pauseFloor=0
    if (this.transaction) this.waitingBlocked=true
    this.bootAt=this.clock()
    this.bootWall=this.now()
    this.awaitingConnector=true
    this.queuedActiveEpoch=undefined
    // Keep only a veto on impossibly early ends for this same issuance.
    // No prior reading is usable as evidence to switch the outlet.
    if (!this.issued) this.priorSampleAt=0
    this.meterProof=null
    this.verified=!!verified
    this.availableFloor=0
    this.resumed=this.verified && resumed
    const r=this.reconnecting
    if (r && this.verified && !r.boot && this.bootWall>=r.wall && this.bootWall-r.wall<MAX_AGE &&
        this.bootAt>=r.at && this.bootAt-r.at<MAX_AGE) r.boot=true
    else this.reconnecting=null
    // A second transport loss can erase the short pause witness. A known
    // refusal still has its own identity. Carry no status or authorizations
    // across this boundary. Home must qualify two new Preparing reports.
    const b=this.declinedMeter,h=this.history
    if (this.verified && this.meterReference && b?.detached && b.confirmed && h?.stop===b.stop &&
        h.refused===null && !h.ended.includes(b.ref) && b.t<this.bootWall &&
        !this.issued && !this.hold && !this.blocked && !this.interrupted)
      this.reconnecting={ref:b.ref,stop:b.stop,history:structuredClone(h),boot:true,stream:{},declined:b}
    this.last=null
    this.stationFault=false
    this.justStopped=false
    this.stationTime=undefined
    this.lastEvent=this.boundary=second(this.now())
    this.plugFloor=Math.max(this.plugFloor,this.boundary-BOOT_SKEW_MS)
    this.initialStatus=!this.resumed
    this.restoreEnd()
    this.late=this.stopCheck=null
    this.transaction=null
    this.replies.clear()
    this.finish('unknown','new boot')
  }

  receive(frame,heldAt) {
    // One frame only. Diagnostics consume these locally assigned codes
    // after dispatch. No decision is ever a grant or a cached reply.
    this.accessDecision=this.streamDecision=this.queuedMeterDecision=undefined
    this.tick()
    check(this.send && Array.isArray(frame) && short(frame[1],36))
    const [type,id,action,payload]=frame
    if (type===3 || type===4) {
      check(type===3 ? frame.length===3 && object(action) :
        frame.length===5 && short(action,64) && typeof payload==='string' && object(frame[4]))
      if (this.readSlot?.id===id) this.finishRead(true)
      const p=this.pending
      if ((type===4 || action.status!=='Accepted') &&
          (this.late?.id===id || (p?.preparing && p.accepted && p.id===id)))
        this.cancelPreparing()
      if (p?.id===id && !p.accepted) {
        // A correlated unsupported action is a definitive refusal. Keep live
        // telemetry available, but suppress duplicates until the cable or
        // transaction changes. A conflicting transaction remains uncertain.
        if (type===4 && !p.observed && (action==='NotSupported' || action==='NotImplemented')) {
          if (p.type==='start') this.unsupportedStart=true
          else if (this.transaction?.id===p.tx) {
            this.transaction.unsupportedStop=true
            if (this.issued) this.saveSession({...this.issued,unsupportedStop:true},null)
          }
          this.finish('unsupported',action)
        }
        else if (type===4) this.finish('unknown','CALLERROR '+(callErrors.has(action)?action:'other'))
        else if (!['Rejected','Accepted'].includes(action.status))
          this.finish('unknown',action.status===undefined?'missing result status':'unexpected result status')
        else if (action.status==='Rejected') this.finish('rejected')
        else { p.accepted=true; this.confirm() }
      }
      return null
    }
    check(type===2 && frame.length===4 && short(action,64) && object(payload))
    if (!this.verified && this.reconnecting && !['BootNotification','Heartbeat'].includes(action))
      this.cancelPreparing()
    if (this.queuedEnd && (action==='BootNotification' || action==='StartTransaction'))
      this.cancelEnd()
    const signature=JSON.stringify(frame)
    const previous=this.replies.get(id)
    if (previous) {
      check(previous.signature===signature)
      const cached=previous.reply[2]
      // Deduplication must never outlive a grant or a cable session.
      if (cached?.idTagInfo?.status==='Accepted') {
        if (action==='Authorize' && (previous.epoch!==this.grantEpoch ||
            (previous.renewal && !this.renewalCurrent(previous.renewal)) ||
            !(this.allowed(payload.idTag) || this.canAuthorizeIdle(payload.idTag,heldAt)))) {
          this.accessDecision='expired-grant'
          return [3,id,{idTagInfo:info(false)}]
        }
        if (action==='StartTransaction' && !this.liveReceipt(cached) &&
            !(cached.transactionId===this.issued?.id && this.matchesReceipt(payload))) {
          this.accessDecision='expired-grant'
          return [3,id,{transactionId:cached.transactionId,idTagInfo:info(false)}]
        }
        this.accessDecision=undefined
      } else if (action==='Authorize' || action==='StartTransaction') this.accessDecision='duplicate'
      return previous.reply
    }
    const error=code=>[4,id,code,'',{}]
    let reply
    const preparing=this.pending?.preparing?this.pending:this.late?.preparing?this.late:null
    const retry=(action==='StartTransaction' || action==='StopTransaction') && this.declinedRetry(action,payload)
    if (!retry && this.reconnecting && (action==='StopTransaction' ||
        (action==='StartTransaction' && !sameTag(preparing?.tag,payload?.idTag) &&
         !(this.reconnecting.declined && this.renewedStart(payload)))))
      this.cancelPreparing()
    if (this.late?.preparing && action==='Authorize') this.late=null
    if (retry) {
      if (action==='StartTransaction') this.accessDecision='denied'
      reply=[3,id,retry]
    }
    else if (action==='BootNotification') {
      const serial=payload.chargePointSerialNumber ?? payload.chargeBoxSerialNumber
      const valid=short(this.serial,25) && serial===this.serial &&
        short(payload.chargePointVendor,20) && short(payload.chargePointModel,20) &&
        matchesModel(this.expectedModel,payload.chargePointVendor,payload.chargePointModel)
      this.beginConnection(valid,false)
      reply=[3,id,{status:this.verified?'Accepted':'Rejected',currentTime:this.iso(),interval:60}]
    } else if (!this.verified) {
      if (action==='StartTransaction' || action==='Authorize') this.accessDecision='unidentified'
      if (action==='StartTransaction' && validStart(payload) &&
          !this.unidentifiedStarts.has(sampleKey(payload)))
        remember(this.unidentifiedStarts,sampleKey(payload),true)
      reply=error('SecurityError')
    } else if (action==='StartTransaction' && validStart(payload) && this.validTag(payload.idTag) &&
        this.unidentifiedStarts.has(sampleKey(payload)) &&
        !this.matchesReceipt(payload)) {
      // A previously issued, independently validated receipt is the sole
      // exception. Never promote the retry or invent a transaction ID.
      this.accessDecision='unidentified-retry'
      reply=error('SecurityError')
    } else {
      try {
        const result=this.handle(action,payload,heldAt)
        reply=result===undefined ? error('NotSupported') : [3,id,result]
      } catch (e) {
        if (!(e instanceof TypeError)) throw e
        if (action==='StartTransaction' || action==='Authorize') this.accessDecision='invalid'
        if (['StatusNotification','StartTransaction','StopTransaction'].includes(action)) {
          if (action==='StatusNotification') this.awaitingConnector=false
          this.cancelPreparing()
          this.pauseEvidence=null
          this.grantEpoch++
          this.meterProof=null
          this.initialStatus=false
          this.last=null
          this.late=null
          this.cancelEnd()
          this.finish('unknown','invalid '+action)
        }
        reply=error('FormationViolation')
      }
    }
    if (!retry && this.late?.preparing && action==='StartTransaction') this.late=null
    remember(this.replies,id,{signature,reply,epoch:this.grantEpoch,
      renewal:action==='Authorize'?this.renewal:null})
    this.publish()
    this.confirm()
    return reply
  }

  iso() { return new Date(this.now()).toISOString() }

  validTag(tag) {
    return short(tag,20) || (this.nativePlug && tag==='')
  }

  // Some stations wait for Authorize.conf before reporting Preparing.
  // Only the native mode verifier supplies the early-call time. A positive
  // answer never clears a Stop, grants Home Start or creates a transaction.
  canAuthorizeIdle(tag,heldAt) {
    if (this.transportUncertain || !Number.isFinite(heldAt) || !this.nativePlug || !this.defaultIdCurrent?.() ||
        !short(tag,20) || !tag.trim() || !this.bindingCurrent() || this.stationFault ||
        this.pending || this.late || this.blocked || this.changingMode || this.transaction ||
        this.issued || this.hold || this.meterReference || this.recoveryFailed ||
        this.read().status!=='Available') return false
    const row=this.last,now=this.now()
    if (!row.timestamped || row.timestamp>now || now-row.timestamp>15000 ||
        this.clock()-row.at>15000 || heldAt<row.received || heldAt<this.bootWall ||
        now<heldAt || now-heldAt>=INSERTION_WAIT_MS) return false
    if (this.plugStoppedAt!==null && (this.unpluggedAt==null ||
        this.unpluggedAt<this.plugStoppedAt || row.timestamp<this.unpluggedAt ||
        row.timestamp<=this.plugStoppedAt)) return false
    return !this.homeTags.has(this.recovery?.homeTagKey?.(tag) ?? tag)
  }

  // Some Default ID insertions skip Preparing. The status pair is evidence
  // only for a subsequent Start, never an Authorize or a Home command.
  directInsertion(start) {
    const row=this.last, idle=row?.directIdle
    if (!start || !idle || !this.defaultIdCurrent?.() || this.late || this.recoveryFailed ||
        !start.idTag.trim() || start.reservationId!==undefined ||
        idle.timestamp!==this.unpluggedAt || idle.timestamp<=this.plugStoppedAt ||
        row.timestamp<=idle.timestamp) return false
    const t=strictTime(start.timestamp),now=this.now(),at=this.clock()
    return t>=row.timestamp && t<=now && [idle,row].every(sample=>
      sample.timestamped && !sample.disputed && sample.timestamp>=this.bootWall &&
      sample.timestamp<=sample.received && sample.received<=now && now-sample.timestamp<=15000 &&
      sample.at<=at && at-sample.at<=15000)
  }

  // In Default ID mode Off ends a transaction, not access to the cable.
  // A station may wait for Authorize.conf before it sends Preparing. Grant
  // only the request. No command, new session or Home state follows from it.
  canRenewDefault(tag) {
    if (!this.manual || !this.verified || this.unpluggedAt!==null || !this.nativePlug ||
        (this.plugStoppedAt===null && !(this.resumed && this.awaitingConnector && this.enrolled())) ||
        !this.defaultIdCurrent?.() || !short(tag,20) || !tag.trim() ||
        !this.bindingCurrent() || this.stationFault || this.transportUncertain ||
        this.transaction || this.issued || this.hold || this.hasBlockingMeter() ||
        this.waitingRead || this.pending || this.paused?.active || this.late ||
        this.blocked || this.interrupted || this.changingMode || this.historyFailed ||
        this.recoveryFailed || this.needsStatusRefresh || this.now()<this.plugStoppedAt ||
        this.last?.warning || this.last?.disputed || badStates.has(this.last?.status) ||
        this.last?.status==='Available') return false
    const key=this.recovery?.homeTagKey?.(tag) ?? tag
    return !this.homeTags.has(key)
  }

  renewalCurrent(g) {
    if (!g || g!==this.renewal || g.epoch!==this.grantEpoch ||
        g.stop!==this.plugStoppedAt || !this.canRenewDefault(g.tag)) return false
    const now=this.now(),at=this.clock()
    return now>=g.wall && now-g.wall<AUTH_WINDOW_MS && at>=g.at && at-g.at<AUTH_WINDOW_MS
  }

  renewedStart(p) {
    const g=this.renewal,row=this.last
    if (!p || !this.renewalCurrent(g) || !sameTag(g.tag,p.idTag) || p.reservationId!==undefined)
      return false
    const t=strictTime(p.timestamp),now=this.now(),at=this.clock()
    // TeltoCharge can send Authorize, then Start, then its first status.
    // A single fresh same-socket grant permits the station's matching event
    // to be recorded. Never infer connector state or issue a Home command.
    if (!row) return !!(g.beforeStatus && this.awaitingConnector && this.enrolled() &&
      g.wall>=this.bootWall && g.at>=this.bootAt && t>g.stop &&
      t>=second(g.wall)-BOOT_SKEW_MS && t<=now)
    return row.timestamped && (row.status==='Preparing' || activeStates.has(row.status)) &&
      row.timestamp>g.stop && row.timestamp>=second(this.bootWall) && row.timestamp<=row.received && row.received<=now &&
      now-row.timestamp<AUTH_WINDOW_MS && row.at<=at && at-row.at<AUTH_WINDOW_MS &&
      t>g.stop && t>=row.timestamp && t<=now && (t>=second(g.wall) ||
        (t===second(t) && t>=second(g.wall)-BOOT_SKEW_MS && this.enrolled()))
  }

  allowed(tag,start) {
    const late=this.late
    const decline=reason=>{ this.accessDecision=reason; return false }
    if (!start && this.canRenewDefault(tag)) return true
    if (this.transportUncertain) return decline('transport')
    if (this.last?.warning) return decline('warning')
    if (late?.preparing) {
      const t=strictTime(start?.timestamp)
      return sameTag(tag,late.tag) && t>=second(late.sentAt) && t<=this.now() &&
        start.reservationId===undefined && this.lateStored(late) || decline('late')
    }
    const state=this.read()
    const requested=this.pending?.type==='start' && sameTag(this.pending.tag,tag)
    if (this.paused?.active) return decline('busy')
    if (requested) {
      try {
        if (!this.pending.authorized() || this.clock()>=this.pending.deadline ||
            (this.pending.resume && start && strictTime(start.timestamp)<second(this.pending.sentAt))) return decline('command')
      } catch { return decline('command') }
    }
    if (!this.verified || !this.manual || !this.bindingCurrent()) return decline('permission')
    if (this.stationFault) return decline('fault')
    if (this.transaction) return decline('existing')
    if (this.issued) return decline('saved')
    if (this.resumed && state.status==='Unknown' && !this.renewedStart(start)) return decline('unknown')
    if (this.hold) return decline('hold')
    if (this.meterReference && !(requested && this.pending.resume==='new') &&
        !(this.reconnecting?.declined && this.renewedStart(start))) return decline('meter')
    if (this.changingMode) return decline('mode')
    if (this.nativePlug && this.needsStatusRefresh) return decline('refresh')
    if (badStates.has(state.status) || state.status==='Available') return decline('connector')
    // A cancelled Home tag must never come back as a native plug-in ID.
    const key=this.recovery?.homeTagKey?.(tag) ?? tag
    if (this.homeTags.has(key) && !sameTag(this.pending?.tag,tag) && !sameTag(this.late?.tag,tag)) return decline('past-command')
    if (this.nativePlug && !this.blocked && !this.pending) {
      // Accept charger-originated sessions only. Never issue a remote start
      // on boot, configuration verification, status changes or a timer.
      if (this.plugStoppedAt!==null) return this.directInsertion(start) || this.renewedStart(start) || decline('after-stop')
      if (this.resumed && !this.last) return this.renewedStart(start) || decline('unknown')
      return state.status==='Preparing' || activeStates.has(state.status) ||
        (this.initialStatus && this.clock()-this.bootAt<AUTH_WINDOW_MS) || decline('connector')
    }
    if (state.status==='Unknown') return decline('unknown')
    if (this.blocked) return (sameTag(late?.tag,tag) && this.ordinaryGrant(late)) || decline('blocked')
    if (this.pending) return (this.pending.type==='start' && sameTag(tag,this.pending.tag)) || decline('conflict')
    return [...this.tags].some(allowed=>sameTag(tag,allowed)) || decline('permission')
  }

  handle(action,p,heldAt) {
    // A new transaction or meter message may already describe a different
    // state. Exact retries were handled by the receipt cache above.
    const end=this.remoteEnd
    if (end && action==='StopTransaction' && p.reason==='Remote' && p.transactionId===end.id &&
        strictTime(p.timestamp)===end.t && p.meterStop===end.register) return {}
    if (!(action==='MeterValues' && p.connectorId===0) && ['StartTransaction','StopTransaction','MeterValues'].includes(action)) {
      if (this.pending?.closing) this.pending.closing=null
      this.remoteEnd=null
    }
    switch (action) {
      case 'Heartbeat': return {currentTime:this.iso()}
      case 'StatusNotification': return this.status(p)
      case 'Authorize': {
        if (this.pending?.type==='start')
          this.pending.auth=!this.validTag(p.idTag)?'invalid':sameTag(this.pending.tag,p.idTag)?'matched':'other'
        this.renewal=null
        check(this.validTag(p.idTag))
        const accepted=this.canAuthorizeIdle(p.idTag,heldAt) || (this.allowed(p.idTag) &&
          (heldAt===undefined || (this.nativePlug && this.heldInsertion(heldAt))))
        if (!accepted && !this.accessDecision) this.accessDecision='insertion'
        if (this.pending?.preparing && (!accepted || heldAt!==undefined)) this.pending.deniedLate=true
        this.renewal=accepted && heldAt===undefined && this.canRenewDefault(p.idTag) ?
          {tag:p.idTag,stop:this.plugStoppedAt,epoch:this.grantEpoch,wall:this.now(),at:this.clock(),
            beforeStatus:!this.last && this.awaitingConnector} : null
        return {idTagInfo:info(accepted)}
      }
      case 'StartTransaction': return this.start(p,heldAt)
      case 'StopTransaction': return this.stop(p)
      case 'MeterValues': return this.meter(p)
      case 'DiagnosticsStatusNotification':
      case 'FirmwareStatusNotification':
      case 'SecurityEventNotification': return {}
      case 'DataTransfer': return {status:'UnknownVendorId'}
      default: return undefined
    }
  }

  status(p) {
    // This exception spans exactly two samples and the first current,
    // dated connector report. A queued, undated or conflicting status
    // breaks the sequence, even if ordinary processing would ignore it.
    if (this.meterProof?.point && p?.connectorId===1) {
      if (!this.meterProof.reordered) delete this.meterProof.point
      else if (p.errorCode!=='NoError' || !activeStates.has(p.status) ||
          !(strictTime(p.timestamp)>=this.meterProof.latest && strictTime(p.timestamp)<=this.now()))
        this.meterProof=null
    }
    check([0,1].includes(p.connectorId) && STATUS.has(p.status) && short(p.errorCode,50))
    const now=this.now()
    const reported=p.timestamp===undefined ? now : strictTime(p.timestamp)
    check(Number.isFinite(reported))
    const warning=p.connectorId===1 && p.errorCode==='EVCommunicationError' &&
      ['Preparing','Finishing','SuspendedEV','SuspendedEVSE'].includes(p.status)
    const status=p.errorCode==='NoError' || warning ? p.status : 'Faulted'
    if (p.connectorId===1 && !badStates.has(status) && reported<this.streamFloor) return {}
    // A rounded connector report can arrive on either side of Authorize.
    // A short clock lag may constrain the next event, never supply a live
    // status. Keep waiting for current, independently dated Home evidence.
    const early=this.awaitingConnector && !this.last && p.timestamp!==undefined &&
      reported<this.bootWall && reported>=second(now)-BOOT_SKEW_MS && reported<=now
    if (early && p.connectorId===1 && p.errorCode==='NoError' &&
        (status==='Preparing' || activeStates.has(status)) && reported===second(reported) &&
        reported>(this.plugStoppedAt??0) && (this.resumed || reported<second(this.bootWall))) {
      this.plugFloor=Math.max(this.plugFloor,reported)
      return {}
    }
    // Connector zero reports station availability. NoError still allows
    // the station itself to be Unavailable or Faulted during startup.
    const siteRestriction=early && p.connectorId===0 && badStates.has(status)
    // No connector report from this connection yet. A dated, queued
    // active status is neither a grant nor a veto of later live meters.
    if (p.connectorId!==0 || status!=='Available') {
      // Preserve meter-only recovery here, without extending permission
      // to authorize before the first connector status.
      const queued=this.resumed && (this.awaitingConnector || this.queuedActiveEpoch===this.grantEpoch) &&
        !this.last && p.connectorId===1 && p.timestamp!==undefined && reported<this.bootWall &&
        p.errorCode==='NoError' && activeStates.has(status)
      this.queuedActiveEpoch=queued ? this.grantEpoch : undefined
      this.awaitingConnector=false
    }
    if (this.resumed && !badStates.has(status) &&
        (p.timestamp===undefined || reported<this.bootWall)) return {}
    if (this.queuedEnd && (p.connectorId===1 ? status!==this.queuedEnd.status || warning ||
        p.timestamp===undefined || reported>now : status!=='Available')) this.cancelEnd()
    if (this.queuedFloor!==undefined && p.connectorId===1 && !badStates.has(status)) {
      if (p.timestamp===undefined || reported<=this.queuedFloor || reported>now) return {}
      this.queuedFloor=undefined
    }
    // Never advance either status watermark past receipt time. Otherwise
    // a prompt fault can look older than an earlier clock-ahead report.
    // Restrictive states may block immediately, never grant on skew.
    if (reported>now && !badStates.has(status)) {
      this.cancelPreparing()
      this.initialStatus=false
      this.pauseEvidence=this.meterProof=this.late=null
      this.grantEpoch++
      if (this.last?.status!=='Faulted') this.last=null
      this.finish('unknown','status clock ahead')
      return {}
    }
    const timestamp=Math.min(reported,now)
    // A previously accepted Start or Stop can itself be clock-ahead.
    // Do not let that event suppress a current fault on either channel.
    const currentFault=status==='Faulted' && timestamp>=second(now)
    const precedes=floor=>timestamp<floor && !(currentFault && floor>now)
    if (now-timestamp>=MAX_AGE || (precedes(this.boundary) && !siteRestriction)) {
      if (this.reconnecting && p.connectorId===1) this.cancelPreparing()
      return {}
    }
    if (this.reconnecting && (p.connectorId===1 ? status!=='Preparing' : status!=='Available'))
      this.cancelPreparing()
    // A questionable idle report must not turn an unresolved meter
    // reference into evidence of a new physical insertion.
    if (p.connectorId===1 && status==='Available' &&
        (this.issued || this.hold || this.transaction || this.plugStoppedAt!==null) &&
        (strictTime(p.timestamp)!==timestamp || timestamp<this.bootWall ||
          (this.meterReference && timestamp===this.bootWall) || timestamp>this.now())) {
      this.last=null
      this.pauseEvidence=null
      return {}
    }
    if (p.connectorId===0) {
      if (this.stationTime!==undefined && precedes(this.stationTime)) return {}
      // Whole-second device timestamps can tie a delayed poll with a fault.
      // Undated events on this socket continue to use arrival order.
      if (this.stationFault && p.timestamp!==undefined && timestamp===this.stationTime && status==='Available') return {}
      const prior=this.stationFault
      this.stationTime=timestamp
      this.stationFault=status!=='Available'
      if (this.stationFault || prior) {
        this.declinedMeter=null
        this.pauseEvidence=null
        this.grantEpoch++
        this.retireReceipt()
        this.meterProof=null
        this.boundary=Math.max(this.boundary,timestamp)
        this.plugFloor=Math.max(this.plugFloor,this.boundary)
        this.initialStatus=false
        this.late=this.last=null
        this.finish('unknown','station fault transition')
      }
      return {}
    }
    if (this.stationFault || precedes(this.lastEvent)) return {}
    // A fault can interrupt a future-dated event, but a healthy status
    // must also clear the original session's ordering boundary.
    if (this.last?.status==='Faulted' && !currentFault &&
        (timestamp<this.transaction?.t || timestamp<this.plugStoppedAt)) return {}
    if (this.last?.status==='Faulted' && p.timestamp!==undefined && timestamp===this.last.timestamp) return {}
    if (!this.transaction && this.issued?.verifyAfter!==undefined &&
        timestamp<=this.issued.verifyAfter && !badStates.has(status)) return {}
    if (this.pending?.resume && !this.pending.observed &&
        (status==='Charging' || status==='SuspendedEV' || badStates.has(status)))
      this.finish('unknown','connector changed during recovery')
    const row={at:this.clock(),received:this.now(),timestamp,status,timestamped:p.timestamp!==undefined}
    if (warning) {
      row.warning=true
      this.cancelPreparing()
      this.grantEpoch++
      this.late=this.pauseEvidence=null
      if (this.pending?.type==='start') this.finish('unknown','vehicle communication warning')
    }
    if (status!=='SuspendedEVSE' || !row.timestamped || timestamp>this.now()) this.pauseEvidence=null
    if ((['Finishing','Preparing'].includes(status) && this.transaction?.recovered) ||
        (status==='Available' && timestamp===this.lastEvent &&
         (this.transaction || (this.issued && activeStates.has(this.last?.status))))) {
      this.dispute(row)
      return {}
    }
    if (this.queuedEnd && this.confirmIdle(row)) return {}
    if (status==='Preparing' || (status==='Finishing' && !this.transaction)) this.conflict(row)
    if (!activeStates.has(status)) this.meterProof=null
    if (this.stopCheck && this.stopCheck.tx===this.transaction?.id &&
        activeStates.has(status) && timestamp>this.stopCheck.since &&
        (!this.transaction?.inferred || (row.timestamped && !row.warning))) {
      this.blocked=false
      if (this.interrupted?.tx===this.stopCheck.tx) this.interrupted=null
      this.stopCheck=null
    }
    // Keep both observations on this connection only. No change to the
    // persisted Stop until start() successfully saves the new transaction.
    if (status==='SuspendedEV' && this.last?.status==='Available' &&
        this.plugStoppedAt!==null && !this.pending && !this.blocked)
      row.directIdle=this.last
    if (status==='Preparing' && !this.transaction &&
        (!this.last || this.last.status==='Available' || this.needsStatusRefresh)) {
      if (this.read().status==='Available' && this.last.timestamped && row.timestamped) {
        row.insertion={after:this.last.timestamp,seen:this.last.received}
      } else if (this.last?.status==='Preparing' && this.needsStatusRefresh && row.timestamped) {
        row.insertion=this.last.insertion
      }
      this.boundary=timestamp
      if (!this.initialStatus) this.plugFloor=Math.max(this.plugFloor,timestamp)
      // A wallbox can report Stop and unplug in the same second. A later
      // Preparing is still required, even if the bridge restarted in between.
      const unplugged=this.last?.status==='Available' ? this.last.timestamp : this.unpluggedAt
      if (this.plugStoppedAt!==null && unplugged!=null && unplugged>=this.plugStoppedAt &&
          timestamp>unplugged && this.saveSession(null,null)) {
        this.plugStoppedAt=null
        this.plugFloor=Math.max(this.plugFloor,timestamp)
      }
    }
    this.initialStatus=false
    this.lastEvent=timestamp
    const afterStop=(status==='Finishing' || status==='SuspendedEVSE') && !!(this.justStopped || this.last?.afterStop)
    if (status==='Charging' || status==='SuspendedEV') this.waitingBlocked=true
    this.justStopped=false
    // An intervening load transition invalidates provisional power
    // evidence, even when no meter tick fell in the other state.
    if ((!this.transaction || this.interrupted) && (!activeStates.has(status) ||
        (activeStates.has(this.last?.status) && (status==='Charging')!==(this.last.status==='Charging'))))
      this.stream=undefined
    this.last={...row,afterStop}
    this.observePreparing(p)
    if (badStates.has(status) || status==='Available' || status==='Finishing') this.grantEpoch++
    if (badStates.has(status) || status==='Available') {
      this.boundary=timestamp
      this.plugFloor=Math.max(this.plugFloor,timestamp)
      this.late=null
    }
    if (badStates.has(status)) {
      this.retireReceipt()
      this.finish('unknown','connector unavailable')
    }
    if (status==='Charging' || warning || badStates.has(status)) this.declinedMeter=null
    if (status==='Available') {
      this.declinedMeter=null
      if (row.timestamped && timestamp>=this.bootWall) this.availableFloor=timestamp
      this.waitingBlocked=false
      this.unsupportedStart=false
      this.meterReference=false
      if (this.pending && (this.pending.type==='start' || !this.pending.observed)) this.finish('unknown','connector available')
      this.transaction=this.stopCheck=null
      this.interrupted=null
      this.blocked=false
      const unplugged=this.plugStoppedAt!==null && timestamp>=this.plugStoppedAt
      if (this.issued || this.hold || (unplugged && this.unpluggedAt===null))
        this.saveSession(null,this.plugStoppedAt,{availableAt:unplugged?timestamp:null})
      if (unplugged) this.unpluggedAt=timestamp
    }
    this.reconcile()
    return {}
  }

  // Only the transport can supply heldAt. A charger may send Start before
  // Preparing, with whole-second timestamps. Require both cable reports on
  // this boot and bind the queued packet to their local arrival interval.
  heldInsertion(heldAt,t) {
    const row=this.last
    return row?.status==='Preparing' && !!row.insertion && row.timestamp>row.insertion.after &&
      Number.isFinite(heldAt) &&
      heldAt>=this.bootWall && heldAt>=row.insertion.seen && heldAt<=row.received &&
      this.now()>=heldAt && this.now()-heldAt<INSERTION_WAIT_MS &&
      (t===undefined || (t>=heldAt-1000 && t>=row.insertion.after && t<=heldAt+BOOT_SKEW_MS))
  }

  start(p,heldAt) {
    const grant=this.late,late=grant?.preparing?grant:null
    this.pauseEvidence=null
    this.waitingBlocked=true
    check(validStart(p) && this.validTag(p.idTag))
    const t=strictTime(p.timestamp)
    const key=eventKey(p)
    if (this.pending?.resume && !this.pending.observed && !sameTag(this.pending.tag,p.idTag))
      this.finish('unknown','another transaction during recovery')
    if (this.matchesReceipt(p)) return {transactionId:this.issued.id,idTagInfo:info(true)}
    // A retry of the exact persisted event retains its ID across a
    // process restart. Its authorization window must never be extended.
    const rejectReceipt=(transactionId,reason)=>{
      this.accessDecision=reason
      return {transactionId,idTagInfo:info(false)}
    }
    const old=this.issued
    if ((!this.transaction || this.transaction.recovered) && old?.receipt && this.verified && this.bindingCurrent() &&
        t===old.t && this.receiptMatches(old.id,p,old.receipt))
      return rejectReceipt(old.id,'expired-grant')
    const denied=this.lastDenial
    if (denied && denied.t===t && this.receiptMatches(denied.id,p,denied.key))
      return rejectReceipt(denied.id,'denied')
    const refused=this.history?.refused
    if (refused && this.receiptMatches(refused.id,p,refused.key))
      return rejectReceipt(refused.id,'denied')
    if (this.transactions.has(key)) {
      const previous=this.transactions.get(key)
      return this.liveReceipt(previous) ? previous : rejectReceipt(previous.transactionId,'duplicate')
    }
    const native=this.nativePlug && !this.pending && !this.blocked
    const current=heldAt!==undefined ? native && this.heldInsertion(heldAt,t) :
      native ? t>=this.plugFloor && this.now()-t<AUTH_WINDOW_MS &&
        t<=this.now()+BOOT_SKEW_MS : t>=this.boundary
    let id=this.makeTransaction()
    // Never assign a new session the ID of a known earlier one.
    if (this.recovery?.saveHistory) {
      const occupied=n=>this.endedHere.has(n) || this.history?.ended.includes(n) || n===denied?.id || n===refused?.id ||
        n===this.pending?.priorRef || n===late?.priorRef || n===this.transaction?.id || n===this.issued?.id
      for(let i=0;i<10 && occupied(id);i++)id=this.makeTransaction()
      check(!occupied(id))
    }
    const renewal=native && this.renewedStart(p)?this.renewal:null
    const issued={id,t,unsupportedStop:false}
    let valid=false
    if (this.allowed(p.idTag,p)) {
      if (this.transaction) this.accessDecision='existing'
      else if (!current) this.accessDecision=heldAt!==undefined?'insertion':'stale'
      else if (!(t<=this.now()+30000 && this.now()-t<MAX_AGE)) this.accessDecision='stale'
      else if (this.pending && !sameTag(this.pending.tag,p.idTag)) this.accessDecision='conflict'
      else {
        valid=this.saveSession(late || this.pending?.resume?issued:{...issued,receipt:this.receipt(id,p)},null)
        if (!valid) this.accessDecision='storage'
      }
    }
    this.renewal=null
    // A synchronous durability write can cross the original command
    // deadline. Never return a late authorization or replay that receipt.
    if (valid) {
      try {
        valid=this.bindingCurrent() && !this.transportUncertain &&
          (!grant || (late?this.lateStored(late,issued):this.ordinaryGrant(grant))) &&
          (!this.pending || (this.clock()<this.pending.deadline && this.pending.authorized())) &&
          (!renewal || (this.defaultIdCurrent?.() && this.grantEpoch===renewal.epoch &&
            (t>=second(renewal.wall) || this.enrolled()) &&
            (this.last || !renewal.beforeStatus || (this.awaitingConnector && this.enrolled())) &&
            this.clock()>=renewal.at && this.clock()-renewal.at<AUTH_WINDOW_MS &&
            this.now()>=renewal.wall && this.now()-renewal.wall<AUTH_WINDOW_MS)) &&
          (!native || this.now()-t<AUTH_WINDOW_MS)
      } catch { valid=false }
      if (!valid) {
        this.accessDecision='changed'
        this.saveSession(null,this.plugStoppedAt,{hold:true})
        this.finish('unknown','authorization expired during persistence')
      }
    }
    const result={transactionId:id,idTagInfo:info(valid)}
    if (!valid && native && current && heldAt===undefined) {
      // Even without a prior connector report, an exact retry after a
      // restart must get the same denial. Never put this in the list of
      // accepted IDs or treat it as a target for a remote command.
      if (this.verified && this.manual && this.bindingCurrent() && this.recovery?.saveRefusal) {
        const entry={id,t,key:this.receipt(id,p)}
        this.lastDenial=entry
        this.declinedRegister={entry,meter:p.meterStart}
        try {
          this.recovery.saveRefusal(entry)
          this.denialWriteFailed=false
        } catch {
          // A transient disk failure must not turn this ID into a Stop
          // target. Retain the exclusion even across socket replacement.
          this.denialWriteFailed=true
          this.denialWriteNotice=true
        }
      }
      this.paused?.declined(id,p,t)
    }
    remember(this.transactions,key,result)
    if (valid) {
      this.declinedMeter=null
      this.unsupportedStart=false
      this.reconnecting=null
      this.meterReference=false
      this.plugStoppedAt=null
      this.plugFloor=Math.max(this.plugFloor,t)
      this.lastEvent=Math.max(this.lastEvent,t)
      this.late=this.stopCheck=null
      this.transaction={id,t,result}
      this.interrupted=null
      this.blocked=false
      if (this.pending?.type==='start') this.pending.observed=true
    }
    return result
  }

  stop(p) {
    check(Number.isSafeInteger(p.transactionId) && Number.isSafeInteger(p.meterStop) && p.meterStop>=0)
    const t=strictTime(p.timestamp)
    check(Number.isFinite(t))
    const known=this.transaction || this.issued
    if (p.transactionId!==known?.id && p.transactionId>0 && t>=second(this.bootWall)-BOOT_SKEW_MS &&
        t<=this.now()+BOOT_SKEW_MS && this.now()-t<MAX_AGE) {
      remember(this.endedHere,p.transactionId,true)
      if (this.stream?.ref===p.transactionId) this.stream=undefined
    }
    if (this.pending?.resume && !this.pending.observed)
      this.finish('unknown','station stopped during recovery')
    if (!known && this.queuedEnd) {
      if (this.history?.ended.includes(p.transactionId) && t<=this.history.stop) return {}
      if (!this.settleEnd(t,p)) this.cancelEnd()
      return {}
    }
    if (!known && this.paused?.ended(p,t)) {
      this.last=null
      return this.recordStop(t,p.transactionId)
    }
    if (!known && this.endedHere.has(p.transactionId) && this.pauseEvidence?.ref===p.transactionId)
      this.pauseEvidence=null
    if (p.transactionId!==known?.id || t<known.t || t<this.priorSampleAt || t>this.now()+30000) return {}
    // Order the end against the live session and the evidence used to send
    // Stop. The correlated Accepted may arrive before or after this event.
    const op=this.pending,row=this.last,basis=op?.stopBasis
    const now=this.now(),at=this.clock()
    const from=basis?.timestamp??basis?.t
    const end=op?.type==='stop' && op.attempted && op.tx===p.transactionId && !op.observed &&
      // Never override a more recent active or ambiguous observation.
      (!row || row===basis || (row.timestamped && !row.warning && !row.disputed &&
        (!activeStates.has(row.status) || row.timestamp<t))) &&
      p.reason==='Remote' && this.verified && !this.transportUncertain && !this.stationFault &&
      !this.hold && !this.blocked && this.bindingCurrent() && now>=op.sentAt &&
      at>=op.deadline-COMMAND_MS && at<op.deadline && t<=now && t>=from &&
      (t>=second(op.sentAt) || (t===second(t) && t>from && second(op.sentAt)-t<=3000)) &&
      (basis.timestamped ? !basis.disputed && !basis.warning && activeStates.has(basis.status) &&
       basis.timestamp<=basis.received && at-basis.at<MAX_AGE && now-from<MAX_AGE :
       basis.confirmed && basis.ref===op.tx && now-from<PAUSE_SAMPLE_MS && at-basis.at<PAUSE_SAMPLE_MS)
    // Idle reports that predate this end cannot permit the next Start.
    if ((row?.status==='Finishing' || row?.status==='Preparing') && (!row.timestamped || row.timestamp<t)) this.last=null
    if (op?.type==='stop' && op.accepted && op.tx===p.transactionId && this.transaction &&
        row?.timestamped && !row.disputed && activeStates.has(row.status) &&
        row.timestamp>=this.transaction.t && row.timestamp<=row.received &&
        t>=row.timestamp && t>=second(op.sentAt) && t<=this.now() &&
        (p.reason===undefined || p.reason==='Remote')) op.closing=row
    const result=this.recordStop(t,p.transactionId)
    // Keep only the fixed, non-identifying fields of a simple Reboot end.
    if (p.reason==='Reboot' && Object.keys(p).length===4)
      this.lastSimpleEnd={transactionId:p.transactionId,meterStop:p.meterStop,timestamp:p.timestamp,reason:p.reason}
    if (end && this.pending===op && !this.last && !this.historyFailed && !this.recoveryFailed)
      this.remoteEnd={command:op.id,epoch:this.grantEpoch,t,at,wall:now,
        id:p.transactionId,register:p.meterStop,confirmed:false}
    this.paused?.knownStop?.(p,t)
    return result
  }

  // A paired On may close only the exact refusal the bridge recorded.
  // Require both the correlated Accepted and a matching StopTransaction.
  closeReportedPause(t,id) {
    if (!this.nativePlug || !this.bindingCurrent() || !this.meterReference ||
        this.transaction || this.issued || this.hold || this.pending || this.late ||
        this.blocked || this.changingMode || this.stationFault || this.recoveryFailed ||
        this.plugStoppedAt===null || this.unpluggedAt!==null || !Number.isFinite(t) ||
        t<=this.plugStoppedAt || id!==this.history?.refused?.id ||
        !['SuspendedEVSE','Finishing'].includes(this.read().status))return false
    this.last=null
    this.recordStop(t,id)
    this.publish()
    return !this.recoveryFailed
  }

  recordStop(t,transactionId) {
    this.lastSimpleEnd=null
    this.stream=this.streamFloor=undefined
    this.renewal=null
    if (this.interrupted?.tx===transactionId) this.interrupted=null
    this.grantEpoch++
    this.transaction=null
    this.boundary=this.lastEvent=Math.max(this.lastEvent,t)
    // Reconnection moves the ordering boundary, never the age of the actual end.
    this.declinedMeter=null
    this.plugStoppedAt=t
    this.plugFloor=Math.max(this.plugFloor,this.lastEvent)
    this.late=this.stopCheck=null
    this.justStopped=true
    this.waitingBlocked=false
    this.meterReference=false
    if (this.last?.disputed) {
      if (this.last.timestamp>=t) this.last.disputed=false
      else this.last=null
    }
    this.saveSession(null,this.plugStoppedAt,{availableAt:this.last?.status==='Available'?this.last.timestamp:null})
    if (this.recovery?.saveHistory) this.rememberEnd(transactionId,t)
    this.blocked=false
    if (this.last?.status==='Finishing') this.last.afterStop=true
    if (activeStates.has(this.last?.status)) this.last=null
    if (this.pending?.type==='stop' && transactionId===this.pending.tx) this.pending.observed=true
    else this.finish('unknown','unexpected stop')
    return {}
  }

  rememberEnd(id,stop) {
    const ended=[...new Set([id,this.history?.refused?.id,...(this.history?.ended??[])])]
      .filter(Number.isSafeInteger).slice(0,8)
    this.storeHistory({stop,ended,refused:null})
  }

  storeHistory(entry) {
    try {
      this.recovery.saveHistory(entry)
      this.history=entry
    } catch {
      this.history=null
      this.historyFailed=true
    }
  }
}
module.exports={Station,homeValue}
