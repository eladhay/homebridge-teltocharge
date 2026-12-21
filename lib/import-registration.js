'use strict'

// Offline, explicit migration only. An old live report has no publisher
// version. The operator must independently verify a private backup from a
// build that identified only after accepting BootNotification, and rule out
// any later identity failure. No service or setup route invokes this tool.
const fs=require('node:fs')
const {isAbsolute,join}=require('node:path')
const {withSetupLock}=require('./setup')
const {readBinding}=require('./server')
const {verifyCertificates}=require('./certificates')
const {digest}=require('./commission')
const {O_RDONLY,O_NOFOLLOW,O_NONBLOCK}=fs.constants
const maxAge=48*3600000
const owned=st=>st.uid===process.getuid()
const exists=file=>!!fs.lstatSync(file,{throwIfNoEntry:false})

function check(ok) {
  if (!ok) throw Error('Registration evidence rejected')
}
function folder(storage,backup) {
  check(isAbsolute(storage))
  const parent=fs.lstatSync(storage)
  check(parent.isDirectory() && owned(parent) && !(parent.mode&(backup?0o077:0o022)))
  const dir=join(storage,'teltocharge'), stat=fs.lstatSync(dir)
  check(stat.isDirectory() && owned(stat) && (stat.mode&0o7777)===0o700)
  for (const name of ['station','native-guard','native-request','meter-request',
    'enable-no-auth','try-default-id','restore-no-auth'])
    check(!exists(join(dir,name+'.json')))
  return {dir,stat}
}
function read(dir,name) {
  const fd=fs.openSync(join(dir,name),O_RDONLY|O_NOFOLLOW|O_NONBLOCK)
  try {
    const st=fs.fstatSync(fd)
    check(st.isFile() && owned(st) && st.nlink===1 && (st.mode&0o7777)===0o600 &&
      st.size>0 && st.size<=65536)
    const data=fs.readFileSync(fd)
    check(data.length===st.size)
    return data
  } finally { fs.closeSync(fd) }
}

function migrate(action,storage,backup) {
  check(action==='--check' || action==='--import')
  const install=action==='--import'
  function run() {
    const current=folder(storage,false), prior=folder(backup,true)
    check(current.stat.dev!==prior.stat.dev || current.stat.ino!==prior.stat.ino)
    function identical(name) {
      const data=read(current.dir,name)
      check(data.equals(read(prior.dir,name)))
      return data
    }
    const raw=identical('connection.json'),revision=digest(raw)
    const {mode,port,bindAddress,tlsSlot,setupVersion,chargerProfile}=JSON.parse(raw)
    check(chargerProfile===undefined)
    check(mode==='manual' && (setupVersion===undefined || setupVersion===1))
    const binding=readBinding(storage,{mode,port,bindAddress})
    const suffix=(tlsSlot?'-'+tlsSlot:'')+'.pem'
    const key=identical('key'+suffix),cert=identical('cert'+suffix)
    check(binding.key.equals(key) && binding.cert.equals(cert))
    const pem='root'+suffix
    const root=setupVersion===1 || exists(join(current.dir,pem)) || exists(join(prior.dir,pem))
      ? identical(pem) : undefined
    verifyCertificates({key,cert,root:setupVersion===1?root:undefined},bindAddress)

    const old=JSON.parse(read(prior.dir,'live.json'))
    const live=JSON.parse(read(current.dir,'live.json'))
    const now=Date.now()
    for (const l of [old,live]) {
      check(l.revision===revision && typeof l.listener==='string' && /^[0-9a-f]{32}$/.test(l.listener) &&
        Number.isSafeInteger(l.at) && l.at>0 && l.at<=now && now-l.at<maxAge)
    }
    check(old.at<live.at && old.listener!==live.listener && old.listening===true &&
      old.authenticated===true && old.identified===true && old.error===null &&
      !Object.hasOwn(old,'recognized') && !Object.hasOwn(old,'unconfirmed') &&
      old.session===false && old.pending===false && old.uncertain===false &&
      old.canStop===false && old.canStart===false && !old.reporting?.busy &&
      !old.native?.rebootRequired && old.connector==='Available' &&
      Number.isSafeInteger(old.connectorAt) && old.connectorAt>0 && old.connectorAt<=old.at &&
      old.at-old.connectorAt<=15000 && now-old.connectorAt<=maxAge)
    check([null,'disconnected','stopped'].includes(live.error) && !live.recognized &&
      binding.bindingCurrent() && raw.equals(read(current.dir,'connection.json')))
    if (!install) return
    check(live.error==='stopped' && live.listening===false && live.authenticated===false &&
      live.identified===false && live.pending===false)
    // This timestamp describes a prior accepted observation, never a fresh
    // boot. Only the exclusive identity record is written. No command data.
    const record=binding.recovery.recognition
    record.importObservation(old.at)
    check(record.matches(Date.now()))
  }
  return install?withSetupLock(storage,run):run()
}

if (require.main===module) {
  const args=process.argv.slice(2)
  try {
    check(args.length===3)
    migrate(...args)
    console.log(args[0]==='--check'?'Registration evidence checked. No changes made.':
      'Prior registration imported. Verify fresh charger reports before using Home.')
  } catch {
    console.error('Registration migration failed. Verify the private backup, matching profile and stopped child.')
    process.exitCode=1
  }
}
module.exports={migrate}
