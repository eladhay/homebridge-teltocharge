'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {tmpdir}=require('node:os')
const {join}=require('node:path')
const {X509Certificate}=require('node:crypto')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {createOnboarding}=require(join(root,'lib/onboarding'))
const {createSetup,withSetupLock}=require(join(root,'lib/setup'))
const {bridgeFiles,digest}=require(join(root,'lib/commission'))
const {readBinding}=require(join(root,'lib/server'))

// The real editor callbacks and binding reader share only disposable storage.
// All interface data and charger reports are synthetic. No listener is opened.
const station={address:'192.168.31.14',port:9443,identity:'Lab-CP-1',serial:'SYNTHETIC_SERIAL'}

test('The setup report exposes a recovery flag only for a known session on an identified connection',t=>{
  const {start,publish,state,writeLive}=fixture(t)
  start()
  const status={session:true,recovered:true,connector:'Charging',canStop:false}
  for(const report of [publish,writeLive]){
    report(status)
    const l=state().live
    assert.equal(l.recovered,true)
    assert.equal(l.canStop,false)
    for(const patch of [{session:false},{authenticated:false},{identified:false},{listening:false},
      {recovered:1},{recovered:undefined},{error:'disconnected'}]){
      report({...status,...patch})
      assert.equal(state().live.recovered,false)
    }
  }
  writeLive({...status,at:Date.now()-16000})
  assert.equal(state().live,null)
})
const child={username:'02:10:AA:BB:CC:99',pin:'222-33-444'}
const plugin={platform:'TeltoCharge',mode:'inspect',bindAddress:station.address,
  port:station.port,name:'Sample Charger',_bridge:child}
const ui={platform:'config',auth:'form'}
const ready={listening:true,authenticated:true,identified:true,connector:'Available'}
const grant={mode:'manual',allowHome:true}
const native={nativeNoAuth:true,allowDefaultId:true,allowCableAccess:true}
const inspectRequest={...station,backedUp:true}
const fresh=s=>({revision:s.revision,hostRevision:s.hostRevision,confirm:true,unplugged:true})
const denied=(code,fn)=>assert.throws(fn,e=>e.code===code && e.message===code)

function fixture(t) {
  const storage=fs.mkdtempSync(join(tmpdir(),'telto-onboarding-test-'))
  t.after(()=>fs.rmSync(storage,{recursive:true,force:true}))
  const host=join(storage,'config.json'),dir=join(storage,'teltocharge')
  const writeHost=(...platforms)=>fs.writeFileSync(host,JSON.stringify({
    bridge:{pin:'655-44-333'},platforms:[...platforms,{platform:'Other',token:'OTHER_PRIVATE_TOKEN'}]
  }),{mode:0o600})
  writeHost(ui,plugin)
  const setup=createSetup(storage,{networkInterfaces:()=>({
    lan:[{address:station.address,internal:false,netmask:'255.255.255.0'}]
  })})
  const api=createOnboarding(storage,host,setup)
  const state=()=>api['/state']()
  const call=(path,changes={})=>api[path]({...fresh(state()),...changes})
  const start=()=>call('/provision',inspectRequest)
  const file=name=>join(dir,name)
  const read=name=>fs.readFileSync(file(name))
  const binding=()=>JSON.parse(read('connection.json'))
  const publish=changes=>bridgeFiles(dir,state().revision).publishStatus({...ready,connectorAt:Date.now(),...changes})
  const writeLive=changes=>fs.writeFileSync(file('live.json'),JSON.stringify({
    ...ready,revision:state().revision,at:Date.now(),connectorAt:Date.now(),...changes
  }),{mode:0o600})
  return {api,call,state,start,file,binding,publish,writeLive,writeHost,storage,host}
}

function checkPrivate(value,...extra) {
  const response=JSON.stringify(value)
  for (const secret of ['OTHER_PRIVATE_TOKEN','655-44-333',child.username,child.pin,station.serial,
    'PRIVATE KEY','UNTRUSTED_TEXT','passwordHash','passwordHex','idTag','transactionId',...extra])
    assert.ok(!response.includes(secret),'Sensitive field returned to the editor')
}

