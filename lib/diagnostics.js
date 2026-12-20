'use strict'
const {randomBytes}=require('node:crypto')

// Diagnostic values are descriptive only. In particular, offline authorization
// must never be inferred from online mode or used to authorize a request here.
const offlineKeys=Object.freeze(['LocalAuthorizeOffline','AllowOfflineTxForUnknownId',
  'AuthorizationCacheEnabled','LocalAuthListEnabled','LocalPreAuthorize'])
const identifier=prefix=>prefix+'-'+randomBytes(10).toString('hex')

// A reconnect can begin with transactions queued while the backend was
// down. Ask for identity before the first refusal, in case the peer drops
// the socket on a CALLERROR. Never queue or reissue those transactions.
function identification(send,log) {
  let pending,attempts=0,deadline=20,firstStart
  let rejections=0,connectorTraffic=false
  let authorizations=0,cached=0
  const observed=new Set()
  function finish(boot) {
    if (pending) log.debug?.('Identity probe '+attempts+' unanswered at '+(boot?'BootNotification':'disconnect')+'.')
    if (authorizations) {
      const calls=authorizations===1?'call':'calls'
      log.debug?.('Observed '+authorizations+' Authorize '+calls+' before identification. '+cached+' used cached call IDs.')
      authorizations=cached=0
    }
    pending=undefined
    firstStart=undefined
  }
  function expire() {
    if (pending) log.debug?.('Identity probe '+attempts+' expired without a reply.')
    pending=undefined
  }
  function request() {
    expire()
    pending=identifier('identify')
    attempts++
    send([2,pending,'TriggerMessage',{requestedMessage:'BootNotification'}])
    log.debug?.('Identity probe '+attempts+' sent for BootNotification.')
  }
  function observe(action,payload) {
    if (!observed.has(action)) {
      observed.add(action)
      log.warn(action+' before identification. Request declined.','early-'+action)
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
    // An Authorize burst can precede boot. Move the initial read ahead of
    // the first refusal, including for an empty native tag. Count calls
    // without retaining tags or IDs. These calls have no effect on the
    // deadline, connector evidence, retry count or station permissions.
    if (frame.length===4 && frame[0]===2 && frame[2]==='Authorize' &&
        typeof frame[1]==='string' && frame[1].length>0 && frame[1].length<=36 &&
        typeof frame[3]?.idTag==='string' && frame[3].idTag.length<=20) {
      if (!authorizations) log.warn('Authorize before identification. Request declined.','early-authorize')
      authorizations++
      if (duplicate) cached++
      if (!attempts) request()
    }
    if (frame[0]===2 && ['StartTransaction','StopTransaction','MeterValues'].includes(frame[2])) {
      deadline=Math.max(deadline,60)
      // Only the presence of a connector report matters for timing. Never
      // retain the sample or use its reference as proof of station identity.
      if (frame.length===4 && frame[2]==='MeterValues' && frame[3]?.connectorId===1 &&
          Array.isArray(frame[3].meterValue) && frame[3].meterValue.length) connectorTraffic=true
      observe(frame[2],frame[3])
      if (!attempts) request()
    }
    if (pending && frame[1]===pending && (frame[0]===3 || frame[0]===4)) {
      pending=undefined
      const prefix='Identity probe '+attempts
      const status=frame[0]===3 && frame.length===3 ? frame[2]?.status : undefined
      const error=frame[0]===4 && frame.length===5 ? frame[2] : undefined
      if (status==='Accepted') {
        // The last reply may leave only a few seconds before the normal
        // cutoff. Allow the actual notification to arrive, without sending
        // another request or moving the deadline on continued traffic.
        if (attempts===3) deadline=90
        log.debug?.(prefix+' accepted. Waiting for BootNotification.')
      } else if (status==='Rejected') {
        rejections++
        if (attempts===1) deadline=60
        log.debug?.(prefix+' rejected.')
      } else if (status==='NotImplemented' || error==='NotImplemented') log.debug?.(prefix+' not implemented.')
      else if (error==='NotSupported') log.debug?.(prefix+' not supported.')
      else log.debug?.(prefix+' protocol error.')
    }
  }
  function tick(seconds) {
    // A station can reject the initial trigger while its OCPP client starts,
    // even with no queued meter frames. Give that connection the same fixed
    // second window. No trigger result ever substitutes for a validated boot.
    if (seconds>=deadline) {
      expire()
      log.debug?.('Identification timed out without BootNotification.')
      return false
    }
    // A quiet wallbox can reject both early reads before any meter report.
    // Use the same last opportunity on this authenticated socket, never a
    // second attempt at any physical action. Do not trust a malformed meter.
    const lastChance=seconds===47 && attempts===2 && rejections===2 && (connectorTraffic || observed.size===0)
    if ((!attempts && seconds>=3) || (attempts===1 && seconds>=20) || lastChance) request()
    return true
  }
  return {receive,tick,finish}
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
  const notices=new Set()
  function notice(event){
    if(notices.has(event))return
    notices.add(event)
    log?.debug?.('Paused connector recheck '+event+'.')
  }
  function boot() {
    bootAt=lastStatusAt=station.clock()
    statusProbe=lastStatusReplyAt=awaitingPause=finalCheckAt=extraAt=checkedCommand=undefined
    reading=recoveryAt=followUpAt=candidateId=candidateFloor=recheckedAt=undefined
    settings=parseSettings()
    queried=once=waiting=ambiguous=mismatchChecked=false
    probes=0
  }
  function receive(frame) {
    if (!station.verified) return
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
  function trigger(message,extra=false) {
    const id=identifier(message==='MeterValues'?'meter':'refresh')
    if(message==='StatusNotification') statusProbe={id,at:station.clock(),extra}
    send([2,id,'TriggerMessage',{requestedMessage:message,connectorId:1}])
    return id
  }
  function tick({busy=false,stopped=false,waitingForCable=false,meterBusy=false}) {
    if (!station.verified || bootAt===undefined) return
    const now=station.clock()
    if (reading && now-reading.at>=12000) reading=undefined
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
    const retry=recovering && probes>0 && probes<3 && now-recoveryAt>=(probes===1?4000:10000)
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
    const refresh=interrupted || checkMismatch || (waitingForCable && !waiting) || (disputed && !ambiguous) || followUp || retry
    waiting=waitingForCable
    ambiguous=disputed
    const interval=binding.readOfflineSettings && status==='Available'?10000:55000
    if (stopped || refresh || now-lastStatusAt>=interval ||
        (!station.last && lastStatusAt===bootAt && now-bootAt>=5000)) {
      lastStatusAt=now
      trigger('StatusNotification')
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
    if (!once && !station.transaction && !station.needsRecovery &&
        ((binding.allowWaitingStart && status==='SuspendedEVSE') ||
          (station.nativePlug && ['Finishing','SuspendedEVSE','SuspendedEV'].includes(status)))) {
      once=true
      return trigger('MeterValues')
    }
    // Keep the firmware's critical, single-key mode read independent. If
    // a station refuses the group we show Unknown until the next boot.
    if (!meterBusy && binding.readOfflineSettings && !queried && now-bootAt>=4000 && !waitingForCable) {
      queried=true
      reading={id:identifier('settings'),at:now}
      send([2,reading.id,'GetConfiguration',{key:offlineKeys}])
    }
  }
  return {boot,tick,receive,get busy(){return !!reading},get settings(){return settings},
    get justPolled(){return station.clock()-lastStatusAt<1000},
    get lastStatusReplyAt(){return lastStatusReplyAt}}
}
module.exports={offlineKeys,connectorAt,diagnostics,identification}
