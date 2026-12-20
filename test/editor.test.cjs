'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {join}=require('node:path')
const {tmpdir}=require('node:os')
const {fork}=require('node:child_process')
const {once}=require('node:events')
const root=process.env.TELTO_PACKAGE||join(__dirname,'..')
const {build,blocks,problem,ready,connectorLabel,sessionLine,offlineDiagnostics,isHoobsEditor,saveReviewed}=require(join(root,'homebridge-ui/public/editor.js'))

test('Save compares both snapshots again and preserves the exact child through the host round trip',async()=>{
  const original=[{platform:'homebridge-teltocharge.TeltoCharge',name:'Original',mode:'off',
    _bridge:{username:'02:11:22:33:44:55',port:51444,env:{TEST:'fixture'}},extra:{custom:4}}]
  const changed=build(original,{},'demo','New label')
  for(const fault of ['before','during','drop','alter','extra','modal','disk','reply','none']){
    const stored=structuredClone(original)
    let modal=structuredClone(original),saves=0,checks=0
    const stage={
      disableSaveButton(){},
      getPluginConfig:async()=>modal,
      updatePluginConfig:async data=>{
        modal=data
        modal[0].platform='TeltoCharge'
        if(fault==='drop')delete modal[0]._bridge
        if(fault==='alter')modal[0]._bridge.port++
        if(fault==='extra')delete modal[0].extra
        return modal
      },
      savePluginConfig:async()=>{
        saves++
        if(fault==='reply')throw Error('server response lost')
        stored[0]=structuredClone(modal[0])
        if(fault==='disk')stored[0]._bridge.port++
      }
    }
    if(fault==='modal')modal[0].name='Changed by another editor'
    const validate=async()=>{
      checks++
      if(fault==='before'||(fault==='during'&&checks===2))throw Error('STALE')
    }
    const run=()=>saveReviewed(stage,original,changed,validate,async()=>assert.deepEqual(stored,modal))
    if(fault==='none'){
      await run()
      assert.deepEqual(stored,[{...original[0],platform:'TeltoCharge',mode:'demo',name:'New label'}])
      assert.equal(saves,1)
      assert.equal(checks,2)
    }else if(['reply','disk'].includes(fault)){
      await assert.rejects(run,/SAVE_UNCERTAIN/)
      assert.equal(saves,1)
    }else{
      await assert.rejects(run,/STALE|LOCKED/)
      assert.equal(saves,0)
      assert.deepEqual(stored,original)
    }
  }
})

test('Only the dedicated HOOBS embed uses the read-only setup path',()=>{
  const path='/ui/plugin-utils/homebridge-teltocharge/index.html'
  const host={plugin:{name:'homebridge-teltocharge',globalInstall:false},serverEnv:{},showSchemaForm(){}}
  assert.equal(isHoobsEditor(host,path),true)
  assert.equal(isHoobsEditor(host,'/ui/plugin-utils/homebridge-teltocharge/'),true)
  assert.equal(isHoobsEditor(host,'/ui/index.html'),false)
  assert.equal(isHoobsEditor(host,path+'-extra'),false)
  assert.equal(isHoobsEditor({...host,plugin:{name:'another-plugin'}},path),false)
  for(const formAuth of [false,true])assert.equal(isHoobsEditor({...host,serverEnv:{formAuth}},path),false)
  assert.equal(isHoobsEditor({...host,disableSaveButton(){}},path),true)
  assert.equal(isHoobsEditor({...host,plugin:{...host.plugin,globalInstall:true}},path),false)
  assert.equal(isHoobsEditor({...host,serverEnv:undefined},path),false)
  assert.equal(isHoobsEditor({...host,serverEnv:{platform:'darwin'}},path),false)
  assert.equal(isHoobsEditor({...host,showSchemaForm:null},path),false)
})

