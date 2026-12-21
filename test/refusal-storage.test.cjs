'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {tmpdir}=require('node:os')
const {join}=require('node:path')
const {createRecovery}=require(join(process.env.TELTO_PACKAGE||join(__dirname,'..'),'lib/recovery'))

const profile='a'.repeat(64), enrollment='b'.repeat(64)
const identity='TEST-ENDPOINT',serial='TEST-STATION'
const stop=Date.parse('2026-01-01T00:00:00Z')
function fixture(t){
  const dir=fs.mkdtempSync(join(tmpdir(),'telto-refusal-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const open=()=>createRecovery(dir,identity,serial,profile,enrollment)
  const store=open()
  const state={id:94,t:stop+1,key:store.receipt(94,'TEST-TAG',[true,false,[]])}
  return {dir,open,store,state,file:join(dir,'refusal.json')}
}

test('One owner-private refusal survives restart without creating a session, history or enrollment',t=>{
  const {dir,file,store,state,open}=fixture(t)
  assert.equal(store.readRefusal(),null)
  store.saveRefusal(state)
  assert.equal(fs.statSync(file).mode&0o777,0o600)
  const raw=fs.readFileSync(file,'utf8')
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(),['digest','id','key','t','version'])
  assert.doesNotMatch(raw,/TEST-|idTag|password|command|authorization/i)
  for(const value of [profile,enrollment])assert.equal(raw.includes(value),false)
  const next=open()
  assert.deepEqual(next.readRefusal(),state)
  assert.equal(next.load(),null)
  assert.equal(next.readHistory(),null)
  assert.equal(next.recognition.matches(stop+1000),false)
  const replacement={id:2147483647,t:stop+2,key:'e'.repeat(64)}
  const before=fs.statSync(file)
  next.saveRefusal(replacement)
  assert.notEqual(fs.statSync(file).ino,before.ino)
  assert.deepEqual(fs.readdirSync(dir),['refusal.json'])
  assert.deepEqual(open().readRefusal(),replacement)
  assert.equal(fs.readFileSync(file,'utf8').includes(state.key),false)
})

test('The denial record cannot supply or overwrite a matched refusal in session history',t=>{
  const {dir,file,store,state,open}=fixture(t)
  const session={issued:null,stoppedAt:stop,availableAt:null,hold:false}
  const bytes=name=>fs.readFileSync(join(dir,name+'.json'))
  store.save(session)
  for(const refused of [null,{id:91,t:stop+1,key:'9'.repeat(64)}]){
    const history={stop,ended:[90],refused}
    store.saveHistory(history)
    const before=[bytes('session'),bytes('history')]
    store.saveRefusal(state)
    assert.deepEqual([bytes('session'),bytes('history')],before)
    assert.deepEqual(open().load(),session)
    assert.deepEqual(open().loadHistory(stop),history)
  }
  fs.writeFileSync(file,'malformed')
  assert.equal(open().readRefusal(),null)
  assert.equal(open().loadHistory(stop).refused.id,91)
  assert.deepEqual(open().load(),session)
})

test('A different identity, serial, settings revision or credential scope cannot reuse or replace a refusal',t=>{
  const {dir,file,store,state}=fixture(t)
  const unbound=createRecovery(dir,identity,serial)
  assert.throws(()=>unbound.saveRefusal(state))
  assert.equal(fs.existsSync(file),false)
  store.saveRefusal(state)
  const before=fs.readFileSync(file)
  for(const other of [unbound,createRecovery(dir,'OTHER',serial,profile,enrollment),
    createRecovery(dir,identity,'OTHER',profile,enrollment),
    createRecovery(dir,identity,serial,'c'.repeat(64),enrollment),
    createRecovery(dir,identity,serial,profile,'d'.repeat(64))]){
    assert.equal(other.readRefusal(),null)
    assert.throws(()=>other.saveRefusal(state))
  }
  assert.deepEqual(fs.readFileSync(file),before)
})

test('Invalid IDs, dates, fingerprints and extra fields cannot replace a refusal',t=>{
  const {file,store,state}=fixture(t)
  store.saveRefusal(state)
  const before=fs.readFileSync(file)
  for(const value of [0,-1,0.5,Infinity,NaN,null,'1',undefined,2147483648])
    assert.throws(()=>store.saveRefusal({...state,id:value}))
  for(const value of [0,-1,0.5,Infinity,NaN,null,'1',undefined,8640000000000001])
    assert.throws(()=>store.saveRefusal({...state,t:value}))
  for(const key of ['a'.repeat(63),'b'.repeat(65),'A'.repeat(64),'x'.repeat(64),null,{},[]])
    assert.throws(()=>store.saveRefusal({...state,key}))
  for(const candidate of [null,false,[],{},[state],{...state,idTag:'TEST-TAG'},{...state,command:'Stop'}])
    assert.throws(()=>store.saveRefusal(candidate))
  assert.deepEqual(fs.readFileSync(file),before)
})

test('Corrupted, enlarged, linked or shared records cannot be consumed or overwritten',t=>{
  const {dir,file,store,state,open}=fixture(t)
  store.saveRefusal(state)
  const raw=fs.readFileSync(file,'utf8')
  function deny(){
    assert.equal(open().readRefusal(),null)
    assert.throws(()=>store.saveRefusal(state))
  }
  for(const data of ['','{','null','{}',raw.replace('"version":1','"version":2'),
    raw.replace('"id":94','"id":95'),raw.replace(state.key,'d'.repeat(64)),
    raw.replace('{','{"command":"Stop",'),raw+' '.repeat(512)]){
    fs.writeFileSync(file,data)
    deny()
    assert.equal(fs.readFileSync(file,'utf8'),data)
  }
  fs.writeFileSync(file,raw)
  fs.chmodSync(file,0o644)
  deny()
  fs.chmodSync(file,0o600)
  fs.chmodSync(dir,0o755)
  deny()
  fs.chmodSync(dir,0o700)
  const side=join(dir,'private')
  fs.linkSync(file,side)
  deny()
  fs.unlinkSync(file)
  fs.symlinkSync(side,file)
  deny()
  assert.equal(fs.readlinkSync(file),side)
  assert.equal(fs.readFileSync(side,'utf8'),raw)
})
