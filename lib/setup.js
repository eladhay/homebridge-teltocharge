'use strict'
const fs=require('node:fs')
const os=require('node:os')
const {isIPv4}=require('node:net')
const {join,isAbsolute}=require('node:path')
const {randomBytes,createHash}=require('node:crypto')
const {issueCertificate,verifyCertificates}=require('./certificates')
const {isGeneric,validLabel,validPasswordFormat,validProfile}=require('./profile')

class SetupError extends Error {
  constructor(code) { super(code); this.code=code }
}
function check(ok,code) { if (!ok) throw new SetupError(code) }
function safe(fn,code='STORAGE') {
  try { return fn() }
  catch (e) { throw e instanceof SetupError ? e : new SetupError(code) }
}
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const nonce=()=>randomBytes(16).toString('hex')
const exists=file=>fs.lstatSync(file,{throwIfNoEntry:false})!==undefined
const owned=st=>st.uid===process.getuid()
const validId=x=>typeof x==='string' && /^[a-z0-9_-]{1,25}$/i.test(x)
const basename='teltocharge'
const flags=['nativeNoAuth','allowDefaultId','allowWaitingStart']
const permits=['enable-no-auth.json','try-default-id.json','restore-no-auth.json',
  'native-request.json','native-guard.json']
const history=['session.json','original-mode.json','native-ack.json','native-permit-used.json',
  'default-id-used.json','restore-no-auth-used.json']

function storageDir(storage) {
  check(typeof process.getuid==='function' && isAbsolute(storage),'STORAGE')
  const st=fs.lstatSync(storage)
  check(st.isDirectory() && owned(st) && !(st.mode&0o022),'STORAGE')
}

// Shared with the UI's native request writer. Only synchronous callbacks may
// hold the lock. Never break an existing lock based on elapsed time.
function withSetupLock(storage,fn) {
  const lock=safe(()=>{
    storageDir(storage)
    const path=join(storage,'.teltocharge-setup.lock')
    try { fs.mkdirSync(path,{mode:0o700}) }
    catch (e) { if (e.code==='EEXIST') throw new SetupError('BUSY'); throw e }
    return path
  })
  try { return fn() }
  finally { safe(()=>fs.rmdirSync(lock)) }
}

function readFile(path) {
  const st=fs.lstatSync(path,{throwIfNoEntry:false})
  check(st,'INCOMPLETE')
  check(st.isFile() && owned(st) && st.nlink===1 && (st.mode&0o7777)===0o600 &&
    st.size>0 && st.size<=65536,'UNSAFE_FILE')
  const fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
  try {
    const current=fs.fstatSync(fd)
    check(current.dev===st.dev && current.ino===st.ino,'UNSAFE_FILE')
    return fs.readFileSync(fd)
  } finally { fs.closeSync(fd) }
}

function writeNew(file,bytes) {
  check(!exists(file),'OCCUPIED')
  const fd=fs.openSync(file,'wx',0o600)
  try {
    fs.fchmodSync(fd,0o600)
    fs.writeFileSync(fd,bytes)
    fs.fsyncSync(fd)
  } catch (e) {
    fs.unlinkSync(file)
    throw e
  } finally { fs.closeSync(fd) }
}

function listAddresses(interfaces) {
  const addresses=Object.values(interfaces()).flat().filter(x=>x && !x.internal &&
    isIPv4(x.address) && isIPv4(x.netmask) && x.netmask!=='0.0.0.0' &&
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(x.address)).map(x=>x.address)
  return [...new Set(addresses)].sort()
}

// The server reads a single binding to select a matched credential set.
// Stage in a vacant slot and atomically switch the binding last. A crash
// before that point cannot strand the live binding between a key and a cert.
function files(dir,slot) {
  check([0,1,2].includes(slot),'INVALID_BINDING')
  return ['key','cert','root'].map(name=>join(dir,name+(slot?'-'+slot:'')+'.pem'))
}
function setSlot(b,slot) {
  if (slot) b.tlsSlot=slot
  else delete b.tlsSlot
}
function credentials(dir,slot,address) {
  const [key,cert,root]=files(dir,slot).map(readFile)
  const pair=safe(()=>verifyCertificates({key,cert,root},address),'INVALID_TLS')
  return {...pair,digest:sha(Buffer.concat([key,cert,root]))}
}
function validateFlags(b) {
  check(['manual','inspect'].includes(b.mode),'INVALID_MODE')
  check(flags.every(k=>b[k]===undefined || typeof b[k]==='boolean'),'INVALID_FLAGS')
  check(validProfile(b),'PROFILE')
  const tags=b.allowedTags?.length
  check(!tags || (b.mode==='manual' && !b.nativeNoAuth && !b.allowWaitingStart),'TAG_CONFLICT')
  check((b.mode==='manual' || !flags.some(k=>b[k])) &&
    (!b.allowDefaultId || b.nativeNoAuth),'INVALID_FLAGS')
}

