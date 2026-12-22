'use strict'
const {randomBytes}=require('node:crypto')
const {timestamp}=require('./measurements')

// Diagnostic values are descriptive only. In particular, offline authorization
// must never be inferred from online mode or used to authorize a request here.
const offlineKeys=Object.freeze(['LocalAuthorizeOffline','AllowOfflineTxForUnknownId',
  'AuthorizationCacheEnabled','LocalAuthListEnabled','LocalPreAuthorize'])
const identifier=prefix=>prefix+'-'+randomBytes(10).toString('hex')

// OCPP 1.6 errata 3.40. A socket reconnect cannot restart registration.
// These diagnostics have no sender, timer or authority to grant access.
function identification(log,issuedId=()=>undefined) {
  let firstStart,authorizations=0,cached=0
  const observed=new Set()
  function finish() {
    if (authorizations) {
      const calls=authorizations===1?'call':'calls'
      log.debug?.('Observed '+authorizations+' Authorize '+calls+' before identification. '+cached+' used cached call IDs.')
      authorizations=cached=0
    }
    firstStart=undefined
  }
  function observe(action,payload) {
    if (!observed.has(action)) {
      observed.add(action)
      let detail=''
      if (action==='StopTransaction') {
        const id=issuedId()
        detail=!Number.isSafeInteger(id)?' No saved session.':
          payload?.transactionId===id?' Reference matches the saved session.':' No reference match.'
      }
      log.warn(action+' before identification. Request declined.'+detail,'early-'+action)
    }
    // Compare only the first sample on this socket. Station alone validates
    // the request and enforces its separate, cross-connection refusal history.
    if (action!=='StartTransaction' || payload?.connectorId!==1 ||
        !Number.isSafeInteger(payload.meterStart) || typeof payload.timestamp!=='string') return
    const at=Date.parse(payload.timestamp)
    if (!Number.isFinite(at)) return
    if (!firstStart) { firstStart={at,meter:payload.meterStart}; return }
    const same=firstStart.at===at && firstStart.meter===payload.meterStart
    const result=same?'Same sample as':'Different sample from'
    if (!observed.has(result)) {
      observed.add(result)
      log.debug?.('StartTransaction before identification. '+result+' the first on this connection.')
    }
  }
  function receive(frame,duplicate=false) {
    if (!Array.isArray(frame)) return
    // Keep only anonymous counts. Unidentified calls remain denied.
    if (frame.length===4 && frame[0]===2 && frame[2]==='Authorize' &&
        typeof frame[1]==='string' && frame[1].length>0 && frame[1].length<=36 &&
        typeof frame[3]?.idTag==='string' && frame[3].idTag.length<=20) {
      if (!authorizations) log.warn('Authorize before identification. Request declined.','early-authorize')
      authorizations++
      if (duplicate) cached++
    }
    if (frame[0]===2 && ['StartTransaction','StopTransaction','MeterValues'].includes(frame[2]))
      observe(frame[2],frame[3])
  }
  return {receive,finish}
}
function parseSettings(reply) {
  const valid=Array.isArray(reply?.configurationKey) &&
    (reply.unknownKey===undefined || Array.isArray(reply.unknownKey))
  function value(key) {
    if (!valid || reply.unknownKey?.includes(key)) return null
    const rows=reply.configurationKey.filter(row=>row?.key===key)
    if (rows.length!==1 || typeof rows[0].readonly!=='boolean') return null
    const v=rows[0].value
    if ([true,'true','1',1].includes(v)) return true
    if ([false,'false','0',0].includes(v)) return false
    return null
  }
  return Object.fromEntries(offlineKeys.map(key=>[key,value(key)]))
}

// Take the older of the charger timestamp and monotonic receipt time.
// Keep the result stable across heartbeats and never credit a future clock.
function connectorAt(station) {
  const row=station.last
  if(!station.verified || !row || row.disputed || !Number.isFinite(row.at) ||
      !Number.isSafeInteger(row.timestamp)) return null
  return Math.floor(Math.min(row.timestamp,station.now()-Math.max(0,station.clock()-row.at)))
}

