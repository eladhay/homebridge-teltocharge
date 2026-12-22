'use strict'

// Owner-private records scoped to the authenticated station. The digests
// catch accidental corruption or reuse for a different binding. File ownership
// is the trust boundary. No file is a command queue or an authorization.
const fs=require('node:fs')
const {join}=require('node:path')
const {createHash,randomBytes}=require('node:crypto')
const {O_RDONLY,O_NOFOLLOW,O_NONBLOCK,O_CREAT,O_EXCL,O_WRONLY,O_RDWR}=fs.constants
// At most 128 SHA-256 values plus the transaction, receipt and record digest.
const MAX_RECORD_BYTES=9*1024
const MAX_HISTORY_BYTES=512

function requireState(ok) {
  if (!ok) throw Error('Invalid or unsafe session recovery state')
}
function privateFile(stat) {
  requireState((stat.mode & 0o077)===0 && stat.uid===process.getuid())
}
function timestamp(value) {
  return Number.isSafeInteger(value) && value>0 && value<=8640000000000000
}
function validId(id) {
  return Number.isSafeInteger(id) && id>0 && id<=2147483647
}
function transaction({issued,stoppedAt,availableAt=null,hold}) {
  requireState(typeof hold==='boolean' && (stoppedAt===null || timestamp(stoppedAt)))
  requireState(availableAt===null || (timestamp(availableAt) && stoppedAt!==null && availableAt>=stoppedAt))
  if (issued===null) return {issued:null,stoppedAt,availableAt,hold}
  const {id,t,unsupportedStop,receipt,verifyAfter}=issued
  requireState(!hold && stoppedAt===null && validId(id) &&
    timestamp(t) && typeof unsupportedStop==='boolean')
  // Preserve the canonical bytes of older records without a receipt.
  const candidate={id,t,unsupportedStop}
  if (receipt!==undefined) {
    requireState(typeof receipt==='string' && /^[a-f0-9]{64}$/.test(receipt) && !unsupportedStop)
    candidate.receipt=receipt
  }
  if (verifyAfter!==undefined) {
    requireState(timestamp(verifyAfter) && verifyAfter>=t && receipt===undefined)
    candidate.verifyAfter=verifyAfter
  }
  return {issued:candidate,stoppedAt:null,hold:false}
}

function record(input) {
  const state=transaction(input)
  // Missing in older records. Keep their canonical representation intact.
  const {homeTags}=input
  if (homeTags!==undefined) {
    requireState(Array.isArray(homeTags) && homeTags.length>0 && homeTags.length<=128 &&
      homeTags.every(key=>typeof key==='string' && /^[a-f0-9]{64}$/.test(key)) &&
      new Set(homeTags).size===homeTags.length)
    state.homeTags=homeTags
  }
  return state
}

// Store only bridge-assigned IDs and an opaque event fingerprint. Missing
// ended IDs are possible if the Stop predates this optional record.
function history(input) {
  const {stop,ended,refused}=input
  requireState(Object.keys(input).length===3 && timestamp(stop) &&
    Array.isArray(ended) && ended.length<=8)
  const ids=[...ended]
  requireState(ids.every(validId) && new Set(ids).size===ids.length)
  if (refused===null) return {stop,ended:ids,refused:null}
  requireState(refused && typeof refused==='object' && Object.keys(refused).length===3)
  const {id,t,key}=refused
  requireState(validId(id) && !ids.includes(id) && timestamp(t) && t>stop &&
    typeof key==='string' && /^[a-f0-9]{64}$/.test(key))
  return {stop,ended:ids,refused:{id,t,key}}
}

