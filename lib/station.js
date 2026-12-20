'use strict'

const {stoppedSample}=require('./measurements')

// OCPP 1.6-J subset for one connector. Transport, HomeKit and clocks are
// injected so that the demo and the bridge exercise the same decisions.
const MAX_AGE = 120000
const COMMAND_MS = 6500
const AUTH_WINDOW_MS = 30000
const BOOT_SKEW_MS = 5000
const RECOVERY_AGE = 48*60*60*1000
const EVIDENCE_AGE = 30000
const INSERTION_WAIT_MS = 12000
const PAUSE_SAMPLE_MS = 45000
const second = t => Math.floor(t/1000)*1000
const STATUS = new Set(['Available','Preparing','Charging','SuspendedEV','SuspendedEVSE',
  'Finishing','Reserved','Unavailable','Faulted'])
const activeStates = new Set(['Charging','SuspendedEV','SuspendedEVSE'])
const badStates = new Set(['Faulted','Unavailable','Reserved'])
const callErrors = new Set(['NotImplemented','NotSupported','InternalError','ProtocolError',
  'SecurityError','FormationViolation','FormatViolation','PropertyConstraintViolation',
  'OccurenceConstraintViolation','OccurrenceConstraintViolation','TypeConstraintViolation','GenericError'])
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const short = (value, size) => typeof value === 'string' && value.length > 0 && value.length <= size
const when = t => typeof t === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(t)
  ? Date.parse(t) : NaN
const eventKey = p => JSON.stringify([p.connectorId,when(p.timestamp),p.idTag,p.meterStart,p.reservationId])
// A retry can have a new call ID or vary the tag's letter case. Keep just
// the physical event coordinates for this in-memory refusal.
const sampleKey = p => JSON.stringify([p.connectorId,when(p.timestamp),p.meterStart])
const validStart = p => p.connectorId===1 && typeof p.idTag==='string' && p.idTag.length<=20 &&
  Number.isSafeInteger(p.meterStart) && p.meterStart>=0 && Number.isFinite(when(p.timestamp)) &&
  (p.reservationId===undefined || Number.isSafeInteger(p.reservationId))
const remember = (map,key,value) => {
  if (map.size >= 128) map.delete(map.keys().next().value)
  map.set(key,value)
}
const info = accept => ({ status:accept ? 'Accepted' : 'Invalid' })
function check(condition) {
  if (!condition) throw new TypeError('Invalid OCPP message')
}

// Both Home transports present the same observations. Never feed this
// display value back into command handling or session recovery.
function homeValue(state,field) {
  if ((field==='on' || field==='inUse') && state.stopDisplay===true && !state.uncertain &&
      state.pending==='stop' && state.status==='Unknown' && state.on===null && state.inUse===null) return false
  if (field!=='on') return state[field]
  if (state.uncertain) {
    if (!state.pending && state.status==='Charging' && state.inUse===true && state.on===true) return true
    if ((!state.pending || state.resuming) && state.sessionMismatch && state.displayStopped &&
        state.status==='SuspendedEVSE' && state.inUse===false && state.on!==true) return false
    return null
  }
  if (state.on===null && state.inUse===false && !state.pending &&
      ['SuspendedEVSE','SuspendedEV'].includes(state.status)) return false
  return state.on
}

class Station {
  constructor({serial,manual=false,allowedTags=[],allowWaitingStart=false,plugAndCharge=false,makeTag,makeTransaction,recovery,
    bindingCurrent=()=>true,
    now=Date.now,clock=()=>performance.now(),change=()=>{}}) {
    this.serial=serial
    this.manual=manual === true
    this.bindingCurrent=bindingCurrent
    this.tags=new Set(allowedTags)
    this.allowWaitingStart=this.manual && allowWaitingStart===true && !this.tags.size
    this.plugAndCharge=plugAndCharge
    // A disk record is only a candidate. No pending operation or permission
    // to send a command survives a disconnect or a process restart.
    this.recovery=this.manual ? recovery : null
    this.recoveryFailed=false
    const saved=this.recovery?.load(serial)
    this.issued=saved?.issued ?? null
    this.hold=saved?.hold ?? false
    this.plugStoppedAt=saved?.stoppedAt ?? null
    // Preserve prior ID exclusions across a restart even when a different
    // session is active. A refusal can be acted on only at its exact Stop.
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
    // This listener can outlive several socket attempts. An event refused
    // before identification is not a fresh insertion on the next socket,
    // even if its timestamp falls inside the boot clock-skew allowance.
    this.unidentifiedStarts=new Map()
    this.homeTags=new Map((saved?.homeTags??[]).map(key=>[key,true]))
    this.grantEpoch=0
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

  receipt(id,p) {
    return this.recovery?.receipt?.(id,eventKey(p),[this.nativePlug,this.allowWaitingStart,[...this.tags].sort()])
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
        !this.verified || !this.manual || !this.bindingCurrent() || this.stationFault ||
        (!this.initialStatus && !activeStates.has(this.read().status))) return false
    const age=this.now()-tx.t
    return age>=-BOOT_SKEW_MS && age<AUTH_WINDOW_MS && tx.t===when(p.timestamp) &&
      this.receipt(tx.id,p)===tx.receipt
  }

