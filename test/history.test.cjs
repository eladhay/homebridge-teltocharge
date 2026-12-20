'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const fs=require('node:fs')
const {tmpdir}=require('node:os')
const {join}=require('node:path')
const root=process.env.TELTO_PACKAGE || join(__dirname,'..')
const {createRecovery}=require(join(root,'lib','recovery.js'))

const stop=Date.parse('2026-01-01T00:00:00Z')
const identity='TEST-ENDPOINT', serial='TEST-STATION'
function fixture(t) {
  const dir=fs.mkdtempSync(join(tmpdir(),'telto-history-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const open=()=>createRecovery(dir,identity,serial)
  const store=open()
  const key=store.receipt(94,'TEST-TAG',[true,false,[]])
  const state={stop,ended:[92,91],refused:{id:94,t:stop+1,key}}
  return {dir,path:join(dir,'history.json'),session:join(dir,'session.json'),open,store,state}
}

test('Refusal history is private, bounded and scoped to an exact Stop on the same station',t=>{
  const {dir,path,open,store,state}=fixture(t)
  assert.equal(store.loadHistory(stop),null)
  store.saveHistory(state)
  assert.equal(fs.statSync(path).mode & 0o777,0o600)
  const raw=fs.readFileSync(path,'utf8')
  assert.doesNotMatch(raw,/TEST-|idTag|password|command|authorization/i)
  assert.deepEqual(open().loadHistory(stop),state)
  for(const value of [stop+1,stop-1,String(stop),null,undefined])
    assert.equal(store.loadHistory(value),null)
  for(const other of [createRecovery(dir,'OTHER',serial),createRecovery(dir,identity,'OTHER')]){
    assert.equal(other.loadHistory(stop),null)
    assert.throws(()=>other.saveHistory(state))
    assert.equal(fs.readFileSync(path,'utf8'),raw)
  }
  const next={stop:stop+100,ended:[2147483647,90,85,80,70,50,6,1],refused:null}
  const before=fs.statSync(path)
  store.saveHistory(next)
  assert.notEqual(fs.statSync(path).ino,before.ino)
  assert.deepEqual(fs.readdirSync(dir),['history.json'])
  assert.equal(store.loadHistory(stop),null)
  assert.deepEqual(open().loadHistory(next.stop),next)
})

test('Legacy v1 recovery remains byte compatible and independent of optional history',t=>{
  const {path,session,store,open,state}=fixture(t)
  const legacy={issued:null,stoppedAt:stop,availableAt:null,hold:false}
  const digest=createHash('sha256').update(JSON.stringify([1,identity,serial,legacy])).digest('hex')
  const raw=JSON.stringify({version:1,...legacy,digest})+'\n'
  fs.writeFileSync(session,raw,{mode:0o600})
  assert.deepEqual(store.load(),legacy)
  assert.equal(store.loadHistory(stop),null)
  for(const refused of [null,state.refused]){
    const history={stop,ended:[],refused}
    store.saveHistory(history)
    assert.deepEqual(open().loadHistory(stop),history)
    assert.equal(fs.readFileSync(session,'utf8'),raw)
  }
  fs.writeFileSync(path,'not a record')
  assert.equal(store.loadHistory(stop),null)
  assert.deepEqual(open().load(),legacy)
  store.save(legacy)
  assert.equal(fs.readFileSync(session,'utf8'),raw)
  assert.equal(fs.readFileSync(path,'utf8'),'not a record')
})

test('Invalid or extra history fields never reach storage or replace a good record',t=>{
  const {path,store,state}=fixture(t)
  store.saveHistory(state)
  const raw=fs.readFileSync(path,'utf8')
  const invalid=[{stop:0},{stop:1.1},{stop:Infinity},{stop:'1'},{ended:null},{ended:[1,1]},
    {ended:Array(1)},{ended:[1,2,3,4,5,6,7,8,9]},{ended:[94]},{command:'Stop'},
    {refused:undefined},{refused:false},{refused:{}},{refused:[]}]
  for(const id of [0,-1,1.5,NaN,2147483648,'1',null]){
    invalid.push({ended:[id]},{refused:{...state.refused,id}})
  }
  for(const changes of [{id:92},{t:stop},{t:stop-1},{t:Infinity},{t:stop+0.5},
    {key:null},{key:'0'.repeat(63)},{key:'A'.repeat(64)},{key:'x'.repeat(64)},
    {idTag:'TEST-TAG'}])invalid.push({refused:{...state.refused,...changes}})
  for(const changes of invalid)assert.throws(()=>store.saveHistory({...state,...changes}))
  assert.equal(fs.readFileSync(path,'utf8'),raw)
})

test('Invalid, altered, oversized or unsafe history is ignored but never overwritten',t=>{
  const {dir,path,store,state}=fixture(t)
  store.saveHistory(state)
  const raw=fs.readFileSync(path,'utf8')
  const deny=()=>{
    assert.equal(store.loadHistory(stop),null)
    assert.throws(()=>store.saveHistory(state))
  }
  for(const data of ['', 'null', '{}','{',raw.replace('"id":94','"id":95'),
    raw.replace('"version":1','"version":2'),raw.replace('{','{"command":"Stop",'),
    raw+' '.repeat(1024)]){
    fs.writeFileSync(path,data)
    deny()
    assert.equal(fs.readFileSync(path,'utf8'),data)
  }
  fs.writeFileSync(path,raw)
  fs.chmodSync(path,0o644)
  deny()
  fs.chmodSync(path,0o600)
  fs.chmodSync(dir,0o755)
  deny()
  fs.chmodSync(dir,0o700)
  const side=join(dir,'other')
  fs.linkSync(path,side)
  deny()
  fs.unlinkSync(path)
  fs.symlinkSync(side,path)
  deny()
  assert.equal(fs.readlinkSync(path),side)
  assert.equal(fs.readFileSync(side,'utf8'),raw)
})
