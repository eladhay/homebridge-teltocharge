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

function diagnostics(binding,station,send,log,{interruptedFragments=false,silentReturn=false,recoveredSession,trace}={}) {
  let bootAt,lastStatusAt,recheckedAt,reading,settings=parseSettings(),queried
  let recoveryAt,probes,once,waiting,ambiguous,followUpAt,candidateId,candidateFloor,mismatchChecked
  let statusProbe,lastStatusReplyAt,awaitingPause,finalCheckAt,extraAt,checkedCommand,deferred
  const regularMs=55000,spacing=12000
  const spaced=now=>now-lastStatusAt>=spacing && now-lastStatusAt<regularMs-spacing &&
    (extraAt===undefined || now-extraAt>=spacing)
  // On resumption wait for the first usable connector report. An Accepted
  // trigger, an empty reply or a station-level report supplies no evidence.
  let initial,probe,preferredScope,clockRequested,allowExtended
  // A trigger acknowledgement is independent of any sample that follows it.
  // Compare only the reference of the first new connector report in this
  // short window. Only Station can validate the measurements and reconcile.
  let meterCheck,reconnect,returnIssue,drainAt
  // OCPP 1.6 §4.6 permits skipping a heartbeat after any recent reply.
  // The bridge advertises 60 seconds. Leave room for a clock exchange
  // after three refusals. Never renew a connector or infer a transaction.
  const QUIET=90000
  function reconnectState() {
    if (!reconnect || !station.verified || station.last || !station.resumed) return
    return {status:'rejected',...(reconnect.meter?{meter:'rejected'}:{}),
      phase:reconnect.requested===undefined && !reconnect.extra?'quiet':'checking',heartbeat:reconnect.heartbeat}
  }
  function checked() {
    return !!(reconnect && reconnect.requested!==undefined && station.verified &&
      !station.last && station.resumed && station.clock()-Math.max(reconnect.requested,reconnect.at+QUIET)>=12000)
  }
  // A heartbeat can schedule a read but cannot stand in for data.
  const afterSilence=silentReturn && !interruptedFragments
  // Periodic data can cross the heartbeat. Only preserve the opportunity
  // to ask for status when Station accepted this point for the same
  // returning session. Neither the reading nor a trigger reply grants Stop.
  function currentPoint(now) {
    const point=station.stream,proof=station.meterProof
    if (!point || !proof || proof.owner!==returnIssue || proof.reordered ||
        point.ref!==returnIssue.id || point.t!==proof.timestamp || point.delayed ||
        point.epoch!==station.grantEpoch || point.t<station.priorSampleAt) return false
    const wall=station.now()
    return now>=point.at && now-point.at<10000 && wall>=point.wall && wall-point.t<10000
  }
  function earlierStatus(now) {
    const age=now-reconnect.heartbeatAt
    return returnIssue && age>=3000 && age<15000 && (reconnect.meter || (afterSilence && reconnect.unanswered)) &&
      station.resumed && station.needsRecovery && station.issued===returnIssue &&
      !returnIssue.inferred && !returnIssue.unsupportedStop && returnIssue.verifyAfter===undefined &&
      (!station.meterReference || currentPoint(now)) &&
      !station.justStopped && station.streamEligible() && station.referenceStored()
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
    if (elapsed<0 || elapsed>=12000) {
      if ((frame[0]===3 || frame[0]===4) && frame[1]===id) meterCheck.late=true
      return
    }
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
    returnIssue=(interruptedFragments || afterSilence) && bootAt===undefined && station.resumed &&
      binding.chargerProfile===undefined && binding.nativeNoAuth===true && binding.allowDefaultId===true &&
      station.issued?.receipt ? station.issued : undefined
    drainAt=deferred=undefined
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
    if (returnIssue && frame[0]===2 && frame[2]!=='Heartbeat') {
      const matching=frame[2]==='MeterValues' && !duplicate && reply?.[0]===3 && reply[1]===frame[1] &&
        (reconnect?.meter || meterCheck?.result==='rejected') &&
        station.streamDecision==='waiting' && currentPoint(station.clock())
      if (!matching) returnIssue=undefined
    }
    observeStatus(frame,reply,duplicate)
    observeMeter(frame,reply,duplicate)
    // A late result is never a fresh refusal or a grant. Withdraw the
    // extra opportunity if the supposedly unanswered request did return.
    if (reconnect?.unanswered && (frame[0]===3 || frame[0]===4) && frame[1]===reconnect.unanswered)
      reconnect.unanswered=undefined
    if (reconnect) {
      if (station.last || !station.resumed) reconnect=undefined
      else if (!duplicate && frame[0]===2 && frame[2]==='Heartbeat' &&
          reply?.[0]===3 && reply[1]===frame[1] && reconnect.requested===undefined) {
        reconnect.heartbeat=true
        // Capture a beat near the end of an outstanding meter read. The
        // read must have expired with neither an answer nor a report by
        // the time it can qualify. A late acceptance cancels the hint.
        const silent=afterSilence && meterCheck && !meterCheck.result && !meterCheck.report &&
          station.clock()-meterCheck.at>=9000
        if (returnIssue && frame.length===4 && frame[3] && !Array.isArray(frame[3]) &&
            typeof frame[3]==='object' && Object.keys(frame[3]).length===0) {
          if (reconnect.meter || meterCheck?.result==='rejected' || reconnect.unanswered)
            reconnect.heartbeatAt??=station.clock()
          else if (silent) meterCheck.beat??=station.clock()
        }
      }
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
  function tick({busy=false,stopped=false,waitingForCable=false,meterBusy=false,monitoring=false,pendingPong=false,draining=false}) {
    if (!station.verified || bootAt===undefined) return
    const now=station.clock()
    if (meterCheck && now-meterCheck.at>=12000) {
      if (reconnect && meterCheck.result==='rejected') reconnect.meter=true
      if (!meterCheck.result && !meterCheck.report && !meterCheck.late) {
        trace?.('returnMeterTimeout')
        if (reconnect && afterSilence && returnIssue) {
          reconnect.unanswered=meterCheck.id
          reconnect.heartbeatAt??=meterCheck.beat
        }
      }
      log?.warn?.('Reconnect meter request — '+(meterCheck.result||'no reply')+
        ', '+(meterCheck.report||'no connector report')+'.','startup-meter')
      meterCheck=undefined
    }
    if (reading && now-reading.at>=12000) reading=undefined
    if (station.last || stopped || station.pending || waitingForCable || !station.resumed)
      reconnect=undefined
    // A pong can cover the entire last slot between ordinary polls. Carry
    // that one unused read for at most one cycle on this socket. Never carry
    // the connector's freshness or a command across the deadline.
    const row=station.last
    if (deferred && (row?.timestamp!==deferred.timestamp || row.status!==deferred.status ||
        station.transaction!==deferred.tx || station.grantEpoch!==deferred.epoch ||
        now<deferred.at || now-deferred.at>=regularMs || stopped || waitingForCable ||
        !recoveredSession?.())) deferred=undefined
    if (pendingPong && !deferred && !busy && !reading && !meterBusy && !stopped && !waitingForCable &&
        row?.timestamped && row.at<lastStatusAt && row.timestamp!==finalCheckAt && spaced(now) &&
        recoveredSession?.()) {
      const age=Math.max(now-row.at,station.now()-row.timestamp)
      if (age>=95000 && age<120000 && station.streamEligible(false,true))
        deferred={at:now,timestamp:row.timestamp,status:row.status,tx:station.transaction,epoch:station.grantEpoch}
    }
    if (busy || station.transportUncertain || (station.pending && !stopped)) return
    // Keep background polls due while the transport probe is unanswered.
    // The initial connector sequence protects the mode retry window below.
    // Cable and Stop confirmation also have independent deadlines.
    if (pendingPong && station.issued?.receipt && (!initial || station.last) &&
        !stopped && !waitingForCable) return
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
    // Hold only supplemental reads while waiting for the transport. Space
    // each pair from the actual preceding meter request so a delayed one
    // cannot run straight into the next. Evidence keeps its own deadlines.
    const retryAt=recoveryAt+(probes===1?4000:5000)
    const retry=!pendingPong && recovering && probes>0 && probes<3 && now>=retryAt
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
      // Keep the initial connector fallback on its own schedule. Deferring
      // it behind a pong can put an offline-settings query in front of a
      // time-sensitive mode retry. Full suspension still blocks both.
      const next=now-lastStatusAt>=12000 && probeDue(now)
      if (next==='quiet') return
      if (next==='meter') {
        const id=trigger('MeterValues')
        meterCheck={id,at:now,reference:station.issued.id}
        trace?.('returnMeterSent')
        return id
      }
      if (next) {
        lastStatusAt=now
        trigger('StatusNotification',false,next)
        return
      }
    }
    // Give an unfinished message or a delayed pong up to two ticks to
    // settle. Do not starve regular polls or delay time-sensitive checks.
    if (draining) drainAt??=now
    else drainAt=undefined
    if (draining && now-drainAt<2000 && !initial && !refresh && !stopped && !recovering) return
    if (refresh) reconnect=undefined
    if (reconnect && !checked()) {
      if (reconnect.requested===undefined && !meterBusy && !reading &&
          !station.stationFault && !station.transportUncertain && !station.transaction) {
        const remaining=reconnect.at+QUIET-now
        // Keep the ordinary read even if a faster one was acknowledged.
        // Only a real connector report or other reconciliation can cancel it.
        const early=remaining>=15000 && !reconnect.extra &&
          !draining && !pendingPong && earlierStatus(now)
        if (remaining<=0 || early) {
          if (early) reconnect.extra=true
          else reconnect.requested=now
          lastStatusAt=now
          trigger('StatusNotification')
          trace?.(early?'returnStatusEarly':'returnStatusDue')
        }
      }
      return
    }
    // Granting Home access requires an Available report within 15 s.
    // Keep that window open for a responsive station during inspection.
    // An acknowledgement alone must not sustain the shorter interval.
    const inspecting=binding.chargerProfile==='ocpp16j' && !binding.manual &&
      station.last?.at>=lastStatusAt && !station.last.disputed
    const interval=(binding.readOfflineSettings || inspecting) && status==='Available'?10000:regularMs
    // Resume normal spacing immediately on a real report.
    const regularAt=reconnect?.requested===undefined?lastStatusAt:Math.max(lastStatusAt,reconnect.at+QUIET)
    if (stopped || refresh || now-regularAt>=interval ||
        (!station.last && lastStatusAt===bootAt && now-bootAt>=5000)) {
      lastStatusAt=now
      trigger('StatusNotification')
      // A paired meter request goes on the next tick, never alongside
      // the status trigger. The actual report remains independent.
      return
    } else if (row && interval===regularMs && !pendingPong && !station.transportUncertain &&
        !reading && !meterBusy && !waitingForCable && spaced(now)) {
      // Space supplemental reads from routine polls and each other. A
      // known open session gets a final opportunity before control expires.
      // Only an actual connector report can renew either deadline.
      const age=Math.max(now-row.at,station.now()-row.timestamp)
      const early=age>=70000 && age<90000 && row.timestamp!==recheckedAt
      const final=age>=95000 && age<120000 && row.timestamp!==finalCheckAt &&
        station.transaction && active && state.on===true
      if (deferred && age>=120000 && !draining) {
        const missedAt=deferred.at
        deferred=undefined
        if (status==='Unknown' && !state.meterBacked && !state.pending && !state.uncertain &&
            !disputed && station.streamEligible() && station.referenceStored()) {
          // Reading the journal can consume the rest of the slot.
          const dispatchAt=station.clock()
          if (dispatchAt<now || dispatchAt-missedAt>=regularMs || !spaced(dispatchAt)) return
          finalCheckAt=row.timestamp
          extraAt=dispatchAt
          trigger('StatusNotification')
          trace?.('deferredStatus')
          return
        }
      }
      if (early || final) {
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
            deferred=undefined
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
      recoveryAt=now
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
    get initialRetryDue(){return !!(initial && probe && !station.last && station.clock()-lastStatusAt>=12000)},
    get allowUnconfirmedRead(){return checked()},
    get busy(){return !!reading},get settings(){return settings},
    get justPolled(){return station.clock()-lastStatusAt<1000},
    get lastStatusReplyAt(){return lastStatusReplyAt}}
}

// The bundled ws receiver uses one error code for three framing failures.
// Compare only its known messages. A wording change falls back to the old
// generic label. No receiver text or numeric opcode enters history or logs.
const opcodeDetails=new Map()
const frameStages=new Map()
for (const [detail,stage,opcodes] of [
  ['unexpected continuation','frameContinuation',[0]],
  ['interrupted fragments','frameSequence',[1,2]],
  ['reserved opcode','frameReserved',[3,4,5,6,7,11,12,13,14,15]],
  ['frame type','frameOther',[]]
]) {
  frameStages.set(detail,stage)
  for (const code of opcodes) opcodeDetails.set('Invalid WebSocket frame: invalid opcode '+code,detail)
}

// Keep a bounded, local description of the listener, including attempts too
// short for a socket poll. TCP and TLS events are anonymous and may come from
// other clients. This does not contribute to authentication or Home state.
const stages=new Set([...frameStages.values(),'tcp','outside','capacity','tls','tlsFailed','http',
  'upgrade','denied','conflict','invalidUpgrade','accepted','recognized',
  'boot','status','siteStatus','meter','heartbeat','authorize','start','stop',
  'otherCall','readAccepted','readRejected','readUnsupported','settingsReply',
  'authAccepted','authDenied','authAfterStop','endRemote','endPowerLoss','endReboot',
  'endOther','endUnspecified','callError','malformed','timeout','replaced','closed',
  'returnMeterSent','returnMeterTimeout','returnStatusEarly','returnStatusDue','deferredStatus','queuedMeter','keptCurrentMeter',
  'pongDelayed','pongRecovered','quietWait','quietReturn','timeoutTraffic','timeoutQuiet','timeoutTimerLag','timeoutLatePong'])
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
    function request([,id,action],at) {
      if (!['TriggerMessage','ExtendedTriggerMessage','GetConfiguration'].includes(action)) return
      if (reads.size>=16) reads.delete(reads.keys().next().value)
      reads.set(id,{action,at})
    }
    // Check immediately before incoming() consumes the ID. A correlated
    // reply is evidence of round-trip traffic only. A read can be rejected
    // and still show that the peer is responding on this connection.
    function readReply(frame,now) {
      if (!Array.isArray(frame) || frame.length!==3 || frame[0]!==3) return false
      const [,id,body]=frame
      const read=reads.get(id)
      if (!Number.isFinite(read?.at) || !Number.isFinite(now) || now<read.at || now-read.at>=12000 ||
          typeof id!=='string' || !id.length || id.length>36 ||
          !body || typeof body!=='object' || Array.isArray(body)) return false
      if (read.action!=='GetConfiguration')
        return Object.keys(body).length===1 && ['Accepted','Rejected','NotImplemented'].includes(body.status)
      const {configurationKey:rows=[],unknownKey:unknown=[]}=body
      const key=value=>typeof value==='string' && value.length>0 && value.length<=50
      return Object.keys(body).every(field=>field==='configurationKey' || field==='unknownKey') &&
        Array.isArray(rows) && Array.isArray(unknown) && rows.length+unknown.length>0 &&
        unknown.every(key) && rows.every(row=>key(row?.key) && typeof row.readonly==='boolean' &&
          Object.keys(row).every(field=>field==='key' || field==='readonly' || field==='value') &&
          (row.value===undefined || (typeof row.value==='string' && row.value.length<=500)))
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
      const operation=reads.get(id)?.action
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
    return {request,readReply,incoming,ended,authorization,decision}
  }
  // Count once as the active socket goes down, independently of throttled warnings.
  function receiver(detail) { add(frameStages.get(detail)) }
  return {add,socket,receiver,snapshot:()=>cleanHistory({since,counts,events,decisions})}
}
// Only fixed categories from the bundled ws receiver. Error messages and
// unrecognized codes can include peer data and must stay out of the log.
function socketDetail(error) {
  switch (error?.code) {
    case 'WS_ERR_UNEXPECTED_RSV_1':case 'WS_ERR_UNEXPECTED_RSV_2_3':return 'reserved bits'
    case 'WS_ERR_INVALID_OPCODE':return opcodeDetails.get(error.message)||'frame type'
    case 'WS_ERR_EXPECTED_FIN':case 'WS_ERR_INVALID_CONTROL_PAYLOAD_LENGTH':return 'control frame'
    case 'WS_ERR_EXPECTED_MASK':case 'WS_ERR_UNEXPECTED_MASK':return 'frame masking'
    case 'WS_ERR_UNSUPPORTED_DATA_PAYLOAD_LENGTH':case 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH':return 'payload length'
    case 'WS_ERR_TOO_MANY_BUFFERED_PARTS':return 'buffer limit'
    case 'WS_ERR_INVALID_CLOSE_CODE':return 'close code'
    case 'WS_ERR_INVALID_UTF8':return 'text encoding'
    default:return ''
  }
}
module.exports={offlineKeys,connectorAt,diagnostics,identification,connectionHistory,cleanHistory,socketDetail}
