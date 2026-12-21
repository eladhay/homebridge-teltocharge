'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {join}=require('node:path')
const {tmpdir}=require('node:os')
const {createRecovery}=require(join(process.env.TELTO_PACKAGE||join(__dirname,'..'),'lib/recovery'))

test('Persistent enrollment is scoped to one private station and its credentials',t=>{
  const dir=fs.mkdtempSync(join(tmpdir(),'telto-return-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const scope='a'.repeat(64),next='b'.repeat(64),base=Date.parse('2026-01-01T00:00:00Z')
  const get=(token=scope,id='TEST-BOX',sn='LAB000')=>createRecovery(dir,id,sn,token).recognition
  const record=get()
  assert.equal(record.matches(base),false)
  record.remember(base)
  assert.equal(get().matches(base+1),true)
  assert.equal(get(next).matches(base+1),false)
  assert.equal(get(scope,'OTHER').matches(base+1),false)
  assert.equal(get(scope,'TEST-BOX','LAB001').matches(base+1),false)
  assert.equal(get().matches(base-1),false)
  assert.equal(get().matches(base+48*3600000-1),true)
  assert.equal(get().matches(base+48*3600000),true)
  const file=join(dir,'station.json')
  assert.equal(fs.statSync(file).mode&0o777,0o600)
  const data=fs.readFileSync(file,'utf8')
  for(const value of [scope,'TEST-BOX','LAB000'])assert.ok(!data.includes(value))
  get().forget()
  assert.equal(get().matches(base+2),false)
  const fresh=get()
  fresh.remember(base+1000)
  assert.equal(fresh.matches(base+2000),true)
  fs.writeFileSync(file,'malformed')
  assert.equal(fresh.matches(base+2000),false)
  fs.writeFileSync(file,data)
  fs.chmodSync(file,0o644)
  assert.equal(get().matches(base),false)
})


test('Enrollment and a changed access policy have independent lifetimes',t=>{
  const dir=fs.mkdtempSync(join(tmpdir(),'telto-enrollment-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const enroll=(profile,credentials)=>createRecovery(dir,'LAB','EVC',profile.repeat(64),credentials.repeat(64)).recognition
  const now=Date.now()
  const initial=enroll('a','b')
  initial.remember(now)
  const stored=fs.readFileSync(join(dir,'station.json'),'utf8')
  assert.equal(enroll('c','b').matches(now+500*86400000),true)
  assert.equal(enroll('a','c').matches(now+1),false)
  assert.throws(()=>initial.importObservation(now))
  assert.equal(fs.readFileSync(join(dir,'station.json'),'utf8'),stored)
  initial.forget()
  assert.throws(()=>initial.importObservation(now))
  assert.equal(initial.matches(now+2),false)
})

// Scope every injected fault to this disposable private record. New stores
// below have no in-memory knowledge of the previous listener's refusal.
function failure(t) {
  const dir=fs.mkdtempSync(join(tmpdir(),'telto-revocation-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'station.json'), now=Date.now()
  const store=(scope='a')=>createRecovery(dir,'LAB','SYNTHETIC',scope.repeat(64)).recognition
  const rename=fs.renameSync
  const failRename=()=>t.mock.method(fs,'renameSync',(src,dst)=>{
    if(dst===file)throw Object.assign(Error('injected rename failure'),{code:'EIO'})
    return rename(src,dst)
  })
  return {dir,file,store,now,failRename}
}

for(const source of ['boot','import','missing']){
  test('Failed revocation rename blocks restart and import after '+source,t=>{
    const {dir,file,store,now,failRename}=failure(t)
    if(source==='boot')store().remember(now)
    if(source==='import')store().importObservation(now)
    assert.equal(store().matches(now),source!=='missing')
    const fault=failRename()
    assert.equal(store().forget(),'fallback')
    fault.mock.restore()
    assert.equal(store().matches(now+1),false)
    assert.throws(()=>store().importObservation(now))
    assert.equal(JSON.parse(fs.readFileSync(file)).source,'revoked')
    assert.equal(fs.statSync(file).mode&0o777,0o600)
    assert.deepEqual(fs.readdirSync(dir),['station.json'])
    store().remember(now+2)
    assert.equal(store().matches(now+2),true)
  })
}

test('Failed revocation never writes through an alias or modifies a foreign registration',t=>{
  const {dir,file,store,now,failRename}=failure(t)
  store().remember(now)
  const bytes=fs.readFileSync(file),alias=join(dir,'other')
  failRename()
  assert.throws(()=>store('b').forget())
  assert.deepEqual(fs.readFileSync(file),bytes)
  fs.chmodSync(file,0o644)
  assert.throws(()=>store().forget())
  assert.deepEqual(fs.readFileSync(file),bytes)
  fs.chmodSync(file,0o600)
  fs.linkSync(file,alias)
  assert.throws(()=>store().forget())
  assert.deepEqual(fs.readFileSync(alias),bytes)
  fs.unlinkSync(file)
  fs.symlinkSync(alias,file)
  assert.throws(()=>store().forget())
  assert.equal(store().matches(now),false)
  assert.deepEqual(fs.readFileSync(alias),bytes)
})

test('A second fault after invalidation still blocks recognition and a legacy import',t=>{
  const {file,store,now,failRename}=failure(t)
  store().remember(now)
  failRename()
  const truncate=fs.ftruncateSync,ino=fs.statSync(file).ino
  t.mock.method(fs,'ftruncateSync',(fd,n)=>{
    truncate(fd,n)
    if(fs.fstatSync(fd).ino===ino)throw Object.assign(Error('injected interruption'),{code:'EIO'})
  })
  assert.throws(()=>store().forget())
  assert.equal(store().matches(now),false)
  assert.throws(()=>store().importObservation(now))
})

test('Unwritable storage signals a failure instead of claiming durable revocation',t=>{
  const {dir,store,now}=failure(t)
  store().remember(now)
  const open=fs.openSync
  t.mock.method(fs,'openSync',(path,flags,...args)=>{
    if(typeof path==='string' && path.startsWith(dir+'/') &&
        flags&(fs.constants.O_RDWR|fs.constants.O_WRONLY))
      throw Object.assign(Error('injected read-only filesystem'),{code:'EROFS'})
    return open(path,flags,...args)
  })
  assert.throws(()=>store().forget(),{code:'EROFS'})
  // A fresh process can still see the old file if *nothing* could be written.
  assert.equal(store().matches(now),true)
})