test('Onboarding requires a valid host, a single platform, UI login and current host revision',t=>{
  const {api,writeHost,state,host,storage}=fixture(t)
  const initial=state()
  checkPrivate(initial)
  assert.equal(initial.child,true)
  assert.equal(initial.configured,false)
  const approved=fresh(initial)
  assert.equal(api['/validate'](approved),true)
  for (const invalid of ['broken','{"platforms":{}}']) {
    fs.writeFileSync(host,invalid)
    denied('HOST',state)
  }
  const qualified={...plugin,platform:'homebridge-teltocharge.TeltoCharge'}
  writeHost(ui,plugin,qualified)
  denied('MULTIPLE',state)
  for (const platform of ['config','homebridge-config-ui-x.config']) {
    writeHost(ui,plugin,{platform,auth:'none'})
    for (const action of Object.values(api))
      denied('LOGIN',()=>action({...approved,...inspectRequest,auth:true}))
  }
  writeHost(ui,qualified)
  assert.equal(state().hostMode,'inspect')
  assert.notEqual(state().hostRevision,approved.hostRevision)
  for (const action of Object.values(api).filter(fn=>fn!==api['/state']))
    denied('STALE',()=>action({...approved,...inspectRequest}))
  assert.deepEqual(fs.readdirSync(storage),['config.json'])
})

test('An editor can confirm protected fields after a save without receiving child credentials',t=>{
  const {state,writeHost}=fixture(t)
  const before=state()
  assert.match(before.protectedRevision,/^[a-f0-9]{64}$/)
  writeHost(ui,{...plugin,name:'Renamed',mode:'manual',port:9543,bindAddress:'192.168.31.16'})
  const after=state()
  assert.notEqual(after.hostRevision,before.hostRevision)
  assert.equal(after.protectedRevision,before.protectedRevision)
  for(const edit of [{_bridge:{...child,port:51910}},{_bridge:undefined},{custom:true}]){
    writeHost(ui,{...plugin,...edit})
    assert.notEqual(state().protectedRevision,before.protectedRevision)
    checkPrivate(state())
  }
})

test('Provision gives the password once, preserves host settings and keeps the initial grant at inspection',t=>{
  const {api,call,state,host,binding,storage,writeHost,publish}=fixture(t)
  const before=fs.readFileSync(host)
  const initial=fresh(state())
  for (const change of [{confirm:false},{unplugged:0},{backedUp:'yes'}])
    denied('CONSENT',()=>call('/provision',{...inspectRequest,...change}))
  const result=call('/provision',{...inspectRequest,...grant,...native,allowedTags:['UNTRUSTED_TEXT']})
  assert.deepEqual(Object.keys(result).sort(),['passwordHex','state'])
  assert.match(result.passwordHex,/^[a-f0-9]{40}$/)
  const hash=digest(Buffer.from(result.passwordHex,'hex'))
  assert.equal(binding().passwordHash,hash)
  assert.equal(binding().mode,'inspect')
  assert.deepEqual(binding().allowedTags,[])
  assert.equal(result.state.nativeNoAuth,false)
  assert.equal(result.state.aligned,true)
  assert.deepEqual(result.state,state())
  const ca=call('/root')
  assert.equal(new X509Certificate(ca).fingerprint256,state().rootFingerprint)
  checkPrivate([result.state,ca],hash,result.passwordHex)
  denied('STALE',()=>api['/root'](initial))
  denied('STALE',()=>api['/validate'](initial))
  assert.deepEqual(fs.readFileSync(host),before)
  writeHost(ui,{...plugin,mode:'manual',nativeNoAuth:true,allowDefaultId:true})
  assert.equal(state().mode,'inspect')
  assert.equal(state().aligned,false)
  assert.throws(()=>readBinding(storage,{...plugin,mode:'manual'}))
  assert.equal(readBinding(storage,plugin).manual,false)
  publish({})
  denied('VERIFY',()=>call('/configure',grant))
  writeHost(ui,plugin)
  const corrected=call('/correct',{identity:'Lab-CP-2',serial:'CORRECTED_PRIVATE_SERIAL'})
  assert.equal(corrected.identity,'Lab-CP-2')
  assert.equal(corrected.live,null)
  assert.equal(call('/root'),ca)
  assert.equal(binding().passwordHash,hash)
  checkPrivate(corrected,'CORRECTED_PRIVATE_SERIAL',hash,result.passwordHex)
  denied('STALE',()=>api['/configure']({...fresh(result.state),...grant}))
})