function diagnostics(binding,station,send,log) {
  let bootAt,lastStatusAt,recheckedAt,reading,settings=parseSettings(),queried
  let recoveryAt,probes,once,waiting,ambiguous,followUpAt,candidateId,candidateFloor,mismatchChecked
  let statusProbe,lastStatusReplyAt,awaitingPause,finalCheckAt,extraAt,checkedCommand
  // On resumption wait for the first usable connector report. An Accepted
  // trigger, an empty reply or a station-level report supplies no evidence.
  let initial,probe,preferredScope,clockRequested,allowExtended
  // A trigger acknowledgement is independent of any sample that follows it.
  // Compare only the reference of the first new connector report in this
  // short window. Only Station can validate the measurements and reconcile.
  let meterCheck,reconnect
  // OCPP 1.6 §4.6 permits skipping a heartbeat after any recent reply.
  // The bridge advertises 60 seconds. Leave room for a clock exchange
  // after three refusals. Never renew a connector or infer a transaction.
  const QUIET=90000
  function reconnectState() {
    if (!reconnect || !station.verified || station.last || !station.resumed) return
    return {status:'rejected',...(reconnect.meter?{meter:'rejected'}:{}),
      phase:reconnect.requested===undefined?'quiet':'checking',heartbeat:reconnect.heartbeat}
  }
  function checked() {
    return !!(reconnect && reconnect.requested!==undefined && station.verified &&
      !station.last && station.resumed && station.clock()-reconnect.requested>=12000)
  }
  function outcome(frame) {
    if (frame[0]===4) return 'call error'
    if (frame.length!==3 || !frame[2] || Object.keys(frame[2]).length!==1) return 'invalid reply'
    switch(frame[2].status) {
      case 'Accepted':return 'accepted'
      case 'Rejected':return 'rejected'
      case 'NotImplemented':return 'unsupported'
      default:return 'invalid reply'
    }
  }
  function observeMeter(frame,reply,duplicate) {
    if (!meterCheck) return
    const {id,at,reference}=meterCheck
    const elapsed=station.clock()-at
    if (elapsed<0 || elapsed>=12000) return
    if ((frame[0]===3 || frame[0]===4) && frame[1]===id && !meterCheck.result)
      meterCheck.result=outcome(frame)
    // Compare with the saved value at request time. A contradictory
    // sample may already have invalidated the live record during dispatch.
    if (!duplicate && !meterCheck.report && frame[0]===2 && frame[2]==='MeterValues' &&
        frame[3]?.connectorId===1) {
      const incoming=frame[3].transactionId
      meterCheck.report=reply?.[0]!==3?'invalid report':incoming==null?'no reference':
        incoming===reference?'matching reference':'different reference'
    }
  }
  function observeStatus(frame,reply,duplicate) {
    if (!initial) return
    // Include any station-wide report arriving before the first poll.
    if (frame[0]===2 && frame[2]==='StatusNotification') allowExtended=false
    if (station.last) {
      // A successful alternate scope is useful for subsequent reads of
      // this connector on this socket only. It cannot establish authority.
      if (probe?.result==='accepted' && !duplicate && reply?.[0]===3 &&
          frame[0]===2 && frame[2]==='StatusNotification' && frame[3]?.connectorId===1 &&
          station.last.timestamped && !station.last.disputed) preferredScope=probe.scope
      initial=probe=undefined
      return
    }
    if (!probe) return
    const [type,id,action,data]=frame
    if ((type===3 || type===4) && probe.id===id && !probe.result) {
      probe.result=outcome(frame)
    } else if (type===2 && action==='StatusNotification') {
      // Never format message contents or call IDs into logs.
      if (data?.connectorId===0 && probe.report) return
      const at=timestamp(data?.timestamp)
      probe.report=duplicate?'duplicate report':reply?.[0]===4?'invalid report':
        data?.connectorId===0?'station only':data?.timestamp===undefined?'undated report':
        !Number.isFinite(at)?'invalid time':at<station.bootWall?'report before reconnect':
        at>station.now()?'report clock ahead':'report not retained'
    }
  }
  function probeDue(now) {
    if (!initial || !probe || now-probe.at<12000) return false
    if (!probe.warned) {
      const scope={one:'Connector 1',all:'All connectors',extended:'Extended connector 1'}[probe.scope]
      log?.warn?.(scope+' status request on reconnect — '+(probe.result||'no reply')+
        ', '+(probe.report||'no connector report')+'.','startup-'+probe.scope)
      probe.warned=true
    }
    if (probe.scope==='one') {
      allowExtended=allowExtended && probe.result==='rejected'
      return 'all'
    }
    // OCA 1.6 security whitepaper ed. 4 §§5.5–5.6. Try the alternate
    // read only after both ordinary scopes explicitly refused, with
    // no intervening report. Silence or slow acceptance cannot opt in.
    if (probe.scope==='all' && allowExtended && probe.result==='rejected') return 'extended'
    // A station can refuse a status trigger yet still send an independent
    // meter report. Ask once, only for an unresolved session on this socket.
    const declined=probe.scope==='extended' && allowExtended && probe.result==='rejected'
    const meter=declined &&
      station.manual && station.needsRecovery && station.issued && !station.meterReference &&
      !station.recoveryFailed && !station.historyFailed && !station.changingMode &&
      !station.justStopped && !station.late && station.bindingCurrent()
    initial=probe=undefined
    if (declined) reconnect={at:now,heartbeat:false}
    return meter?'meter':declined?'quiet':false
  }
  const notices=new Set()
  function notice(event){
    if(notices.has(event))return
    notices.add(event)
    log?.debug?.('Paused connector recheck '+event+'.')
  }
  function boot() {
    bootAt=lastStatusAt=station.clock()
    initial=station.resumed && !station.last
    preferredScope='one'
    allowExtended=initial && binding.chargerProfile===undefined
    clockRequested=false
    probe=meterCheck=reconnect=undefined
    statusProbe=lastStatusReplyAt=awaitingPause=finalCheckAt=extraAt=checkedCommand=undefined
    reading=recoveryAt=followUpAt=candidateId=candidateFloor=recheckedAt=undefined
    settings=parseSettings()
    queried=once=waiting=ambiguous=mismatchChecked=false
    probes=0
  }
  function receive(frame,reply,duplicate) {
    if (!station.verified) return
    observeStatus(frame,reply,duplicate)
    observeMeter(frame,reply,duplicate)
    if (reconnect) {
      if (station.last || !station.resumed) reconnect=undefined
      else if (!duplicate && frame[0]===2 && frame[2]==='Heartbeat' &&
          reply?.[0]===3 && reply[1]===frame[1] && reconnect.requested===undefined)
        reconnect.heartbeat=true
    }
    // A reply is useful for diagnosing a missed pong. It does not count
    // as a report. Only Station can validate and date a connector change.
    if (frame[0]===2 && frame[2]==='StatusNotification' && awaitingPause!==undefined) {
      const row=station.last
      if (row?.timestamped && !row.disputed && row.timestamp>awaitingPause && row.timestamp<=row.received) {
        awaitingPause=undefined
        notice('followed by a newer dated report')
      }
    }
    if (statusProbe && frame[1]===statusProbe.id && frame[0]===3 && frame.length===3 &&
        ['Accepted','Rejected','NotImplemented'].includes(frame[2]?.status)) {
      const now=station.clock()
      if(now>=statusProbe.at && now-statusProbe.at<55000){
        lastStatusReplyAt=now
        if(statusProbe.extra)notice(frame[2].status.toLowerCase())
      }
      statusProbe=undefined
    }
    if (!reading || frame[1]!==reading.id || ![3,4].includes(frame[0])) return
    if (frame[0]===3 && station.clock()-reading.at<12000) settings=parseSettings(frame[2])
    reading=undefined
  }
  function trigger(message,extra=false,alternate) {
    const id=identifier(message==='MeterValues'?'meter':'refresh')
    const scope=message==='StatusNotification' ? (alternate||preferredScope) : 'one'
    if(message==='StatusNotification') {
      statusProbe={id,at:station.clock(),extra}
      if(initial && (!probe || alternate)) probe={id,at:statusProbe.at,scope,afterEnd:!!station.justStopped}
    }
    const action=scope==='extended'?'ExtendedTriggerMessage':'TriggerMessage'
    send([2,id,action,scope==='all'?{requestedMessage:message}:{requestedMessage:message,connectorId:1}])
    return id
  }
  function tick({busy=false,stopped=false,waitingForCable=false,meterBusy=false,monitoring=false}) {
    if (!station.verified || bootAt===undefined) return
    const now=station.clock()
    if (meterCheck && now-meterCheck.at>=12000) {
      if (reconnect && meterCheck.result==='rejected') reconnect.meter=true
      log?.warn?.('Reconnect meter request — '+(meterCheck.result||'no reply')+
        ', '+(meterCheck.report||'no connector report')+'.','startup-meter')
      meterCheck=undefined
    }
    if (reading && now-reading.at>=12000) reading=undefined
    if (station.last || stopped || station.pending || waitingForCable || !station.resumed)
      reconnect=undefined
    if (busy || (station.pending && !stopped)) return
    const state=station.read()
    const status=state.status
    const active=['Charging','SuspendedEV','SuspendedEVSE'].includes(status)
    // Repeat the pair twice if the first meter sample was absent, stale,
    // or rounded down to just before boot. No command is ever replayed.
    const recovering=station.needsRecovery && !station.transaction && active
    if (recovering && (candidateId!==station.issued?.id || candidateFloor!==station.issued?.verifyAfter)) {
      // A newer dispute retires all evidence for the previous interval.
      candidateId=station.issued?.id
      candidateFloor=station.issued?.verifyAfter
      probes=0
    }
    const retryAt=recoveryAt+(probes===1?4000:10000)
    const retry=recovering && probes>0 && probes<3 && now>=retryAt
    const disputed=!!station.needsStatusRefresh
    if(!disputed) followUpAt=undefined
    else if(!ambiguous) followUpAt=now+3000
    const followUp=followUpAt!==undefined && now>=followUpAt
    if (followUp) followUpAt=undefined
    // A connector report can precede a conflicting meter reference. Ask
    // once for newer evidence. A successful trigger is never a status.
    if (!station.meterReference) mismatchChecked=false
    const checkMismatch=state.sessionMismatch && !mismatchChecked && !meterBusy &&
      !reading && !waitingForCable && !stopped
    if (checkMismatch) mismatchChecked=true
    // One read per interrupted command on this connection. Retain the
    // issued session until the normal confirmation or recovery checks pass.
    const interrupted=station.interrupted && station.interrupted!==checkedCommand &&
      now-bootAt>=1000 && !station.transportUncertain && !reading && !meterBusy &&
      !waitingForCable && !stopped
    if (interrupted) {
      checkedCommand=station.interrupted
      log?.debug?.('Checking connector after an unconfirmed command.','check-command')
    }
    const refresh=interrupted || checkMismatch || (waitingForCable && !waiting) || (disputed && !ambiguous) ||
      followUp || (retry && lastStatusAt<retryAt)
    waiting=waitingForCable
    ambiguous=disputed
    // A matching end can be the first frame on a recognized reconnect.
    // Keep the first status sequence in that case. An end after a probe
    // supersedes its evidence, and a pending Home Stop keeps its own deadline.
    if (station.last || (stopped && (probe || station.pending)) ||
        (station.justStopped && probe && !probe.afterEnd)) initial=probe=undefined
    // OCPP 1.6 edition 2 §5.17. An omitted connectorId requests the station and its
    // connectors. Try this alternate read once on a quiet returning socket.
    // Keep the normal connector 1 validation, refresh and command paths.
    if (probe && !refresh && !station.transportUncertain && !reading && !meterBusy &&
        !waitingForCable && !station.pending && !station.transaction && !station.stationFault) {
      // For evidence of timing trouble, offer the OCPP 1.6 §4.6 time
      // exchange once. A Heartbeat can never supply connector freshness.
      if (!clockRequested && now-probe.at>=5000 && now-probe.at<10000 &&
          (probe.report==='report clock ahead' || probe.report==='report before reconnect')) {
        clockRequested=true
        send([2,identifier('time'),'TriggerMessage',{requestedMessage:'Heartbeat'}])
        return
      }
      const next=now-lastStatusAt>=12000 && probeDue(now)
      if (next==='quiet') return
      if (next==='meter') {
        const id=trigger('MeterValues')
        meterCheck={id,at:now,reference:station.issued.id}
        return id
      }
      if (next) {
        lastStatusAt=now
        trigger('StatusNotification',false,next)
        return
      }
    }
    if (refresh) reconnect=undefined
    if (reconnect && !checked()) {
      if (reconnect.requested===undefined && now-reconnect.at>=QUIET && !meterBusy && !reading &&
          !station.stationFault && !station.transportUncertain && !station.transaction) {
        reconnect.requested=lastStatusAt=now
        trigger('StatusNotification')
      }
      return
    }
    // Granting Home access requires an Available report within 15 s.
    // Keep that window open for a responsive station during inspection.
    // An acknowledgement alone must not sustain the shorter interval.
    const inspecting=binding.chargerProfile==='ocpp16j' && !binding.manual &&
      station.last?.at>=lastStatusAt && !station.last.disputed
    const interval=(binding.readOfflineSettings || inspecting) && status==='Available'?10000:55000
    if (stopped || refresh || now-lastStatusAt>=interval ||
        (!station.last && lastStatusAt===bootAt && now-bootAt>=5000)) {
      lastStatusAt=now
      trigger('StatusNotification')
      // A paired meter request goes on the next tick, never alongside
      // the status trigger. The actual report remains independent.
      return
    } else if (station.last && !station.transportUncertain &&
        !reading && !meterBusy && !waitingForCable && now-lastStatusAt>=12000 &&
        now-lastStatusAt<interval-12000) {
      // Space supplemental reads from routine polls and each other. A
      // known open session gets a final opportunity before control expires.
      // Only an actual connector report can renew either deadline.
      const row=station.last
      const age=Math.max(now-row.at,station.now()-row.timestamp)
      const early=age>=70000 && age<90000 && row.timestamp!==recheckedAt
      const final=age>=95000 && age<120000 && row.timestamp!==finalCheckAt &&
        station.transaction && active && state.on===true
      if ((early || final) && (extraAt===undefined || now-extraAt>=12000)) {
        // An unmatched pause needs independent supporting zeros. Never
        // treat an unidentified transaction as a routine active session.
        const paused=state.sessionMismatch && status==='SuspendedEVSE' &&
          (state.displayStopped || station.needsPauseRefresh?.())
        const routine=row.timestamped && !row.disputed && row.at<lastStatusAt &&
          !disputed && !recovering && !state.pending && !state.uncertain && !state.sessionMismatch &&
          (station.transaction ? active && state.on===true :
            (status==='Preparing' || status==='Finishing') && state.on===false)
        if (paused || routine) {
          extraAt=now
          if (final) {
            finalCheckAt=row.timestamp
            log?.debug?.('Requesting late session status before connector expiry.','check-late-session')
          } else recheckedAt=row.timestamp
          if (paused) {
            awaitingPause=row.timestamp
            notice('requested')
          }
          trigger('StatusNotification',!!paused)
          return
        }
      }
    }
    if (stopped) return
    if (recovering && (!probes || retry)) {
      if (!probes) recoveryAt=now
      probes++
      once=true
      return trigger('MeterValues')
    }
    // One non-blocking sample request while waiting for the car. A reply
    // without a verified transaction cannot supply outlet watts.
    const waitingSample=monitoring && status==='Preparing' && now-bootAt>=15000 &&
      state.canStart && station.nativePlug && !station.renewal && !waitingForCable &&
      !meterBusy && !reading && !station.transportUncertain && !station.meterReference
    if (!once && !station.transaction && !station.needsRecovery &&
        (waitingSample || (binding.allowWaitingStart && status==='SuspendedEVSE') ||
          (station.nativePlug && ['Finishing','SuspendedEVSE','SuspendedEV'].includes(status)))) {
      once=true
      return trigger('MeterValues')
    }
    // Keep the firmware's critical, single-key mode read independent. If
    // a station refuses the group we show Unknown until the next boot.
    // On a returning socket the first connector request has priority.
    if (!initial && !meterBusy && binding.readOfflineSettings && !queried && now-bootAt>=4000 && !waitingForCable) {
      queried=true
      reading={id:identifier('settings'),at:now}
      send([2,reading.id,'GetConfiguration',{key:offlineKeys}])
    }
  }
  return {boot,tick,receive,get reconnect(){return reconnectState()},
    get allowUnconfirmedRead(){return checked()},
    get busy(){return !!reading},get settings(){return settings},
    get justPolled(){return station.clock()-lastStatusAt<1000},
    get lastStatusReplyAt(){return lastStatusReplyAt}}
}

