'use strict'

// The UI process never opens a charger socket. Its only command channel is a
// time-limited, revision-bound consent record consumed by the verified bridge.
const fs=require('node:fs')
const {join,dirname}=require('node:path')
const {createHash,randomBytes}=require('node:crypto')
const {withSetupLock}=require('./setup')
const {isGeneric}=require('./profile')
const {cleanMeter,cleanReporting,settled}=require('./monitor')
const {offlineKeys,cleanHistory}=require('./diagnostics')

const digest=raw=>createHash('sha256').update(raw).digest('hex')
const nonce=()=>randomBytes(16).toString('hex')
const validNonce=value=>typeof value==='string' && /^[a-f0-9]{32}$/.test(value)
// The editor can refer to one displayed record without seeing its private
// token. Separate attempts for the same transition can share a timestamp.
const attempt=(kind,record)=>digest(JSON.stringify([kind,record.revision,record.from,
  record.to,record.at,record.token]))
const validChange=(from,to)=>[from,to].every(v=>['0','1','2'].includes(v)) &&
  ['01','12','21','10'].includes(from+to)
const fail=code=>{throw Object.assign(Error(code),{code})}
const safe=s=>s.uid===process.getuid() && (s.mode & 0o077)===0
const recent=(time,limit=15000)=>Number.isSafeInteger(time) && Date.now()>=time && Date.now()-time<=limit
// A bridge heartbeat does not extend the life of an old connector report.
const freshConnector=live=>recent(live?.at) && recent(live.connectorAt) && live.connectorAt<=live.at
const REQUEST='native-request.json', GUARD='native-guard.json', ACK='native-ack.json'
const METER='meter-request.json', RECORD='meter-original.json'
const LIVE='live.json', ORIGINAL='original-mode.json'
// A restored copy of a five-minute permit may already have been cancelled or
// used. Only the listener which published the report can accept the request.
const matches=(q,revision,listener)=>q && q.revision===revision && validNonce(listener) &&
  q.listener===listener && validNonce(q.token) && recent(q.at,300000) && validChange(q.from,q.to)

// Reject an ordinary copy even during the original listener's lifetime. The
// atomic link below keeps the same file identity. A backup extraction does not.
function requestFile(fd) {
  const {dev,ino,birthtimeNs}=fs.fstatSync(fd,{bigint:true})
  return digest([dev,ino,birthtimeNs].join('/'))
}

function files(dir) {
  function location(name) {
    const d=fs.lstatSync(dir)
    if (!d.isDirectory() || !safe(d)) fail('UNSAFE')
    return join(dir,name)
  }
  function load(name) {
    let fd
    try {
      fd=fs.openSync(location(name),fs.constants.O_RDONLY|fs.constants.O_NONBLOCK|fs.constants.O_NOFOLLOW)
      const st=fs.fstatSync(fd)
      if (!st.isFile() || !safe(st) || st.size>65536) fail('UNSAFE')
      const bytes=fs.readFileSync(fd)
      if(name==='connection.json')return digest(bytes)
      const data=JSON.parse(bytes.toString())
      if(!data || typeof data!=='object' || Array.isArray(data))fail('UNSAFE')
      // Keep an expired record visible and cancellable by its original attempt.
      if((name===REQUEST || name===METER) && data.file!==requestFile(fd))delete data.listener
      return data
    } catch(e) {
      if(e.code==='ENOENT') return null
      fail('UNSAFE')
    } finally { if(fd!==undefined) fs.closeSync(fd) }
  }
  function put(name,data,replace=false) {
    const dst=location(name)
    const tmp=location('.write-'+nonce())
    const fd=fs.openSync(tmp,'wx',0o600)
    try {
      fs.writeFileSync(fd,JSON.stringify(name===REQUEST||name===METER?{...data,file:requestFile(fd)}:data))
      if(name!==LIVE) fs.fsyncSync(fd)
      if (replace) fs.renameSync(tmp,dst)
      else fs.linkSync(tmp,dst)
    } finally {
      fs.closeSync(fd)
      try { fs.unlinkSync(tmp) } catch(e) { if(e.code!=='ENOENT') throw e }
    }
  }
  function remove(name) { fs.unlinkSync(location(name)) }
  return {load,put,remove}
}