  retireReceipt() {
    if (this.transaction) this.transaction.result=undefined
    if (!this.issued?.receipt) return
    const {receipt,...candidate}=this.issued
    this.saveSession(candidate,null)
  }

  saveSession(issued,stoppedAt,hold=false,availableAt=null,keepPause=false) {
    this.meterProof=null
    if (!keepPause) this.pauseEvidence=null
    try {
      const state={issued,stoppedAt,hold,availableAt}
      if (this.recovery?.homeTagKey && this.homeTags.size) state.homeTags=[...this.homeTags.keys()]
      this.recovery?.save(state)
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

  conflict() {
    if (!this.issued || (this.transaction && !this.transaction.recovered)) return
    this.transaction=this.stopCheck=null
    this.waitingBlocked=true
    this.saveSession(null,this.plugStoppedAt,true)
    this.finish('unknown','conflicting recovery evidence')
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
    this.saveSession({id:tx.id,t:tx.t,unsupportedStop:!!tx.unsupportedStop,verifyAfter:row.timestamp},null)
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
      row?.status==='SuspendedEVSE' && row.timestamped && !row.disputed &&
      row.timestamp>this.plugStoppedAt && row.timestamp>=this.bootWall &&
      row.timestamp<=row.received && this.now()>=row.received &&
      this.now()-row.timestamp<MAX_AGE && this.clock()>=row.at && this.clock()-row.at<MAX_AGE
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

  meter(p) {
    check(p.connectorId===1)
    // A known closing sample must not revive an ended session.
    if (this.history?.ended.includes(p.transactionId) && Array.isArray(p.meterValue) && p.meterValue.length &&
        p.meterValue.every(row=>when(row?.timestamp)<=this.history.stop ||
          (Number.isFinite(when(row?.timestamp)) && Array.isArray(row.sampledValue) &&
            row.sampledValue.length && row.sampledValue.every(v=>v?.context==='Transaction.End')))) return {}
    if (this.pending?.resume && !this.pending.observed) {
      const b=stoppedSample(p)
      if (this.pending.resume!=='new' || p.transactionId!==this.pending.priorRef ||
          b.energy!==this.pending.priorWh || !Number.isFinite(b.time) ||
          b.time>this.now() || this.now()-b.time>=30000)
        this.finish('unknown','meter changed during recovery')
    }
    this.observeStop(p)
    check(Array.isArray(p.meterValue))
    if (p.transactionId==null) {
      this.meterProof=null
      return {}
    }
    if (!this.transaction) this.waitingBlocked=this.meterReference=true
    if (!this.issued || (!this.needsRecovery && !this.transaction?.recovered)) return {}
    // Historical samples, billing boundaries and empty reports are not
    // evidence of a current session. A meter ID can only corroborate ours.
    this.meterProof=null
    if (p.transactionId!==this.issued.id) {
      if (p.meterValue.some(row=>this.freshEvidence(when(row?.timestamp)))) this.conflict()
      return {}
    }
    const fresh=p.meterValue.length && p.meterValue.every(row=>this.freshEvidence(when(row?.timestamp)) &&
      Array.isArray(row.sampledValue) &&
      row.sampledValue.length && row.sampledValue.every(sample=>
        short(sample?.value,128) && sample.value.trim() && Number.isFinite(Number(sample.value)) &&
        [undefined,'Trigger','Sample.Periodic','Sample.Clock'].includes(sample.context)))
    if (fresh && this.needsRecovery) {
      const timestamp=p.meterValue.reduce((oldest,row)=>Math.min(oldest,when(row.timestamp)),Infinity)
      this.meterProof={at:this.clock(),timestamp}
      this.reconcile()
    }
    return {}
  }

  reconcile() {
    const status=this.last, meter=this.meterProof
    if (!this.needsRecovery || this.stationFault || this.pending || !meter ||
        !status?.timestamped || !activeStates.has(status.status) ||
        ![meter,status].every(row=>this.clock()-row.at<EVIDENCE_AGE && this.freshEvidence(row.timestamp))) return
    this.transaction={...this.issued,recovered:true}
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

  // Silence never confirms a write. Revoke unused grants before waiting
  // for a delayed pong, preserving an already observed transaction or Stop.
  suspendWrites() {
    this.transportUncertain=true
    this.paused?.cancel('unknown')
    const starting=this.pending?.type==='start' && !this.pending.observed
    if (starting || this.late) {
      this.grantEpoch++
      this.late=null
      if (starting) this.finish('unknown','heartbeat timeout')
    }
    this.publish()
  }

  detach() {
    this.paused?.cancel()
    this.paused=null
    this.pauseEvidence=null
    this.pauseFloor=0
    if (this.transaction) this.waitingBlocked=true
    if (this.pending) this.finish('unknown','disconnected')
    this.late=null
    this.stopCheck=null
    this.meterProof=null
    this.send=null
    this.transportUncertain=false
    this.verified=false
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
    const row=this.last
    const fresh=this.verified && row && !row.disputed && this.clock()-row.at < MAX_AGE &&
      this.now()-row.timestamp < MAX_AGE && this.now() >= row.timestamp-30000
    const status=fresh ? row.status : 'Unknown'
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
    const resume=displayStopped && proof.confirmed && !lock && !this.unsupportedStart ? this.paused?.ready() : undefined
    return {
      status:this.stationFault ? 'Faulted' : status,
      sessionMismatch,displayStopped,
      ...(this.showStoppedSession()?{stopDisplay:true}:{}),
      ...(resume?{resume}:{}),
      on:closed?false:on, inUse:closed?false:usable ? status==='Charging' : null,
      canStart:!!resume || !!(usable && this.manual && !lock && !known && !this.issued && !this.hold && this.bindingCurrent() &&
        !this.unsupportedStart && !this.meterReference && !(this.nativePlug && this.needsStatusRefresh) &&
        (status==='Preparing' || waiting || (status==='Finishing' && (row.afterStop || this.nativePlug)) ||
          (row.afterStop && this.nativePlug && status==='SuspendedEVSE'))),
      // Failed native reads must never grant Start. A known current session
      // can still be stopped by the paired owner after a profile change.
      canStop:!!(usable && this.manual && !this.pending && !this.blocked && !this.transportUncertain && known &&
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
    if (this.late && this.clock()>=this.late.until) this.late=null
    if (this.pending && this.clock()>=this.pending.deadline) this.timeout()
    this.publish()
  }

  timeout() {
    const p=this.pending
    if (!p) return
    // Home's request can expire before the wallbox starts the accepted
    // transaction. Keep only the original one-use tag on this connection.
    // No timeout, recovery or retry code sends a command.
    if (!p.observed && p.accepted && p.type==='start' && !p.resume &&
        this.clock()<p.until && this.read().status!=='Unknown') {
      this.late={tag:p.tag,until:p.until}
    }
    if (p.type==='stop' && !p.observed) this.stopCheck={tx:p.tx,since:this.now()}
    this.finish('unknown',p.accepted?'acknowledged without confirmation':p.observed?'transaction without acknowledgement':'timeout')
  }

  // A command has exactly one send site and one deadline. Never infer that
  // power flows from a successful WebSocket send or an Accepted result.
  async write(value,authorized=()=>true) {
    this.tick()
    if (!this.manual || typeof value!=='boolean') throw Error('disabled')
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
      if (!this.transaction && !this.issued) this.saveSession(null,this.plugStoppedAt,true)
      this.finish('unknown','start cancelled by Home Stop')
      if (!this.transaction) throw Error('unconfirmed')
    }
    if (this.pending) throw Error('busy')
    const state=this.read()
    if (value===state.on && !state.uncertain) return
    if (value ? !state.canStart : !state.canStop) throw Error('unconfirmed')
    const deadline=this.clock()+COMMAND_MS
    if (value && state.resume)
      return this.paused.begin(state.resume,deadline,authorized)
    return this.command(value,deadline)
  }

  command(value,deadline,resume,authorized=()=>true) {
    const state=this.read()
    if (!authorized() || this.clock()>=deadline || this.pending ||
        (value?!state.canStart:!state.canStop) || state.resume!==(resume==='new'?'new':undefined))
      throw Error('unconfirmed')
    const priorRef=resume==='new'?this.pauseEvidence?.ref:undefined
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
        if (!this.saveSession(null,this.plugStoppedAt,false,this.unpluggedAt,resume==='new') ||
            !this.read().canStart || this.clock()>=deadline || !authorized()) {
          this.publish()
          throw Error('unconfirmed')
        }
      }
      if (state.status==='SuspendedEVSE') this.waitingBlocked=true
    } else this.retireReceipt()
    const tx=this.transaction?.id
    const frame=[2,'home-'+(++this.counter),value?'RemoteStartTransaction':'RemoteStopTransaction',
      value?{connectorId:1,idTag:tag}:{transactionId:tx}]
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>this.timeout(),Math.max(0,deadline-this.clock()))
      const op=this.pending={type,tag,tx,id:frame[1],resolve,reject,timer,deadline,accepted:false,observed:false,
        resume,priorRef,priorWh,authorized,sentAt:this.now(),until:this.clock()+AUTH_WINDOW_MS}
      this.publish()
      if (this.pending!==op) return
      if (this.transportUncertain) return this.finish('unconfirmed','heartbeat timeout')
      if (resume && (!this.bindingCurrent() || !authorized() || this.clock()>=deadline))
        return this.finish('unconfirmed','recovery expired before send')
      op.attempted=true
      try { this.send(frame) } catch { this.finish('unknown','send failed') }
    })
  }

