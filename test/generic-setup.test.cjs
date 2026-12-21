'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {tmpdir}=require('node:os')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {createSetup}=require(join(root,'lib/setup'))
const {createOnboarding}=require(join(root,'lib/onboarding'))
const {bridgeFiles,commission,requestMeter,digest}=require(join(root,'lib/commission'))
const {readBinding}=require(join(root,'lib/server'))

// Exercise the real editor routes against synthetic private storage. No
// listener, physical charger or existing bridge is involved.
const identity={identity:'Workshop-01',serial:'SYNTHETIC_SERIAL'}
const address='192.168.31.18'
const station={address,port:9443,...identity}
const labels={vendor:'Sample EV',model:'AC / 1'}
const profile={chargerProfile:'ocpp16j',...labels,experimental:true}
const home={mode:'manual',chargerProfile:'ocpp16j',allowHome:true}
const consent=s=>({confirm:true,revision:s.revision})
const denied=(code,fn)=>assert.throws(fn,e=>e.code===code && e.message===code)

function fixture(t) {
  const storage=fs.mkdtempSync(join(tmpdir(),'telto-profile-'))
  t.after(()=>fs.rmSync(storage,{recursive:true,force:true}))
  const host=join(storage,'config.json'),dir=join(storage,'teltocharge')
  const saveHost=(mode='inspect',extra={})=>{
    const platform={platform:'TeltoCharge',bindAddress:address,mode,port:9443,
      _bridge:{username:'02:12:34:56:78:90',matter:{enabled:true}},...extra}
    fs.writeFileSync(host,JSON.stringify({platforms:[{platform:'config',auth:'form'},platform]}),{mode:0o600})
    return platform
  }
  saveHost()
  const setup=createSetup(storage,{networkInterfaces:()=>({lan:[{address,internal:false,netmask:'255.255.255.0'}]})})
  const routes=createOnboarding(storage,host,setup)
  const state=routes['/state']
  const request=(path,fields={})=>{
    const s=state()
    return routes[path]({...consent(s),hostRevision:s.hostRevision,unplugged:true,...fields})
  }
  const provision=(fields=profile)=>request('/provision',{...station,backedUp:true,...fields})
  const publish=changes=>bridgeFiles(dir,state().revision).publishStatus({listening:true,
    authenticated:true,identified:true,connector:'Available',connectorAt:Date.now(),...changes})
  const file=name=>join(dir,name)
  const binding=()=>JSON.parse(fs.readFileSync(file('connection.json')))
  return {storage,dir,host,setup,routes,saveHost,state,request,provision,publish,file,binding}
}

test('Generic provisioning requires an explicit valid profile and experimental approval before writing',t=>{
  const f=fixture(t)
  for(const chargerProfile of ['auto','ocpp16','OCPP16J','',null,1])
    denied('PROFILE',()=>f.provision({...profile,chargerProfile}))
  denied('PROFILE',()=>f.provision(labels))
  for(const experimental of [undefined,0,false,'true'])
    denied('CONSENT',()=>f.provision({...profile,experimental}))
  for(const field of ['vendor','model']) {
    for(const value of ['',undefined,1,['AC'],'x'.repeat(21),' EV','EV ','AC\n1','AC\t1','\u007f','über'])
      denied('LABEL',()=>f.provision({...profile,[field]:value}))
  }
  for(const field of ['backedUp','unplugged','confirm'])
    denied('CONSENT',()=>f.provision({...profile,[field]:false}))
  for(const field of ['nativeNoAuth','allowDefaultId','allowWaitingStart','allowedTags'])
    denied('PROFILE',()=>f.provision({...profile,[field]:true}))
  for(const passwordFormat of [undefined,null,'','Text','auto','both',true,['hex']])
    denied('PROFILE',()=>f.provision({...profile,passwordFormat}))
  denied('PROFILE',()=>f.provision({passwordFormat:'hex'}))
  denied('CONSENT',()=>f.setup.provision({...station,...profile,...consent(f.state()),experimental:false}))
  assert.equal(f.state().configured,false)
  assert.equal(fs.existsSync(f.dir),false)
})