function createRecovery(dir,identity,serial,profile,enrollment=profile) {
  requireState(typeof identity==='string' && !!identity && typeof serial==='string' && !!serial)
  const digest=state=>createHash('sha256').update(JSON.stringify([1,identity,serial,state])).digest('hex')
  // Match one previous event without recording a tag or frame.
  const receipt=(id,event,policy)=>digest(['StartTransaction',id,event,policy])
  // A deny list only. The random Home tag itself never goes to storage.
  const homeTagKey=tag=>digest(['RemoteStartTransaction',tag.toUpperCase()])
  function checkDirectory() {
    const stat=fs.lstatSync(dir)
    privateFile(stat)
    requireState(stat.isDirectory())
  }
  function read(name,limit) {
    checkDirectory()
    let fd
    try { fd=fs.openSync(join(dir,name+'.json'),O_RDONLY|O_NOFOLLOW|O_NONBLOCK) }
    catch (error) {
      if (error.code==='ENOENT') return null
      throw error
    }
    try {
      const stat=fs.fstatSync(fd)
      privateFile(stat)
      requireState(stat.isFile() && stat.nlink===1 && stat.size>0 && stat.size<=limit)
      const data=JSON.parse(fs.readFileSync(fd,'utf8'))
      requireState(data?.version===1)
      return data
    } finally { fs.closeSync(fd) }
  }
  function replace(name,state,checksum,createOnly=false) {
    const temp=join(dir,'.'+name+'-'+randomBytes(16).toString('hex'))
    const fd=fs.openSync(temp,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0o600)
    try {
      try {
        fs.writeFileSync(fd,JSON.stringify({version:1,...state,digest:checksum})+'\n')
        fs.fsyncSync(fd)
      } finally { fs.closeSync(fd) }
      const target=join(dir,name+'.json')
      if (createOnly) {
        // Link only into a vacant name. A concurrent boot or revocation wins.
        fs.linkSync(temp,target)
        fs.unlinkSync(temp)
      } else fs.renameSync(temp,target)
    } catch (error) {
      try { fs.unlinkSync(temp) } catch {}
      throw error
    }
  }
  // An optional end-only receipt belongs to the same held session. Older
  // versions see the original v1 hold. It can never be a Stop target.
  const endKey=(state,end)=>digest(['end-only',profile,state,readHistory(),end])
  // Optional, outside the canonical v1 state. A rollback still sees the
  // original verifyAfter boundary and no Start receipt. Old equal-time
  // disputes lack this positive provenance and cannot claim its exceptions.
  const referenceKey=state=>digest(['meter-reference',profile,enrollment,state])
  function load(expectedSerial=serial) {
    requireState(serial===expectedSerial)
    const data=read('session',MAX_RECORD_BYTES)
    if (!data) return null
    const state=record(data)
    requireState(data.digest===digest(state))
    if (data.referenceKey!==undefined) {
      if (!validScope(profile) || !validScope(enrollment) || !state.issued?.verifyAfter ||
          data.referenceKey!==referenceKey(state)) return {...state,issued:null,hold:true}
      state.issued.inferred=true
    }
    const end=data.ending
    if (profile && state.hold && end) {
      try {
        if (validId(end.id) && timestamp(end.t) && timestamp(end.until) && timestamp(end.wall) &&
            end.t<=end.until && end.until<=end.wall && ['Preparing','Finishing'].includes(end.status) &&
            Number.isSafeInteger(end.floor) && end.floor>=0 && end.floor<=end.until &&
            endKey(state,end)===data.endKey) state.ending=end
      } catch { /* A missing or changed history leaves the ordinary hold. */ }
    }
    return state
  }
  function save(input,ending) {
    const state=record(input)
    // Never replace foreign, malformed or shared files.
    load()
    const checksum=digest(state)
    if (input.issued?.inferred) {
      requireState(validScope(profile) && validScope(enrollment) && state.issued?.verifyAfter)
      state.referenceKey=referenceKey(state)
    }
    if (profile && ending && state.hold) {
      const {id,t,until,wall,status,floor}=ending
      // Keep the stricter restriction in the authenticated end record.
      // Older readers compare the exact fields and retain the hold.
      const end={id,t,until,wall,status,floor,...(ending.bootOnly?{bootOnly:true}:{}),
        ...(ending.exactOnly?{exactOnly:true}:{})}
      state.endKey=endKey(state,end)
      state.ending=end
    }
    replace('session',state,checksum)
  }
  // Preserve the v1 session bytes for rollback. Only the caller's exact
  // stoppedAt can select a history, never the most recent file by itself.
  function readHistory() {
    const data=read('history',MAX_HISTORY_BYTES)
    if (!data) return null
    const {version,digest:checksum,...input}=data
    const state=history(input)
    requireState(checksum===digest(['history',state]))
    return state
  }
  function loadHistory(stop) {
    try {
      const state=readHistory()
      return state && state.stop===stop ? state : null
    } catch { return null }
  }
  function saveHistory(input) {
    const state=history(input)
    readHistory()
    replace('history',state,digest(['history',state]))
  }
  // Remember one denial for duplicate detection only. A rejected event
  // without a witnessed Stop must never become a matched history receipt.
  const validScope=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value)
  const refusalKey=state=>digest(['refusal',profile,enrollment,state])
  function refusal(input) {
    requireState(validScope(profile) && validScope(enrollment) && input &&
      typeof input==='object' && !Array.isArray(input) && Object.keys(input).length===3)
    const {id,t,key}=input
    requireState(validId(id) && timestamp(t) && validScope(key))
    return {id,t,key}
  }
  function checkedRefusal() {
    const data=read('refusal',512)
    if (!data) return null
    const {version,digest:checksum,...input}=data
    const state=refusal(input)
    requireState(checksum===refusalKey(state))
    return state
  }
  function readRefusal() {
    try { return checkedRefusal() }
    catch { return null }
  }
  function saveRefusal(input) {
    const state=refusal(input)
    checkedRefusal()
    replace('refusal',state,refusalKey(state))
  }
  // One replaceable timestamp, separate from the rollback-compatible v1
  // journal. A prior sample may veto an older end but grants no control.
  const meterKey=({id,t},at)=>digest(['sample-time',id,t,at])
  function meterTime(tx) {
    const saved=read('meter-time',512)
    return saved && timestamp(saved.at) && saved.at>=tx.t &&
      saved.digest===meterKey(tx,saved.at)?saved.at:0
  }
  function noteMeter(tx,at) {
    requireState(validId(tx.id) && timestamp(tx.t) && timestamp(at) && at>=tx.t)
    const saved=load()?.issued
    requireState(saved?.id===tx.id && saved.t===tx.t)
    if (at>meterTime(tx)) replace('meter-time',{at},meterKey(tx,at))
  }
  // Registration belongs to the station and its credentials. A cable session,
  // a Home tap or an ordinary reconnect never creates or extends it.
  const previousStamp=at=>digest(['station',profile,at])
  const stamp=(source,at)=>digest(['registration',enrollment,source,at])
  function enrolled(saved) {
    if (saved?.version!==1 || !timestamp(saved.at)) return false
    // Preview 4 only wrote an enrollment on a real, accepted Boot. Its
    // older, stricter digest has to match the complete original profile.
    if (Object.keys(saved).length===3) return saved.digest===previousStamp(saved.at)
    return Object.keys(saved).length===4 && ['boot','legacy-observation'].includes(saved.source) &&
      saved.digest===stamp(saved.source,saved.at)
  }
  // A failed atomic rename must not leave a reusable identity. Never unlink
  // the name: even a torn denial record must continue blocking imports.
  // Only this negative transition may invalidate a verified file in place.
  function revokeInPlace(state,checksum) {
    checkDirectory()
    const file=join(dir,'station.json'), before=fs.lstatSync(file,{throwIfNoEntry:false})
    if (before) {
      privateFile(before)
      requireState(before.isFile() && before.nlink===1 && before.size<=512)
    }
    const flags=before?O_RDWR:O_WRONLY|O_CREAT|O_EXCL
    const fd=fs.openSync(file,flags|O_NOFOLLOW|O_NONBLOCK,0o600)
    try {
      const stat=fs.fstatSync(fd)
      privateFile(stat)
      requireState(stat.isFile() && stat.nlink===1 && stat.size<=512)
      if (before) {
        requireState(before.dev===stat.dev && before.ino===stat.ino &&
          enrolled(JSON.parse(fs.readFileSync(fd,'utf8'))))
        fs.ftruncateSync(fd,0)
        fs.fsyncSync(fd)
      }
      const bytes=Buffer.from(JSON.stringify({version:1,...state,digest:checksum})+'\n')
      requireState(fs.writeSync(fd,bytes,0,bytes.length,0)===bytes.length)
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    requireState(read('station',512)?.digest===checksum)
  }
  const recognition=validScope(profile) && validScope(enrollment) ? {
    matches(now) {
      try {
        const saved=read('station',512)
        return enrolled(saved) && timestamp(now) && now>=saved.at
      } catch { return false }
    },
    remember(at) {
      requireState(timestamp(at))
      checkDirectory()
      replace('station',{at,source:'boot'},stamp('boot',at))
    },
    // Called exclusively by the operator's offline migration utility. The
    // original observation time is never represented as a new boot.
    importObservation(at) {
      const now=Date.now()
      requireState(timestamp(at) && at<=now && now-at<48*3600000)
      checkDirectory()
      replace('station',{at,source:'legacy-observation'},stamp('legacy-observation',at),true)
    },
    forget() {
      checkDirectory()
      const state={at:0,source:'revoked'},checksum=stamp('revoked',0)
      try { replace('station',state,checksum) }
      catch {
        revokeInPlace(state,checksum)
        return 'fallback'
      }
    }
  } : undefined
  return {load,save,receipt,homeTagKey,loadHistory,saveHistory,readHistory,
    readRefusal,checkedRefusal,saveRefusal,meterTime,noteMeter,recognition}
}
module.exports={createRecovery}
