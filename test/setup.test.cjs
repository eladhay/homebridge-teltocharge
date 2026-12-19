'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {tmpdir}=require('node:os')
const {join}=require('node:path')
const {createHash,createPrivateKey,X509Certificate}=require('node:crypto')
const {createSecureContext}=require('node:tls')
const packageRoot=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {createSetup,withSetupLock}=require(join(packageRoot,'lib/setup'))
const {readBinding}=require(join(packageRoot,'lib/server'))

const ip='192.168.8.21'
const inputs={address:ip,port:9443,identity:'Sample_CP-1',serial:'SampleSerial0001'}
const fake=address=>({address,internal:false,netmask:'255.255.255.0'})
const networkInterfaces=()=>({lan:[fake(ip),fake(ip),fake('10.0.0.17'),fake('172.31.44.9')],
  internal:[{...fake('10.0.0.99'),internal:true},fake('127.0.0.1'),fake('172.32.1.2'),
    fake('192.0.2.1'),fake('0.0.0.0'),fake('::1'),fake('169.254.1.9')]})
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const approved=state=>({confirm:true,revision:state.revision})
const denied=(code,fn)=>assert.throws(fn,e=>e.code===code && e.message===code)

function fixture(t) {
  const storage=fs.mkdtempSync(join(tmpdir(),'telto-setup-test-'))
  t.after(()=>fs.rmSync(storage,{recursive:true,force:true}))
  const api=createSetup(storage,{networkInterfaces})
  const dir=join(storage,'teltocharge')
  const file=name=>join(dir,name)
  const read=name=>fs.readFileSync(file(name))
  const binding=()=>JSON.parse(read('connection.json'))
  const start=()=>api.provision({...approved(api.state()),...inputs})
  return {storage,api,dir,file,read,binding,start}
}

test('Signing is confined to private host storage and cleans up even if OpenSSL fails',t=>{
  const f=fixture(t)
  const mkdtemp=fs.mkdtempSync,write=fs.writeFileSync
  const dirs=[],issuer=[]
  t.mock.method(fs,'mkdtempSync',(prefix,...args)=>{
    const dir=mkdtemp(prefix,...args)
    dirs.push(dir)
    return dir
  })
  t.mock.method(fs,'writeFileSync',(file,body,...args)=>{
    if(typeof file==='string' && file.endsWith('/issuer.key'))
      issuer.push(String(body).startsWith('-----BEGIN ENCRYPTED PRIVATE KEY-----'))
    return write(file,body,...args)
  })
  const original=process.env.PATH
  try {
    process.env.PATH=f.storage
    denied('CERTIFICATE',f.start)
  } finally { process.env.PATH=original }
  assert.deepEqual(fs.readdirSync(f.storage),[])
  f.start()
  assert.equal(dirs.length,2)
  for(const dir of dirs) {
    assert.ok(dir.startsWith(join(f.storage,'.telto-issuer-')))
    assert.equal(fs.existsSync(dir),false)
  }
  assert.deepEqual(issuer,[true,true])
})

