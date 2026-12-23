'use strict'
const {randomBytes}=require('node:crypto')
const {connectorAt}=require('./diagnostics')
const {timestamp,periodicSample}=require('./measurements')
const KEY='PlugAndChargeNoAuth'
const TIMEOUT=12000
const MODE_AGE=30000
const modes=['0','1','2']
const transitions=new Set(['01','10','12','21'])
const validChange=(from,to)=>modes.includes(from) && modes.includes(to) && transitions.has(from+to)
const interrupts=new Set(['Available','Faulted','Reserved','Unavailable','Finishing'])

// A configuration read is evidence for one verified boot only. A readback
// after RebootRequired can reflect a stored value that is not running yet.
function nativeMode(binding,station,send,log,dispatch=(frame,at)=>station.receive(frame,at),declined) {
  const enabled=binding.manual===true && binding.nativeNoAuth===true
  const inspect=binding.readNativeMode===true
  const deferred=new Map(),denied=new Set()
  let firstReturn,retry,restored
  let request,started,checkedAt,failedAt,guard,writeResult,eligible,initialLookup,writeAttempted=false
  let state='off',value=null,readOnly=null,idleRetryAt=0
  station.defaultIdCurrent=()=>enabled && binding.allowDefaultId===true && !guard &&
    !station.transportUncertain && state==='verified' && value==='2' && station.clock()>=checkedAt && station.clock()-checkedAt<MODE_AGE

  function snapshot() {
    return {state,value,readOnly,verified:state==='verified',writeAttempted,
      rebootRequired:state==='rebootRequired' || (state==='checking' && !!guard) ||
        (state==='verifying' && writeResult==='RebootRequired')}
  }
  function report(next,item) {
    state=next
    value=item?.value??null
    readOnly=item?.readonly??null
    const verified=next==='verified'
    station.nativeReadFailed=next==='failed' && !guard
    station.changingMode=next!=='off' && !verified && (enabled || !!guard)
    station.plugAndCharge=enabled && verified &&
      (value==='1' || (value==='2' && binding.allowDefaultId===true))
    station.publish?.()
    binding.reportNativeMode?.(snapshot())
  }

  // Host bindings persist a pending change *before* transmission, including
  // its one-use token. A crash between send and readback remains blocked.
  // Pure in-memory protocol fixtures can omit both persistence hooks.
  function loadGuard() {
    if (!binding.readNativeGuard && !binding.writeNativeGuard) return guard??null
    if (typeof binding.writeNativeGuard!=='function') throw Error('Missing private guard')
    const saved=binding.readNativeGuard()
    if (saved===null) return null
    if (!validChange(saved?.from,saved?.to) || typeof saved.token!=='string' ||
        !/^[a-f0-9]{32}$/.test(saved.token)) throw Error('Invalid private guard')
    return {from:saved.from,to:saved.to,token:saved.token}
  }
  function persist(next) {
    if (inspect && !binding.writeNativeGuard) throw Error('Missing private guard')
    if (binding.writeNativeGuard) {
      if (!next) {
        const pending=loadGuard()
        if (!pending || pending.token!==guard.token || pending.from!==guard.from || pending.to!==guard.to)
          throw Error('Pending change does not match')
      }
      if (binding.writeNativeGuard(next)===false) throw Error('Guard not saved')
      const saved=loadGuard()
      if (saved?.token!==next?.token || saved?.from!==next?.from || saved?.to!==next?.to)
        throw Error('Guard not confirmed')
    }
    guard=next
  }
  function reset() {
    request=writeResult=firstReturn=retry=undefined
    restored=false
    idleRetryAt=0
    deferred.clear()
    denied.clear()
    eligible=initialLookup=writeAttempted=false
    report('off')
  }
  function boot() {
    if (!enabled && !inspect) return
    reset()
    if (!station.verified) return
    try { guard=loadGuard() }
    catch { return failGuard() }
    if (enabled && binding.allowDefaultId===true && binding.chargerProfile===undefined &&
        station.resumed && !guard && station.issued?.receipt) {
      firstReturn={issued:station.issued,send:station.send,home:station.homeEpoch}
    }
    started=station.clock()
    report('checking')
  }
  function call(action,payload,idle=false,again) {
    const id='cfg-'+randomBytes(10).toString('hex')
    request={id,action,at:station.clock(),idle,again,first:!deferred.size && firstReturn}
    firstReturn=retry=undefined
    send([2,id,action,payload])
  }
  const read=(idle=false,again)=>call('GetConfiguration',{key:[KEY]},idle,again)

  // Only a lost initial read on a recognized return can earn one more
  // lookup. Bind both the request and its reply to the original receipt.
  // Never adopt a guard, consume a permit or replay a deferred operation.
  function sameReturn(r) {
    const tx=station.transaction,issued=r.issued
    try {
      return station.verified && station.resumed && station.send===r.send && station.homeEpoch===r.home &&
        state==='failed' && !guard && !writeAttempted && !deferred.size && !station.stationFault &&
        !station.pending && !station.waitingRead && !station.interrupted && !station.blocked &&
        !station.hold && !station.late && !station.queuedEnd && !station.justStopped &&
        !station.recoveryFailed && !station.historyFailed && station.issued===issued &&
        issued.receipt && !issued.inferred && !issued.unsupportedStop && issued.verifyAfter===undefined &&
        (tx ? tx.recovered && !tx.inferred && tx.id===issued.id && tx.t===issued.t &&
          !station.last?.warning && station.read().canStop :
          station.needsRecovery && station.awaitingConnector && !station.last) &&
        !binding.hasNativeRequest?.() && !loadGuard() && station.bindingCurrent() &&
        station.enrolled() && station.referenceStored() && station.transportReady?.()
    } catch { return false }
  }
  function retryReturn() {
    const r=retry,age=station.clock()-r.at
    if (age<0 || age>=120000 || state!=='failed') {retry=undefined;return}
    if (age<TIMEOUT || request || station.readBusy || station.transportUncertain || !r.sample) return
    // Post-timeout traffic only schedules a read. It never verifies mode,
    // recovers a session, or extends the original response deadline.
    const fresh=()=>r.sample && station.clock()>=r.sample.at && station.clock()-r.sample.at<10000 &&
      station.now()>=r.sample.t && station.now()-r.sample.t<10000
    if (!fresh()) return
    if (!sameReturn(r) || !fresh() || station.clock()-r.at>=120000) {retry=undefined;return}
    // Keep 'failed' during this optional read. An independently confirmed
    // session remains stoppable and no new calls are queued for permission.
    read(false,r)
  }

  // Last in the listener's tick, after setup, recovery and meter work.
  // Leave the old proof usable only up to its original deadline. An arrival
  // after that point joins this read through defer() with its own deadline.
  function refreshIdle() {
    if (retry) return retryReturn()
    if (!enabled || !binding.allowDefaultId || guard || request || deferred.size ||
        state!=='verified' || value!=='2' || !station.nativePlug || station.transportUncertain ||
        station.clock()<idleRetryAt || station.clock()-checkedAt<MODE_AGE-TIMEOUT) return
    const current=station.read(),at=connectorAt(station)
    if (current.status!=='Available' || current.uncertain || current.pending || station.transaction ||
        station.issued || station.late || station.meterReference || station.recoveryFailed ||
        !station.last?.timestamped || at===null || station.now()<at || station.now()-at>15000 ||
        !station.bindingCurrent() || binding.hasNativeRequest?.()) return
    read(true)
  }

  // Hold only a few small calls on this connection. Passing them through
  // Station before verification would cache a refusal for a valid session.
  // A cable boundary or identical ID with different contents invalidates it.
  // A timeout or cancelled verifier read has a final reply on this socket.
  // A fresh CALL may ask again. Never process the same refused CALL twice.
  function deny(frame,reason) {
    const [,id,action]=frame
    if (!denied.has(id) && denied.size>=128) denied.delete(denied.values().next().value)
    denied.add(id)
    send([4,id,'SecurityError','',{}])
    if (action==='Authorize' || action==='StartTransaction') declined?.(action,reason)
  }
  // These messages can precede the first cable report. A refusal here does
  // not pass through Station, so record only the action class and outcome.
  function note(frame,result) {
    const kind=frame[2]==='Authorize'?'Authorize':'StartTransaction'
    log.debug?.('Card-free '+kind+' '+result+'.','card-free-'+kind+'-'+result)
  }
  // A previous declined sample may cease to block a new authorization.
  // Station checks again at dispatch. Never relax idle or write safeguards.
  const blocksAuthorization=()=>station.hasBlockingMeter?.() ?? !!station.meterReference

  // A healthy site report and a compatible rounded connector report both
  // leave the cable unknown. Preserve only the original Authorize until
  // its outstanding mode read completes, on its old deadline.
  function keepFirstAuthorization(frame) {
    const p=frame[3]
    const healthySite=p?.connectorId===0 && p.status==='Available' && p.errorCode==='NoError' &&
      (p.timestamp===undefined || timestamp(p.timestamp)<=station.now())
    if ((p?.connectorId!==1 && !healthySite) || !station.awaitingConnector || deferred.size!==1 ||
        !enabled || !binding.allowDefaultId || guard || state!=='checking' ||
        request?.action!=='GetConfiguration' || station.transportUncertain ||
        station.stationFault || station.hold || station.issued || station.transaction ||
        station.pending || blocksAuthorization() || !station.bindingCurrent() || !station.enrolled()) return false
    const [entry]=deferred.values()
    if (entry.frame[2]!=='Authorize' || entry.heldAt!==undefined ||
        entry.homeEpoch!==station.homeEpoch) return false
    entry.overlap=true
    return true
  }
  function flush(verified=false,reason='cancelled') {
    const calls=[...deferred.values()]
    deferred.clear()
    for(const entry of calls) {
      const {frame,at,heldAt}=entry
      if (entry.homeEpoch!==station.homeEpoch || !verified || !station.verified || station.transportUncertain ||
          (entry.overlap && (station.clock()<at || !station.defaultIdCurrent() ||
            !station.enrolled() || !station.bindingCurrent())) || station.clock()-at>=TIMEOUT) {
        const outcome=station.clock()-at>=TIMEOUT?'expired':reason
        note(frame,outcome)
        deny(frame,outcome==='connection uncertain'?'transport':outcome)
      } else if (heldAt!==undefined && (station.read().status==='Available' || station.needsStatusRefresh) &&
          !(frame[2]==='Authorize' && station.canAuthorizeIdle(frame[3].idTag,heldAt)))
        deferred.set(frame[1],entry)
      else {
        note(frame,'released')
        send(dispatch(frame,heldAt))
      }
    }
  }
  function defer(frame) {
    if (!station.verified || !Array.isArray(frame) || frame[0]!==2) return false
    const [,id,action,payload]=frame
    if (denied.has(id)) {
      deny(frame,'duplicate')
      return true
    }
    if (deferred.has(id)) {
      if (JSON.stringify(frame)!==JSON.stringify(deferred.get(id).frame))
        throw TypeError('Conflicting OCPP call')
      return true
    }
    // A retransmission of a boot that Station already answered does not
    // create a new opportunity to change a setting or confirm a reboot.
    if (action==='BootNotification' && station.replies?.has(id)) {
      send(station.receive(frame))
      return true
    }
    // Do not let a historical retry enter the mode queue or flush a fresh
    // Authorize. Station still validates call IDs and returns the old result.
    if (frame.length===4 && (action==='StartTransaction' || action==='StopTransaction') &&
        payload && typeof payload==='object' && station.declinedRetry?.(action,payload)) {
      send(dispatch(frame))
      return true
    }
    if (!['Authorize','StartTransaction'].includes(action) || typeof id!=='string' ||
        !id.length || id.length>36 || frame.length!==4 || !payload ||
        typeof payload!=='object' || Array.isArray(payload)) return false
    if (station.transportUncertain) return false
    const status=station.read().status
    const free=enabled && !guard && !station.pending && !station.transaction && !station.issued &&
      !station.late && !station.hold && !station.recoveryFailed
    const candidate=free && !station.meterReference
    const available=status==='Available' && candidate
    const expired=state==='verified' && station.clock()-checkedAt>=MODE_AGE
    const retryMode=state==='failed' && !writeAttempted && station.clock()-failedAt>=MODE_AGE
    const afterStop=candidate && binding.allowDefaultId && action==='Authorize' &&
      station.plugStoppedAt!==null && station.unpluggedAt===null && status==='Finishing'
    if (free && (expired || retryMode) && (available || afterStop || !interrupts.has(status)) &&
        (candidate || (binding.allowDefaultId && action==='Authorize' && !blocksAuthorization()))) {
      // A new unsolicited session needs a current station permission too.
      // No Start command is generated here, even when the value changed.
      report('checking')
    }
    // Whole-second Available and Preparing can be tied. Hold an incoming
    // request on either side of that first Preparing. Only this boot's
    // timestamped pair qualifies. heldInsertion still requires a later
    // Preparing and checks the original arrival time against this insertion.
    const tied=candidate && status==='Preparing' && station.needsStatusRefresh &&
      station.last.insertion && station.last.timestamp===station.last.insertion.after
    const hold=(available || tied) && (state==='checking' || station.nativePlug)
    if (!station.changingMode && !hold) return false
    const refusal=!enabled || (!hold && !['checking','writing','verifying'].includes(state))?'queue-mode':
      deferred.size>=8?'queue-full':Buffer.byteLength(JSON.stringify(frame))>2048?'oversize':
      station.waitingRead || (station.pending && station.changingMode)?'queue-busy':
      !hold && !afterStop && interrupts.has(status)?'queue-status':undefined
    if (refusal) {
      deny(frame,refusal)
      return true
    }
    const heldAt=hold?station.now():undefined
    // Default ID firmware can serialize Authorize ahead of all connector
    // reports. Answer only its authorization, never an early transaction.
    if (hold && action==='Authorize' && station.canAuthorizeIdle(payload.idTag,heldAt)) {
      send(dispatch(frame,heldAt))
      return true
    }
    note(frame,hold?'held for connector evidence':'held for mode verification')
    if (request) request.first=undefined
    deferred.set(id,{frame,at:station.clock(),heldAt,homeEpoch:station.homeEpoch,
      postStop:afterStop?station.plugStoppedAt:undefined,
      idleReport:hold?station.last:undefined})
    if (!request && state==='checking') read()
    return true
  }
  function failGuard() {
    log.warn('Plug and charge recovery could not be verified. Check the private recovery record.')
    guard=guard || true
    report('rebootRequired')
    flush()
  }
  function failed() {
    failedAt=station.clock()
    report(guard?'rebootRequired':'failed')
    flush()
  }
  function timedOut() {
    if (!request || station.clock()-request.at<TIMEOUT) return false
    const {idle,first}=request
    if (first && state==='checking' && !deferred.size && !writeAttempted && !guard)
      retry={...first,at:station.clock(),wall:station.now()}
    const write=request.action==='ChangeConfiguration'
    request=undefined
    // Losing an optional read does not cancel an existing session or
    // renew any evidence. A new insertion can still demand its own read.
    if (idle && state==='verified' && !deferred.size) {
      idleRetryAt=station.clock()+MODE_AGE
      log.debug?.('Idle card-free check timed out. Waiting for a fresh read.','idle-mode-timeout')
      return true
    }
    log.warn('Plug and charge request timed out. No write retry.',write?undefined:'mode-timeout')
    if (write) {
      report('verifying')
      flush()
      read()
    } else failed()
    return true
  }
  const idleForChange=current=>!current.uncertain && !current.pending && !station.transaction &&
    !station.needsRecovery && !station.issued && !station.hold && !station.recoveryFailed &&
    !station.meterReference && !station.waitingBlocked
  const modeCurrent=()=>station.clock()>=checkedAt && station.clock()-checkedAt<MODE_AGE
  // Unlike a display reading, a persistent change requires the wallbox's
  // own date on this boot. Never upgrade arrival time to an unplug proof.
  function availableForChange(row) {
    if (!row?.timestamped || !station.bindingCurrent() || !station.verified ||
        station.transportUncertain || deferred.size || row!==station.last) return false
    const current=station.read(), now=station.now(), clock=station.clock()
    return current.status==='Available' && idleForChange(current) && !row.disputed &&
      row.timestamp>=station.bootWall && row.timestamp<=row.received &&
      row.received<=now && now-row.timestamp<=15000 &&
      row.at>=station.bootAt && row.at<=clock && clock-row.at<=15000
  }
  function tick() {
    if (!enabled && !inspect) return
    if (!station.verified) return reset()
    for (const [id,{at,frame}] of deferred) {
      if (station.clock()-at>=TIMEOUT) {
        deferred.delete(id)
        note(frame,'expired')
        deny(frame,'expired')
      }
    }
    if (timedOut() || request || station.pending || station.transportUncertain) return
    if (state==='checking') {
      if (station.clock()-started>=1000) read()
      return
    }
    if (state!=='verified' || !eligible || writeAttempted || deferred.size) return
    const current=station.read()
    const idle=['Preparing','Available'].includes(current.status) ||
      (value!=='0' && current.status==='Finishing')
    if (!idle || !idleForChange(current)) return
    const row=station.last, deployed=!!binding.hasNativeRequest
    let next
    try {
      // Old bindings try at most once. The setup UI may stage a fresh,
      // short-lived permit later on the same verified connection.
      const staged=binding.hasNativeRequest?.()===true
      if (!staged && (!initialLookup || (deployed && !binding.nextNativeMode))) return
      if (deployed && !availableForChange(row)) return
      initialLookup=false
      // A recovery read is never a preflight for a change. Even a fresh
      // result needs a new explicit request and its own normal idle read.
      if (restored && (!staged || station.readBusy || loadGuard() || !availableForChange(row))) return
      if (deployed && (restored || !modeCurrent())) {
        report('checking')
        return read()
      }
      next=binding.nextNativeMode ? binding.nextNativeMode(value) : value==='1'?'2':'1'
      if (!validChange(value,next) || (next==='0' && current.status!=='Available') ||
          ((next==='2' || value==='2') && binding.allowDefaultId!==true)) return
      if (deployed && (!availableForChange(row) || !modeCurrent())) return
      if (binding.consumeNativePermit?.(value,next)!==true) return
      writeAttempted=true
      persist({from:value,to:next,token:randomBytes(16).toString('hex')})
      // Claim and guard persistence are synchronous. If evidence expired
      // while blocked, retire only our exact, provably unsent guard. The
      // permit stays spent and a read cannot re-arm the write on this boot.
      if (deployed && (!availableForChange(row) || !modeCurrent())) {
        persist(null)
        log.warn('Plug and charge conditions changed. No setting sent. No write retry.')
        if (!station.verified || station.transportUncertain || !station.bindingCurrent()) return failed()
        return report('checking')
      }
    } catch { return failGuard() }
    call('ChangeConfiguration',{key:KEY,value:next})
    log.info('Plug and charge mode '+value+' to '+next+' requested once.')
    report('writing')
  }
  function verify(data,idle,again) {
    const rows=Array.isArray(data?.configurationKey)?data.configurationKey.filter(x=>x?.key===KEY):[]
    const item=rows.length===1?rows[0]:null
    if (!item || typeof item.readonly!=='boolean' || !modes.includes(item.value) ||
        (data.unknownKey!==undefined && (!Array.isArray(data.unknownKey)||data.unknownKey.includes(KEY)))) {
      log.warn('Plug and charge value unavailable or unsupported. No setting assumed.','mode-unavailable')
      return failed()
    }
    const recovering=!!guard
    if (guard) {
      try {
        // Only an unambiguous response AND consistent readback resolve a
        // change on this boot. Later boots also require the owner to confirm
        // the reboot for this exact attempt and newly observed mode.
        const confirmed=writeAttempted
          ? (writeResult==='Accepted' && item.value===guard.to) ||
            (['Rejected','NotSupported'].includes(writeResult) && item.value===guard.from)
          : [guard.from,guard.to].includes(item.value) &&
            binding.ackNativeReboot?.(guard,item.value)===true
        if (!confirmed) {
          report('rebootRequired',item)
          return flush()
        }
        persist(null)
      } catch { return failGuard() }
    }
    checkedAt=station.clock()
    eligible=enabled && !item.readonly && !writeAttempted
    initialLookup=eligible && !recovering && !idle && !again && !restored
    restored=!!again || (restored && idle)
    report('verified',item)
    if (!idle || value!=='2') log.debug?.('Plug and charge verified value '+value+(readOnly?' read-only.':' writable.'))
    flush(station.plugAndCharge)
  }
  function receive(frame,skipSample=false) {
    if (!station.verified) return
    if (!skipSample && retry && frame[0]===2 && frame[2]==='MeterValues' && frame[3]?.connectorId===1) {
      const point=periodicSample(frame[3]),at=station.clock()
      retry.sample=point && point.ref===retry.issued.id && !station.transportUncertain &&
        point.t>retry.wall && point.t<=station.now() && at>retry.at ? {at,t:point.t} : null
    }
    if (deferred.size && frame[0]===2) {
      if (frame[2]==='StopTransaction') flush()
      if (frame[2]==='StatusNotification') {
        const status=station.read().status
        if (interrupts.has(status)) {
          // A duplicate of the pre-insertion sample is not a new boundary.
          const sameEnd=status==='Finishing' && station.plugStoppedAt!==null &&
            !station.last.warning && !station.last.disputed &&
            [...deferred.values()].every(x=>x.postStop===station.plugStoppedAt)
          if (!sameEnd && (status!=='Available' || [...deferred.values()].some(x=>x.idleReport!==station.last)))
            flush(false,status==='Available'?'idle':'cancelled')
        } else if (!station.last) {
          if (!keepFirstAuthorization(frame)) flush()
        }
        else if (state==='verified' && status!=='Unknown') flush(station.plugAndCharge)
      }
    }
    if (!request || ![3,4].includes(frame[0]) || frame[1]!==request.id || timedOut()) return
    const {idle,again,at,cancelled}=request
    const write=request.action==='ChangeConfiguration'
    request=undefined
    const data=frame[0]===3 ? frame[2] : null
    if (again && (cancelled || station.transportUncertain || !sameReturn(again) ||
        station.clock()<at || station.clock()-at>=TIMEOUT)) return
    if (!write) return verify(data,idle,again)
    writeResult=['Accepted','Rejected','NotSupported','RebootRequired'].includes(data?.status)
      ? data.status : 'Unconfirmed'
    log.info('Plug and charge write result '+writeResult+'.')
    report('verifying')
    read()
  }
  return {boot,tick,refreshIdle,defer,receive,down:reset,snapshot,get busy(){return !!request},
    get refreshing(){return !!request?.idle && state==='verified'},
    cancelDeferred(){
      if (retry) retry.sample=null
      if (request?.again) request.cancelled=true
      flush(false,'connection uncertain')
    },
    get waitingForCable(){return [...deferred.values()].some(x=>x.heldAt!==undefined)}}
}
module.exports={nativeMode}