  finish(error,reason) {
    const p=this.pending
    if (!p) return
    clearTimeout(p.timer)
    this.pending=null
    if (error==='unknown') {
      this.blocked=!p.observed
      // Retain an observation to reconcile across sockets, never a request,
      // callback or authorization. The ordinary recovery record owns the ID.
      if (p.attempted && !p.observed) this.interrupted={type:p.type,tx:p.tx}
    }
    this.publish()
    if (error) p.reject(Object.assign(Error(error),{reason,auth:p.auth||'none'}))
    else p.resolve()
  }

  confirm() {
    const p=this.pending
    if (!p || !p.accepted || !p.observed) return
    const state=this.read()
    if (this.clock()>=p.deadline) return this.finish('unknown','late confirmation')
    if (p.type==='start' && this.transaction && state.on===true) this.finish()
    if (p.type==='stop' && !this.transaction && state.on===false) this.finish()
  }

  receive(frame,heldAt) {
    this.tick()
    check(this.send && Array.isArray(frame) && short(frame[1],36))
    const [type,id,action,payload]=frame
    if (type===3 || type===4) {
      check(type===3 ? frame.length===3 && object(action) :
        frame.length===5 && short(action,64) && typeof payload==='string' && object(frame[4]))
      const p=this.pending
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
    const signature=JSON.stringify(frame)
    const previous=this.replies.get(id)
    if (previous) {
      check(previous.signature===signature)
      const cached=previous.reply[2]
      // Deduplication must never outlive a grant or a cable session.
      if (cached?.idTagInfo?.status==='Accepted') {
        if (action==='Authorize' && (previous.epoch!==this.grantEpoch ||
            !(this.allowed(payload.idTag) || this.canAuthorizeIdle(payload.idTag,heldAt))))
          return [3,id,{idTagInfo:info(false)}]
        if (action==='StartTransaction' && !this.liveReceipt(cached) &&
            !(cached.transactionId===this.issued?.id && this.matchesReceipt(payload)))
          return [3,id,{transactionId:cached.transactionId,idTagInfo:info(false)}]
      }
      return previous.reply
    }
    const error=code=>[4,id,code,'',{}]
    let reply
    if (action==='BootNotification') {
      this.pauseEvidence=null
      this.pauseFloor=0
      if (this.transaction) this.waitingBlocked=true
      this.bootAt=this.clock()
      this.bootWall=this.now()
      this.meterProof=null
      const serial=payload.chargePointSerialNumber ?? payload.chargeBoxSerialNumber
      this.verified=short(this.serial,25) && serial===this.serial &&
        short(payload.chargePointVendor,20) && short(payload.chargePointModel,20) &&
        /^Teltonika( Energy)?$/i.test(payload.chargePointVendor) &&
        /^(TeltoCharge_)?EVC121[A-Z0-9]*$/i.test(payload.chargePointModel)
      this.last=null
      this.stationFault=false
      this.justStopped=false
      this.stationTime=undefined
      this.lastEvent=this.boundary=second(this.now())
      this.plugFloor=Math.max(this.plugFloor,this.boundary-BOOT_SKEW_MS)
      this.initialStatus=true
      this.late=this.stopCheck=null
      this.transaction=null
      this.replies.clear()
      this.finish('unknown','new boot')
      reply=[3,id,{status:this.verified?'Accepted':'Rejected',currentTime:this.iso(),interval:60}]
    } else if (!this.verified) {
      if (action==='StartTransaction' && validStart(payload) &&
          !this.unidentifiedStarts.has(sampleKey(payload)))
        remember(this.unidentifiedStarts,sampleKey(payload),true)
      reply=error('SecurityError')
    } else if (action==='StartTransaction' && validStart(payload) && this.validTag(payload.idTag) &&
        this.unidentifiedStarts.has(sampleKey(payload)) &&
        !this.matchesReceipt(payload)) {
      // A previously issued, independently validated receipt is the sole
      // exception. Never promote the retry or invent a transaction ID.
      reply=error('SecurityError')
    } else {
      try {
        const result=this.handle(action,payload,heldAt)
        reply=result===undefined ? error('NotSupported') : [3,id,result]
      } catch (e) {
        if (!(e instanceof TypeError)) throw e
        if (['StatusNotification','StartTransaction','StopTransaction'].includes(action)) {
          this.pauseEvidence=null
          this.grantEpoch++
          this.meterProof=null
          this.initialStatus=false
          this.last=null
          this.late=null
          this.finish('unknown','invalid '+action)
        }
        reply=error('FormationViolation')
      }
    }
    remember(this.replies,id,{signature,reply,epoch:this.grantEpoch})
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
    if (!Number.isFinite(heldAt) || !this.nativePlug || !this.defaultIdCurrent?.() ||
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
    const t=when(start.timestamp),now=this.now(),at=this.clock()
    return t>=row.timestamp && t<=now && [idle,row].every(sample=>
      sample.timestamped && !sample.disputed && sample.timestamp>=this.bootWall &&
      sample.timestamp<=sample.received && sample.received<=now && now-sample.timestamp<=15000 &&
      sample.at<=at && at-sample.at<=15000)
  }

  allowed(tag,start) {
    const state=this.read()
    const requested=this.pending?.type==='start' && this.pending.tag===tag
    if (this.paused?.active || (requested && this.pending.resume &&
        (!this.pending.authorized() || this.clock()>=this.pending.deadline ||
        (start && when(start.timestamp)<second(this.pending.sentAt))))) return false
    if (!this.verified || !this.manual || !this.bindingCurrent() || this.stationFault || this.transaction || this.issued ||
        this.hold || (this.meterReference && !(requested && this.pending.resume==='new')) ||
        this.changingMode || (this.nativePlug && this.needsStatusRefresh) ||
        badStates.has(state.status) || state.status==='Available') return false
    // A cancelled Home tag must never come back as a native plug-in ID.
    const key=this.recovery?.homeTagKey?.(tag) ?? tag
    if (this.homeTags.has(key) && this.pending?.tag!==tag && this.late?.tag!==tag) return false
    if (this.nativePlug && !this.blocked && !this.pending) {
      // Accept charger-originated sessions only. Never issue a remote start
      // on boot, configuration verification, status changes or a timer.
      if (this.plugStoppedAt!==null) return this.directInsertion(start)
      return state.status==='Preparing' || activeStates.has(state.status) ||
        (this.initialStatus && this.clock()-this.bootAt<AUTH_WINDOW_MS)
    }
    if (state.status==='Unknown') return false
    if (this.blocked) return this.late?.tag===tag && this.clock()<this.late.until
    if (this.pending) return this.pending.type==='start' && tag===this.pending.tag
    return this.tags.has(tag)
  }

  handle(action,p,heldAt) {
    // A new transaction or meter message may already describe a different
    // state. Exact retries were handled by the receipt cache above.
    if (this.pending?.closing && ['StartTransaction','StopTransaction','MeterValues'].includes(action))
      this.pending.closing=null
    switch (action) {
      case 'Heartbeat': return {currentTime:this.iso()}
      case 'StatusNotification': return this.status(p)
      case 'Authorize':
        if (this.pending?.type==='start')
          this.pending.auth=!this.validTag(p.idTag)?'invalid':this.pending.tag===p.idTag?'matched':'other'
        check(this.validTag(p.idTag))
        return {idTagInfo:info(this.canAuthorizeIdle(p.idTag,heldAt) || (this.allowed(p.idTag) &&
          (heldAt===undefined || (this.nativePlug && this.heldInsertion(heldAt)))))}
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
    check([0,1].includes(p.connectorId) && STATUS.has(p.status) && short(p.errorCode,50))
    const timestamp=p.timestamp===undefined ? this.now() : when(p.timestamp)
    check(Number.isFinite(timestamp))
    if (timestamp>this.now()+30000 || this.now()-timestamp>=MAX_AGE || timestamp<this.boundary) return {}
    const status=p.errorCode==='NoError' ? p.status : 'Faulted'
    if (p.connectorId===0) {
      if (this.stationTime!==undefined && timestamp<this.stationTime) return {}
      // Whole-second device timestamps can tie a delayed poll with a fault.
      // Undated events on this socket continue to use arrival order.
      if (this.stationFault && p.timestamp!==undefined && timestamp===this.stationTime && status==='Available') return {}
      const prior=this.stationFault
      this.stationTime=timestamp
      this.stationFault=status!=='Available'
      if (this.stationFault || prior) {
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
    if (this.stationFault || timestamp<this.lastEvent) return {}
    if (this.last?.status==='Faulted' && p.timestamp!==undefined && timestamp===this.last.timestamp) return {}
    if (!this.transaction && this.issued?.verifyAfter!==undefined &&
        timestamp<=this.issued.verifyAfter && !badStates.has(status)) return {}
    if (this.pending?.resume && !this.pending.observed &&
        (status==='Charging' || status==='SuspendedEV' || badStates.has(status)))
      this.finish('unknown','connector changed during recovery')
    const row={at:this.clock(),received:this.now(),timestamp,status,timestamped:p.timestamp!==undefined}
    if (status!=='SuspendedEVSE' || !row.timestamped || timestamp>this.now()) this.pauseEvidence=null
    if ((status==='Finishing' && this.transaction?.recovered) ||
        (status==='Available' && timestamp===this.lastEvent &&
         (this.transaction || (this.issued && activeStates.has(this.last?.status))))) {
      this.dispute(row)
      return {}
    }
    if (!activeStates.has(status)) this.meterProof=null
    if (status==='Preparing' || (status==='Finishing' && !this.transaction)) this.conflict()
    if (this.stopCheck && this.stopCheck.tx===this.transaction?.id &&
        activeStates.has(status) && timestamp>this.stopCheck.since) {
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
    this.last={...row,afterStop}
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
    if (status==='Available') {
      this.waitingBlocked=false
      this.unsupportedStart=false
      this.meterReference=false
      if (this.pending && (this.pending.type==='start' || !this.pending.observed)) this.finish('unknown','connector available')
      this.transaction=this.stopCheck=null
      this.interrupted=null
      this.blocked=false
      const unplugged=this.plugStoppedAt!==null && timestamp>=this.plugStoppedAt
      if (this.issued || this.hold || (unplugged && this.unpluggedAt===null))
        this.saveSession(null,this.plugStoppedAt,false,unplugged?timestamp:null)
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
    this.pauseEvidence=null
    this.waitingBlocked=true
    check(validStart(p) && this.validTag(p.idTag))
    const t=when(p.timestamp)
    const key=eventKey(p)
    if (this.pending?.resume && !this.pending.observed && this.pending.tag!==p.idTag)
      this.finish('unknown','another transaction during recovery')
    if (this.matchesReceipt(p)) return {transactionId:this.issued.id,idTagInfo:info(true)}
    const refused=this.history?.refused
    if (refused && refused.key===this.receipt(refused.id,p))
      return {transactionId:refused.id,idTagInfo:info(false)}
    if (this.transactions.has(key)) {
      const previous=this.transactions.get(key)
      return this.liveReceipt(previous) ? previous :
        {transactionId:previous.transactionId,idTagInfo:info(false)}
    }
    const native=this.nativePlug && !this.pending && !this.blocked
    const current=heldAt!==undefined ? native && this.heldInsertion(heldAt,t) :
      native ? t>=this.plugFloor && this.now()-t<AUTH_WINDOW_MS &&
        t<=this.now()+BOOT_SKEW_MS : t>=this.boundary
    let id=this.makeTransaction()
    // Never assign a new session the ID of a known earlier one.
    if (this.recovery?.saveHistory) {
      const occupied=n=>this.history?.ended.includes(n) || n===refused?.id ||
        n===this.pending?.priorRef || n===this.transaction?.id || n===this.issued?.id
      for(let i=0;i<10 && occupied(id);i++)id=this.makeTransaction()
      check(!occupied(id))
    }
    let valid=this.allowed(p.idTag,p) && !this.transaction && current &&
      t<=this.now()+30000 && this.now()-t<MAX_AGE &&
      (!this.pending || this.pending.tag===p.idTag) &&
      this.saveSession({id,t,unsupportedStop:false,receipt:this.pending?.resume?undefined:this.receipt(id,p)},null)
    // A synchronous durability write can cross the original command
    // deadline. Never return a late authorization or replay that receipt.
    if (valid && this.pending?.resume && (this.clock()>=this.pending.deadline ||
        !this.bindingCurrent() || !this.pending.authorized())) {
      valid=false
      this.saveSession(null,this.plugStoppedAt,true)
      this.finish('unknown','recovery expired during persistence')
    }
    const result={transactionId:id,idTagInfo:info(valid)}
    if (!valid && native && current && heldAt===undefined)
      this.paused?.declined(id,p,t)
    remember(this.transactions,key,result)
    if (valid) {
      this.unsupportedStart=false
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
    const t=when(p.timestamp)
    check(Number.isFinite(t))
    const known=this.transaction || this.issued
    if (this.pending?.resume && !this.pending.observed)
      this.finish('unknown','station stopped during recovery')
    if (!known && this.paused?.ended(p,t)) {
      this.last=null
      return this.recordStop(t,p.transactionId)
    }
    if (p.transactionId!==known?.id || t<known.t || t>this.now()+30000) return {}
    // Keep the prior freshness bounds only for an end matching the active
    // transaction and an already accepted Home Stop. The charger may round
    // its timestamps to whole seconds. The next status still gates confirm().
    const op=this.pending,row=this.last
    if (op?.type==='stop' && op.accepted && op.tx===p.transactionId && this.transaction &&
        row?.timestamped && !row.disputed && activeStates.has(row.status) &&
        row.timestamp>=this.transaction.t && row.timestamp<=row.received &&
        t>=row.timestamp && t>=second(op.sentAt) && t<=this.now() &&
        (p.reason===undefined || p.reason==='Remote')) op.closing=row
    return this.recordStop(t,p.transactionId)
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
    if (this.interrupted?.tx===transactionId) this.interrupted=null
    this.grantEpoch++
    this.transaction=null
    this.boundary=this.lastEvent=Math.max(this.lastEvent,t)
    this.plugStoppedAt=this.lastEvent
    this.plugFloor=Math.max(this.plugFloor,this.lastEvent)
    this.late=this.stopCheck=null
    this.justStopped=true
    this.waitingBlocked=false
    this.meterReference=false
    if (this.last?.disputed) {
      if (this.last.timestamp>=t) this.last.disputed=false
      else this.last=null
    }
    this.saveSession(null,this.plugStoppedAt,false,this.last?.status==='Available'?this.last.timestamp:null)
    if (this.recovery?.saveHistory) {
      const ended=[...new Set([transactionId,this.history?.refused?.id,...(this.history?.ended??[])])]
        .filter(Number.isSafeInteger).slice(0,8)
      this.storeHistory({stop:this.plugStoppedAt,ended,refused:null})
    }
    this.blocked=false
    if (this.last?.status==='Finishing') this.last.afterStop=true
    if (activeStates.has(this.last?.status)) this.last=null
    if (this.pending?.type==='stop' && transactionId===this.pending.tx) this.pending.observed=true
    else this.finish('unknown','unexpected stop')
    return {}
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