function checkResult(f,result) {
  const {state,identity,url,passwordHex}=result
  assert.equal(identity,inputs.identity)
  assert.equal(url,'wss://'+ip+':9443/ocpp/')
  assert.match(passwordHex,/^[a-f0-9]{40}$/)
  const host=readBinding(f.storage,{mode:state.mode,port:state.port,bindAddress:state.address})
  assert.equal(host.hash.toString('hex'),sha(Buffer.from(passwordHex,'hex')))
  assert.equal(state.revision,sha(f.read('connection.json')))
  assert.deepEqual(f.api.state(),state)
  const ca=new X509Certificate(f.api.root())
  assert.equal(ca.ca,true)
  assert.equal(ca.fingerprint256,state.rootFingerprint)
  assert.ok(ca.verify(ca.publicKey))
  const leaf=new X509Certificate(host.cert)
  assert.equal(leaf.ca,false)
  assert.ok(leaf.verify(ca.publicKey))
  assert.ok(leaf.checkPrivateKey(createPrivateKey(host.key)))
  assert.equal(leaf.checkIP(ip),ip)
  assert.equal(leaf.checkIP('192.168.8.22'),undefined)
  assert.equal(leaf.subjectAltName,'IP Address:'+ip)
  assert.deepEqual(leaf.keyUsage,['1.3.6.1.5.5.7.3.1'])
  assert.equal(new Date(leaf.validTo).toISOString(),state.expiresAt)
  assert.ok(Date.parse(state.expiresAt)>Date.now()+360*86400000)
  createSecureContext({key:host.key,cert:host.cert,ca:f.api.root()})
  const returned=JSON.stringify(state)+f.api.root()
  for (const sensitive of [inputs.serial,host.hash.toString('hex'),passwordHex,'PRIVATE KEY']) {
    assert.equal(returned.includes(sensitive),false)
  }
  assert.equal(fs.statSync(f.dir).mode&0o777,0o700)
  for (const name of fs.readdirSync(f.dir)) {
    assert.equal(fs.statSync(f.file(name)).mode&0o777,0o600)
    assert.equal(f.read(name).includes(passwordHex),false)
  }
}

test('Local setup filters addresses and never provisions by default or on malformed requests',t=>{
  const {api,storage}=fixture(t)
  const before=api.state()
  assert.deepEqual(before.addresses,['10.0.0.17','172.31.44.9',ip])
  assert.equal(before.configured,false)
  const request={...inputs,...approved(before)}
  for (const [code,changes] of [
    ['CONFIRM',{confirm:'true'}],['STALE',{revision:'other'}],['PORT',{port:443}],
    ['ADDRESS',{address:'192.168.8.30'}],['ADDRESS',{address:'127.0.0.1'}],
    ['IDENTITY',{identity:'EV/charger'}],['IDENTITY',{serial:'A'.repeat(26)}],
    ['INVALID_INPUT',{mode:'manual'}],['INVALID_INPUT',{passwordHash:'not accepted'}]
  ]) denied(code,()=>api.provision({...request,...changes}))
  denied('NO_ROOT',()=>api.root())
  denied('NOT_CONFIGURED',()=>api.configure({...approved(before),mode:'manual'}))
  withSetupLock(storage,()=>denied('BUSY',()=>api.provision(request)))
  assert.deepEqual(fs.readdirSync(storage),[])
})

test('Cold install produces an inspect-only binding, matched TLS, and one-time secret',t=>{
  const f=fixture(t)
  const result=f.start()
  checkResult(f,result)
  assert.equal(result.state.mode,'inspect')
  assert.equal(result.state.canRotate,true)
  assert.equal(result.state.canRollback,false)
  assert.deepEqual(f.binding().allowedTags,[])
  assert.deepEqual(fs.readdirSync(f.dir).sort(),['cert.pem','connection.json','key.pem','root.pem'])
  denied('ALREADY_CONFIGURED',()=>f.start())
  const {api}=f
  const first=approved(result.state)
  denied('STALE',()=>api.provision({...inputs,confirm:true,revision:'empty'}))
  denied('CONFIRM',()=>api.configure({...first,confirm:false,mode:'manual'}))
  denied('INVALID_FLAGS',()=>api.configure({...first,mode:'manual',allowDefaultId:true}))
  denied('INVALID_MODE',()=>api.configure({...first,mode:'demo'}))
  denied('INVALID_INPUT',()=>api.configure({...first,mode:'manual',serial:'DIFFERENT'}))
  const manual=api.configure({...first,mode:'manual',nativeNoAuth:true,allowDefaultId:true,allowWaitingStart:true})
  assert.equal(manual.nativeNoAuth && manual.allowDefaultId && manual.allowWaitingStart,true)
  assert.notEqual(manual.revision,first.revision)
  denied('STALE',()=>api.configure({...first,mode:'manual'}))
  denied('INVALID_FLAGS',()=>api.configure({...approved(manual),mode:'inspect'}))
  const inspect=api.configure({...approved(manual),mode:'inspect',
    nativeNoAuth:false,allowDefaultId:false,allowWaitingStart:false})
  assert.notEqual(inspect.revision,first.revision)
  assert.equal(inspect.mode,'inspect')
  assert.equal(inspect.rootFingerprint,result.state.rootFingerprint)
  assert.equal(f.binding().passwordHash,sha(Buffer.from(result.passwordHex,'hex')))
})