for(const version of ['5.1.8','5.1.17'])test('HOOBS '+version+' opens the guide without reading settings, changing Save or sending a write',async()=>{
  const vm=require('node:vm')
  const calls=[],elements=new Map()
  function element(id){
    if(!elements.has(id)) elements.set(id,{classList:{toggle(){}},addEventListener(event,cb){this[event]=cb}})
    return elements.get(id)
  }
  const host={plugin:{name:'homebridge-teltocharge',globalInstall:false},serverEnv:{},
    showSchemaForm(){calls.push('show')},getPluginConfig(){calls.push('read')},
    request(){calls.push('request')},updatePluginConfig(){calls.push('update')},
    addEventListener(event,cb){this[event]=cb}}
  if(version==='5.1.17')Object.assign(host,{
    disableSaveButton(){calls.push('disable')},enableSaveButton(){calls.push('enable')},
    async userCurrentLightingMode(){calls.push('lighting');return 'dark'}
  })
  const document={getElementById:element,querySelector:element,body:{classList:{contains:()=>true}}}
  const window={homebridge:host,location:{pathname:'/ui/plugin-utils/homebridge-teltocharge/'},addEventListener(){}}
  vm.runInNewContext(fs.readFileSync(join(root,'homebridge-ui/public/editor.js'),'utf8'),{window,document})
  await host.ready()
  assert.match(element('tc-view').innerHTML,/HOOBS simulator/)
  assert.match(element('tc-view').innerHTML,/HOOBS is unsupported/)
  assert.doesNotMatch(element('tc-view').innerHTML,/before enabling OCPP/)
  assert.doesNotMatch(element('tc-view').innerHTML,/<input|<form/i)
  assert.deepEqual(calls,[])
  element('#tc [data-action="hoobs-form"]').click()
  assert.deepEqual(calls,['show'])
  assert.match(element('tc-view').innerHTML,/one second/)
  const status=element('tc-form-mode')
  for(const mode of ['off','demo','inspect','manual']){
    host.configChanged({data:[{mode,name:'Do not show me'}]})
    assert.equal(status.textContent,'Form reports '+mode+'.')
  }
  for(const data of [null,[],[{mode:'manual'},{mode:'demo'}],[{mode:'<b>demo</b>'}],[{mode:['demo']}]])
    host.configChanged({data})
  assert.equal(status.textContent,'Check the mode in the bridge form.')
  assert.deepEqual(calls,['show'])
})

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
  const live={listening:true,authenticated:true,identified:true,connector:'Available',native:{state:'failed'},
    connectorAt:Date.now(),at:Date.now()}
  const state={...s,aligned:true,nativeNoAuth:true,live}
  assert.match(problem(state),/Unable to read/)
  assert.equal(ready(state),false)
  assert.match(problem({...state,live:null}),/No recent/)
  assert.match(problem({...state,live:{...live,native:{},connector:'Charging'}}),/uncertain/)
  assert.equal(ready({...state,live:{...live,native:{verified:true}}}),true)
})

test('Checks distinguishes a pending command, a recovered session and a missing Stop control',()=>{
  const s={aligned:true,configured:true,child:true,mode:'manual',nativeNoAuth:true}
  const live={listening:true,authenticated:true,identified:true,connector:'Charging',session:true,
    native:{verified:true,state:'verified'},canStop:false}
  const message=patch=>problem({...s,live:{...live,...patch}})
  assert.match(message({pending:true}),/Waiting for the charger/)
  assert.match(message({pending:true,uncertain:true,session:false}),/Waiting for the charger/)
  assert.match(message({recovered:true}),/Stop is unavailable/)
  assert.doesNotMatch(message({}),/uncertain|guess/)
  assert.match(message({session:false}),/uncertain/)
  assert.equal(message({canStop:true,recovered:true}),'')
  assert.equal(sessionLine({...live,pending:true}),'Session confirmed · Request pending')
  assert.equal(sessionLine({...live,recovered:true}),'Session recovered · Stop unavailable')
  assert.equal(sessionLine({...live,canStop:true,recovered:true}),'Session recovered · Stop available')
  assert.equal(sessionLine({...live,session:false,recovered:true}),'Charger reports charging · Stop unavailable')
  assert.match(message({native:{state:'failed'}}),/Stop is unavailable/)
  assert.match(message({canStop:true,native:{state:'failed'}}),/Stop is available/)
})