// Only a new, explicitly approved installation can choose a different
// charger family. Label corrections never convert an existing binding.
function labels(input,generic) {
  if (!generic) {
    check(!Object.hasOwn(input,'vendor') && !Object.hasOwn(input,'model'),'PROFILE')
    return {}
  }
  const {vendor,model}=input
  check(validLabel(vendor) && validLabel(model),'LABEL')
  return {vendor,model}
}

function createSetup(storage,{networkInterfaces=os.networkInterfaces}={}) {
  const dir=join(storage,basename), binding=join(dir,'connection.json')
  const pending=()=>permits.some(name=>exists(join(dir,name)))

  function snapshot() {
    storageDir(storage)
    const addresses=safe(()=>listAddresses(networkInterfaces),'NETWORK')
    const state={configured:false,revision:'empty',addresses,address:addresses[0]||'',port:9443,
      mode:'off',identity:'',url:'',nativeNoAuth:false,allowDefaultId:false,allowWaitingStart:false,
      hasAllowedTags:false,rootAvailable:false,rootFingerprint:null,expiresAt:null,
      canRotate:false,canRollback:false,canCorrect:false,blocked:false}
    const st=fs.lstatSync(dir,{throwIfNoEntry:false})
    if (!st) return {state}
    check(st.isDirectory() && owned(st) && (st.mode&0o7777)===0o700,'UNSAFE_DIRECTORY')
    const raw=readFile(binding)
    const b=safe(()=>JSON.parse(raw.toString()),'INVALID_BINDING')
    check(b && typeof b==='object' && !Array.isArray(b),'INVALID_BINDING')
    validateFlags(b)
    const slot=b.tlsSlot??0
    const managed=b.setupVersion===1
    const paths=files(dir,slot)
    // Legacy profiles can use a DNS certificate and an external trust root.
    // Leave their private files and extra configuration fields alone.
    const pair=managed ? credentials(dir,slot,b.bindAddress) :
      safe(()=>verifyCertificates({key:readFile(paths[0]),cert:readFile(paths[1])}),'INVALID_TLS')
    safe(()=>require('./server').readBinding(storage,b),'INVALID_BINDING')
    const prev=managed && b.previousTls
    if (prev) {
      check(prev.slot!==slot && /^[0-9a-f]{64}$/.test(prev.passwordHash) &&
        (!isGeneric(b) || prev.passwordFormat===undefined || validPasswordFormat(prev.passwordFormat)) &&
        credentials(dir,prev.slot,b.bindAddress).digest===prev.digest,'INVALID_BACKUP')
    }
    const blocked=pending()
    Object.assign(state,{configured:true,revision:sha(raw),address:b.bindAddress,port:b.port,
      mode:b.mode,identity:b.identity,url:'wss://'+b.bindAddress+':'+b.port+'/ocpp/',
      ...(isGeneric(b)?{chargerProfile:b.chargerProfile,vendor:b.vendor,model:b.model,
        passwordFormat:b.passwordFormat??'text',...(prev?{previousPasswordFormat:prev.passwordFormat??'text'}:{})}:{}),
      hasAllowedTags:Boolean(b.allowedTags?.length),rootAvailable:Boolean(pair.issuer),
      rootFingerprint:pair.issuer?.fingerprint256??null,expiresAt:new Date(pair.leaf.validTo).toISOString(),
      canCorrect:managed && !blocked && !prev && b.mode==='inspect' && !b.manualHistory &&
        !history.some(name=>exists(join(dir,name))),
      canRotate:managed && !blocked,canRollback:Boolean(prev) && !blocked,blocked})
    for (const k of flags) state[k]=b[k]===true
    return {state,b,slot,pair}
  }

  function current(input) {
    const info=snapshot()
    check(info.state.revision===input.revision,'STALE')
    check(!info.state.blocked,'PENDING')
    return info
  }
  function write(input,allowed,fn) {
    return safe(()=>{
      check(input && input.confirm===true,'CONFIRM')
      check(Object.keys(input).every(k=>['confirm','revision',...allowed].includes(k)),'INVALID_INPUT')
      return withSetupLock(storage,()=>fn(current(input)))
    })
  }

  function commit(input,b,correcting=false) {
    const temp=join(dir,'.connection-'+nonce())
    writeNew(temp,JSON.stringify({...b,setupRevision:nonce()})+'\n')
    try {
      const latest=current(input)
      if (correcting) check(latest.state.canCorrect,'CORRECTION_LOCKED')
      fs.renameSync(temp,binding)
    } catch (e) {
      fs.unlinkSync(temp)
      throw e
    }
  }
  function configure(input) {
    return write(input,['mode',...flags],({b,state})=>{
      check(b,'NOT_CONFIGURED')
      if (b.setupVersion===1 && (b.mode==='manual' || input.mode==='manual')) b.manualHistory=true
      b.mode=input.mode
      for (const k of flags) if (Object.hasOwn(input,k)) {
        check(typeof input[k]==='boolean','INVALID_FLAGS')
        b[k]=input[k]
      }
      validateFlags(b)
      // An unchanged save must preserve the exact profile that scopes session
      // records. Older bindings omit false flags. Still validate every input.
      if (state.mode===b.mode && flags.every(k=>state[k]===(b[k]===true))) return current(input).state
      commit(input,b)
      return snapshot().state
    })
  }
  function correct(input) {
    return write(input,['identity','serial','vendor','model'],({b,state})=>{
      check(state.canCorrect,'CORRECTION_LOCKED')
      check(validId(input.identity) && validId(input.serial),'IDENTITY')
      const corrected=labels(input,isGeneric(b))
      // Earlier wizard profiles used their first serial as the HomeKit UUID
      // seed. Preserve it privately on correction, never for station checks.
      if (b.outletKey===undefined && b.serial!==input.serial) b.outletKey=b.serial
      commit(input,{...b,...corrected,identity:input.identity,serial:input.serial},true)
      return snapshot().state
    })
  }

  function install(input,b,slot,fresh) {
    if (Object.hasOwn(input,'passwordFormat')) {
      check(isGeneric(b) && validPasswordFormat(input.passwordFormat),'PROFILE')
      b.passwordFormat=input.passwordFormat
    }
    const paths=files(dir,slot)
    check(!paths.some(exists),'OCCUPIED')
    const material=safe(()=>issueCertificate(b.bindAddress,storage),'CERTIFICATE')
    const password=randomBytes(20),passwordHex=password.toString('hex')
    // TeltoCharge decodes its hex field. Earlier generic bindings used
    // literal text. Store a single verifier for the selected wire format.
    b.passwordHash=sha(isGeneric(b) && b.passwordFormat!=='hex'?passwordHex:password)
    setSlot(b,slot)
    current(input)
    const created=[]
    if (fresh) fs.mkdirSync(dir,{mode:0o700})
    try {
      for (const [i,value] of [material.key,material.cert,material.root].entries()) {
        writeNew(paths[i],value)
        created.push(paths[i])
      }
      credentials(dir,slot,b.bindAddress)
      if (fresh) writeNew(binding,JSON.stringify(b)+'\n')
      else commit(input,b)
    } catch (e) {
      for (const path of created) fs.unlinkSync(path)
      if (fresh) fs.rmdirSync(dir)
      throw e
    }
    const state=snapshot().state
    return {state,passwordHex,identity:state.identity,url:state.url}
  }
  function provision(input) {
    return write(input,['address','port','identity','serial','chargerProfile','experimental','vendor','model','passwordFormat'],({state})=>{
      check(!state.configured,'ALREADY_CONFIGURED')
      const {address,port,identity,serial}=input
      check(state.addresses.includes(address),'ADDRESS')
      check(Number.isInteger(port) && port>=1024 && port<=65535,'PORT')
      check(validId(identity) && validId(serial),'IDENTITY')
      const generic=isGeneric(input)
      if (generic) check(input.experimental===true,'CONSENT')
      else check(!Object.hasOwn(input,'chargerProfile') && !Object.hasOwn(input,'experimental'),'PROFILE')
      return install(input,{setupVersion:1,outletKey:randomBytes(12).toString('hex'),mode:'inspect',bindAddress:address,
        ...(generic?{chargerProfile:input.chargerProfile}:{}),...labels(input,generic),
        port,identity,serial,allowedTags:[]},0,true)
    })
  }

  // Remove only an obsolete set generated here, after commit and a fresh
  // private-file and digest check. A failure leaves the new binding intact.
  function retire(backup,b) {
    if (!backup) return
    try {
      if (credentials(dir,backup.slot,b.bindAddress).digest!==backup.digest) return
      for (const path of files(dir,backup.slot)) fs.unlinkSync(path)
    } catch { /* Never lose the only password response on a cleanup error. */ }
  }
  function rotate(input) {
    return write(input,['passwordFormat'],({state,b,slot,pair})=>{
      check(state.canRotate,'UNMANAGED')
      const old=b.previousTls
      const next=[0,1,2].find(n=>n!==slot && n!==old?.slot)
      b.previousTls={slot,passwordHash:b.passwordHash,digest:pair.digest}
      if (isGeneric(b) && b.passwordFormat!==undefined) b.previousTls.passwordFormat=b.passwordFormat
      const result=install(input,b,next,false)
      retire(old,b)
      return result
    })
  }
  function rollback(input) {
    return write(input,[],({state,b,slot,pair})=>{
      check(state.canRollback,'NO_BACKUP')
      b.passwordHash=b.previousTls.passwordHash
      if (isGeneric(b)) {
        if (b.previousTls.passwordFormat===undefined) delete b.passwordFormat
        else b.passwordFormat=b.previousTls.passwordFormat
      }
      setSlot(b,b.previousTls.slot)
      delete b.previousTls
      commit(input,b)
      retire({slot,digest:pair.digest},b)
      return snapshot().state
    })
  }
  function root() {
    return safe(()=>{
      const {pair}=snapshot()
      check(pair?.issuer,'NO_ROOT')
      return pair.issuer.toString()
    })
  }
  return {state:()=>safe(()=>snapshot().state),provision,configure,correct,root,rotate,rollback}
}

module.exports={createSetup,withSetupLock}