test('Generic credentials use literal text through rotation and rollback, without exposing private material',t=>{
  const f=fixture(t)
  const original=fs.readFileSync(f.host)
  const first=f.provision()
  function verify(result){
    const s=f.state(),b=f.binding()
    assert.equal(s.passwordFormat,'text')
    assert.match(result.passwordHex,/^[a-f0-9]{40}$/)
    assert.equal(b.passwordHash,digest(result.passwordHex))
    assert.notEqual(b.passwordHash,digest(Buffer.from(result.passwordHex,'hex')))
    assert.equal(readBinding(f.storage,b).hash.toString('hex'),b.passwordHash)
    for(const source of [b,s]){
      assert.equal(source.chargerProfile,'ocpp16j')
      assert.equal(source.vendor,labels.vendor)
      assert.equal(source.model,labels.model)
      assert.equal(source.mode,'inspect')
      assert.equal(Object.hasOwn(source,'experimental'),false)
      assert.ok(!JSON.stringify(source).includes(result.passwordHex))
    }
    for (const field of [identity.serial,b.passwordHash,b.outletKey,'PRIVATE KEY'])
      assert.ok(!JSON.stringify(s).includes(field))
    assert.equal(s.url,'wss://'+address+':9443/ocpp/')
    assert.equal(s.identity,identity.identity)
    assert.deepEqual(fs.readFileSync(f.host),original)
  }
  verify(first)
  const next=f.request('/rotate',{backedUp:true})
  verify(next)
  assert.equal(next.state.previousPasswordFormat,'text')
  assert.notEqual(next.passwordHex,first.passwordHex)
  assert.notEqual(next.state.rootFingerprint,first.state.rootFingerprint)
  const restored=f.request('/rollback')
  assert.equal(restored.previousPasswordFormat,undefined)
  assert.equal(restored.rootFingerprint,first.state.rootFingerprint)
  verify(first)
})

test('A generic hex password selects only the decoded bytes and survives renewal or rollback',t=>{
  const f=fixture(t)
  const original=fs.readFileSync(f.host)
  const first=f.provision({...profile,passwordFormat:'hex'})
  const outletKey=f.binding().outletKey
  function verify(passwordHex,format,previous) {
    const b=f.binding(),s=f.state()
    assert.match(passwordHex,/^[a-f0-9]{40}$/)
    assert.equal(s.passwordFormat,format)
    assert.equal(s.previousPasswordFormat,previous)
    assert.equal(s.identity,identity.identity)
    assert.equal(b.outletKey,outletKey)
    const literal=digest(passwordHex),binary=digest(Buffer.from(passwordHex,'hex'))
    assert.equal(b.passwordHash,format==='hex'?binary:literal)
    assert.equal(readBinding(f.storage,b).hash.toString('hex'),b.passwordHash)
    assert.ok(!JSON.stringify(b).includes(format==='hex'?literal:binary))
    assert.ok(!JSON.stringify(b).includes(passwordHex))
    assert.ok(!JSON.stringify(s).includes(b.passwordHash))
    assert.deepEqual(fs.readFileSync(f.host),original)
  }
  verify(first.passwordHex,'hex')
  const renewed=f.request('/rotate',{backedUp:true})
  verify(renewed.passwordHex,'hex','hex')
  const text=f.request('/rotate',{backedUp:true,passwordFormat:'text'})
  verify(text.passwordHex,'text','hex')
  const restored=f.request('/rollback')
  assert.equal(restored.rootFingerprint,renewed.state.rootFingerprint)
  verify(renewed.passwordHex,'hex')
})

test('Legacy generic bindings and backups without a format mean text, including after a switch',t=>{
  const f=fixture(t)
  const first=f.provision({...profile,passwordFormat:'text'})
  const legacy=f.binding()
  delete legacy.passwordFormat
  fs.writeFileSync(f.file('connection.json'),JSON.stringify(legacy))
  assert.equal(f.state().passwordFormat,'text')
  const next=f.request('/rotate',{backedUp:true,passwordFormat:'hex'})
  assert.equal(next.state.passwordFormat,'hex')
  assert.equal(next.state.previousPasswordFormat,'text')
  const b=f.binding()
  delete b.previousTls.passwordFormat
  fs.writeFileSync(f.file('connection.json'),JSON.stringify(b))
  assert.equal(f.state().previousPasswordFormat,'text')
  const restored=f.request('/rollback')
  assert.equal(restored.passwordFormat,'text')
  assert.equal(restored.rootFingerprint,first.state.rootFingerprint)
  assert.equal(f.binding().passwordHash,digest(first.passwordHex))
  assert.equal(f.binding().outletKey,legacy.outletKey)
})