test('Manual control needs an aligned child, fresh authenticated identity and a safe connector',t=>{
  const {call,start,state,publish,writeHost,writeLive,binding,storage}=fixture(t)
  const first=start()
  const initial=state()
  denied('VERIFY',()=>call('/configure',{...grant,live:ready,child:true,aligned:true}))
  publish({})
  for (const changes of [{_bridge:undefined},{_bridge:{username:'invalid'}},
    {bindAddress:'192.168.31.15'},{port:9444},{mode:'demo'}]) {
    writeHost(ui,{...plugin,...changes})
    assert.ok(!state().child || !state().aligned)
    denied('VERIFY',()=>call('/configure',grant))
  }
  writeHost(ui,plugin)
  for (const changes of [{at:Date.now()-30000},{at:Date.now()+60000},{revision:'unrelated'}]) {
    writeLive(changes)
    assert.equal(state().live,null)
    denied('VERIFY',()=>call('/configure',grant))
  }
  for (const changes of [{listening:false},{authenticated:false},{identified:false}]) {
    publish(changes)
    denied('VERIFY',()=>call('/configure',grant))
  }
  for (const connectorAt of [undefined,null,Date.now()-16000,Date.now()+60000,'invalid']) {
    writeLive({connectorAt})
    assert.equal(state().live.connector,'Available')
    denied('FRESH_STATUS',()=>call('/configure',{...grant,connectorAt:Date.now()}))
  }
  for (const changes of [{connector:'Preparing'},{connector:'Charging'},{connector:'Faulted'},
    {session:true},{pending:true},{uncertain:true}]) {
    publish(changes)
    denied('NEED_AVAILABLE',()=>call('/configure',grant))
    denied('NEED_AVAILABLE',()=>call('/rotate',{backedUp:true}))
  }
  writeLive({idTag:'UNTRUSTED_TEXT',transactionId:12345,error:'UNTRUSTED_TEXT',
    native:{value:'UNTRUSTED_TEXT',serial:station.serial}})
  checkPrivate(state(),first.passwordHex,binding().passwordHash)
  denied('VERIFY',()=>call('/configure',{...grant,allowHome:1}))
  denied('CONSENT',()=>call('/configure',{...grant,allowWaitingStart:true}))
  denied('CONSENT',()=>call('/configure',{...grant,nativeNoAuth:true}))
  assert.equal(state().revision,initial.revision)
  const staged=call('/configure',grant)
  assert.equal(staged.mode,'manual')
  assert.equal(staged.hostMode,'inspect')
  assert.equal(staged.aligned,false)
  assert.equal(staged.live,null)
  assert.equal(staged.queued,null)
  assert.equal(staged.nativeNoAuth,false)
  assert.throws(()=>readBinding(storage,plugin))
  const manual={...plugin,mode:'manual'}
  writeHost(ui,manual)
  assert.equal(readBinding(storage,manual).manual,true)
  denied('VERIFY',()=>call('/configure',{...grant,...native}))
  publish({})
  const next=call('/configure',{...grant,...native})
  assert.equal(next.nativeNoAuth,true)
  assert.equal(next.queued,null)
  assert.equal(next.live,null)
  publish({connectorAt:Date.now()-16000})
  denied('FRESH_STATUS',()=>call('/configure',{...grant,...native,allowWaitingStart:true,allowWaiting:true}))
  const revoked=call('/configure',{mode:'inspect',nativeNoAuth:false,allowDefaultId:false,restoreReviewed:true})
  assert.equal(revoked.mode,'inspect')
})

