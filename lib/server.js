'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {isIPv4}=require('node:net')
const {networkInterfaces}=require('node:os')
const {createServer}=require('node:https')
const {randomInt,randomBytes,createHash,timingSafeEqual,X509Certificate}=require('node:crypto')
const {WebSocketServer,WebSocket}=require('ws')
const {createMonitor}=require('./monitor')
const {Station}=require('./station')
const {eventLog}=require('./logging')
const {nativeMode}=require('./native')
const {pausedRecovery}=require('./paused')
const {diagnostics,connectorAt,identification}=require('./diagnostics')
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
  return {host:bindAddress,port,identity:b.identity,serial:b.serial,outletKey,hash:Buffer.from(b.passwordHash,'hex'),
    recovery:createRecovery(root,b.identity,b.serial),publishStatus:io.publishStatus,nextNativeMode,
    meterStore:io,bindingCurrent:io.current,managedCredentials:b.setupVersion===1,
    beginListener(){rememberPermits();io.beginListener()},
    hasNativeRequest:io.hasNativeRequest,readNativeGuard:io.readNativeGuard,
    writeNativeGuard:io.writeNativeGuard,ackNativeReboot:io.ackNativeReboot,
    readNativeMode:mode==='inspect'||b.setupVersion===1||b.nativeNoAuth===true,readOfflineSettings:true,
    manual:mode==='manual',allowWaitingStart:b.allowWaitingStart===true,allowedTags,
    nativeNoAuth:b.nativeNoAuth===true,allowDefaultId:b.allowDefaultId===true,consumeNativePermit,
    key:read('key'+suffix+'.pem'),cert:read('cert'+suffix+'.pem')}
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
  const log=eventLog(logger)
  binding.beginListener?.()
  const allowedPeer=localPeer(binding.host)
  const station=new Station({...binding,change,
    makeTag:()=>randomBytes(10).toString('hex').toUpperCase(),
    makeTransaction:()=>randomInt(1,2147483647)})
  const wss=new WebSocketServer({noServer:true,maxPayload:65536,perMessageDeflate:false})
  const server=createServer({key:binding.key,cert:binding.cert,minVersion:'TLSv1.2',
    requestTimeout:10000,headersTimeout:8000,handshakeTimeout:8000,maxHeaderSize:8192},
  (_,res)=>res.writeHead(404).end())
  server.maxConnections=8
  const sockets=new Set()
  let active=null, closed=false,monitor,nativeState,problem,diagnosticState,reportedRow,observedAt
  function report() {
    const state=station.read()
    if(reportedRow!==station.last) {
      reportedRow=station.last
      observedAt=connectorAt(station)
    }
    const identified=!!active && station.verified===true && !closed
    const snapshot=identified?monitor?.read():null
    onReport?.(state,snapshot?.meter??null)
    binding.publishStatus?.({...snapshot,listening:server.listening&&!closed,authenticated:!!active&&!closed,
      identified,connector:state.status,session:!!station.transaction,
      resume:state.resume,unconfirmed:state.unconfirmed,
      recovered:identified && station.transaction?.recovered===true,
      connectorAt:identified && state.status!=='Unknown'?observedAt:null,
      offlineSettings:identified?diagnosticState?.settings:null,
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
  server.on('tlsClientError',()=>{ if(!active&&!closed) { problem='tls'; report() } })
  server.prependListener('connection',socket=>{
    if (!allowedPeer(socket.remoteAddress)) socket.destroy()
  })
  server.on('connection',socket=>{
    sockets.add(socket)
    socket.once('close',()=>sockets.delete(socket))
  })
  server.on('upgrade',(req,socket,head)=>{
    function reject(code) {
      socket.once('error',()=>socket.destroy())
      socket.end('HTTP/1.1 '+code+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    }
    if (closed || !allowedPeer(socket.remoteAddress) || binding.bindingCurrent?.()===false || !authorized(req,binding)) {
      if (!active&&!closed) { problem='credentials'; report() }
      return reject('403 Forbidden')
    }
    if (active) return reject('409 Conflict')
    wss.handleUpgrade(req,socket,head,ws=>{
      active=ws
      problem=undefined
      let seconds=0, identifiedAt=0, warned=false, inspectedStatus, mismatchWarned=false, repeatedStart=false
      let pingAt, pingSecond, lastPongAt, lastMessageAt
      const pauseChecks=new Set()
      let meterRequest, stopRefreshAt
      function send(frame) {
        if (closed || active!==ws || ws.readyState!==WebSocket.OPEN || ws.bufferedAmount>131072)
          throw Error('Unreachable')
        if (frame[0]===2 && !['GetConfiguration','TriggerMessage'].includes(frame[2]) &&
            (!checkHeartbeat() || station.transportUncertain))
          throw Error('Unreachable')
        ws.send(JSON.stringify(frame),error=>{ if (error) terminate('send error') })
      }
      // A deferred card-free Start can complete after a later status report.
      // Record its outcome exactly where the station handles it. Returning a
      // saved receipt does not establish a new session or restore control.
      function dispatch(frame,heldAt) {
        const known=station.transaction || station.issued
        const reply=station.receive(frame,heldAt)
        if (station.manual && station.verified && frame[0]===2 && frame[2]==='Authorize') {
          if (reply?.[2]?.idTagInfo?.status==='Accepted') log.debug('Authorization granted.','auth-ok')
          else log.warn('Authorization declined.','auth-declined')
        }
        // The identity check already reports pre-boot retries once per kind.
        if (station.manual && station.verified && frame[0]===2 && frame[2]==='StartTransaction') {
          if (reply?.[2]?.idTagInfo?.status!=='Accepted') log.warn('Session start declined.','start-declined')
          else if (!known && station.transaction) {
            repeatedStart=false
            log.info('Session start confirmed.')
          } else if (!repeatedStart) {
            repeatedStart=true
            log.debug('Start receipt repeated. No new session was authorized.')
          }
        }
        return reply
      }
      const native=nativeMode(binding,station,send,log,dispatch)
      const resume=pausedRecovery(binding,station,send,log,native)
      const poll=diagnostics(binding,station,send,log)
      const meters=monitor=createMonitor(binding,station,send)
      const identify=identification(send,log)
      nativeState=native
      diagnosticState=poll
      function down(reason) {
        clearInterval(clock)
        if (active===ws) {
          if (!closed && reason!=='heartbeat timeout') heartbeatNote('at close')
          identify.finish(false)
          active=null
          native.down()
          nativeState=undefined
          diagnosticState=monitor=undefined
          station.detach()
          problem=problem||(closed?'stopped':'disconnected')
          report()
          // One locally chosen category per connection. Never log free-form
          // close reasons, exception text, identifiers or wire payloads.
          if (!closed) log.warn('OCPP connection closed: '+reason+'.','disconnect-'+reason)
        }
      }
      function terminate(reason) {
        down(reason)
        ws.terminate()
      }
      function heartbeatNote(event) {
        const now=station.clock()
        const age=at=>!Number.isFinite(at)?'none':now<at?'unknown':
          now-at<15000?'<15s':now-at<30000?'15-29s':'30s+'
        log.debug('WebSocket heartbeat '+event+' (ping '+age(pingAt)+', previous pong '+age(lastPongAt)+
          ', status reply '+age(poll.lastStatusReplyAt)+', inbound '+age(lastMessageAt)+').')
      }
      // An incoming frame or a Home command can beat the next timer callback
      // after a stall. Enforce the original deadline on each of these paths.
      function checkHeartbeat(pong=false) {
        if (pingAt===undefined) return true
        const elapsed=station.clock()-pingAt
        const age=Math.max(elapsed,(seconds-pingSecond)*1000)
        if (elapsed<0 || age>=(station.verified?30000:15000)) {
          heartbeatNote('expired')
          terminate('heartbeat timeout')
          return false
        }
        // Only a verified connection gets the last probe. Do not move the
        // deadline or resume an interrupted command when a pong arrives.
        if (age>=15000 && !station.transportUncertain) {
          station.suspendWrites()
          meters.cancelWrites()
          report()
          log.warn('Charger heartbeat delayed. New commands and settings changes are paused.','heartbeat-delayed')
          heartbeatNote('delayed')
          if (!pong) ws.ping()
        }
        return true
      }
      // Refresh connector status even if the physical state has not changed.
      // An Accepted refresh or a WebSocket pong cannot renew status by itself.
      const clock=setInterval(()=>{
        if (closed || active!==ws) return
        try {
          seconds++
          station.tick()
          if (!station.verified && !identify.tick(seconds)) return terminate('identity timeout')
          if (!checkHeartbeat()) return
          if (seconds%15===0 && pingAt===undefined) {
            pingAt=station.clock()
            pingSecond=seconds
            ws.ping()
          } else if (pingAt!==undefined && !station.transportUncertain && seconds%15===8) {
            ws.ping()
          }
          if (!station.verified) return
          native.tick()
          resume.tick(native.busy || poll.busy || meters.busy || native.waitingForCable)
          // A matched StopTransaction retires the old active reading. Some
          // stations wait for a query before reporting the idle connector.
          // Ask once within the Home write deadline. Only the actual
          // notification can complete the write.
          const stopped=stopRefreshAt!==undefined && station.clock()>=stopRefreshAt &&
            station.justStopped && !station.last && (!station.pending || station.pending.accepted)
          // Optional mode reads must not delay the 10 s idle connector poll.
          const probe=poll.tick({busy:(native.busy && !native.refreshing) || resume.busy,
            meterBusy:meters.busy,stopped,waitingForCable:native.waitingForCable})
          if (probe) meterRequest=probe
          meters.tick(!!probe || native.busy || resume.busy || poll.busy || stopped || native.waitingForCable)
          if (!native.busy && stopped) stopRefreshAt=undefined
          if (!probe && !stopped && !poll.busy && !resume.busy && !meters.busy && !poll.justPolled)
            native.refreshIdle()
          const state=station.read()
          // Start the initial warning delay at verified boot. A long identity
          // handshake alone says nothing about a missing connector report.
          if (state.status==='Unknown' && !state.stopDisplay) {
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
      station.paused=resume
      report()
      ws.on('pong',payload=>{
        // TeltoCharge uses empty control frames. A pong is a liveness hint
        // only on this connection with a ping outstanding. It supplies no
        // charger observation, permission, transaction or command receipt.
        if (closed || active!==ws || ws.readyState!==WebSocket.OPEN || pingAt===undefined || payload.length) return
        try {
          if (!checkHeartbeat(true)) return
          if (station.transportUncertain) {
            log.info('Charger heartbeat recovered.','heartbeat-recovered')
            heartbeatNote('recovered')
          }
          pingAt=undefined
          lastPongAt=station.clock()
          if (station.transportUncertain) {
            station.transportUncertain=false
            station.publish()
            report()
          }
        } catch { terminate('heartbeat check failed') }
      })
      ws.on('error',()=>terminate('socket error'))
      ws.on('close',code=>down(code===1006?'transport closed':'close frame received'))
      ws.on('message',(data,binary)=>{
        if (closed || active!==ws) return
        try {
          if (!checkHeartbeat()) return
          if (binary) throw Error('OCPP text required')
          const frame=JSON.parse(data.toString())
          lastMessageAt=station.clock()
          const duplicate=frame[0]===2 && station.replies.has(frame[1])
          if (!station.verified) identify.receive(frame,duplicate)
          if (native.defer(frame)) return
          const prior=station.last
          const previousSession=station.transaction
          const knownBefore=previousSession || station.issued
          const pending=station.pending
          const replay=duplicate && frame[2]==='MeterValues'
          const reply=dispatch(frame)
          if (reply) send(reply)
          native.receive(frame)
          poll.receive(frame)
          if(!replay) meters.receive(frame,reply)
          if(resume.receive(frame,reply,duplicate)===true)stopRefreshAt=station.clock()+600
          if(!previousSession && station.transaction?.recovered)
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
          if (station.manual && frame[0]===2 && frame[2]==='MeterValues' && reply?.[0]===3 && !station.transaction) {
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
            identify.finish(true)
            if (!station.verified) {
              problem='identity'
              log.warn('Device verification failed. Check the local model and identity binding.','identity-mismatch')
              down('identity mismatch')
              ws.close(1008)
            } else {
              poll.boot()
              meters.boot()
              meterRequest=undefined
              stopRefreshAt=undefined
              native.boot()
              resume.boot()
              identifiedAt=seconds
              log.info('TeltoCharge identified. Waiting for connector status.','identified')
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
