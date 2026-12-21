'use strict'

// HOOBS owns its bridge configuration. This guide only uses the plugin's
// private binding and the matching listener's short-lived status report.
const {isAbsolute,resolve}=require('node:path')
const {createSetup,withSetupLock}=require('./setup')
const {readCommission,commission,freshConnector}=require('./commission')
const {simulate}=require('./simulator')

const fail=code=>{throw Object.assign(Error(code),{code})}
const check=(ok,code)=>{if (!ok) fail(code)}
const yes=value=>value?'yes':'no'
const modes=['0','1','2']
const menu=[
  'demo       Try a virtual charge without opening storage or a socket',
  'setup      Create inspection credentials for one charger',
  'form       Show the fields to save in the HOOBS client',
  'status     Check the bridge, charger and access policy',
  'phone      View the station URL, identity and public root certificate',
  'manual     Allow paired Apple Home requests after inspection',
  'inspect    Withdraw control after reviewing the wallbox settings',
  'correct    Fix the initial charger identity or serial',
  'rotate     Replace the password and TLS credentials together',
  'rollback   Restore the previous credentials',
  'card       Opt into cable access on a compatible charger',
  'request    Queue one wallbox change on the current connection',
  'cancel     Withdraw an unconsumed mode request',
  'ack        Confirm an independently verified wallbox reboot'
]

const waitingForChange='Keep this bridge running. An unclaimed request expires after five minutes or at restart. '+
  'Use status to check the result. Keep the car unplugged and never retry an uncertain write.'
const waitingForReadback='Reboot confirmation recorded. Keep the car unplugged. '+
  'Reconnect the dedicated bridge within five minutes of ack. '+
  'Run status and check the expected wallbox mode, Verified yes and Reboot required no.'

function report(s,say) {
  if (!s.configured) return say('No private profile here. Check the storage directory before choosing setup.')
  say('Private mode '+s.mode+'  |  Apple Home control allowed '+yes(s.mode==='manual')+
    '  |  Cable access enabled '+yes(s.nativeNoAuth))
  if (s.hasAllowedTags) say('Local tags are configured. Retain their original administration method.')
  if (s.allowWaitingStart) say('A prior permission for a Home request while waiting is enabled.')
  if (s.expiresAt) say('TLS server certificate expires '+s.expiresAt)
  if (s.original!==null) say('Before the first guided change attempt, the charger reported mode '+s.original+
    '. Earlier settings may differ. For rollback, check your own record from before setup.')
  if (s.queued) say(s.queued.expired?'Expired request remains. Use cancel.':
    'One mode request is pending. Use cancel to withdraw it before pickup. '+waitingForChange)
  if (s.guard) say(s.guard.acknowledged?waitingForReadback:
    'Wallbox recovery is pending. Independently verify the physical reboot and resulting mode before using ack.')
  if (s.blocked && !s.guard && !s.queued) say('An existing private permit blocks changes. Review it with the administrator.')
  const l=s.live
  if (!l) return say('No recent report for this profile. Verify storage and form fields, then check the dedicated bridge.')
  say('Listener ready '+yes(l.listening)+'  |  OCPP authenticated '+yes(l.authenticated)+
    '  |  Model and serial verified '+yes(l.identified))
  const age=at=>at?Math.floor((Date.now()-at)/1000)+' seconds ago':'unknown'
  say('Bridge update '+age(l.at)+'  |  Connector report '+age(l.connectorAt)+
    '  |  Fresh for setup '+yes(freshConnector(l)))
  say('Connector '+l.connector+'  |  Session tracked '+yes(l.session)+'  |  Pending '+yes(l.pending)+
    '  |  Uncertain '+yes(l.uncertain))
  if(l.session) say('Session recovered '+yes(l.recovered))
  say('Start available '+yes(l.canStart)+'  |  Stop available '+yes(l.canStop)+
    '  |  Cable access active '+yes(l.nativeActive))
  if (l.native.value!==null) say('Wallbox mode '+l.native.value+'  |  Verified '+yes(l.native.verified)+
    '  |  Reboot required '+yes(l.native.rebootRequired))
  say('Read-only offline settings cannot predict actual offline behavior.')
  for (const [name,value] of Object.entries(l.offlineSettings)) say('  '+name+'  '+(value===null?'unknown':yes(value)))
  if (l.error) say('Connection issue '+l.error+'. Check the local setup guide.')
}

async function demo(say) {
  const v=simulate()
  function show(step) {
    const s=v.station.read()
    say(step+'  |  '+s.status+'  |  On '+yes(s.on)+'  |  In use '+yes(s.inUse))
  }
  try {
    say('Simulation only. The car controls the schedule.')
    v.scene('waiting')
    show('12:59 AM')
    v.scene('charging')
    show('1:00 AM')
    await v.station.write(false)
    show('Stop requested')
    await v.station.write(true)
    show('Start requested')
    say('For a virtual Home outlet set Connection to demo in a new HOOBS bridge. No credentials are needed.')
  } finally { v.close() }
}