test('Only a valid generic credential renewal may change the selected password format',t=>{
  const f=fixture(t)
  f.provision()
  const original=f.binding()
  for(const passwordFormat of [null,'auto',false,'hex ',['text']])
    denied('PROFILE',()=>f.request('/rotate',{backedUp:true,passwordFormat}))
  for(const path of ['/configure','/correct','/rollback'])
    denied('PROFILE',()=>f.request(path,{mode:'inspect',...identity,...labels,passwordFormat:'hex'}))
  assert.deepEqual(f.binding(),original)
  f.request('/rotate',{backedUp:true,passwordFormat:'hex'})
  const damaged=f.binding()
  damaged.previousTls.passwordFormat='auto'
  fs.writeFileSync(f.file('connection.json'),JSON.stringify(damaged))
  denied('INVALID_BACKUP',f.state)
  denied('INVALID_BACKUP',()=>f.setup.rollback({confirm:true}))
})

test('A new model or profile cannot reuse a station registration or journal for the same identity and serial',t=>{
  const f=fixture(t)
  f.provision()
  const original=f.binding()
  const now=Date.now()
  const stop={issued:null,hold:true,stoppedAt:null,availableAt:null}
  const {recovery}=readBinding(f.storage,original)
  recovery.recognition.remember(now)
  recovery.save(stop)
  for (const fields of [{vendor:'Another EV'},{model:'AC / 2'},
    {chargerProfile:undefined,vendor:undefined,model:undefined}]) {
    fs.writeFileSync(f.file('connection.json'),JSON.stringify({...original,...fields}))
    const other=readBinding(f.storage,original).recovery
    assert.equal(other.recognition.matches(now),false)
    assert.throws(()=>other.load(),/recovery state/)
    assert.throws(()=>other.save(stop),/recovery state/)
  }
  fs.writeFileSync(f.file('connection.json'),JSON.stringify(original))
  const restored=readBinding(f.storage,original).recovery
  assert.equal(restored.recognition.matches(now),true)
  assert.deepEqual(restored.load(),stop)
})

test('Only a new generic inspection may correct labels, without switching profiles or changing the outlet',t=>{
  const f=fixture(t)
  f.provision()
  const before=f.binding(),old=consent(f.state())
  const edit={identity:'New_ID',serial:'FIXED_SERIAL',vendor:'New manufacturer',model:'Type 2'}
  denied('LABEL',()=>f.request('/correct',{...edit,model:''}))
  denied('LABEL',()=>f.request('/correct',identity))
  denied('PROFILE',()=>f.request('/correct',{...edit,chargerProfile:'teltocharge'}))
  const corrected=f.request('/correct',edit)
  assert.equal(corrected.vendor,edit.vendor)
  assert.equal(corrected.model,edit.model)
  assert.equal(corrected.identity,edit.identity)
  assert.equal(f.binding().serial,edit.serial)
  assert.equal(f.binding().outletKey,before.outletKey)
  assert.equal(f.binding().passwordHash,before.passwordHash)
  denied('STALE',()=>f.setup.correct({...old,...edit}))
  f.publish()
  f.request('/configure',home)
  f.request('/configure',{mode:'inspect'})
  denied('CORRECTION_LOCKED',()=>f.request('/correct',{...identity,...labels}))
})

test('A label-only correction invalidates old registration, editor permissions and live reports',t=>{
  const f=fixture(t)
  f.provision()
  f.publish()
  const before=f.state()
  const old=readBinding(f.storage,f.binding())
  old.recovery.recognition.remember(Date.now())
  const next=f.request('/correct',{...identity,...labels,model:'AC / 2'})
  assert.equal(next.model,'AC / 2')
  assert.notEqual(next.revision,before.revision)
  assert.equal(old.bindingCurrent(),false)
  assert.equal(readBinding(f.storage,f.binding()).recovery.recognition.matches(Date.now()),false)
  assert.equal(next.live,null)
  const stale={...consent(before),hostRevision:before.hostRevision,unplugged:true}
  denied('STALE',()=>f.routes['/configure']({...stale,...home}))
  denied('VERIFY',()=>f.request('/configure',{...home,live:before.live}))
  assert.equal(f.binding().mode,'inspect')
})

test('Damaged or incompatible generic bindings fail before displaying labels, issuing credentials or granting access',t=>{
  const f=fixture(t)
  f.provision()
  const binding=f.binding(),path=f.file('connection.json')
  for(const patch of [{chargerProfile:'unknown'},{vendor:undefined},{model:{value:'AC'}},
    {passwordFormat:null},{passwordFormat:'both'},
    {model:'invalid\nlabel'},{setupVersion:undefined},{mode:'manual',nativeNoAuth:true},
    {mode:'manual',allowDefaultId:true},{mode:'manual',allowWaitingStart:true},
    {mode:'manual',allowedTags:['CARD']}]) {
    const b={...binding,...patch}
    fs.writeFileSync(path,JSON.stringify(b))
    denied('PROFILE',f.state)
    denied('PROFILE',()=>f.routes['/rotate']({confirm:true,backedUp:true,unplugged:true}))
    assert.throws(()=>readBinding(f.storage,b))
    assert.equal(fs.readFileSync(path,'utf8'),JSON.stringify(b))
  }
})

