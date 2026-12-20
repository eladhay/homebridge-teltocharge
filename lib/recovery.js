'use strict'

// Owner-private records scoped to the authenticated station. The digests
// catch accidental corruption or reuse for a different binding. File ownership
// is the trust boundary. Neither file is a command queue or an authorization.
const fs=require('node:fs')
const {join}=require('node:path')
const {createHash,randomBytes}=require('node:crypto')
const {O_RDONLY,O_NOFOLLOW,O_NONBLOCK,O_CREAT,O_EXCL,O_WRONLY}=fs.constants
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

function createRecovery(dir,identity,serial) {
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
  function replace(name,state,checksum) {
    const temp=join(dir,'.'+name+'-'+randomBytes(16).toString('hex'))
    const fd=fs.openSync(temp,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0o600)
    try {
      try {
        fs.writeFileSync(fd,JSON.stringify({version:1,...state,digest:checksum})+'\n')
        fs.fsyncSync(fd)
      } finally { fs.closeSync(fd) }
      fs.renameSync(temp,join(dir,name+'.json'))
    } catch (error) {
      try { fs.unlinkSync(temp) } catch {}
      throw error
    }
  }
  function load(expectedSerial=serial) {
    requireState(serial===expectedSerial)
    const data=read('session',MAX_RECORD_BYTES)
    if (!data) return null
    const state=record(data)
    requireState(data.digest===digest(state))
    return state
  }
  function save(input) {
    const state=record(input)
    // Never replace foreign, malformed or shared files.
    load()
    replace('session',state,digest(state))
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
  return {load,save,receipt,homeTagKey,loadHistory,saveHistory,readHistory}
}
module.exports={createRecovery}