test('An explicit rotation swaps a full TLS set, keeps one backup and restores credentials only',t=>{
  const f=fixture(t)
  const {api}=f
  const first=f.start()
  const old=approved(first.state)
  denied('NO_BACKUP',()=>api.rollback(old))
  denied('CONFIRM',()=>api.rotate({...old,confirm:false}))
  const second=api.rotate(old)
  checkResult(f,second)
  assert.equal(second.state.canCorrect,false)
  assert.notEqual(first.passwordHex,second.passwordHex)
  assert.notEqual(first.state.rootFingerprint,second.state.rootFingerprint)
  denied('STALE',()=>api.rotate(old))
  denied('STALE',()=>api.rollback(old))
  const third=api.rotate(approved(second.state))
  checkResult(f,third)
  assert.equal(third.state.canRollback,true)
  assert.equal(fs.readdirSync(f.dir).length,7)
  const manual=api.configure({...approved(third.state),mode:'manual',allowWaitingStart:true})
  const restored=api.rollback(approved(manual))
  assert.equal(restored.canRollback,false)
  assert.equal(restored.mode,'manual')
  assert.equal(restored.allowWaitingStart,true)
  assert.equal(restored.rootFingerprint,second.state.rootFingerprint)
  assert.equal(fs.readdirSync(f.dir).length,4)
  checkResult(f,{...second,state:restored})
})

test('Legacy tags, unknown fields, mode flags and credentials survive setup reads and edits',t=>{
  const f=fixture(t)
  f.start()
  const {api}=f
  const b=f.binding()
  delete b.setupVersion
  b.mode='manual'
  b.allowedTags=['PRIVATE_TAG']
  b.localExtension={future:true}
  fs.writeFileSync(f.file('connection.json'),JSON.stringify(b))
  const legacy=api.state()
  assert.equal(legacy.hasAllowedTags,true)
  assert.equal(legacy.canCorrect,false)
  assert.equal(JSON.stringify(legacy).includes('PRIVATE_TAG'),false)
  denied('UNMANAGED',()=>api.rotate(approved(legacy)))
  denied('NO_ROOT',()=>api.root())
  denied('TAG_CONFLICT',()=>api.configure({...approved(legacy),mode:'manual',nativeNoAuth:true}))
  denied('TAG_CONFLICT',()=>api.configure({...approved(legacy),mode:'inspect'}))
  api.configure({...approved(legacy),mode:'manual'})
  const updated=f.binding()
  delete updated.setupRevision
  assert.deepEqual(updated,b)
  b.allowedTags=[]
  b.allowWaitingStart=b.allowDefaultId=b.nativeNoAuth=true
  fs.writeFileSync(f.file('connection.json'),JSON.stringify(b))
  const after=api.configure({...approved(api.state()),mode:'manual'})
  assert.ok(after.allowWaitingStart && after.allowDefaultId && after.nativeNoAuth)
})

