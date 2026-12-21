'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {join}=require('node:path')
const {tmpdir}=require('node:os')
const {spawnSync}=require('node:child_process')
const root=process.env.TELTO_PACKAGE||join(__dirname,'..')
const tool=join(root,'lib/import-registration.js')
const {migrate}=require(tool)
const {issueCertificate}=require(join(root,'lib/certificates'))
const {readBinding}=require(join(root,'lib/server'))
const {digest}=require(join(root,'lib/commission'))
const {withSetupLock}=require(join(root,'lib/setup'))

// Disposable storage only. Neither the fixture nor the command starts a server.
let pair
function fixture(t,managed=false) {
  const dir=fs.mkdtempSync(join(tmpdir(),'telto-registration-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const current=join(dir,'current'),backup=join(dir,'backup')
  const config={mode:'manual',port:9443,bindAddress:'127.0.0.1',identity:'LAB-ONE',
    serial:'LAB-EVC121',passwordHash:'c'.repeat(64),...(managed?{setupVersion:1,tlsSlot:2}:{})}
  pair??=issueCertificate(config.bindAddress,dir)
  const raw=JSON.stringify(config),at=Date.now()-60000,revision=digest(raw)
  const old={revision,listener:'a'.repeat(32),at,connectorAt:at-5000,connector:'Available',
    listening:true,authenticated:true,identified:true,session:false,uncertain:false,pending:false,
    canStart:false,canStop:false,error:null}
  const live={revision,listener:'b'.repeat(32),at:at+50000,listening:false,authenticated:false,
    identified:false,pending:false,error:'stopped'}
  const file=(storage,name)=>join(storage,'teltocharge',name)
  const save=(storage,name,data)=>fs.writeFileSync(file(storage,name),data,{mode:0o600})
  const report=(storage,patch={})=>save(storage,'live.json',
    JSON.stringify({...(storage===current?live:old),...patch}))
  for(const path of [current,backup]) {
    fs.mkdirSync(path,{mode:0o700})
    fs.mkdirSync(join(path,'teltocharge'),{mode:0o700})
    save(path,'connection.json',raw)
    for(const part of managed?['key','cert','root']:['key','cert'])
      save(path,part+(managed?'-2':'')+'.pem',pair[part])
    report(path)
  }
  fs.chmodSync(current,0o755)
  const run=(mode='--import')=>migrate(mode,current,backup)
  const record=()=>readBinding(current,config).recovery.recognition
  return {current,backup,old,live,file,report,run,record,save,config}
}

test('Legacy registration import checks without writing and preserves only the observation time and scope',t=>{
  for(const managed of [false,true]) {
    const f=fixture(t,managed)
    const {current,backup,file}=f
    f.save(backup,'session.json','unused backup record')
    const snapshot=()=>[current,backup].map(dir=>fs.readdirSync(join(dir,'teltocharge'))
      .filter(name=>name!=='station.json').map(name=>[name,digest(fs.readFileSync(file(dir,name)))]))
    const before=snapshot()
    for(const action of ['--check','--import']){
      const result=spawnSync(process.execPath,[tool,action,current,backup],{encoding:'utf8',timeout:5000})
      assert.equal(result.signal,null)
      assert.equal(result.status,0,result.stderr)
      assert.equal(result.stderr,'')
      assert.doesNotMatch(result.stdout,/LAB-|BEGIN |telto-registration-/)
      assert.equal(fs.existsSync(file(current,'station.json')),action==='--import')
      assert.equal(fs.existsSync(file(backup,'station.json')),false)
      assert.deepEqual(snapshot(),before)
    }
    const saved=JSON.parse(fs.readFileSync(file(current,'station.json')))
    assert.deepEqual(Object.keys(saved).sort(),['at','digest','source','version'])
    assert.equal(saved.at,f.old.at)
    assert.equal(saved.source,'legacy-observation')
    assert.equal(f.record().matches(Date.now()),true)
    assert.throws(()=>f.run())
    assert.throws(()=>f.record().importObservation(f.old.at+100))
    assert.deepEqual(JSON.parse(fs.readFileSync(file(current,'station.json'))),saved)
  }
})

test('The earlier report must show an accepted, idle, separate listener on the same revision',t=>{
  const f=fixture(t)
  for(const patch of [{revision:'d'.repeat(64)},{listener:f.live.listener},{listener:'bad'},
    {at:f.live.at},{at:Date.now()+60000},{at:Date.now()-49*3600000,connectorAt:Date.now()-49*3600000-10},
    {connectorAt:null},{connectorAt:f.old.at+1},{connectorAt:f.old.at-15001},{connector:'Preparing'},
    {authenticated:false},{listening:false},{identified:false},{error:'identity'},{recognized:true},
    {pending:true},{session:true},{uncertain:true},{canStop:true},{canStart:true},{unconfirmed:'stop'},
    {native:{rebootRequired:true}},{reporting:{busy:true}}]) {
    f.report(f.backup,patch)
    assert.throws(()=>f.run('--check'))
    assert.throws(()=>f.run())
  }
  assert.equal(fs.existsSync(f.file(f.current,'station.json')),false)
})

test('Check can run before shutdown, import requires the stopped child, lock and no contrary identity',t=>{
  const f=fixture(t)
  f.report(f.current,{listening:true,authenticated:true,identified:true,error:null})
  f.run('--check')
  assert.throws(()=>f.run())
  f.report(f.current,{error:'identity'})
  assert.throws(()=>f.run('--check'))
  for(const patch of [{error:'disconnected'},{authenticated:true},{identified:true},{listening:true},
    {pending:true},{revision:'d'.repeat(64)}]){
    f.report(f.current,patch)
    assert.throws(()=>f.run())
  }
  f.report(f.current)
  withSetupLock(f.current,()=>assert.throws(()=>f.run(),/BUSY/))
  f.record().forget()
  assert.throws(()=>f.run())
  assert.equal(f.record().matches(Date.now()),false)
})

test('Migration refuses unsafe, mismatched or shared private material and any prior enrollment',t=>{
  for(const name of ['connection.json','cert-2.pem','key-2.pem','root-2.pem']){
    const f=fixture(t,true)
    fs.appendFileSync(f.file(f.backup,name),'\n')
    assert.throws(()=>f.run())
  }
  const f=fixture(t)
  assert.throws(()=>migrate('--import',f.backup,f.backup))
  fs.chmodSync(f.backup,0o755)
  assert.throws(()=>f.run())
  fs.chmodSync(f.backup,0o700)
  f.save(f.backup,'station.json','{}')
  assert.throws(()=>f.run())
  fs.unlinkSync(f.file(f.backup,'station.json'))
  const file=f.file(f.backup,'live.json')
  fs.chmodSync(file,0o644)
  assert.throws(()=>f.run())
  fs.chmodSync(file,0o600)
  fs.linkSync(file,join(f.backup,'shared'))
  assert.throws(()=>f.run())
  fs.unlinkSync(file)
  fs.symlinkSync(join(f.backup,'shared'),file)
  assert.throws(()=>f.run())
  assert.equal(fs.existsSync(f.file(f.current,'station.json')),false)
})
