'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {join}=require('node:path')
const {tmpdir}=require('node:os')
const {fork}=require('node:child_process')
const {once}=require('node:events')
const root=process.env.TELTO_PACKAGE||join(__dirname,'..')
const {build,blocks,problem,ready}=require(join(root,'homebridge-ui/public/editor.js'))

test('The editor preserves child settings and prevents a stale or unconfirmed manual activation',()=>{
  const child={username:'00:11:22:33:44:55',port:45678}
  const prior={platform:'homebridge-teltocharge.TeltoCharge',name:'Car',mode:'off',_bridge:child}
  const s={address:'192.168.42.12',port:9443,configured:true,mode:'manual',child:true,aligned:false}
  assert.throws(()=>blocks([prior,prior]),/MULTIPLE/)
  assert.throws(()=>blocks([{platform:'Other'}]),/HOST/)
  assert.throws(()=>build([prior],s,'manual','Car'),/REACTIVATE/)
  assert.throws(()=>build([prior],{...s,child:false},'manual','Car',true),/REACTIVATE/)
  assert.throws(()=>build([],s,'inspect','Car'),/STALE/)
  assert.throws(()=>build([],s,'off','   '),/NAME/)
  assert.deepEqual(build([prior],s,'manual','Driveway',true),[{...prior,name:'Driveway',mode:'manual',
    bindAddress:s.address,port:s.port}])
  assert.deepEqual(build([],s,'demo','Charger'),[{platform:'TeltoCharge',mode:'demo',name:'Charger'}])
  assert.equal(prior.mode,'off')
  const live={listening:true,authenticated:true,identified:true,connector:'Available',native:{state:'failed'}}
  const state={...s,aligned:true,nativeNoAuth:true,live}
  assert.match(problem(state),/Unable to read/)
  assert.equal(ready(state),false)
  assert.match(problem({...state,live:null}),/No recent/)
  assert.match(problem({...state,live:{...live,native:{},connector:'Charging'}}),/uncertain/)
  assert.equal(ready({...state,live:{...live,native:{verified:true}}}),true)
})

test('Real UI child handshake and private routes use disposable Homebridge storage',async t=>{
  const temp=fs.mkdtempSync(join(tmpdir(),'telto-ui-'))
  const config=join(temp,'config.json')
  fs.writeFileSync(config,JSON.stringify({bridge:{pin:'SECRET-ONLY'},platforms:[{platform:'config',auth:'form'}]}))
  const child=fork(join(root,'homebridge-ui/server.js'),[],{stdio:['ignore','pipe','pipe','ipc'],cwd:temp,
    execArgv:[],env:{PATH:process.env.PATH,HOME:temp,TMPDIR:temp,
      HOMEBRIDGE_STORAGE_PATH:temp,HOMEBRIDGE_CONFIG_PATH:config,HOMEBRIDGE_UI_VERSION:'5.30.2'}})
  t.after(()=>{
    child.stdout.destroy()
    child.stderr.destroy()
    if(child.exitCode===null && child.signalCode===null)child.kill()
    fs.rmSync(temp,{recursive:true,force:true})
  })
  let id=0,out='',errors=''
  child.stdout.on('data',chunk=>{out+=chunk})
  child.stderr.on('data',chunk=>{errors+=chunk})
  const receive=async()=> (await once(child,'message',{signal:AbortSignal.timeout(6000)}))[0]
  assert.deepEqual(await receive(),{action:'ready',payload:{server:true}})
  const call=async(path,body={})=>{
    const requestId='ui-'+(++id)
    const result=receive()
    child.send({action:'request',path,body,requestId})
    const reply=await result
    assert.equal(reply.action,'response')
    assert.equal(reply.payload.requestId,requestId)
    return reply.payload
  }
  const first=await call('/state')
  assert.equal(first.success,true)
  assert.equal(first.data.configured,false)
  assert.ok(!JSON.stringify(first).includes('SECRET-ONLY'))
  const {hostRevision,revision}=first.data
  const denied=await call('/provision',{hostRevision,revision,serial:'SENSITIVE'})
  assert.equal(denied.success,false)
  assert.equal(denied.data.message,'CONSENT')
  assert.equal((await call('/validate',{hostRevision,revision})).data,true)
  assert.deepEqual(fs.readdirSync(temp),['config.json'])
  const exit=once(child,'exit',{signal:AbortSignal.timeout(4000)})
  child.disconnect()
  // The UI utility shuts itself down with SIGTERM when the modal closes.
  const [code,signal]=await exit
  assert.ok(code===0||signal==='SIGTERM')
  assert.equal(errors,'')
  assert.doesNotMatch(out,/SENSITIVE|SECRET-ONLY/)
})