function form(s) {
  return 'In HOOBS open the dedicated bridge and its TeltoCharge plugin settings.\n'+
    'Keep the existing accessory name or use EV Charger.\n'+
    'Connection           '+s.mode+'\nBridge IPv4 address  '+s.address+
    '\nSecure OCPP port      '+s.port+'\n'+
    'Save in HOOBS. Restart that bridge if it did not restart, even when the visible fields stayed the same.\n'+
    'Run status again. Never put a serial, identity, password or PEM in the form.'
}

function available(l) {
  return l?.listening && l.authenticated && l.identified && l.connector==='Available' &&
    !l.pending && !l.uncertain && !l.session && !l.error
}

// No host settings, credentials, PINs or raw station frames are accepted as
// command-line options. The terminal adapter separates private displays from
// ordinary messages and never retains a transcript.
async function guide({ask,say,view},factory=createSetup) {
  say('HOOBS is unsupported. Use demo with a simulated station only. Never enter real charger credentials here.')
  say(menu.join('\n'))
  const action=await ask('Choose one action or press Enter to leave')
  if (!action) return
  check(menu.some(line=>line.split(' ')[0]===action),'ACTION')
  if (action==='demo') return demo(say)

  const path=await ask('Absolute storage directory for the dedicated bridge (hidden)',true)
  check(isAbsolute(path) && path===resolve(path) && path!=='/','STORAGE')
  const setup=factory(path)
  function snapshot() {
    const state=setup.state()
    check(state.chargerProfile===undefined,'PROFILE')
    return {...state,...readCommission(path,state)}
  }
  const initial=snapshot()
  report(initial,say)
  if (action==='status') return
  if (action==='setup') check(!initial.configured,'ALREADY_CONFIGURED')
  else check(initial.configured,'NOT_CONFIGURED')
  if (action==='form') return view(form(initial))
  if (action==='phone') {
    check(initial.rootAvailable,'NO_ROOT')
    const root=setup.root()
    check(setup.state().revision===initial.revision,'STALE')
    await view('Teltonika → Connectivity → OCPP\nBase URL  '+initial.url+
      '\nCharger point identity  '+initial.identity+
      '\nUse Level 2 and the saved 40 hex characters. The next screen shows the public PEM for the app.\n'+
      'SHA-256  '+initial.rootFingerprint+
      '\nKeep the vehicle unplugged. Wait for a ready listener before Save & Connect.')
    check(setup.state().revision===initial.revision,'STALE')
    return view(root.trim())
  }

  if (!['cancel','ack'].includes(action)) check(!initial.blocked,'PENDING')
  if (action==='correct') check(initial.canCorrect,'CORRECTION_LOCKED')
  if (action==='rotate') check(initial.canRotate,'UNMANAGED')
  if (action==='rollback') check(initial.canRollback,'NO_BACKUP')
  if (action==='cancel') check(initial.queued && !initial.guard,'STALE')
  if (action==='manual') check(initial.mode==='inspect','CHECK_MODE')
  if (action==='inspect' || action==='card') check(initial.mode==='manual' && !initial.hasAllowedTags,'CHECK_MODE')
  if (action==='card') check(!initial.nativeNoAuth && initial.live?.native.verified,'CHECK_MODE')

  const grants=['manual','card','request','ack'].includes(action)
  function permit(s) {
    check(s.revision===initial.revision,'STALE')
    if (action==='cancel') return
    const l=s.live
    if (grants) {
      check(available(l),'VERIFY')
      check(freshConnector(l),'FRESH_STATUS')
    }
    if (l && (l.session || l.pending || l.uncertain || (l.identified && l.connector!=='Available')))
      fail('NEED_AVAILABLE')
    if (action==='card') check(l.native.verified && l.native.value===initial.live.native.value,'STALE')
  }
  permit(initial)
  say('Only the owner or an authorized administrator may continue. Verify an authenticated HOOBS client, a dedicated TeltoCharge bridge, storage isolated to that bridge and the bridge service account.')
  say('The guide cannot verify HOOBS isolation or client access. Stop if either is unclear.')
  check(await ask('Type BRIDGE to confirm all these checks')==='BRIDGE','CONSENT')
  if (action!=='cancel') {
    say('Keep the car unplugged, stop any session independently and save a restorable backup of the bridge and original charger settings.')
    check(await ask('Type READY once unplugged and backed up')==='READY','CONSENT')
  }
  const input={confirm:true,revision:initial.revision}
  if (action==='cancel') input.attempt=initial.queued.attempt
  if (action==='setup') {
    check(initial.addresses.length,'ADDRESS')
    await view('Choose a stable private IPv4 address on the charger subnet.\n'+initial.addresses.join('\n'))
    input.address=await ask('Selected IPv4 address (hidden)',true)
    const port=await ask('Secure OCPP port, Enter for 9443')
    input.port=port && !/^\d{4,5}$/.test(port) ? NaN : Number(port||9443)
  }
  if (action==='setup' || action==='correct') {
    say('Enter the station details using 1–25 letters, digits, hyphens or underscores. Preserve the case.')
    input.identity=await ask('Charger point identity (hidden)',true)
    input.serial=await ask('Serial from Teltonika Device Info (hidden)',true)
    check(input.serial===await ask('Repeat the serial (hidden)',true),'IDENTITY')
  }
  const warnings={
    setup:'Create credentials in inspection mode. Inspection denies charging authorization.',
    correct:'Replace the station identity and serial in the initial inspection profile.',
    manual:'Grant paired Apple Home users and automations permission to start or stop real sessions.',
    inspect:'Withdraw Home and plug-in permissions. First verify any persistent wallbox mode was restored. Inspection denies charging.',
    card:'Allow anyone at the cable to charge if the verified wallbox mode permits it, including after recovery. No mode write is requested here.',
    rotate:'Replace the password, key and TLS root. Keep the old password and root. Only the immediately preceding set can be restored.',
    rollback:'Restore the previous set and discard the replacement. You need the previous password. Existing control permissions are preserved.',
    cancel:'Withdraw only the current unconsumed request. This cannot undo a completed write.',
    ack:'Acknowledge a real wallbox reboot and the actual wallbox mode. This can restore cable access after verification.',
    request:'A persistent mode change can grant anyone at the cable access or interrupt charging. Closing the guide cannot cancel it.'
  }
  say(warnings[action])
  let phrase=action.toUpperCase()
  if (action==='inspect' && initial.nativeNoAuth)
    check(await ask('Type REVIEWED after checking the original and current charger modes')==='REVIEWED','CONSENT')
  if (action==='request') {
    const native=initial.live.native
    check(initial.allowDefaultId && native.verified && native.readOnly===false &&
      modes.includes(native.value) && !native.writeAttempted,'CHECK_MODE')
    say('0 requires authorization. 1 permits cable access. 2 uses Default ID. Change only one step at a time.')
    input.from=native.value
    input.to=await ask('Change from '+input.from+' to which adjacent mode')
    check(modes.includes(input.to) && Math.abs(Number(input.to)-Number(input.from))===1,'CHECK_MODE')
    phrase+=' '+input.from+' TO '+input.to
    input.allowCableAccess=true
  }
  if (action==='ack') {
    check(initial.guard && initial.live.native.rebootRequired,'REBOOT')
    input.attempt=initial.guard.attempt
    input.actual=await ask('After the physical reboot, enter the independently verified mode')
    check(modes.includes(input.actual) && initial.live.native.value===input.actual,'REBOOT')
    input.rebootConfirmed=true
  }
  check(await ask('Type '+phrase+' to proceed')===phrase,'CONSENT')
  // Re-read after the last prompt. Confirmation must never keep a stale
  // report alive, authorize a different profile or replace an earlier request.
  if (['request','cancel','ack'].includes(action)) {
    withSetupLock(path,()=>{
      const current=snapshot()
      permit(current)
      check(JSON.stringify(current.queued)===JSON.stringify(initial.queued) &&
        JSON.stringify(current.guard)===JSON.stringify(initial.guard),'STALE')
      commission(path,current,action,input)
    })
    if (action==='cancel') return say('Unconsumed request withdrawn. Check status.')
    if (action==='ack') return say(waitingForReadback)
    return say('Request recorded for the bridge. '+waitingForChange)
  }
  permit(snapshot())
  let state
  if (action==='setup' || action==='rotate') {
    const result=action==='setup'?setup.provision(input):setup.rotate(input)
    state=result.state
    await view('Save this one-time Level 2 password in a password manager now.\n'+
      result.passwordHex+'\nUse phone for the public root. A lost password needs replacement.',true)
  } else if (action==='correct') state=setup.correct(input)
  else if (action==='rollback') state=setup.rollback(input)
  else if (action==='inspect') state=setup.configure({...input,mode:'inspect',
    nativeNoAuth:false,allowDefaultId:false,allowWaitingStart:false})
  else if (action==='manual') state=setup.configure({...input,mode:'manual'})
  else if (action==='card') state=setup.configure({...input,mode:'manual',nativeNoAuth:true,allowDefaultId:true})
  else fail('ACTION')
  say('Private profile saved. The HOOBS client settings still need your attention.')
  await view(form(state))
}

module.exports={guide}