// Only a small, typed subset crosses the process boundary. No frame, tag,
// password hash, private key, serial, IP of a peer or transaction ID is logged.
const connectors=['Available','Preparing','Finishing','Charging','SuspendedEV','SuspendedEVSE',
  'Faulted','Unavailable','Reserved','Unknown']
function connectorReading(live){
  const now=Date.now(),at=live.at??now,sample=live.connectorMeter
  if(!sample || live.monitoring!==true || live.reporting?.state!=='enabled' || live.reporting.busy ||
      !Number.isSafeInteger(live.connectorAt) || live.connectorAt>at || now-live.connectorAt>=120000 ||
      sample.at>at || now-sample.at>=30000 || sample.powerW!==0 ||
      !Number.isFinite(sample.energyWh) || sample.energyWh<0 ||
      Object.values(sample.phases??{}).some(row=>row?.powerW!=null && row.powerW!==0))return
  return cleanMeter(sample,now)
}
function sanitized(live) {
  const n=live?.native
  const r=live.reconnect
  const link=cleanHistory(live.link)
  const now=Date.now()
  const confirmedEnd=live.stopDisplay===true && Number.isSafeInteger(live.stopDisplayUntil) &&
    live.stopDisplayUntil>now && live.stopDisplayUntil<=(live.at??now)+90000 &&
    live.listening===true && live.authenticated===true && live.identified===true && !live.error &&
    live.connector==='Unknown' && live.connectorAt===null && live.session===false &&
    live.uncertain===false && live.pending===false && live.canStart===false && live.canStop===false &&
    !live.unconfirmed && !live.sessionMismatch && !live.meterBacked && !live.meter && !live.connectorMeter
  // This is only a description of a failed startup read on this socket.
  // Copy fixed categories only. Discard them with the first real status.
  const reconnect=live.recognized===true && live.identified===true && live.listening===true &&
    live.authenticated===true && !live.error && live.connector==='Unknown' &&
    live.canStart===false && live.canStop===false && live.pending===false &&
    live.session===false && r?.status==='rejected' && ['quiet','checking'].includes(r.phase) ?
    {status:'rejected',phase:r.phase,heartbeat:r.heartbeat===true,
      ...(r.meter==='rejected'?{meter:'rejected'}:{})} : null
  const sessionMismatch=live.sessionMismatch===true && live.uncertain===true &&
    live.session===false && live.pending===false && live.listening===true &&
    live.authenticated===true && live.identified===true && !live.error &&
    ['Charging','SuspendedEV','SuspendedEVSE'].includes(live.connector)
  const resume=sessionMismatch && live.connector==='SuspendedEVSE' && live.displayStopped===true &&
    live.canStart===true && live.canStop===false && live.nativeActive===true &&
    n?.state==='verified' && n.value==='2' && n.verified===true && !n.rebootRequired &&
    ['new','matched'].includes(live.resume)?live.resume:undefined
  const displayStopped=sessionMismatch && live.displayStopped===true && live.connector==='SuspendedEVSE' &&
    (live.canStart===false || !!resume) && live.canStop===false
  const connectorMeter=displayStopped && connectorReading(live)
  const meterBacked=live.meterBacked===true && live.session===true && live.recovered===true &&
    live.connector==='Unknown' && live.connectorAt===null && live.listening===true &&
    live.authenticated===true && live.identified===true && !live.error && !live.uncertain &&
    !live.canStart && !live.sessionMismatch && live.nativeActive===true && n?.value==='2' &&
    n.verified===true && !n.rebootRequired && Number.isSafeInteger(live.meterAt) &&
    Date.now()>=live.meterAt && Date.now()-live.meterAt<45000
  return {
    listening:live.listening===true,authenticated:live.authenticated===true,identified:live.identified===true,
    ...(live.recognized===true && live.identified===true && live.authenticated===true && !live.error?{recognized:true}:{}),
    ...(confirmedEnd?{stopDisplay:true,stopDisplayUntil:live.stopDisplayUntil}:reconnect?{reconnect}:{}),
    ...(link?{link}:{}),
    connector:connectors.includes(live.connector)?live.connector:'Unknown',
    connectorAt:Number.isSafeInteger(live.connectorAt) && live.connectorAt>0 &&
      live.connectorAt<=Date.now()?live.connectorAt:null,
    offlineSettings:Object.fromEntries(offlineKeys.map(key=>{
      const value=live.offlineSettings?.[key]
      return [key,typeof value==='boolean'?value:null]
    })),
    session:live.session===true,canStop:live.canStop===true && (!live.meterBacked || meterBacked),canStart:live.canStart===true,
    recovered:live.recovered===true && live.session===true && live.listening===true &&
      live.authenticated===true && live.identified===true && !live.error,
    pending:live.pending===true,uncertain:live.uncertain===true,
    ...(['start','stop'].includes(live.unconfirmed)?{unconfirmed:live.unconfirmed}:{}),
    sessionMismatch,
    displayStopped,
    ...(connectorMeter?{connectorMeter}:{}),
    ...(meterBacked?{meterBacked:true,meterAt:live.meterAt}:{}),
    ...(resume?{resume}:{}),
    nativeActive:live.nativeActive===true,
    monitoring:live.monitoring===true,
    meterRevision:validNonce(live.meterRevision)?live.meterRevision:null,
    reporting:cleanReporting(live.reporting),
    meter:live.monitoring===true && live.session===true && live.listening===true &&
      live.identified===true && live.authenticated===true && !live.error && !live.uncertain &&
      (['Charging','SuspendedEV','SuspendedEVSE'].includes(live.connector) ||
        (meterBacked && live.meter?.at===live.meterAt))?cleanMeter(live.meter):null,
    error:['port','identity','credentials','tls','disconnected','stopped'].includes(live.error)?live.error:null,
    native:{
      value:['0','1','2'].includes(n?.value)?n.value:null,
      verified:n?.verified===true,readOnly:typeof n?.readOnly==='boolean'?n.readOnly:null,
      rebootRequired:n?.rebootRequired===true,writeAttempted:n?.writeAttempted===true,
      state:['checking','verified','writing','verifying','failed','rebootRequired'].includes(n?.state)?n.state:'off'
    }
  }
}
function meterMatches(q,l,revision) {
  return q && q.revision===revision && validNonce(l?.listener) && q.listener===l.listener &&
    validNonce(l.meterRevision) && q.meterRevision===l.meterRevision && recent(q.at,30000) &&
    ['enable','restore'].includes(q.action)
}
function bridgeFiles(dir,revision,device) {
  const {load,put,remove}=files(dir)
  const current=()=>{
    try{return load('connection.json')===revision}
    catch{return false}
  }
  let last,heartbeat=0,listener=nonce()
  let meterRevision=nonce()
  function beginMeter(){meterRevision=nonce();last=undefined}
  function loadMeterRecord(){
    const entry=load(RECORD)
    if(!entry)return null
    if(!device || entry.device!==device || !entry.record || typeof entry.record!=='object' ||
        Array.isArray(entry.record) || JSON.stringify(entry.record).length>2048)fail('METER')
    return entry.record
  }
  function saveMeterRecord(record){
    return withSetupLock(dirname(dir),()=>{
      if(!current() || !device)fail('STALE')
      const prior=loadMeterRecord()
      if(record===null){
        if(prior)remove(RECORD)
      }else{
        if(!record || typeof record!=='object' || Array.isArray(record) ||
            JSON.stringify(record).length>2048 ||
            (prior && (record.list!==prior.list || record.interval!==prior.interval)))fail('METER')
        put(RECORD,{device,record},!!prior)
      }
    })
  }
  function takeMeterRequest(){
    if(!meterMatches(load(METER),{listener,meterRevision},revision) || !current())return null
    return withSetupLock(dirname(dir),()=>{
      const q=load(METER),l=load(LIVE)
      if(!meterMatches(q,l,revision)||meterRevision!==q.meterRevision||listener!==q.listener||
          !current()||!recent(l.at)||!settled(l)||load(GUARD)||load(REQUEST))return null
      remove(METER)
      beginMeter()
      return q.action
    })
  }
  function beginListener() {
    beginMeter()
    listener=nonce()
    last=undefined
  }
  function publishStatus(input) {
    try {
      const data=sanitized({...input,meterRevision})
      const stamp=JSON.stringify(data)
      if(last===stamp && recent(heartbeat,5000)) return
      if(!current()) return
      const at=Date.now()
      put(LIVE,{revision,listener,at,...data},true)
      last=stamp
      heartbeat=at
    } catch { /* A stale status disables commissioning, never the OCPP handler. */ }
  }
  function readNativeGuard() {
    const g=load(GUARD)
    if(g===null)return null
    if(g.revision!==revision || !validChange(g.from,g.to) || !/^[a-f0-9]{32}$/.test(g.token)) fail('UNSAFE')
    return {from:g.from,to:g.to,token:g.token}
  }
  function writeNativeGuard(g) {
    if(!current())fail('STALE')
    if(g===null) {
      if(readNativeGuard()) remove(GUARD)
    } else {
      if(!validChange(g.from,g.to) || !/^[a-f0-9]{32}$/.test(g.token))fail('INVALID')
      put(GUARD,{...g,revision})
    }
  }
  function ackNativeReboot(g,actual) {
    const a=load(ACK)
    if(!a || !current() || a.revision!==revision || a.token!==g.token || a.actual!==actual ||
        !recent(a.at,300000))return false
    remove(ACK)
    return true
  }
  function request() {
    const q=load(REQUEST)
    return matches(q,revision,listener) && current()?q:null
  }
  // Capture the original device value before making an owner-approved change.
  function claim(from,to) {
    // Serialize consumption with cancellation/replacement in the UI process.
    try {
      return withSetupLock(dirname(dir),()=>{
        const q=request()
        if(!q || q.from!==from || q.to!==to || readNativeGuard())return false
        const live=load(LIVE)
        if(!live || live.revision!==revision || live.listener!==listener ||
            !freshConnector(live) || live.connector!=='Available' ||
            live.listening!==true || live.authenticated!==true || live.identified!==true ||
            live.session || live.uncertain || live.pending)return false
        if(!load(ORIGINAL))put(ORIGINAL,{value:from})
        remove(REQUEST)
        return true
      })
    } catch(e) {
      if(e.code==='BUSY')return false
      throw e
    }
  }
  return {current,beginListener,publishStatus,beginMeter,loadMeterRecord,saveMeterRecord,takeMeterRequest,readNativeGuard,writeNativeGuard,ackNativeReboot,request,claim,
    hasNativeRequest:()=>!!request(),hasStoredRequest:()=>!!load(REQUEST)}
}