test('Reapplying unchanged access keeps the exact binding and prior denial after all checks',t=>{
  const {call,start,writeHost,storage,publish,state,file}=fixture(t)
  start()
  publish({})
  const args={...grant,...native}
  call('/configure',args)
  const manual={...plugin,mode:'manual'}
  writeHost(ui,manual)
  publish({})
  const live=readBinding(storage,manual)
  const deniedStart={id:701,t:Date.now(),key:'a'.repeat(64)}
  live.recovery.saveRefusal(deniedStart)
  const before=fs.readFileSync(file('connection.json'))
  const original=state()
  denied('CONSENT',()=>call('/configure',{...args,allowCableAccess:false}))
  denied('INVALID_FLAGS',()=>call('/configure',{...args,allowWaitingStart:0}))
  const saved=call('/configure',{...args,allowWaitingStart:false})
  assert.equal(saved.revision,original.revision)
  assert.deepEqual(fs.readFileSync(file('connection.json')),before)
  assert.ok(live.bindingCurrent())
  const next=readBinding(storage,manual).recovery
  assert.deepEqual(next.checkedRefusal(),deniedStart)
  next.saveRefusal({...deniedStart,id:702})
  assert.equal(next.checkedRefusal().id,702)
  denied('RESTORE',()=>call('/configure',{...args,allowDefaultId:false}))
  const changed=call('/configure',{...args,allowDefaultId:false,restoreReviewed:true})
  assert.notEqual(changed.revision,original.revision)
  assert.equal(changed.allowDefaultId,false)
  assert.equal(live.bindingCurrent(),false)
})

test('Native permissions never issue a charger change without a separate, verified request',t=>{
  const {start,call,state,publish,writeHost,file,storage}=fixture(t)
  start()
  publish({})
  const configured=call('/configure',{...grant,...native})
  assert.equal(configured.queued,null)
  assert.ok(!fs.existsSync(file('native-request.json')))
  const request={from:'1',to:'2',allowCableAccess:true}
  denied('VERIFY',()=>call('/request',request))
  const manual={...plugin,mode:'manual'}
  writeHost(ui,manual)
  denied('NEED_AVAILABLE',()=>call('/request',request))
  const active=readBinding(storage,manual)
  active.publishStatus({...ready,connectorAt:Date.now(),native:{value:'1',verified:true,readOnly:false,state:'verified'}})
  for (const changes of [{_bridge:undefined},{bindAddress:'192.168.31.17'},{port:9445}]) {
    writeHost(ui,{...manual,...changes})
    denied('VERIFY',()=>call('/request',request))
  }
  writeHost(ui,manual)
  denied('VERIFY',()=>call('/request',{...request,unplugged:false}))
  denied('CHECK_MODE',()=>call('/request',{...request,allowCableAccess:false}))
  denied('CHECK_MODE',()=>call('/request',{...request,from:'0'}))
  const saved=call('/request',request)
  assert.match(saved.queued.attempt,/^[a-f0-9]{64}$/)
  assert.deepEqual(saved.queued,{to:'2',expired:false,attempt:saved.queued.attempt})
  assert.equal(saved.blocked,true)
  checkPrivate(saved)
  assert.equal(active.nextNativeMode('1'),'2')
  assert.equal(readBinding(storage,manual).nextNativeMode('1'),null)
  denied('PENDING',()=>call('/rotate',{backedUp:true}))
  denied('CHECK_MODE',()=>call('/request',request))
  denied('STALE',()=>call('/cancel'))
  const after=call('/cancel',{attempt:saved.queued.attempt})
  assert.equal(after.queued,null)
  assert.equal(state().blocked,false)
  assert.equal(active.nextNativeMode('1'),null)
})