test('Checks warns about possible power while reconnecting or waiting on a session match',()=>{
  const s={aligned:true,configured:true,child:true,mode:'manual'}
  const l={listening:true,authenticated:true,identified:false,connector:'Unknown',native:{}}
  const warning=problem({...s,live:l})
  assert.match(warning,/vehicle|car /i)
  assert.match(warning,/stop/i)
  assert.doesNotMatch(problem({...s,mode:'inspect',live:l}),/stop/i)
  const unmatched={...l,identified:true,uncertain:true,connector:'SuspendedEVSE',session:false}
  assert.match(sessionLine(unmatched),/Stop unavailable/)
  assert.match(problem({...s,live:unmatched}),/stop/i)
  assert.doesNotMatch(sessionLine({...unmatched,uncertain:false}),/Stop unavailable/)
})

test('An uncertain session explains controls without diagnosing an unverified meter mismatch',t=>{
  const now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const s={aligned:true,configured:true,child:true,mode:'manual'}
  const live={listening:true,authenticated:true,identified:true,connector:'SuspendedEVSE',native:{},
    at:now,connectorAt:now-40000,session:false,uncertain:true}
  const message=patch=>problem({...s,live:{...live,...patch}})
  for(const connector of ['SuspendedEVSE','SuspendedEV','Charging']){
    const warning=message({connector})
    assert.match(warning,/charger is connected.*session is uncertain/)
    assert.match(warning,/Start, Stop and live readings are unavailable/)
    assert.doesNotMatch(warning,/meter report/)
  }
  assert.doesNotMatch(message({sessionMismatch:'true'}),/meter report/)
  assert.match(message({sessionMismatch:true,displayStopped:true}),/Home can show Off/)
  for(const patch of [{displayStopped:false},{sessionMismatch:false},{connector:'SuspendedEV'},{connector:'Charging'}])
    assert.doesNotMatch(message({sessionMismatch:true,displayStopped:true,...patch}),/Home can show Off/)
  for(const patch of [{at:now-15001},{connectorAt:now+1},{connectorAt:now-120000},{identified:false},
    {pending:true},{session:true},{connector:'Unknown'},{connector:'Faulted'},{error:'disconnected'}]){
    assert.doesNotMatch(message({sessionMismatch:true,...patch}),/meter report|charger is connected/)
  }
  assert.equal(message({uncertain:false,canStart:true}),'')
})

test('Home On advice requires an explicit start path and a current verified charger-side pause',t=>{
  const now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const state={configured:true,child:true,aligned:true,mode:'manual',hostMode:'manual'}
  const live={listening:true,authenticated:true,identified:true,at:now,connectorAt:now-4000,native:{},
    connector:'SuspendedEVSE',session:false,pending:false,uncertain:true,sessionMismatch:true,
    displayStopped:true,canStart:true,canStop:false}
  const message=(resume,patch={},profile={})=>problem({...state,...profile,live:{...live,resume,...patch}})
  for(const resume of ['new','matched']){
    assert.match(message(resume),/On in Home/)
    for(const patch of [{canStart:false},{canStop:true},{displayStopped:false},{sessionMismatch:'true'},
      {session:true},{pending:true},{uncertain:false},{connector:'Charging'},{connector:'SuspendedEV'},
      {identified:false},{authenticated:false},{listening:false},{error:'disconnected'},
      {at:now-15001},{connectorAt:now+1},{connectorAt:now-120000}])
      assert.doesNotMatch(message(resume,patch),/On in Home/)
    for(const profile of [{mode:'inspect'},{hostMode:'off'},{child:false},{aligned:false},{configured:false}])
      assert.doesNotMatch(message(resume,{},profile),/On in Home/)
  }
  for(const resume of [undefined,null,'other',['matched'],true,'<script>PRIVATE</script>']){
    assert.doesNotMatch(message(resume),/On in Home|PRIVATE/)
    assert.match(message(resume),/Start, Stop and live readings are unavailable/)
  }
})