function readCommission(storage,state,report) {
  const blank={live:null,queued:null,guard:null,original:null}
  if(!state.configured)return blank
  const {load}=files(join(storage,'teltocharge'))
  const l=report===undefined?load(LIVE):report,q=load(REQUEST),g=load(GUARD),o=load(ORIGINAL)
  const live=l && l.revision===state.revision && recent(l.at)?{...sanitized(l),at:l.at}:null
  if(live && meterMatches(load(METER),l,state.revision))live.reporting.busy=true
  const original=['0','1','2'].includes(o?.value)?o.value:null
  const a=g && load(ACK)
  const validGuard=g && g.revision===state.revision && validChange(g.from,g.to) &&
    typeof g.token==='string' && /^[a-f0-9]{32}$/.test(g.token)
  return {live,original,
    queued:q?{attempt:attempt(REQUEST,q),expired:!matches(q,state.revision,l?.listener),
      to:validChange(q.from,q.to)?q.to:null}:null,
    guard:!g?null:!validGuard?{attempt:null,from:null,to:null,acknowledged:false}:
      {attempt:attempt(GUARD,g),from:g.from,to:g.to,acknowledged:!!a && a.revision===state.revision &&
        a.token===g.token && a.actual===live?.native.value && recent(a.at,300000)}}
}

