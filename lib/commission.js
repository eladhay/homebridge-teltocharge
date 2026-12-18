'use strict'

// The UI process never opens a charger socket. Its only command channel is a
// time-limited, revision-bound consent record consumed by the verified bridge.
const fs=require('node:fs')
const {join}=require('node:path')
const {createHash,randomBytes}=require('node:crypto')

const digest=raw=>createHash('sha256').update(raw).digest('hex')
const nonce=()=>randomBytes(16).toString('hex')
const validChange=(from,to)=>['01','12','21','10'].includes(from+to) &&
  [from,to].every(v=>['0','1','2'].includes(v))
const fail=code=>{throw Object.assign(Error(code),{code})}
const safe=s=>s.uid===process.getuid() && (s.mode & 0o077)===0
const recent=(time,limit=15000)=>Number.isSafeInteger(time) && Date.now()>=time && Date.now()-time<=limit
const REQUEST='native-request.json', GUARD='native-guard.json', ACK='native-ack.json'
const LIVE='live.json', ORIGINAL='original-mode.json'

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
      fs.writeFileSync(fd,JSON.stringify(data))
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
function sanitized(live) {
  const n=live?.native
  return {
    listening:live.listening===true,authenticated:live.authenticated===true,identified:live.identified===true,
    connector:connectors.includes(live.connector)?live.connector:'Unknown',
    session:live.session===true,canStop:live.canStop===true,canStart:live.canStart===true,
    pending:live.pending===true,uncertain:live.uncertain===true,
    nativeActive:live.nativeActive===true,
    error:['port','identity','credentials','tls','disconnected','stopped'].includes(live.error)?live.error:null,
    native:{
      value:['0','1','2'].includes(n?.value)?n.value:null,
      verified:n?.verified===true,readOnly:typeof n?.readOnly==='boolean'?n.readOnly:null,
      rebootRequired:n?.rebootRequired===true,writeAttempted:n?.writeAttempted===true,
      state:['checking','verified','writing','verifying','failed','rebootRequired'].includes(n?.state)?n.state:'off'
    }
  }
}
function bridgeFiles(dir,revision) {
  const {load,put,remove}=files(dir)
  const current=()=>{
    try{return load('connection.json')===revision}
    catch{return false}
  }
  let last,heartbeat=0
  function publishStatus(input) {
    try {
      const data=sanitized(input)
      const stamp=JSON.stringify(data)
      if(last===stamp && recent(heartbeat,5000)) return
      if(!current()) return
      const at=Date.now()
      put(LIVE,{revision,at,...data},true)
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
    return q && q.revision===revision && recent(q.at,300000) && validChange(q.from,q.to) && current()?q:null
  }
  // Capture the original device value before making an owner-approved change.
  function claim(from,to) {
    const q=request()
    if(!q || q.from!==from || q.to!==to || readNativeGuard())return false
    const live=load(LIVE)
    if(!live || live.revision!==revision || !recent(live.at) || live.connector!=='Available' ||
        !live.identified || live.session || live.uncertain || live.pending)return false
    if(!load(ORIGINAL))put(ORIGINAL,{value:from})
    remove(REQUEST)
    return true
  }
  return {current,publishStatus,readNativeGuard,writeNativeGuard,ackNativeReboot,request,claim,
    hasNativeRequest:()=>!!request()}
}

function readCommission(storage,state) {
  const blank={live:null,queued:null,guard:null,original:null}
  if(!state.configured)return blank
  const {load}=files(join(storage,'teltocharge'))
  const l=load(LIVE),q=load(REQUEST),g=load(GUARD),o=load(ORIGINAL)
  const live=l && l.revision===state.revision && recent(l.at)?{...sanitized(l),at:l.at}:null
  const original=['0','1','2'].includes(o?.value)?o.value:null
  return {live,original,
    queued:q?{expired:!recent(q.at,300000),to:validChange(q.from,q.to)?q.to:null}:null,
    guard:g?{from:g.from,to:g.to,acknowledged:load(ACK)?.token===g.token && recent(load(ACK)?.at,300000)}:null}
}

function commission(storage,state,operation,payload) {
  if(!state.configured || payload.confirm!==true || state.revision!==payload.revision)fail('STALE')
  const {load,put,remove}=files(join(storage,'teltocharge'))
  if(load('connection.json')!==state.revision)fail('STALE')
  const {live,guard,queued}=readCommission(storage,state)
  if(operation==='cancel') {
    if(!queued || guard)fail('STALE')
    remove(REQUEST)
    return
  }
  if(!live?.listening || !live.authenticated || !live.identified || live.connector!=='Available' ||
      live.session || live.pending || live.uncertain || state.mode!=='manual' || !state.nativeNoAuth)
    fail('NEED_AVAILABLE')
  const actual=live.native.value
  if(operation==='ack') {
    if(!guard || !live.native.rebootRequired || payload.actual!==actual ||
        ![guard.from,guard.to].includes(actual) || payload.rebootConfirmed!==true)fail('REBOOT')
    const g=load(GUARD)
    if(!g || g.revision!==state.revision)fail('STALE')
    put(ACK,{token:g.token,revision:g.revision,actual,at:Date.now()},true)
    return
  }
  if(operation!=='request' || guard || state.blocked || queued || !state.allowDefaultId ||
      !live.native.verified || live.native.readOnly!==false || live.native.writeAttempted ||
      payload.from!==actual || !validChange(actual,payload.to) || payload.allowCableAccess!==true) fail('CHECK_MODE')
  put(REQUEST,{revision:state.revision,at:Date.now(),from:actual,to:payload.to})
}
module.exports={bridgeFiles,commission,readCommission,digest}
