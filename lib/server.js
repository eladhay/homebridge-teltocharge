'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {isIPv4}=require('node:net')
const {networkInterfaces}=require('node:os')
const {createServer}=require('node:https')
const {randomInt,randomBytes,createHash,timingSafeEqual,X509Certificate}=require('node:crypto')
const {WebSocketServer,WebSocket}=require('ws')
const {createMonitor}=require('./monitor')
const {isGeneric,validProfile}=require('./profile')
const {Station,homeValue}=require('./station')
const {eventLog}=require('./logging')
const {nativeMode}=require('./native')
const {pausedRecovery}=require('./paused')
const {diagnostics,connectorAt,identification,connectionHistory,socketDetail}=require('./diagnostics')
const {createRecovery}=require('./recovery')
const {bridgeFiles,digest}=require('./commission')

function requireSetting(condition) {
  if (!condition) throw Error('Invalid or missing private TeltoCharge binding')
}

// An editor configuration alone cannot grant command permission. A separate,
// host-local binding defines a single listen address, device and control policy.
function readBinding(storage,config) {
  const root=path.join(storage,'teltocharge')
  const check=stat=>requireSetting((stat.mode & 0o077)===0 && stat.uid===process.getuid())
  const dir=fs.lstatSync(root)
  requireSetting(dir.isDirectory())
  check(dir)
  function read(file) {
    const fd=fs.openSync(path.join(root,file),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    try {
      const stat=fs.fstatSync(fd)
      requireSetting(stat.isFile() && stat.size<=65536)
      check(stat)
      return fs.readFileSync(fd)
    } finally { fs.closeSync(fd) }
  }
  const raw=read('connection.json')
  const b=JSON.parse(raw.toString())
  requireSetting(validProfile(b))
  const generic=isGeneric(b)
  const io=bridgeFiles(root,digest(raw),digest(JSON.stringify([b.identity,b.serial])))
  requireSetting(b.tlsSlot===undefined || b.tlsSlot===1 || b.tlsSlot===2)
  const suffix=b.tlsSlot?'-'+b.tlsSlot:''
  const {bindAddress='127.0.0.1',port=9443,mode}=config
  requireSetting(['inspect','manual'].includes(mode) && mode===b.mode &&
    bindAddress===b.bindAddress && port===b.port && Number.isInteger(port) && port>=1024 && port<=65535)
  requireSetting(isIPv4(bindAddress) && (bindAddress==='127.0.0.1' ||
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(bindAddress)))
  const name=x=>typeof x==='string' && /^[a-z0-9_-]{1,25}$/i.test(x)
  requireSetting(name(b.identity) && name(b.serial) && typeof b.passwordHash==='string' &&
    /^[a-f0-9]{64}$/.test(b.passwordHash))
  const outletKey=b.setupVersion===1?b.outletKey:undefined
  requireSetting(outletKey===undefined || name(outletKey))
  const allowedTags=b.allowedTags??[]
  requireSetting(b.nativeNoAuth===undefined || b.nativeNoAuth===false ||
    (b.nativeNoAuth===true && mode==='manual' && allowedTags.length===0))
  requireSetting(b.allowDefaultId===undefined || b.allowDefaultId===false ||
    (b.allowDefaultId===true && b.nativeNoAuth===true))
  // Pilot files predate the guided setup. Ignore any present before startup,
  // even when a restore preserved their owner, timestamp and station ID.
  const pilotFiles={'0':'enable-no-auth.json','1':'try-default-id.json','2':'restore-no-auth.json'}
  const inherited=new Set()
  let listenerStarted
  function rememberPermits(){
    listenerStarted=Date.now()
    for(const name of Object.values(pilotFiles)){
      if(fs.lstatSync(path.join(root,name),{throwIfNoEntry:false}))inherited.add(name)
    }
  }
  rememberPermits()
  const pilotAllowed=file=>file && b.setupVersion===undefined && !inherited.has(file) && !io.hasStoredRequest()
  function consumeNativePermit(previous,next='1'){
    if (b.nativeNoAuth!==true || !io.current()) return false
    if(io.request())return b.allowDefaultId===true && io.claim(previous,next)
    const initial=previous==='0' && next==='1'
    const trial=b.allowDefaultId===true && previous==='1' && next==='2'
    const restore=b.allowDefaultId===true && previous==='2' && next==='1'
    if (!initial && !trial && !restore) return false
    try {
      const file=pilotFiles[previous]
      if(!pilotAllowed(file))return false
      const marker=initial?'native-permit-used.json':trial?'default-id-used.json':'restore-no-auth-used.json'
      if (restore) {
        const original=JSON.parse(read('default-id-used.json'))
        if (original.identity!==b.identity || original.serial!==b.serial ||
            original.key!=='PlugAndChargeNoAuth' || original.from!=='1' || original.to!=='2') return false
      }
      const permit=JSON.parse(read(file).toString())
      const time=Date.now()
      if (permit.key!=='PlugAndChargeNoAuth' || permit.from!==previous || permit.to!==next ||
          permit.identity!==b.identity || permit.serial!==b.serial ||
          !Number.isSafeInteger(permit.created) || permit.created<listenerStarted ||
          time<permit.created || time-permit.created>300000) return false
      // Claim before transmission. The consumed permit also records the original value.
      const used=path.join(root,marker)
      fs.linkSync(path.join(root,file),used)
      fs.unlinkSync(path.join(root,file))
      return true
    } catch { return false }
  }
  requireSetting(b.allowWaitingStart===undefined || b.allowWaitingStart===false ||
    (b.allowWaitingStart===true && mode==='manual' && allowedTags.length===0))
  requireSetting(Array.isArray(allowedTags) && allowedTags.length<=12 &&
    allowedTags.every(tag=>name(tag) && tag.length<=20) && (mode==='manual' || !allowedTags.length))
  function nextNativeMode(previous) {
    const request=io.request()
    if(request)return request.from===previous?request.to:null
    // Compatibility with the original host-local, one-use permit files.
    const file=pilotFiles[previous]
    if(pilotAllowed(file) && fs.existsSync(path.join(root,file)))return previous==='1'?'2':'1'
    return null
  }
  const cert=read('cert'+suffix+'.pem')
  // Enrollment follows the authenticated endpoint across an owner-approved
  // mode change. Transaction receipts still use the exact settings revision.
  const profile=digest(JSON.stringify([digest(raw),digest(cert)]))
  // Do not append even a null marker for an existing TeltoCharge. Its
  // enrollment must remain usable across a restart with no new Boot.
  const fields=[b.identity,b.serial,bindAddress,port,b.passwordHash,
    digest(cert),outletKey??null,b.setupVersion??null]
  if (generic) fields.push(b.chargerProfile,b.vendor,b.model)
  const enrollment=digest(JSON.stringify(fields))
  // Session receipts and history also belong to the exact generic device.
  // A storage restore must not mix a lab journal with a TeltoCharge that
  // happens to share the OCPP username and serial.
  const journalIdentity=generic?JSON.stringify([b.chargerProfile,b.vendor,b.model,b.identity]):b.identity
  return {host:bindAddress,port,identity:b.identity,serial:b.serial,outletKey,hash:Buffer.from(b.passwordHash,'hex'),
    ...(generic?{chargerProfile:b.chargerProfile,vendor:b.vendor,model:b.model,setupVersion:b.setupVersion}:{}),
    recovery:createRecovery(root,journalIdentity,b.serial,profile,enrollment),publishStatus:io.publishStatus,nextNativeMode,
    meterStore:generic?undefined:io,bindingCurrent:io.current,managedCredentials:b.setupVersion===1,
    beginListener(){rememberPermits();io.beginListener()},
    hasNativeRequest:io.hasNativeRequest,readNativeGuard:io.readNativeGuard,
    writeNativeGuard:io.writeNativeGuard,ackNativeReboot:io.ackNativeReboot,
    readNativeMode:!generic && (mode==='inspect'||b.setupVersion===1||b.nativeNoAuth===true),readOfflineSettings:!generic,
    manual:mode==='manual',allowWaitingStart:b.allowWaitingStart===true,allowedTags,
    nativeNoAuth:b.nativeNoAuth===true,allowDefaultId:b.allowDefaultId===true,consumeNativePermit,
    key:read('key'+suffix+'.pem'),cert}
}

function localPeer(host) {
  const network=Object.values(networkInterfaces()).flat().find(x=>x?.address===host)
  if (!network || !isIPv4(network.netmask)) throw Error('Local IPv4 interface unavailable')
  const asNumber=ip=>ip.split('.').reduce((n,s)=>(n<<8)|Number(s),0)
  const mask=asNumber(network.netmask), base=asNumber(host)&mask
  return ip=>isIPv4(ip) && (asNumber(ip)&mask)===base
}

function authorized(req,b) {
  if (req.url!=='/ocpp/'+b.identity || req.method!=='GET' || req.headers.origin!==undefined ||
      req.headers['sec-websocket-protocol']!=='ocpp1.6' ||
      req.headersDistinct.authorization?.length!==1) return false
  const auth=req.headers.authorization??''
  if (!/^Basic [A-Za-z0-9+/]{4,200}={0,2}$/i.test(auth)) return false
  const bytes=Buffer.from(auth.slice(6),'base64')
  const label=Buffer.from(b.identity+':')
  if (!bytes.subarray(0,label.length).equals(label)) return false
  const password=bytes.subarray(label.length)
  return password.length>=16 && password.length<=64 &&
    timingSafeEqual(createHash('sha256').update(password).digest(),b.hash)
}

// Track the leaf actually loaded by this listener. A replacement on disk
// takes effect on restart. Coalesce missed deadlines after sleep or downtime.
function certificateReminder({cert,managedCredentials},log) {
  const expires=new X509Certificate(cert).validToDate
  const day=86400000
  const deadlines=[28,14,7,1,0].map(days=>expires.getTime()-days*day)
  return ()=>{
    const now=Date.now()
    if (!deadlines.length || now<deadlines[0]) return
    while (deadlines.length && now>=deadlines[0]) deadlines.shift()
    const days=Math.ceil((expires.getTime()-now)/day)
    const when=days>0?'expires within '+days+(days===1?' day':' days'):'expired'
    const action=managedCredentials
      ? 'With the vehicle unplugged, use Plugin Config → Security → Replace or renew credentials.'
      : 'Contact your certificate issuer or administrator to renew it.'
    log.warn('OCPP server certificate '+when+' ('+expires.toISOString()+'). The charger may fail to reconnect. '+action)
  }
}

function openServer(binding,change,logger,onReport) {
  requireSetting(validProfile(binding))
  const generic=isGeneric(binding)
  const log=eventLog(logger)
  binding.beginListener?.()
  const allowedPeer=localPeer(binding.host)
  const recognition=binding.recovery?.recognition
  let resumeBlocked=false
  const enrolled=()=>!!recognition && !resumeBlocked && station.bindingCurrent() && recognition.matches(station.now())
  const station=new Station({...binding,change,enrolled,
    makeTag:()=>randomBytes(10).toString('hex').toUpperCase(),
    makeTransaction:()=>randomInt(1,2147483647)})
  const history=connectionHistory()
  const wss=new WebSocketServer({noServer:true,maxPayload:65536,perMessageDeflate:false})
  const server=createServer({key:binding.key,cert:binding.cert,minVersion:'TLSv1.2',
    requestTimeout:10000,headersTimeout:8000,handshakeTimeout:generic?8000:12000,maxHeaderSize:8192},
  (_,res)=>{history.add('http');res.writeHead(404).end()})
  server.maxConnections=8
  const sockets=new Set()
  let active=null, closed=false,monitor,nativeState,problem,diagnosticState,reportedRow,observedAt
  let outstanding,interruptedAt,unanswered
  function report() {
    const state=station.read()
    if(reportedRow!==station.last) {
      reportedRow=station.last
      observedAt=connectorAt(station)
    }
    const identified=!!active && station.verified===true && !closed
    const snapshot=identified?monitor?.read():null
    onReport?.(state,snapshot?.meter??(snapshot?.monitoring && state.displayLoadAt!==undefined ?
      monitor.observedPower(state) : null))
    binding.publishStatus?.({...snapshot,link:history.snapshot(),listening:server.listening&&!closed,authenticated:!!active&&!closed,
      identified,recognized:identified && station.resumed,connector:state.status,session:!!station.transaction,
      resume:state.resume,unconfirmed:state.unconfirmed,
      meterBacked:state.meterBacked,meterAt:state.meterAt,
      // The earlier pending Stop can present Off to Home as well. Only
      // the completed command has a deadline to share with Plugin Config.
      ...(state.stopDisplay===true && state.pending===null && state.on===false && state.inUse===false ?
        {stopDisplay:true,stopDisplayUntil:state.stopDisplayUntil}:{}),
      recovered:identified && (station.transaction?.recovered===true || !!state.meterBacked),
      connectorAt:identified && state.status!=='Unknown'?observedAt:null,
      offlineSettings:identified?diagnosticState?.settings:null,
      reconnect:identified?diagnosticState?.reconnect:undefined,
      canStop:state.canStop,canStart:state.canStart,pending:!!state.pending,
      sessionMismatch:state.sessionMismatch,displayStopped:state.displayStopped,
      // Block new editor requests while the transport is suspect. Home
      // continues to use the independently dated station observations.
      uncertain:state.uncertain||station.recoveryFailed||station.needsRecovery||station.transportUncertain,
      nativeActive:station.nativePlug,native:nativeState?.snapshot(),error:problem})
  }
  const checkExpiry=certificateReminder(binding,log)
  const heartbeat=setInterval(()=>{
    if (server.listening && !closed) checkExpiry()
    report()
  },5000)
  heartbeat.unref()
  // Short unauthenticated attempts enter the next periodic snapshot, without
  // adding a disk write, log message or Home update for every handshake.
  server.on('drop',()=>history.add('capacity'))
  server.on('secureConnection',()=>history.add('tls'))
  server.on('tlsClientError',()=>{
    history.add('tlsFailed')
    if(!active&&!closed) { problem='tls'; report() }
  })
  server.prependListener('connection',socket=>{
    history.add('tcp')
    if (!allowedPeer(socket.remoteAddress)) {
      history.add('outside')
      socket.destroy()
    }
  })
  server.on('connection',socket=>{
    sockets.add(socket)
    socket.once('close',()=>sockets.delete(socket))
  })
  server.on('upgrade',(req,socket,head)=>{
    history.add('upgrade')
    function reject(code) {
      socket.once('error',()=>socket.destroy())
      socket.end('HTTP/1.1 '+code+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    }
    if (closed || !allowedPeer(socket.remoteAddress) || binding.bindingCurrent?.()===false || !authorized(req,binding)) {
      history.add('denied')
      if (!active&&!closed) { problem='credentials'; report() }
      return reject('403 Forbidden')
    }
    const previous=active,probe=outstanding
    if (previous && !probe?.due(socket.remoteAddress)) {
      history.add('conflict')
      return reject('409 Conflict')
    }
    // A client passing our checks may still fail the WebSocket handshake.
    let upgraded=false
    function incomplete(){if (!upgraded) history.add('invalidUpgrade')}
    socket.once('close',incomplete)
    wss.handleUpgrade(req,socket,head,ws=>{
      upgraded=true
      socket.off('close',incomplete)
      // Check the same probe again when the handshake completes. An invalid
      // or superseded upgrade must never evict a responsive connection.
      if (closed || previous!==active ||
          (previous && (probe!==outstanding || !probe.due(socket.remoteAddress)))) return ws.terminate()
      if (previous) probe.retire()
      // A framing failure on the previous verified connection can pace
      // this socket's reads once. Invalid upgrades cannot consume the hint.
      const gap=interruptedAt===undefined ? -1 : station.clock()-interruptedAt
      // Only one completed, authenticated replacement can consume this
      // scheduling hint. No state, permissions or pending writes transfer.
      const silentReturn=!!(unanswered && unanswered.issued===station.issued &&
        station.clock()>=unanswered.at && station.clock()-unanswered.at<60000)
      interruptedAt=unanswered=undefined
      history.add('accepted')
      const traffic=history.socket()
      active=ws
      problem=undefined
      let seconds=0, identifiedAt=0, warned=false, inspectedStatus, mismatchWarned=false, repeatedStart=false
      let pingAt, pingSecond, lastPongAt, lastMessageAt, messageAfterPing, oneReply, quietUntil
      let nextPing=15, completedBytes=socket.bytesRead, drainUntil
      const priorIssue=station.issued
      // An interleaved control frame can consume the byte hint while a
      // fragmented message is still open. The bundled ws receiver's flag
      // is optional and read only for scheduling. Never parse partial data.
      function receiving() {
        if (generic || !station.verified) return false
        const fragment=ws._receiver?._fragmented
        return socket.bytesRead>completedBytes || fragment===1 || fragment===2
      }
      function completed() { completedBytes=socket.bytesRead }
      function returningIssue() {
        return !generic && station.resumed && station.verified && station.manual &&
          binding.nativeNoAuth===true && binding.allowDefaultId===true &&
          priorIssue?.receipt && priorIssue===station.issued && !priorIssue.inferred &&
          !priorIssue.unsupportedStop && priorIssue.verifyAfter===undefined &&
          !station.hold && !station.interrupted && !station.blocked &&
          !station.recoveryFailed && !station.historyFailed && !station.stationFault
      }
      // A saved ID alone cannot qualify. Require this socket to have
      // independently recovered the original, directly issued transaction.
      function recoveredSession() {
        const tx=station.transaction
        return returningIssue() && tx?.recovered && !tx.inferred &&
          tx.id===priorIssue.id && tx.t===priorIssue.t &&
          !station.pending && !station.queuedEnd && !station.justStopped &&
          !station.meterReference && !station.changingMode
      }
      function canReplace(address,bytesAtPing) {
        if (generic || !station.verified) return false
        const age=Math.max(station.clock()-pingAt,(seconds-pingSecond)*1000)
        if (age>=30000) return true
        // The old link has already suspended writes. Allow the same peer
        // back early only when that link is silent, with no work in flight.
        return age>=15000 && station.transportUncertain && !messageAfterPing && socket.bytesRead===bytesAtPing &&
          address && address===socket.remoteAddress && !receiving() &&
          recoveredSession() && station.enrolled() && station.referenceStored()
      }
      const pauseChecks=new Set()
      let meterRequest, stopRefreshAt
      function send(frame) {
        if (closed || active!==ws || ws.readyState!==WebSocket.OPEN || ws.bufferedAmount>131072)
          throw Error('Unreachable')
        // Independent of the editor and private permit gates. An opt-in
        // to generic Home control cannot enable vendor features, persistent
        // configuration, a reset or unsolicited charging commands.
        if (generic && frame[0]===2 && frame[2]!=='TriggerMessage' &&
            !(station.manual && ['RemoteStartTransaction','RemoteStopTransaction'].includes(frame[2])))
          throw Error('Operation unavailable for this charger profile')
        const read=frame[0]===2 && ['GetConfiguration','TriggerMessage','ExtendedTriggerMessage'].includes(frame[2])
        // Station.command runs the exact same preflight immediately before
        // marking a Home frame attempted. Do not expire it a second time
        // between that mark and ws.send. Other writes need their own check.
        const checkedHome=station.pending?.attempted && station.pending.id===frame[1] &&
          (frame[2]==='RemoteStartTransaction' || frame[2]==='RemoteStopTransaction')
        if (frame[0]===2 && !read && ((!checkedHome && !checkHeartbeat()) || station.transportUncertain))
          throw Error('Unreachable')
        ws.send(JSON.stringify(frame),error=>{ if (error) terminate('send error') })
        if (read) { traffic.request(frame,station.clock()); station.sentRead(frame[1]) }
      }
      // A deferred card-free Start can complete after a later status report.
      // Record its outcome exactly where the station handles it. Returning a
      // saved receipt does not establish a new session or restore control.
      function declined(action,reason) {
        const text=traffic.decision(action,reason)
        if (!text) return
        const auth=action==='Authorize'
        const line=auth?'Authorization declined.':'Session start declined.'
        // A redundant authorization during a live transaction is common.
        // Keep its ordinary warning terse and the reason in the local trace.
        log.warn(line+(auth && reason==='existing'?'':' '+text+'.'),
          (auth?'auth-declined-':'start-declined-')+reason)
      }
      function dispatch(frame,heldAt) {
        const known=station.transaction || station.issued
        const reply=station.receive(frame,heldAt)
        if (station.manual && frame[0]===2) {
          const action=frame[2]
          if (action==='Authorize' || action==='StartTransaction') {
            if (reply?.[2]?.idTagInfo?.status==='Accepted') traffic.decision(action)
            else if (!station.verified) traffic.decision(action,'unidentified')
            else declined(action,station.accessDecision)
          } else if (action==='MeterValues' && frame[3]?.connectorId===1 && station.verified &&
              binding.allowDefaultId && binding.nativeNoAuth) {
            if (station.queuedMeterDecision) history.add(station.queuedMeterDecision)
            const reason=station.transaction?'confirmed':station.streamDecision
            const text=reason && traffic.decision(action,reason)
            if (text) log.debug('Meter recovery deferred. '+text+'.','meter-decision-'+reason)
          }
        }
        if (station.manual && station.verified && frame[0]===2 && frame[2]==='Authorize') {
          // A reply to a charging request is separate from endpoint login.
          // Count successful same-cable replies separately from login.
          const afterStop=station.nativePlug && station.plugStoppedAt!==null &&
            station.unpluggedAt===null && !station.pending && !station.issued && !station.transaction
          traffic.authorization(reply?.[2]?.idTagInfo?.status,afterStop)
          if (reply?.[2]?.idTagInfo?.status==='Accepted') log.debug('Authorization granted.','auth-ok')
        }
        // The identity check already reports pre-boot retries once per kind.
        if (station.manual && station.verified && frame[0]===2 && frame[2]==='StartTransaction') {
          if (station.denialWriteNotice) {
            station.denialWriteNotice=false
            log.warn('Could not retain the last declined Start receipt. Check private storage.','denial-storage')
          }
          if (reply?.[2]?.idTagInfo?.status!=='Accepted') return reply
          if (!known && station.transaction) {
            repeatedStart=false
            log.info('Session start confirmed.')
          } else if (!repeatedStart) {
            repeatedStart=true
            log.debug('Start receipt repeated. No new session was authorized.')
          }
        }
        return reply
      }
      const native=nativeMode(binding,station,send,log,dispatch,declined)
      const resume=pausedRecovery(binding,station,send,log,native)
      const poll=diagnostics(binding,station,send,log,{
        interruptedFragments:gap>=0 && gap<60000,silentReturn,recoveredSession,trace:history.add})
      const meters=monitor=createMonitor(binding,station,send)
      const identify=identification(log,()=>station.issued?.id)
      // Reach this point only after private TLS, exact URL, protocol and
      // credential checks. A reconnect is a transport event, not a reboot.
      // Prefer an actual boot when it is the first frame on a new connection.
      let checked=false
      function refresh(resumed) {
        poll.boot()
        meters.boot()
        meterRequest=stopRefreshAt=undefined
        native.boot()
        resume.boot()
        identifiedAt=seconds
        const label=generic?'OCPP charger':'TeltoCharge'
        log.info(resumed?'Recognized returning '+label+'. Refreshing connector status.':
          label+' identified. Waiting for connector status.',resumed?'resumed':'identified')
      }
      function returning() {
        if (checked) return
        checked=true
        if (!enrolled()) return
        station.beginConnection(true,true)
        history.add('recognized')
        refresh(true)
      }
      function noteBoot() {
        checked=true
        if (!recognition) return
        resumeBlocked=true
        let revoking=!station.verified
        try {
          revoking=revoking || !station.bindingCurrent()
          if (revoking) {
            if (recognition.forget()==='fallback')
              log.warn('Station registration revoked after a storage error. Check private storage.','registration-fallback')
          } else {
            recognition.remember(station.now())
            resumeBlocked=false
          }
        } catch {
          if (revoking)
            log.warn('Cannot persist station revocation. An old registration may survive restart. Repair private storage before restarting.','registration-failed')
          else log.warn('Cannot save station identity. Another startup report will be required.','recognition')
        }
      }
      nativeState=native
      diagnosticState=poll
      function down(reason,detail) {
        clearInterval(clock)
        if (active===ws) {
          interruptedAt=!closed && !generic && station.verified && reason==='socket error' &&
            detail==='interrupted fragments' ? station.clock() : undefined
          unanswered=!closed && ['transport closed','connection replaced','heartbeat timeout'].includes(reason) &&
            lastMessageAt===undefined && returningIssue() && !station.pending && !station.transaction && !station.last
            ? {issued:priorIssue,at:station.clock()} : undefined
          if (reason==='socket error') history.receiver(detail)
          history.add(reason==='heartbeat timeout'?'timeout':reason==='connection replaced'?'replaced':'closed')
          if (!closed && reason!=='heartbeat timeout') heartbeatNote('at close')
          identify.finish()
          outstanding=station.transportReady=undefined
          active=null
          native.down()
          nativeState=undefined
          diagnosticState=monitor=undefined
          station.detach()
          problem=problem||(closed?'stopped':'disconnected')
          report()
          // One locally chosen category per connection. Never log free-form
          // close reasons, exception text, identifiers or wire payloads.
          const category=detail?reason+' ('+detail+')':reason
          if (reason==='connection replaced') log.info('Returning charger replaced a delayed connection.','replaced')
          else if (!closed) log.warn('OCPP connection closed: '+category+'.','disconnect-'+category)
        }
      }
      function terminate(reason,detail) {
        down(reason,detail)
        ws.terminate()
      }
      function heartbeatNote(event) {
        const now=station.clock()
        const age=at=>!Number.isFinite(at)?'none':now<at?'unknown':
          now-at<15000?'<15s':now-at<30000?'15-29s':'30s+'
        log.debug('WebSocket heartbeat '+event+' (ping '+age(pingAt)+', previous pong '+age(lastPongAt)+
          ', status reply '+age(poll.lastStatusReplyAt)+', inbound '+age(lastMessageAt)+').')
      }
      function expirePing(pong,lag) {
        history.add(messageAfterPing?'timeoutTraffic':'timeoutQuiet')
        if (lag>=5000) history.add('timeoutTimerLag')
        if (pong) history.add('timeoutLatePong')
        heartbeatNote('expired')
        terminate('heartbeat timeout')
        return false
      }
      // A bridge-issued receipt that predates this connection can buy
      // time to drain a stalled stream even if the mode read also stalled.
      // Once the original session has been recovered, its lifetime here
      // depends on the first ping, not the arrival order of traffic. Before
      // recovery, allow silence or one early, correlated read result only.
      function quietDeadline() {
        if (generic || !station.transportUncertain || !station.manual || !station.issued ||
            station.pending || (station.transaction?.id!==station.issued.id && !station.needsRecovery) ||
            !station.enrolled()) return
        if (returningIssue() && (!messageAfterPing || oneReply || recoveredSession()) &&
            station.referenceStored()) return 60000
        if (!messageAfterPing && (station.paused?.modeVerified() || lastPongAt!==undefined)) return 45000
      }
      // An incoming frame or a Home command can beat the next timer callback
      // after a stall. Enforce the same deadlines on each of these paths.
      function checkHeartbeat(pong=false) {
        if (pingAt===undefined) return true
        const elapsed=station.clock()-pingAt
        const age=Math.max(elapsed,(seconds-pingSecond)*1000)
        const lag=elapsed-(seconds-pingSecond)*1000
        if (elapsed<0 || age>=60000 || (!station.verified && age>=15000)) return expirePing(pong,lag)
        if (age>=30000) {
          if (lag>=5000) return expirePing(pong,lag)
          if (!quietUntil) {
            quietUntil=quietDeadline()
            if (!quietUntil || age>=quietUntil) return expirePing(pong,lag)
            history.add('quietWait')
          } else if (age>=quietUntil) return expirePing(pong,lag)
          else if (!station.bindingCurrent() || !station.enrolled()) {
            // A replacement configuration or revoked enrollment can
            // arrive between admission and the first late frame.
            terminate('registration changed')
            return false
          }
          // Revalidate the receipt that earned a longer wait before
          // resuming. A genuine intervening Stop can retire that receipt.
          if (pong && quietUntil===60000 && priorIssue===station.issued && !station.referenceStored()) {
            terminate('session storage changed')
            return false
          }
        }
        // Only a verified connection gets the last probe. Do not move the
        // deadline or resume an interrupted command when a pong arrives.
        if (age>=15000 && !station.transportUncertain) {
          history.add('pongDelayed')
          station.suspendWrites()
          native.cancelDeferred?.()
          meters.cancelWrites()
          report()
          log.warn('Charger heartbeat delayed. New commands and settings changes are paused.','heartbeat-delayed')
          heartbeatNote('delayed')
          if (!pong && !receiving()) ws.ping()
        }
        return true
      }
      // Refresh connector status even if the physical state has not changed.
      // An Accepted refresh or a WebSocket pong cannot renew status by itself.
      const clock=setInterval(()=>{
        if (closed || active!==ws) return
        try {
          seconds++
          returning()
          station.tick()
          if (!station.verified && seconds===20)
            log.warn('Waiting for the charger to register. Check station enrollment in Plugin Config.','registration-pending')
          if (!checkHeartbeat()) return
          // A due startup retry can have one tick to itself, as can an
          // unfinished frame. Never move a ping that is already on the wire.
          if (pingAt===undefined && seconds>=nextPing &&
              (seconds>nextPing || (!receiving() && !(returningIssue() && poll.initialRetryDue)))) {
            pingAt=station.clock()
            pingSecond=seconds
            nextPing=seconds+15
            messageAfterPing=oneReply=false
            quietUntil=undefined
            // Bind takeover to this exact probe, even on the same socket.
            const bytesAtPing=socket.bytesRead
            outstanding={
              due:address=>canReplace(address,bytesAtPing),
              retire:()=>terminate('connection replaced')
            }
            ws.ping()
          } else if (pingAt!==undefined && !station.transportUncertain && seconds-pingSecond===8 &&
              !returningIssue() && !receiving()) {
            ws.ping()
          }
          if (!station.verified || station.waitingRead) return
          native.tick()
          // Let the one initial profile comparison start before sending
          // an optional challenge for an already observed pause.
          const compareFirst=meters.initialRead && station.read().displayStopped
          resume.tick(station.readBusy || native.busy || poll.busy || meters.busy ||
            native.waitingForCable || compareFirst)
          // A matched StopTransaction retires the old active reading. Some
          // stations wait for a query before reporting the idle connector.
          // Ask once within the Home write deadline. Only the actual
          // notification can complete the write.
          const stopped=stopRefreshAt!==undefined && station.clock()>=stopRefreshAt &&
            station.justStopped && !station.last && (!station.pending || station.pending.accepted)
          // Optional mode reads must not delay the 10 s idle connector poll.
          const pendingPong=pingAt!==undefined && !!returningIssue()
          const probe=poll.tick({pendingPong,
            draining:receiving() || (drainUntil!==undefined && station.clock()<drainUntil),
            busy:station.readBusy || (meters.comparing && !stopped) ||
              (native.busy && !native.refreshing) || resume.busy,
            meterBusy:meters.busy,stopped,waitingForCable:native.waitingForCable,
            monitoring:station.last?.status==='Preparing' && meters.read().monitoring})
          if (probe) meterRequest=probe
          meters.tick(pendingPong || station.readBusy || native.busy || resume.busy || poll.busy || stopped ||
            native.waitingForCable || (poll.allowUnconfirmedRead && poll.justPolled),poll.allowUnconfirmedRead)
          if (!native.busy && stopped && poll.justPolled) stopRefreshAt=undefined
          if (!station.readBusy && !stopped && !poll.busy && !resume.busy && !meters.busy && !poll.justPolled)
            native.refreshIdle()
          const state=station.read()
          // Start the initial warning delay at verified boot. A long identity
          // handshake alone says nothing about a missing connector report.
          if (state.status==='Unknown' && !state.stopDisplay && !state.meterBacked && homeValue(state,'on')===null) {
            if (!warned && (station.last || seconds-identifiedAt>10)) {
              log.warn('Waiting for a fresh connector status. Home readings are unavailable.','connector-stale')
              warned=true
            }
          } else if (warned && state.status!=='Unknown') {
            log.info('Fresh connector status received.','connector-returned')
            warned=false
          }
          report()
        } catch { terminate('periodic check failed') }
      },1000)
      station.attach(send)
      station.transportReady=()=>!closed && active===ws && ws.readyState===WebSocket.OPEN &&
        ws.bufferedAmount<=131072 && checkHeartbeat() && !station.transportUncertain
      station.paused=resume
      report()
      ws.on('ping',completed)
      ws.on('pong',payload=>{
        completed()
        // TeltoCharge uses empty control frames. A pong is a liveness hint
        // only on this connection with a ping outstanding. It supplies no
        // charger observation, permission, transaction or command receipt.
        if (closed || active!==ws || ws.readyState!==WebSocket.OPEN || pingAt===undefined || payload.length) return
        try {
          if (!checkHeartbeat(true)) return
          outstanding=undefined
          if (quietUntil) history.add('quietReturn')
          if (station.transportUncertain) {
            history.add('pongRecovered')
            log.info('Charger heartbeat recovered.','heartbeat-recovered')
            heartbeatNote('recovered')
          }
          // Give a returning session a full interval after a delayed
          // reply instead of immediately pinging into the same backlog.
          if (returningIssue() && station.transportUncertain) nextPing=seconds+15
          else while (nextPing<=seconds) nextPing+=15
          pingAt=undefined
          lastPongAt=station.clock()
          if (station.transportUncertain) {
            if (!generic && station.verified) drainUntil=lastPongAt+2000
            station.resumeWrites()
            station.publish()
            report()
          }
        } catch { terminate('heartbeat check failed') }
      })
      ws.on('error',error=>terminate('socket error',socketDetail(error)))
      ws.on('close',code=>down(code===1006?'transport closed':'close frame received'))
      ws.on('message',(data,binary)=>{
        if (closed || active!==ws) return
        try {
          completed()
          if (!checkHeartbeat()) return
          if (binary) { history.add('malformed'); throw Error('OCPP text required') }
          let frame
          try { frame=JSON.parse(data.toString()) }
          catch (error) { history.add('malformed'); throw error }
          if (pingAt!==undefined) {
            oneReply=!messageAfterPing && !station.transportUncertain && traffic.readReply(frame,station.clock())
            messageAfterPing=true
          }
          traffic.incoming(frame)
          lastMessageAt=station.clock()
          if (Array.isArray(frame) && frame[0]===2 && frame[2]!=='BootNotification') returning()
          const duplicate=frame[0]===2 && station.replies.has(frame[1])
          if (!station.verified) identify.receive(frame,duplicate)
          if (native.defer(frame)) return
          const prior=station.last
          const previousSession=station.transaction
          const knownBefore=previousSession || station.issued
          const waitingForEnd=station.queuedEnd
          const pending=station.pending
          const replay=duplicate && frame[2]==='MeterValues'
          const reply=dispatch(frame)
          if(!previousSession && station.transaction?.inferred && !knownBefore)
            log.info(station.read().meterBacked?
              'Current session confirmed by advancing connector meters. Connector status pending.':
              'Current session confirmed by recurring meters and a dated connector report.')
          if (reply) send(reply)
          // Only a new, accepted CALL can prompt another mode read.
          native.receive(frame,duplicate || (frame[0]===2 && reply?.[0]!==3))
          poll.receive(frame,reply,duplicate)
          if(!replay) meters.receive(frame,reply)
          if(resume.receive(frame,reply,duplicate)===true)stopRefreshAt=station.clock()+600
          if(waitingForEnd && frame[0]===2 && frame[2]==='StopTransaction' &&
              !station.hold && station.justStopped && station.history?.ended[0]===waitingForEnd.id) {
            traffic.ended(frame[3].reason)
            log.info('Queued session end matched after identification. Waiting for fresh status.','end-reconciled')
          }
          if(waitingForEnd && frame[0]===2 && frame[2]==='StatusNotification' &&
              !station.hold && station.justStopped && station.history?.ended[0]===waitingForEnd.id) {
            log.info('Charger repeatedly reported no active session. Retired the saved session.','idle-reconciled')
            stopRefreshAt=station.clock()+600
          }
          if(!previousSession && station.transaction?.recovered && !station.read().meterBacked && knownBefore)
            log.info('Previously confirmed session matched a fresh meter report.','session-recovered')
          if (station.last || !station.justStopped) stopRefreshAt=undefined
          if (!knownBefore && station.justStopped && !station.last && frame[0]===2 &&
              frame[2]==='StopTransaction' && stopRefreshAt===undefined)
            stopRefreshAt=station.clock()+600
          if (knownBefore && station.justStopped && !station.transaction && !station.issued &&
              frame[0]===2 && frame[2]==='StopTransaction') {
            log.info('Session stop confirmed.')
            // OCPP reason is optional and supplied by the peer. Log only
            // known categories. A reported reason never authorizes a restart.
            const reason=frame[3].reason
            traffic.ended(reason)
            if (['EmergencyStop','EVDisconnected','HardReset','Local','Other','PowerLoss',
              'Reboot','Remote','SoftReset','UnlockCommand','DeAuthorized'].includes(reason))
              log.debug('Charger reported stop reason: '+reason+'.')
            if (!station.last) stopRefreshAt=station.clock()+600
          }
          if (pending && frame[0]===3 && frame[1]===pending.id) {
            if (frame[2]?.status==='Accepted')
              log.debug('Remote command acknowledged. Waiting for session confirmation.')
            else if (frame[2]?.status==='Rejected' && !pending.accepted && station.clock()<pending.deadline)
              log.warn('Station rejected remote '+(pending.type==='start'?'Start':'Stop')+'. No automatic retry.')
          }
          // Only report the validated status enum. Never print a frame,
          // identity, free-form info string or authorization material.
          if (station.last!==prior) {
            const status=station.last?.status
            if (status && status!==inspectedStatus) {
              const line=(station.manual?'Charger':'Inspection')+' · connector 1 · '+status
              if (status==='Faulted' || status==='Unavailable') log.warn(line,'connector-'+status)
              else log.debug(line)
            }
            inspectedStatus=status
          }
          if (meterRequest===frame[1] && (frame[0]===3 || frame[0]===4) &&
              (frame[0]!==3 || frame[2]?.status!=='Accepted')) {
            log.debug('Meter check unavailable.')
            meterRequest=undefined
          }
          if (!station.meterReference) mismatchWarned=false
          if (station.manual && frame[0]===2 && frame[2]==='MeterValues' && frame[3].connectorId===1 && reply?.[0]===3 && !station.transaction) {
            if (frame[3].transactionId!=null && station.meterReference && !mismatchWarned) {
              log.warn('Meter reference without a confirmed session. Checking session history.','meter-mismatch')
              mismatchWarned=true
            } else if (frame[3].transactionId==null && meterRequest)
              log.debug('Meter report lacks a transaction reference. Session remains unconfirmed.')
            // Only bounded categories generated locally. Never log measurements or IDs.
            if (!replay && station.last?.status==='SuspendedEVSE' && station.pauseCheck &&
                pauseChecks.size<8 && !pauseChecks.has(station.pauseCheck)) {
              pauseChecks.add(station.pauseCheck)
              log.debug('Post-stop display check: '+station.pauseCheck+'.')
            }
            meterRequest=undefined
          }
          if (frame[0]===2 && frame[2]==='BootNotification') {
            station.finishRead(false)
            identify.finish()
            noteBoot()
            if (!station.verified) {
              problem='identity'
              log.warn('Device verification failed. Check the local model and identity binding.','identity-mismatch')
              down('identity mismatch')
              ws.close(1008)
            } else {
              refresh(false)
            }
          }
          report()
        } catch { terminate('message processing failed') }
      })
    })
  })
  function close() {
    if (closed) return
    closed=true
    clearInterval(heartbeat)
    problem=problem==='port'?'port':'stopped'
    active?.terminate()
    station.detach()
    report()
    wss.close()
    server.close()
    for (const socket of sockets) socket.destroy()
  }
  const ready=new Promise((resolve,reject)=>{
    server.on('error',()=>{
      problem='port'
      close()
      log.error('Secure listener unavailable. Check the chosen interface and port.')
      reject(Error('Listener unavailable'))
    })
    server.listen({port:binding.port,host:binding.host,exclusive:true},()=>{
      if (closed) return server.close()
      checkExpiry()
      report()
      log.info(binding.nativeNoAuth?'Secure OCPP listener ready. Native plug and charge check enabled.':
        'Secure OCPP listener ready. No automatic charger changes.')
      resolve(server.address().port)
    })
  })
  return {station,ready,close}
}
module.exports={openServer,readBinding}