function requestMeter(storage,s,p) {
  if(isGeneric(s))fail('PROFILE')
  if(!s.configured || !s.child || !s.aligned || s.mode!=='manual' || s.hostMode!=='manual')fail('VERIFY')
  if(p.confirm!==true || !['enable','restore'].includes(p.action))fail('CONSENT')
  const {load,put}=files(join(storage,'teltocharge'))
  const l=load(LIVE)
  if(load('connection.json')!==s.revision || !s.live || l?.revision!==s.revision ||
      !validNonce(l.listener) || !validNonce(l.meterRevision) || l.meterRevision!==p.meterRevision ||
      !recent(l.at))fail('STALE')
  if(!settled(l) || l.native?.rebootRequired || s.blocked || s.guard || s.queued)fail('VERIFY')
  if(l.reporting?.busy || meterMatches(load(METER),l,s.revision))fail('BUSY')
  if(p.action==='restore' && !l.reporting?.canRestore)fail('METER')
  put(METER,{action:p.action,revision:s.revision,listener:l.listener,
    meterRevision:l.meterRevision,at:Date.now()},true)
}
function commission(storage,state,operation,payload) {
  if(isGeneric(state))fail('PROFILE')
  if(!state.configured || payload.confirm!==true || state.revision!==payload.revision)fail('STALE')
  const {load,put,remove}=files(join(storage,'teltocharge'))
  if(load('connection.json')!==state.revision)fail('STALE')
  const report=load(LIVE)
  const {live,guard,queued}=readCommission(storage,state,report)
  if(operation==='cancel') {
    if(!queued || guard || payload.attempt!==queued.attempt)fail('STALE')
    remove(REQUEST)
    return
  }
  if(live?.reporting?.busy)fail('BUSY')
  if(!live?.listening || !live.authenticated || !live.identified || live.connector!=='Available' ||
      live.session || live.pending || live.uncertain || state.mode!=='manual' || !state.nativeNoAuth)
    fail('NEED_AVAILABLE')
  if(!freshConnector(live))fail('FRESH_STATUS')
  const actual=live.native.value
  if(operation==='ack') {
    if(!guard?.attempt || payload.attempt!==guard.attempt)fail('STALE')
    if(!live.native.rebootRequired || payload.actual!==actual ||
        ![guard.from,guard.to].includes(actual) || payload.rebootConfirmed!==true)fail('REBOOT')
    const g=load(GUARD)
    if(!g || g.revision!==state.revision || attempt(GUARD,g)!==payload.attempt)fail('STALE')
    put(ACK,{token:g.token,revision:g.revision,actual,at:Date.now()},true)
    return
  }
  if(operation!=='request' || !validNonce(report.listener) || guard || state.blocked || queued || !state.allowDefaultId ||
      !live.native.verified || live.native.readOnly!==false || live.native.writeAttempted ||
      payload.from!==actual || !validChange(actual,payload.to) || payload.allowCableAccess!==true) fail('CHECK_MODE')
  put(REQUEST,{revision:state.revision,listener:report.listener,at:Date.now(),from:actual,to:payload.to,token:nonce()})
}
module.exports={bridgeFiles,commission,requestMeter,readCommission,digest,freshConnector}