test('A restored request is inert even with the same live file, profile and clock',t=>{
  const {start,call,state,publish,writeHost,file,storage}=fixture(t)
  start()
  publish({})
  call('/configure',{...grant,...native})
  const manual={...plugin,mode:'manual'}
  writeHost(ui,manual)
  const now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const report={...ready,connectorAt:now,native:{value:'1',verified:true,readOnly:false,state:'verified'}}
  const request=()=>call('/request',{from:'1',to:'2',allowCableAccess:true})
  const first=readBinding(storage,manual)
  first.publishStatus(report)
  const old=request().queued
  const read=name=>JSON.parse(fs.readFileSync(file(name)))
  const save=(name,data)=>fs.writeFileSync(file(name),JSON.stringify(data),{mode:0o600})
  const raw=read('native-request.json'),original=read('live.json')
  assert.match(raw.listener,/^[a-f0-9]{32}$/)
  checkPrivate(state(),raw.listener,raw.token)
  call('/cancel',{attempt:old.attempt})
  save('native-request.json',raw)
  assert.equal(first.consumeNativePermit('1','2'),false,'A copied request must stay cancelled on the original listener')
  assert.equal(state().queued.expired,true)
  const replacement=readBinding(storage,manual)
  assert.equal(replacement.consumeNativePermit('1','2'),false)
  replacement.publishStatus(report)
  assert.equal(first.consumeNativePermit('1','2'),false)
  assert.equal(replacement.hasNativeRequest(),false)
  assert.equal(state().queued.expired,true)
  // Old-format requests and old reports cannot grant permission.
  save('native-request.json',{...raw,listener:undefined})
  assert.equal(replacement.consumeNativePermit('1','2'),false)
  assert.equal(state().queued.expired,true)
  call('/cancel',{attempt:state().queued.attempt})
  save('live.json',{...original,listener:undefined})
  denied('CHECK_MODE',request)
  replacement.beginListener()
  replacement.publishStatus(report)
  assert.equal(request().queued.expired,false)
  assert.equal(replacement.nextNativeMode('1'),'2')
  replacement.beginListener()
  replacement.publishStatus(report)
  assert.equal(replacement.consumeNativePermit('1','2'),false)
  assert.equal(state().queued.expired,true)
  assert.equal(state().original,null)
})

test('A stale cancellation cannot remove a replacement, even for the same change in the same millisecond',t=>{
  const {start,call,publish,state,writeHost,file}=fixture(t)
  start()
  publish({})
  call('/configure',{...grant,...native})
  writeHost(ui,{...plugin,mode:'manual'})
  const now=Date.now()
  t.mock.method(Date,'now',()=>now)
  publish({native:{value:'1',verified:true,readOnly:false,state:'verified'}})
  const request=()=>call('/request',{from:'1',to:'2',allowCableAccess:true})
  const a=request().queued
  assert.equal(call('/cancel',{attempt:a.attempt}).queued,null)
  const b=request().queued
  assert.notEqual(a.attempt,b.attempt)
  const raw=JSON.parse(fs.readFileSync(file('native-request.json')))
  checkPrivate(state(),raw.token)
  denied('STALE',()=>call('/cancel',{attempt:a.attempt}))
  assert.deepEqual(state().queued,b)
  publish({connectorAt:null})
  assert.equal(call('/cancel',{attempt:b.attempt}).queued,null)
})

test('Reboot confirmation binds the displayed attempt and value, even across repeated transitions',t=>{
  const {start,call,state,publish,writeHost,storage}=fixture(t)
  start()
  publish({})
  call('/configure',{...grant,...native})
  writeHost(ui,{...plugin,mode:'manual'})
  const io=bridgeFiles(join(storage,'teltocharge'),state().revision)
  const report=connectorAt=>publish({connectorAt,native:{state:'rebootRequired',value:'1',rebootRequired:true}})
  const guard={from:'1',to:'2',token:'b'.repeat(32)}
  io.writeNativeGuard({from:'0',to:'1',token:'a'.repeat(32)})
  report(Date.now())
  const old=state().guard
  io.writeNativeGuard(null)
  io.writeNativeGuard(guard)
  const next=state().guard
  assert.match(next.attempt,/^[a-f0-9]{64}$/)
  assert.notEqual(next.attempt,old.attempt)
  const ack=(attempt,actual='1')=>call('/ack',{attempt,actual,rebootConfirmed:true})
  for (const attempt of [undefined,old.attempt,guard.token]) denied('STALE',()=>ack(attempt))
  io.writeNativeGuard(null)
  const replacement={...guard,token:'c'.repeat(32)}
  io.writeNativeGuard(replacement)
  const current=state().guard
  denied('STALE',()=>ack(next.attempt))
  denied('REBOOT',()=>ack(current.attempt,'2'))
  report(Date.now()-16000)
  denied('FRESH_STATUS',()=>ack(current.attempt))
  assert.equal(state().guard.acknowledged,false)
  assert.equal(io.ackNativeReboot(replacement,'1'),false)
  report(Date.now())
  const saved=ack(current.attempt)
  checkPrivate(saved,replacement.token)
  assert.equal(saved.guard.acknowledged,true)
  assert.equal(io.ackNativeReboot(guard,'1'),false)
  assert.equal(io.ackNativeReboot(replacement,'2'),false)
  assert.equal(io.ackNativeReboot(replacement,'1'),true)
  assert.equal(io.ackNativeReboot(replacement,'1'),false)
})