test('Only a new inspection can correct a mistyped case-sensitive identity or serial',t=>{
  const f=fixture(t)
  const {api}=f
  const initial=f.start()
  const edit={...approved(initial.state),identity:'New-Identity',serial:'Corrected-Serial'}
  const outletKey=f.binding().outletKey
  assert.match(outletKey,/^[a-f0-9]{24}$/)
  assert.equal(JSON.stringify(initial.state).includes(outletKey),false)
  assert.equal(initial.state.canCorrect,true)
  denied('CONFIRM',()=>api.correct({...edit,confirm:false}))
  denied('IDENTITY',()=>api.correct({...edit,serial:'not valid'}))
  for (const name of ['session.json','original-mode.json','native-permit-used.json','native-ack.json']) {
    fs.writeFileSync(f.file(name),'history',{mode:0o600})
    assert.equal(api.state().canCorrect,false)
    denied('CORRECTION_LOCKED',()=>api.correct(edit))
    fs.unlinkSync(f.file(name))
  }
  const fixed=api.correct(edit)
  assert.equal(f.binding().outletKey,outletKey)
  assert.equal(JSON.stringify(f.binding()).includes(inputs.serial),false)
  assert.equal(fixed.identity,edit.identity)
  assert.equal(f.binding().serial,edit.serial)
  assert.equal(fixed.rootFingerprint,initial.state.rootFingerprint)
  assert.equal(f.binding().passwordHash,sha(Buffer.from(initial.passwordHex,'hex')))
  assert.equal(JSON.stringify(fixed).includes(edit.serial),false)
  denied('STALE',()=>api.correct(edit))
  const manual=api.configure({...approved(fixed),mode:'manual'})
  denied('CORRECTION_LOCKED',()=>api.correct({...edit,...approved(manual)}))
  const inspect=api.configure({...approved(manual),mode:'inspect'})
  assert.equal(inspect.canCorrect,false)
  denied('CORRECTION_LOCKED',()=>api.correct({...edit,...approved(inspect)}))
})

test('Changing permissions or credentials cannot race an outstanding native request or guard',t=>{
  const f=fixture(t)
  const {api}=f
  const before=f.start().state
  for (const name of ['enable-no-auth.json','try-default-id.json','restore-no-auth.json',
    'native-request.json','native-guard.json']) {
    fs.writeFileSync(f.file(name),'synthetic',{mode:0o600})
    assert.equal(api.state().blocked,true)
    denied('PENDING',()=>api.configure({...approved(before),mode:'manual'}))
    denied('PENDING',()=>api.rotate(approved(before)))
    denied('PENDING',()=>api.rollback(approved(before)))
    fs.unlinkSync(f.file(name))
  }
  assert.deepEqual(api.state(),before)
})

test('Existing directories, links, unsafe permissions and damaged files fail closed',t=>{
  const f=fixture(t)
  const {dir,storage,api}=f
  const request={confirm:true,revision:'empty',...inputs}
  const elsewhere=join(storage,'elsewhere')
  fs.mkdirSync(elsewhere,{mode:0o700})
  fs.symlinkSync(elsewhere,dir)
  denied('UNSAFE_DIRECTORY',()=>api.provision(request))
  fs.unlinkSync(dir)
  assert.deepEqual(fs.readdirSync(elsewhere),[])
  fs.mkdirSync(dir,{mode:0o700})
  denied('INCOMPLETE',()=>api.provision(request))
  fs.rmdirSync(dir)
  const before=f.start().state
  const link=join(elsewhere,'file')
  fs.writeFileSync(link,'keep',{mode:0o600})
  fs.symlinkSync(link,f.file('key-1.pem'))
  denied('OCCUPIED',()=>api.rotate(approved(before)))
  assert.equal(fs.readFileSync(link,'utf8'),'keep')
  fs.unlinkSync(f.file('key-1.pem'))
  for (const name of ['key.pem','cert.pem','root.pem','connection.json']) {
    const file=f.file(name), tmp=file+'.safe'
    fs.chmodSync(file,0o644)
    denied('UNSAFE_FILE',()=>api.state())
    fs.chmodSync(file,0o600)
    fs.renameSync(file,tmp)
    fs.symlinkSync(tmp,file)
    denied('UNSAFE_FILE',()=>api.configure({...approved(before),mode:'manual'}))
    fs.unlinkSync(file)
    fs.linkSync(tmp,file)
    denied('UNSAFE_FILE',()=>api.state())
    fs.unlinkSync(file)
    fs.renameSync(tmp,file)
  }
  assert.deepEqual(api.state(),before)
  fs.writeFileSync(f.file('connection.json'),'PRIVATE_GARBAGE')
  denied('INVALID_BINDING',()=>api.state())
})