test('Only a fresh, explicitly granted generic Home session can enable manual control',t=>{
  const f=fixture(t)
  f.provision()
  const initial=f.state()
  denied('VERIFY',()=>f.request('/configure',home))
  f.publish({connectorAt:Date.now()-16000})
  denied('FRESH_STATUS',()=>f.request('/configure',home))
  f.publish({connector:'Preparing'})
  denied('NEED_AVAILABLE',()=>f.request('/configure',home))
  for (const patch of [{authenticated:false},{identified:false},{listening:false},{error:'disconnected'}]) {
    f.publish(patch)
    denied('VERIFY',()=>f.request('/configure',home))
  }
  f.publish()
  denied('VERIFY',()=>f.request('/configure',{...home,allowHome:false}))
  // The previously installed editor may still be open after upgrade.
  // Seeing the current revision does not make it aware of generic controls.
  denied('PROFILE',()=>f.request('/configure',{mode:'manual',allowHome:true}))
  denied('PROFILE',()=>f.request('/configure',{...home,chargerProfile:'teltocharge'}))
  f.saveHost('inspect',{_bridge:undefined})
  denied('VERIFY',()=>f.request('/configure',home))
  f.saveHost()
  for(const flag of ['nativeNoAuth','allowDefaultId','allowWaitingStart']){
    const fields={...home,[flag]:true,allowCableAccess:true,allowWaiting:true}
    denied('PROFILE',()=>f.request('/configure',fields))
    denied('PROFILE',()=>f.setup.configure({...consent(f.state()),mode:'manual',[flag]:true}))
  }
  denied('PROFILE',()=>f.request('/configure',{...home,allowedTags:['OTHER']}))
  assert.equal(f.state().revision,initial.revision)
  const staged=f.request('/configure',{...home,allowDefaultId:false,nativeNoAuth:false,allowWaitingStart:false})
  assert.equal(staged.mode,'manual')
  assert.equal(staged.aligned,false)
  assert.equal(staged.live,null)
  assert.throws(()=>readBinding(f.storage,f.saveHost()))
  assert.equal(readBinding(f.storage,f.saveHost('manual')).manual,true)
  f.publish()
  const s=f.state()
  const p={...consent(s),action:'enable',meterRevision:s.live.meterRevision,
    allowCableAccess:true,from:'1',to:'2',rebootConfirmed:true}
  denied('PROFILE',()=>requestMeter(f.storage,s,p))
  for (const action of ['request','ack','cancel']) {
    denied('PROFILE',()=>commission(f.storage,s,action,p))
    denied('PROFILE',()=>f.request('/'+action,p))
  }
  for(const action of ['enable','restore'])denied('PROFILE',()=>f.request('/meter',{...p,action}))
  assert.deepEqual(fs.readdirSync(f.dir).sort(),['cert.pem','connection.json','key.pem','live.json','root.pem'])
  assert.equal(f.request('/configure',{mode:'inspect'}).mode,'inspect')
})

test('A TeltoCharge profile keeps its raw-byte password and refuses in-place generic conversion',t=>{
  const f=fixture(t)
  const current=f.provision({})
  const original=f.binding()
  assert.equal(original.passwordHash,digest(Buffer.from(current.passwordHex,'hex')))
  denied('PROFILE',()=>f.request('/rotate',{backedUp:true,passwordFormat:'text'}))
  for (const name of ['vendor','model','chargerProfile'])assert.equal(Object.hasOwn(current.state,name),false)
  denied('PROFILE',()=>f.request('/correct',{...identity,...labels}))
  denied('PROFILE',()=>f.setup.correct({...consent(f.state()),...identity,...labels}))
  f.publish()
  denied('PROFILE',()=>f.request('/configure',home))
  for(const action of ['/configure','/correct','/rotate','/rollback'])
    denied('PROFILE',()=>f.request(action,{...profile,...identity,mode:'inspect',backedUp:true}))
  denied('ALREADY_CONFIGURED',()=>f.provision())
  assert.deepEqual(f.binding(),original)
  const next=f.request('/rotate',{backedUp:true})
  assert.equal(f.binding().passwordHash,digest(Buffer.from(next.passwordHex,'hex')))
  for (const source of [original,current.state,f.binding(),f.binding().previousTls,next.state])
    for (const key of ['passwordFormat','previousPasswordFormat'])assert.equal(Object.hasOwn(source,key),false)
})
