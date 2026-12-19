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
  let pending,attempts=0,replay=false,firstStart
  const observed=new Set()
  function finish(boot) {
    if (pending) log.info?.('Identity probe '+attempts+' unanswered at '+(boot?'BootNotification':'disconnect')+'.')
    pending=undefined
    firstStart=undefined
  }
  function expire() {
    if (pending) log.info?.('Identity probe '+attempts+' expired without a reply.')
    pending=undefined
  }
  function request() {
    expire()
    pending=identifier('identify')
    attempts++
    send([2,pending,'TriggerMessage',{requestedMessage:'BootNotification'}])
    log.info?.('Identity probe '+attempts+' sent for BootNotification.')
  }
  function observe(action,payload) {
    if (!observed.has(action)) {
      observed.add(action)
      log.warn(action+' before identification. Request declined.')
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
      log.info?.('StartTransaction before identification. '+result+' the first on this connection.')
    }
  }
  function receive(frame) {
    if (!Array.isArray(frame)) return
    if (frame[0]===2 && ['StartTransaction','StopTransaction','MeterValues'].includes(frame[2])) {
      replay=true
      observe(frame[2],frame[3])
      if (!attempts) request()
    }
    if (pending && frame[1]===pending && (frame[0]===3 || frame[0]===4)) {
      pending=undefined
      const prefix='Identity probe '+attempts
      const status=frame[0]===3 && frame.length===3 ? frame[2]?.status : undefined
      const error=frame[0]===4 && frame.length===5 ? frame[2] : undefined
      if (status==='Accepted') log.info?.(prefix+' accepted. Waiting for BootNotification.')
      else if (status==='Rejected') log.warn(prefix+' rejected.')
      else if (status==='NotImplemented' || error==='NotImplemented') log.warn(prefix+' not implemented.')
      else if (error==='NotSupported') log.warn(prefix+' not supported.')
      else log.warn(prefix+' protocol error.')
    }
  }
  function tick(seconds) {
    // Only queued traffic gets a second, bounded window. A reply to the
    // trigger is never evidence of identity. Require the real notification.
    if (seconds>=(replay?60:20)) {
      expire()
      log.info?.('Identification timed out without BootNotification.')
      return false
    }
    if ((!attempts && seconds>=3) || (replay && attempts===1 && seconds>=20)) request()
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

function diagnostics(binding,station,send) {
  let bootAt,lastStatusAt,reading,settings=parseSettings(),queried
  let recoveryAt,probes,once,waiting,ambiguous,followUpAt,candidateId,candidateFloor
  function boot() {
    bootAt=lastStatusAt=station.clock()
    reading=recoveryAt=followUpAt=candidateId=candidateFloor=undefined
    settings=parseSettings()
    queried=once=waiting=ambiguous=false
    probes=0
  }
  function receive(frame) {
    if (!station.verified || !reading || frame[1]!==reading.id || ![3,4].includes(frame[0])) return
    if (frame[0]===3 && station.clock()-reading.at<12000) settings=parseSettings(frame[2])
    reading=undefined
  }
  function trigger(message) {
    const id=identifier(message==='MeterValues'?'meter':'refresh')
    send([2,id,'TriggerMessage',{requestedMessage:message,connectorId:1}])
    return id
  }
  function tick({busy=false,stopped=false,waitingForCable=false,meterBusy=false}) {
    if (!station.verified || bootAt===undefined) return
    const now=station.clock()
    if (reading && now-reading.at>=12000) reading=undefined
    if (busy || (station.pending && !stopped)) return
    const status=station.read().status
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
    const refresh=(waitingForCable && !waiting) || (disputed && !ambiguous) || followUp || retry
    waiting=waitingForCable
    ambiguous=disputed
    const interval=binding.readOfflineSettings && status==='Available'?10000:55000
    if (stopped || refresh || now-lastStatusAt>=interval ||
        (!station.last && lastStatusAt===bootAt && now-bootAt>=5000)) {
      lastStatusAt=now
      trigger('StatusNotification')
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
  return {boot,tick,receive,get busy(){return !!reading},get settings(){return settings}}
}
module.exports={offlineKeys,connectorAt,diagnostics,identification}