test('Both queuing and consuming a wallbox change require recent connector evidence',t=>{
  const {start,call,publish,state,writeHost,storage}=fixture(t)
  start()
  publish({})
  call('/configure',{...grant,...native})
  writeHost(ui,{...plugin,mode:'manual'})
  const io=bridgeFiles(join(storage,'teltocharge'),state().revision)
  const report=connectorAt=>io.publishStatus({...ready,connectorAt,native:{value:'1',verified:true,readOnly:false,state:'verified'}})
  const request=()=>call('/request',{from:'1',to:'2',allowCableAccess:true,connectorAt:Date.now()})
  for(const at of [undefined,Date.now()-16000,Date.now()+60000]){
    report(at)
    denied('FRESH_STATUS',request)
  }
  report(Date.now())
  const queued=request().queued
  for(const at of [undefined,Date.now()-16000,Date.now()+60000]){
    report(at)
    assert.equal(io.claim('1','2'),false)
    assert.deepEqual(state().queued,queued)
    assert.equal(state().original,null)
  }
  report(Date.now())
  assert.equal(withSetupLock(storage,()=>io.claim('1','2')),false)
  assert.deepEqual(state().queued,queued)
  assert.equal(io.claim('1','2'),true)
  assert.equal(state().original,'1')
  assert.equal(state().queued,null)
})

test('Live checks retain only typed offline flags and the actual connector time',t=>{
  const {start,state,publish,writeLive,file}=fixture(t)
  start()
  const connectorAt=Date.now()-30000
  const offlineSettings={LocalAuthorizeOffline:true,AllowOfflineTxForUnknownId:false,
    AuthorizationCacheEnabled:'UNTRUSTED_TEXT',LocalAuthListEnabled:0,unexpected:'UNTRUSTED_TEXT'}
  publish({connectorAt,offlineSettings})
  const live=state().live
  assert.equal(live.connectorAt,connectorAt)
  assert.ok(live.at>connectorAt)
  assert.deepEqual(live.offlineSettings,{LocalAuthorizeOffline:true,AllowOfflineTxForUnknownId:false,
    AuthorizationCacheEnabled:null,LocalAuthListEnabled:null,LocalPreAuthorize:null})
  checkPrivate(live, 'unexpected')
  checkPrivate(JSON.parse(fs.readFileSync(file('live.json'))),'unexpected')
  writeLive({connectorAt:'UNTRUSTED_TEXT',offlineSettings:null})
  assert.equal(state().live.connectorAt,null)
  assert.deepEqual(Object.values(state().live.offlineSettings),[null,null,null,null,null])
  writeLive({connectorAt:undefined,offlineSettings})
  assert.equal(state().live.connectorAt,null)
  assert.deepEqual(state().live.offlineSettings,live.offlineSettings)
})

test('Credential rollback requires current revisions and restores the original private connection',t=>{
  const {api,start,call,state,binding,publish}=fixture(t)
  const first=start()
  const oldCA=call('/root')
  const before=binding()
  denied('CONSENT',()=>call('/rotate'))
  const replacement=call('/rotate',{backedUp:true})
  assert.notEqual(replacement.passwordHex,first.passwordHex)
  assert.notEqual(call('/root'),oldCA)
  assert.equal(replacement.state.canRollback,true)
  denied('STALE',()=>api['/rollback'](fresh(first.state)))
  denied('CONSENT',()=>call('/rollback',{unplugged:false}))
  publish({session:true})
  denied('NEED_AVAILABLE',()=>call('/rollback'))
  publish({})
  const restored=call('/rollback')
  assert.equal(call('/root'),oldCA)
  assert.equal(binding().passwordHash,before.passwordHash)
  assert.equal(restored.canRollback,false)
  assert.equal(state().live,null)
  checkPrivate(restored,first.passwordHex,replacement.passwordHex,before.passwordHash)
  denied('STALE',()=>api['/validate'](fresh(replacement.state)))
})
