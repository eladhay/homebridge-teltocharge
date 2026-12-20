'use strict'
const {randomBytes}=require('node:crypto')
const {connectorAt}=require('./diagnostics')
const KEY='PlugAndChargeNoAuth'
const TIMEOUT=12000
const MODE_AGE=30000
const modes=['0','1','2']
const transitions=new Set(['01','10','12','21'])
const validChange=(from,to)=>modes.includes(from) && modes.includes(to) && transitions.has(from+to)
const interrupts=new Set(['Available','Faulted','Reserved','Unavailable','Finishing'])

// A configuration read is evidence for one verified boot only. A readback
// after RebootRequired can reflect a stored value that is not running yet.
function nativeMode(binding,station,send,log,dispatch=(frame,at)=>station.receive(frame,at)) {
  const enabled=binding.manual===true && binding.nativeNoAuth===true
  const inspect=binding.readNativeMode===true
  const deferred=new Map()
  let request,started,checkedAt,failedAt,guard,writeResult,eligible,initialLookup,writeAttempted=false
  let state='off',value=null,readOnly=null,idleRetryAt=0
  station.defaultIdCurrent=()=>enabled && binding.allowDefaultId===true && !guard &&
    !station.transportUncertain && state==='verified' && value==='2' && station.clock()-checkedAt<MODE_AGE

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
    request=writeResult=undefined
    idleRetryAt=0
    deferred.clear()
    eligible=initialLookup=writeAttempted=false
    report('off')
  }
  function boot() {
    if (!enabled && !inspect) return
    reset()
    if (!station.verified) return
    try { guard=loadGuard() }
    catch { return failGuard() }
    started=station.clock()
    report('checking')
  }
  function call(action,payload,idle=false) {
    const id='cfg-'+randomBytes(10).toString('hex')
    request={id,action,at:station.clock(),idle}
    send([2,id,action,payload])
  }
  const read=(idle=false)=>call('GetConfiguration',{key:[KEY]},idle)

  // Last in the listener's tick, after setup, recovery and meter work.
  // Leave the old proof usable only up to its original deadline. An arrival
  // after that point joins this read through defer() with its own deadline.
  function refreshIdle() {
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
  const deny=id=>send([4,id,'SecurityError','',{}])
  // These messages can precede the first cable report. A refusal here does
  // not pass through Station, so record only the action class and outcome.
  function note(frame,result) {
    const kind=frame[2]==='Authorize'?'Authorize':'StartTransaction'
    log.debug?.('Card-free '+kind+' '+result+'.')
  }
  function flush(verified=false,reason='cancelled') {
    const calls=[...deferred.values()]
    deferred.clear()
    for(const entry of calls) {
      const {frame,at,heldAt}=entry
      if (!verified || !station.verified || station.clock()-at>=TIMEOUT) {
        note(frame,station.clock()-at>=TIMEOUT?'expired':reason)
        deny(frame[1])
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
    if (!['Authorize','StartTransaction'].includes(action) || typeof id!=='string' ||
        !id.length || id.length>36 || frame.length!==4 || !payload ||
        typeof payload!=='object' || Array.isArray(payload)) return false
    const status=station.read().status
    const candidate=enabled && !guard && !station.pending && !station.transaction && !station.issued &&
      !station.late && !station.hold && !station.recoveryFailed && !station.meterReference
    const available=status==='Available' && candidate
    const expired=state==='verified' && station.clock()-checkedAt>=MODE_AGE
    const retry=state==='failed' && !writeAttempted && station.clock()-failedAt>=MODE_AGE
    if (candidate && (expired || retry) && (available || !interrupts.has(status))) {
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
    if (!enabled || (!hold && !['checking','writing','verifying'].includes(state)) ||
        deferred.size>=8 || Buffer.byteLength(JSON.stringify(frame))>2048 ||
        (!hold && interrupts.has(status))) {
      deny(id)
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
    deferred.set(id,{frame,at:station.clock(),heldAt,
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
    const {idle}=request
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
  function tick() {
    if (!enabled && !inspect) return
    if (!station.verified) return reset()
    for (const [id,{at,frame}] of deferred) {
      if (station.clock()-at>=TIMEOUT) {
        deferred.delete(id)
        note(frame,'expired')
        deny(id)
      }
    }
    if (timedOut() || request || station.pending) return
    if (state==='checking') {
      if (station.clock()-started>=1000) read()
      return
    }
    if (station.transportUncertain || state!=='verified' || !eligible || writeAttempted || deferred.size) return
    const current=station.read()
    const idle=['Preparing','Available'].includes(current.status) ||
      (value!=='0' && current.status==='Finishing')
    if (!idle || current.uncertain || current.pending || station.transaction || station.needsRecovery ||
        station.issued || station.hold || station.recoveryFailed || station.meterReference || station.waitingBlocked) return
    let next
    try {
      // Old bindings try at most once. The setup UI may stage a fresh,
      // short-lived permit later on the same verified connection.
      const staged=binding.hasNativeRequest?.()===true
      if (binding.hasNativeRequest) {
        // Applies equally to the guided UI and older on-disk permissions.
        const at=connectorAt(station)
        if (current.status!=='Available' || at===null || station.now()-at>15000) return
      }
      if (!staged && (!initialLookup || (binding.hasNativeRequest && !binding.nextNativeMode))) return
      initialLookup=false
      if (binding.hasNativeRequest && station.clock()-checkedAt>=MODE_AGE) {
        report('checking')
        return read()
      }
      next=binding.nextNativeMode ? binding.nextNativeMode(value) : value==='1'?'2':'1'
      if (!validChange(value,next) || (next==='0' && current.status!=='Available') ||
          ((next==='2' || value==='2') && binding.allowDefaultId!==true)) return
      if (binding.consumeNativePermit?.(value,next)!==true) return
      writeAttempted=true
      persist({from:value,to:next,token:randomBytes(16).toString('hex')})
    } catch { return failGuard() }
    log.info('Plug and charge mode '+value+' to '+next+' requested once.')
    report('writing')
    call('ChangeConfiguration',{key:KEY,value:next})
  }
  function verify(data,idle) {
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
    initialLookup=eligible && !recovering && !idle
    report('verified',item)
    if (!idle || value!=='2') log.debug?.('Plug and charge verified value '+value+(readOnly?' read-only.':' writable.'))
    flush(station.plugAndCharge)
  }
  function receive(frame) {
    if (!station.verified) return
    if (deferred.size && frame[0]===2) {
      if (frame[2]==='StopTransaction') flush()
      if (frame[2]==='StatusNotification') {
        const status=station.read().status
        if (interrupts.has(status)) {
          // A duplicate of the pre-insertion sample is not a new boundary.
          if (status!=='Available' || [...deferred.values()].some(x=>x.idleReport!==station.last))
            flush(false,status==='Available'?'idle':'cancelled')
        } else if (!station.last) flush()
        else if (state==='verified' && status!=='Unknown') flush(station.plugAndCharge)
      }
    }
    if (!request || ![3,4].includes(frame[0]) || frame[1]!==request.id || timedOut()) return
    const {idle}=request
    const write=request.action==='ChangeConfiguration'
    request=undefined
    const data=frame[0]===3 ? frame[2] : null
    if (!write) return verify(data,idle)
    writeResult=['Accepted','Rejected','NotSupported','RebootRequired'].includes(data?.status)
      ? data.status : 'Unconfirmed'
    log.info('Plug and charge write result '+writeResult+'.')
    report('verifying')
    read()
  }
  return {boot,tick,refreshIdle,defer,receive,down:reset,snapshot,get busy(){return !!request},
    get refreshing(){return !!request?.idle && state==='verified'},
    get waitingForCable(){return [...deferred.values()].some(x=>x.heldAt!==undefined)}}
}
module.exports={nativeMode}
