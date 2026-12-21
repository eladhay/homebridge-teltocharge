'use strict'
const fs=require('node:fs')
const {createSetup,withSetupLock}=require('./setup')
const {isGeneric}=require('./profile')
const {digest,commission,requestMeter,readCommission,freshConnector}=require('./commission')
const fail=code=>{throw Object.assign(Error(code),{code})}

function createOnboarding(storage,configPath,setup=createSetup(storage)) {
  // Read only this platform's block. Never send config.json or a child bridge
  // username, PIN or other plugin's options to the editor.
  function host(s) {
    let platforms
    try { platforms=JSON.parse(fs.readFileSync(configPath,'utf8')).platforms??[] }
    catch {fail('HOST')}
    if(!Array.isArray(platforms))fail('HOST')
    const blocks=platforms.filter(p=>['TeltoCharge','homebridge-teltocharge.TeltoCharge'].includes(p?.platform))
    if(blocks.length>1)fail('MULTIPLE')
    const p=blocks[0]
    // The UI can verify that opaque child metadata and unrelated settings
    // survived a host save without this service returning their contents.
    const preserved={...p}
    for(const field of ['platform','name','mode','bindAddress','port','matterOutlet'])delete preserved[field]
    const ui=platforms.filter(p=>p?.platform==='config'||p?.platform==='homebridge-config-ui-x.config')
    return {hostRevision:digest(JSON.stringify(blocks)),auth:ui.every(p=>p.auth!=='none'),
      protectedRevision:digest(JSON.stringify(preserved)),
      hostMatterOutlet:p?.matterOutlet===true,childMatter:!!p?._bridge?.matter,
      child:typeof p?._bridge?.username==='string' && /^([\da-f]{2}:){5}[\da-f]{2}$/i.test(p._bridge.username),
      aligned:p?.bindAddress===s.address && (p?.port??9443)===s.port && p?.mode===s.mode,
      hostMode:p?.mode??'off'}
  }
  function state() {
    const s=setup.state()
    const h=host(s)
    if(!h.auth)fail('LOGIN')
    return {...h,...s,...readCommission(storage,s)}
  }
  function check(input,op) {
    const s=state()
    if(!input || Array.isArray(input) || s.revision!==input.revision || s.hostRevision!==input.hostRevision)
      fail('STALE')
    if(Object.hasOwn(input,'passwordFormat') && op!=='provision' && op!=='rotate')fail('PROFILE')
    return s
  }
  function change(op,p) {
    const s=check(p,op)
    if(p.confirm!==true || p.unplugged!==true)fail('CONSENT')
    const input={revision:s.revision,confirm:true}
    // An old editor can read the latest revision yet know nothing about
    // generic controls. Require an exact profile echo before granting them.
    // The echo never selects a profile or changes the private binding.
    const genericAccess=op==='configure' && isGeneric(s)
    if(genericAccess && p.mode==='manual' && !isGeneric(p))fail('PROFILE')
    for(const key of ['chargerProfile','experimental','vendor','model']) {
      if(!Object.hasOwn(p,key))continue
      if(key==='chargerProfile' && genericAccess && isGeneric(p))continue
      if(op!=='provision' && !(op==='correct' && (key==='vendor'||key==='model')))fail('PROFILE')
      input[key]=p[key]
    }
    if((isGeneric(s) || (op==='provision' && isGeneric(p))) &&
        (p.nativeNoAuth || p.allowDefaultId || p.allowWaitingStart || Object.hasOwn(p,'allowedTags')))
      fail('PROFILE')
    const l=s.live
    if(l?.reporting?.busy)fail('BUSY')
    if(l && (l.session || l.pending || l.uncertain ||
       (l.identified && l.connector!=='Available')))fail('NEED_AVAILABLE')
    if(op==='provision' || op==='rotate') {
      if(p.backedUp!==true)fail('CONSENT')
      if(Object.hasOwn(p,'passwordFormat'))input.passwordFormat=p.passwordFormat
      const {address,port,identity,serial}=p
      const out=op==='provision'?setup.provision({...input,address,port,identity,serial}):setup.rotate(input)
      return {passwordHex:out.passwordHex,state:state()}
    }
    if(op==='correct')setup.correct({...input,serial:p.serial,identity:p.identity})
    else if(op==='rollback')setup.rollback(input)
    else if(op==='configure') {
      if(s.nativeNoAuth && (p.nativeNoAuth===false || (s.allowDefaultId && p.allowDefaultId===false)) &&
          p.restoreReviewed!==true)fail('RESTORE')
      const grants=p.mode==='manual' && (s.mode!=='manual' ||
        (p.nativeNoAuth&&!s.nativeNoAuth) || (p.allowDefaultId&&!s.allowDefaultId) ||
        (p.allowWaitingStart&&!s.allowWaitingStart))
      if(grants && (!s.child || !s.aligned || !l?.identified || !l.authenticated || !l.listening ||
          (genericAccess && l.error) ||
          l.connector!=='Available' || p.allowHome!==true || s.hostMode!==s.mode))fail('VERIFY')
      if(grants && !freshConnector(l))fail('FRESH_STATUS')
      if((p.nativeNoAuth===true || p.allowDefaultId===true) && p.allowCableAccess!==true)
        fail('CONSENT')
      if(p.allowWaitingStart===true && p.allowWaiting!==true)fail('CONSENT')
      input.mode=p.mode
      for(const k of ['nativeNoAuth','allowDefaultId','allowWaitingStart'])
        if(Object.hasOwn(p,k))input[k]=p[k]
      setup.configure(input)
    } else fail('INVALID')
    return state()
  }
  const actions={
    '/state':state,
    '/meter':p=>withSetupLock(storage,()=>{
      requestMeter(storage,check(p),p)
      return state()
    }),
    '/validate':p=>{check(p);return true},
    '/root':p=>{check(p);return setup.root()}
  }
  for(const op of ['provision','rotate','rollback','configure','correct'])
    actions['/'+op]=p=>change(op,p)
  for(const op of ['request','cancel','ack']) actions['/'+op]=p=>withSetupLock(storage,()=>{
    const s=check(p)
    if(op!=='cancel' && (!s.child || !s.aligned || s.hostMode!=='manual' || p.unplugged!==true))fail('VERIFY')
    commission(storage,s,op,p)
    return state()
  })
  return actions
}
module.exports={createOnboarding}