// Keep a bounded, local description of the listener, including attempts too
// short for a socket poll. TCP and TLS events are anonymous and may come from
// other clients. This does not contribute to authentication or Home state.
const stages=new Set(['tcp','outside','capacity','tls','tlsFailed','http',
  'upgrade','denied','conflict','invalidUpgrade','accepted','recognized',
  'boot','status','siteStatus','meter','heartbeat','authorize','start','stop',
  'otherCall','readAccepted','readRejected','readUnsupported','settingsReply',
  'authAccepted','authDenied','authAfterStop','endRemote','endPowerLoss','endReboot',
  'endOther','endUnspecified','callError','malformed','timeout','closed'])
const maxEvents=32

// Only local categories enter the short decision history. In particular
// never persist a frame, reply text, tag, transaction number or meter value.
// Keep this independent of the traffic ring so routine samples cannot evict
// the reason for a declined Start. Neither ring confers control.
const maxDecisions=8
const accessReasons={
  'unidentified':'The charger has not identified itself',
  'unidentified-retry':'This Start was first seen before identification',
  'invalid':'The request failed validation',
  'duplicate':'The same request was already declined or is no longer valid',
  'expired-grant':'The earlier approval no longer applies',
  'denied':'The same Start was previously declined',
  'transport':'The connection is uncertain',
  'warning':'The connector reported a warning',
  'late':'The request failed the late Start checks',
  'busy':'A recovery request is in progress',
  'command':'The Home request is no longer valid',
  'permission':'No matching access permission',
  'fault':'The charger is unavailable',
  'existing':'A session is already open',
  'saved':'A saved session still needs confirmation',
  'unknown':'No fresh connector status or qualifying authorization',
  'hold':'Previous session evidence is unresolved',
  'meter':'The meter still references an unconfirmed session',
  'mode':'The charger mode is under review',
  'refresh':'The connector needs a newer status report',
  'connector':'The connector is not ready for a new session',
  'past-command':'The request matches an earlier Home command',
  'after-stop':'No qualifying new connection or authorization after Stop',
  'blocked':'An earlier request is unresolved',
  'conflict':'The request conflicts with a pending command',
  'insertion':'The request could not be linked to a new cable connection',
  'stale':'The Start timestamp is outside the permitted window',
  'storage':'The session could not be saved',
  'changed':'Permission changed or expired while saving the session',
  'expired':'The queued request expired',
  'idle':'The charger returned to idle while the request waited',
  'cancelled':'The queued request was cancelled',
  'queue-full':'The verification queue is full',
  'oversize':'The request is too large to queue',
  'queue-busy':'Another operation prevents verification',
  'queue-status':'The connector state prevents verification',
  'queue-mode':'Charger mode verification cannot accept this request'
}
const meterReasons={
  mode:'The station or mode is ineligible for meter recovery',
  busy:'Another operation or session transition is pending',
  invalid:'The report is not a complete periodic sample',
  ended:'The reference belongs to an ended session',
  denied:'The reference matches a declined Start',
  stale:'The sample is outside the recovery window',
  conflict:'The sample conflicts with previous evidence',
  status:'The connector evidence does not confirm a session',
  history:'Session history does not confirm the reference',
  storage:'The saved session could not be verified or updated'
}
function decisionText(action,reason) {
  const reasons=action==='MeterValues'?meterReasons:
    action==='Authorize' || action==='StartTransaction'?accessReasons:null
  if (reasons && typeof reason==='string' && Object.hasOwn(reasons,reason)) return reasons[reason]
}
function cleanHistory(input) {
  const now=Date.now()
  if (!Number.isSafeInteger(input?.since) || input.since<=0 || input.since>now ||
      !Array.isArray(input.events) || !input.counts || typeof input.counts!=='object') return
  const counts={}
  for (const name of stages) {
    const n=input.counts[name]
    if (Number.isSafeInteger(n) && n>0) counts[name]=n
  }
  const events=[]
  for (const item of input.events.slice(-maxEvents)) {
    if (!Number.isSafeInteger(item?.at) || item.at<input.since || item.at>now ||
        !stages.has(item.stage)) continue
    events.push({at:item.at,stage:item.stage})
  }
  const decisions=[]
  if (Array.isArray(input.decisions)) for (const item of input.decisions.slice(-maxDecisions)) {
    if (!Number.isSafeInteger(item?.at) || item.at<input.since || item.at>now ||
        !decisionText(item.action,item.reason)) continue
    decisions.push({at:item.at,action:item.action,reason:item.reason})
  }
  return {since:input.since,counts,events,...(decisions.length?{decisions}:{})}
}
function connectionHistory() {
  const since=Date.now(),counts={},events=[],decisions=[]
  // One entry per allowlisted action. A reconnect alone does not resolve
  // a refusal. Repeated retries should not displace the original cause.
  const previous=new Map()
  function add(stage) {
    if (!stages.has(stage)) return
    counts[stage]=Math.min(Number.MAX_SAFE_INTEGER,(counts[stage]||0)+1)
    if (events.length>=maxEvents) events.shift()
    events.push({at:Date.now(),stage})
  }
  function socket() {
    function decision(action,reason) {
      const text=decisionText(action,reason)
      if (!text) {
        if (reason===undefined || reason==='confirmed') previous.delete(action)
        return
      }
      if (previous.get(action)===reason) return
      previous.set(action,reason)
      if (decisions.length>=maxDecisions) decisions.shift()
      decisions.push({at:Date.now(),action,reason})
      return text
    }
    // Only local read IDs are used to classify their responses. They never
    // appear in a snapshot or a log and expire with this socket.
    const reads=new Map()
    function request([,id,action]) {
      if (!['TriggerMessage','ExtendedTriggerMessage','GetConfiguration'].includes(action)) return
      if (reads.size>=16) reads.delete(reads.keys().next().value)
      reads.set(id,action)
    }
    function incoming(frame) {
      if (!Array.isArray(frame)) return add('malformed')
      const [type,id,action,payload]=frame
      if (type===2) {
        switch(action) {
          case 'BootNotification':return add('boot')
          case 'StatusNotification':return add(payload?.connectorId===1?'status':
            payload?.connectorId===0?'siteStatus':'otherCall')
          case 'MeterValues':return add('meter')
          case 'Heartbeat':return add('heartbeat')
          case 'Authorize':return add('authorize')
          case 'StartTransaction':return add('start')
          case 'StopTransaction':return add('stop')
          default:return add('otherCall')
        }
      }
      if (type!==3 && type!==4) return add('malformed')
      const operation=reads.get(id)
      reads.delete(id)
      if (type===4) return add('callError')
      if (!operation) return
      if (operation==='GetConfiguration') return add('settingsReply')
      switch(action?.status) {
        case 'Accepted':return add('readAccepted')
        case 'Rejected':return add('readRejected')
        case 'NotImplemented':return add('readUnsupported')
        default:return add('malformed')
      }
    }
    // A Stop message can be stale or unmatched. Only record its reason
    // when a matching transaction actually closed. No peer text survives.
    function ended(reason) {
      switch (reason) {
        case 'Remote':return add('endRemote')
        case 'PowerLoss':return add('endPowerLoss')
        case 'Reboot':return add('endReboot')
        case 'EmergencyStop':case 'EVDisconnected':case 'HardReset':case 'Local':
        case 'Other':case 'SoftReset':case 'UnlockCommand':case 'DeAuthorized':
          return add('endOther')
        default:return add('endUnspecified')
      }
    }
    function authorization(status,afterStop) {
      if (status==='Accepted') {
        add('authAccepted')
        if (afterStop) add('authAfterStop')
      } else if (status==='Invalid') add('authDenied')
    }
    return {request,incoming,ended,authorization,decision}
  }
  return {add,socket,snapshot:()=>cleanHistory({since,counts,events,decisions})}
}
module.exports={offlineKeys,connectorAt,diagnostics,identification,connectionHistory,cleanHistory}