test('A recent bridge update cannot refresh an old connector reading in the editor',t=>{
  const now=Date.now()
  t.mock.method(Date,'now',()=>now)
  const state={aligned:true,child:true,configured:true,mode:'inspect'}
  const live={at:now,listening:true,authenticated:true,identified:true,connector:'Available',native:{}}
  for (const connectorAt of [undefined,null,now+1,now-15001]) {
    const sample={...live,connectorAt}
    assert.equal(ready({...state,live:sample}),false)
    assert.match(problem({...state,live:sample}),/new .*report/i)
  }
  assert.match(connectorLabel({...live,connectorAt:null}),/unknown/i)
  assert.match(connectorLabel({...live,connectorAt:now-31000}),/31 s ago/)
  assert.equal(ready({...state,live:{...live,connectorAt:now-15000}}),true)
})

test('The editor renders only reported booleans and keeps offline behavior unknown',()=>{
  const unknown=offlineDiagnostics()
  assert.equal(unknown.match(/>Unknown</g)?.length,5)
  const report=offlineDiagnostics({LocalAuthorizeOffline:false,AllowOfflineTxForUnknownId:true,
    AuthorizationCacheEnabled:'<invalid>',LocalAuthListEnabled:null,LocalPreAuthorize:'false'})
  assert.match(report,/Read only/)
  assert.match(report,/Local checks while offline<code>LocalAuthorizeOffline<\/code><\/div><strong>Disabled/)
  assert.match(report,/Unknown IDs allowed offline<code>AllowOfflineTxForUnknownId<\/code><\/div><strong>Enabled/)
  assert.equal(report.match(/>Unknown</g)?.length,3)
  assert.doesNotMatch(report,/invalid/)
})

test('A host without the Homebridge UI runtime gets only the static page and no private worker',async t=>{
  const temp=fs.mkdtempSync(join(tmpdir(),'telto-static-'))
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}))
  const config=join(temp,'config.json')
  fs.writeFileSync(config,JSON.stringify({platforms:[{platform:'config',auth:'form'}]}))
  for(const extra of [{},{UIX_BASE_PATH:temp},{UIX_PLUGIN_NAME:'Config'}]){
    const child=fork(join(root,'homebridge-ui/server.js'),[],{stdio:['ignore','pipe','pipe','ipc'],cwd:temp,
      execArgv:[],env:{PATH:process.env.PATH,HOME:temp,TMPDIR:temp,...extra,
        HOMEBRIDGE_STORAGE_PATH:temp,HOMEBRIDGE_CONFIG_PATH:config,HOMEBRIDGE_UI_VERSION:'5.1.8'}})
    let output=''
    const messages=[]
    for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{output+=chunk})
    child.on('message',msg=>messages.push(msg))
    const signal=AbortSignal.timeout(6000)
    try{
      const ready=once(child,'message',{signal})
      const ended=once(child,'exit',{signal})
      ended.catch(()=>{})
      assert.deepEqual((await ready)[0],{action:'ready',payload:{server:false}})
      assert.deepEqual(await ended,[0,null])
      assert.equal(messages.length,1)
      assert.equal(output,'')
      assert.deepEqual(fs.readdirSync(temp),['config.json'])
    }finally{
      if(child.connected)child.disconnect()
    }
  }
})

test('Real UI child handshake and private routes use disposable Homebridge storage',async t=>{
  const temp=fs.mkdtempSync(join(tmpdir(),'telto-ui-'))
  const config=join(temp,'config.json')
  fs.writeFileSync(config,JSON.stringify({bridge:{pin:'SECRET-ONLY'},platforms:[{platform:'config',auth:'form'}]}))
  const child=fork(join(root,'homebridge-ui/server.js'),[],{stdio:['ignore','pipe','pipe','ipc'],cwd:temp,
    execArgv:[],env:{PATH:process.env.PATH,HOME:temp,TMPDIR:temp,UIX_BASE_PATH:temp,UIX_PLUGIN_NAME:'Config',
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
