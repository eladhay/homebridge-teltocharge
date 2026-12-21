'use strict'
// Optional browser smoke test. The real Homebridge UI page builder and browser
// library run against a synthetic parent window, disposable files and mock LAN.
// No Homebridge server is started. Every browser request is fulfilled locally.
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {join,resolve}=require('node:path')
const {tmpdir}=require('node:os')
const host=resolve(process.env.HOMEBRIDGE_UI_ROOT||'/usr/local/lib/node_modules/homebridge-config-ui-x')
const {PluginsSettingsUiService}=require(join(host,'dist/modules/custom-plugins/plugins-settings-ui/plugins-settings-ui.service.js'))
const {chromium}=require(process.env.PLAYWRIGHT_ROOT||'playwright')
const root=process.env.TELTO_PACKAGE||resolve(__dirname,'..')
const ui=join(root,'homebridge-ui/public')
const {createOnboarding}=require(join(root,'lib/onboarding'))
const {createSetup}=require(join(root,'lib/setup'))
const {bridgeFiles}=require(join(root,'lib/commission'))
const {createMonitor}=require(join(root,'lib/monitor'))
const storage=fs.mkdtempSync(join(tmpdir(),'telto-example-'))
const config=join(storage,'config.json')
const target=process.argv[2]&&resolve(process.argv[2])
const ip='192.168.42.15'
let blocks=[], staged, enabled=false,secret,saves=0
const save=()=>fs.writeFileSync(config,JSON.stringify({platforms:[{platform:'config',auth:'form'},...blocks]}),{mode:0o600})
const setup=createSetup(storage,{networkInterfaces:()=>({test:[{address:ip,netmask:'255.255.255.0',internal:false}]})})
const routes=createOnboarding(storage,config,setup)
const theme={mode:'light'}
// The editor uses its real private approval files and monitoring engine.
// Only the charging session and charger replies are simulated.
function sampleCharger(){
  const io=bridgeFiles(join(storage,'teltocharge'),setup.state().revision,'sample-device')
  const station={verified:true,transaction:{id:7},read:()=>({status:'Charging',inUse:true})}
  const outgoing=[]
  const monitor=createMonitor({manual:true,meterStore:io,bindingCurrent:io.current},station,frame=>outgoing.push(frame))
  const original={MeterValuesSampledData:'Energy.Active.Import.Register',MeterValueSampleInterval:'3600'}
  const settings={...original}
  monitor.boot()
  function report(connectorAt=Date.now()){
    io.publishStatus({listening:true,authenticated:true,identified:true,connector:'Charging',connectorAt,
      session:true,canStop:true,nativeActive:true,native:{value:'2',verified:true,state:'verified'},...monitor.read()})
  }
  function complete(action){
    assert.equal(routes['/state']().live.reporting.busy,true)
    const keys=Object.keys(original)
    const writes=action==='enable'?keys:[...keys].reverse()
    // Two changes, each followed by an independent read of both keys.
    for(const expected of [null,writes[0],null,writes[1],null]){
      monitor.tick(false)
      assert.equal(outgoing.length,1)
      const [,id,kind,payload]=outgoing.shift()
      if(!expected){
        assert.equal(kind,'GetConfiguration')
        assert.deepEqual(payload.key,keys)
        monitor.receive([3,id,{configurationKey:keys.map(key=>({key,value:settings[key],readonly:false}))}])
      }else{
        assert.equal(kind,'ChangeConfiguration')
        assert.equal(payload.key,expected)
        settings[expected]=payload.value
        monitor.receive([3,id,{status:'Accepted'}])
      }
    }
    assert.equal(io.takeMeterRequest(),null)
    assert.equal(monitor.read().monitoring,action==='enable')
    if(action==='enable'){
      assert.equal(settings.MeterValuesSampledData.split(',').length,6)
      assert.equal(settings.MeterValueSampleInterval,'15')
    }else{
      assert.deepEqual(settings,original)
      assert.equal(io.loadMeterRecord(),null)
      assert.equal(monitor.read().meter,null)
    }
  }
  function sample(at){
    const point=(measurand,value,unit,phase)=>({measurand,value:String(value),unit,phase})
    const sampledValue=[
      point('Power.Active.Import',10920,'W'),point('Energy.Active.Import.Register',1028450,'Wh'),
      point('Current.Offered',16,'A'),point('Temperature',31.5,'Celsius'),
      ...[15.8,15.9,16].map((n,i)=>point('Current.Import',n,'A','L'+(i+1))),
      ...[230,231,229].map((n,i)=>point('Voltage',n,'V','L'+(i+1)+'-N'))
    ]
    monitor.receive([2,'demo','MeterValues',{connectorId:1,transactionId:station.transaction.id,
      meterValue:[{timestamp:new Date(at).toISOString(),sampledValue}]}],[3,'demo',{}])
  }
  return {report,complete,sample}
}
async function verify(browser){
  save()
  const version=require(join(host,'package.json')).version
  const renderer=new PluginsSettingsUiService(null,null,{webRoot:'',package:{version},uiSettings:()=>({formAuth:true})},null)
  // Supply only sample plugin metadata. No live instance or config is queried.
  const pageBody=await renderer.buildIndexHtml({plugin:{name:'homebridge-teltocharge'},publicPath:ui},'')
  const page=await browser.newPage({viewport:{width:730,height:1250},deviceScaleFactor:2,acceptDownloads:true,
    locale:'en-US',timezoneId:'UTC'})
  const issues=[]
  const meterRequests=[]
  page.setDefaultTimeout(5600)
  page.on('pageerror',e=>issues.push(e.message))
  const outer=`<!doctype html><style>*{margin:0;border:0}iframe{width:100%;height:1900px;display:block}</style>
    <script>window.onmessage=async({source,data:m})=>{
      if(m.action==='loaded')return source.postMessage({action:'ready'},location.origin)
      const r=await window.route(m)
      if(m.requestId)source.postMessage({action:'response',requestId:m.requestId,...r},location.origin)
    }</script><iframe src="/ui/index.html"></iframe>`
  await page.exposeFunction('route',m=>{
    let data
    switch(m.action){
      case 'user.lightingMode':data=theme.mode;break
      case 'config.get':data=staged??blocks;break
      case 'config.update':
        staged=[Object.assign({},blocks[0],m.pluginConfig[0],{platform:'TeltoCharge'})]
        data=staged;break
      case 'config.save':
        blocks=staged
        saves++
        save()
        data=blocks
        break
      case 'button.save.enabled':enabled=true;break
      case 'button.save.disabled':enabled=false;break
      case 'request':
        try {
          if(m.path==='/meter')meterRequests.push(m.body.action)
          data=routes[m.path](m.body)
          if(data?.passwordHex)secret=data.passwordHex
        } catch(e){return {success:false,data:{message:e.code}}}
        break
    }
    return {success:true,data}
  })
  const files={
    '/':['text/html',outer],
    '/ui/index.html':['text/html',pageBody],
    '/assets/plugin-ui-utils/ui.js':['text/javascript',fs.readFileSync(join(host,'public/assets/plugin-ui-utils/ui.js'))],
    '/ui/setup.css':['text/css',fs.readFileSync(join(ui,'setup.css'))],
    '/ui/editor.js':['text/javascript',fs.readFileSync(join(ui,'editor.js'))]
  }
  await page.route('**/*',route=>{
    const url=new URL(route.request().url())
    const file=url.origin==='https://bridge.invalid' && files[url.pathname]
    if(!file){issues.push('Unexpected request');return route.abort()}
    return route.fulfill({contentType:file[0]+'; charset=utf-8',body:file[1]})
  })
  const f=page.frameLocator('iframe')
  const el=selector=>f.locator(selector)
  const btn=id=>el('[data-action="'+id+'"]').last()
  const fill=(id,v)=>el('#tc-'+id).fill(v)
  const check=id=>el('#tc-'+id).check()
  const click=async id=>{
    await btn(id).click()
    await el('#tc-view:not([aria-busy=true])').waitFor()
  }
  const reload=async()=>{staged=undefined;await page.goto('https://bridge.invalid/');await el('#tc h1,#tc h2').first().waitFor()}
  async function capture(id){
    const body=el('#tc')
    assert.ok(await body.evaluate(e=>e.scrollWidth<=e.clientWidth+1),'horizontal overflow in '+id)
    assert.equal(await el('#tc-secret').count(),0)
    const text=await body.innerText()
    assert.ok(!text.includes('SAMPLE-TEST-000')&&(!secret||!text.includes(secret)))
    assert.doesNotMatch(text,/sample-device|02:01:02:03:04:05|meterRevision/)
    if(target) {
      // Capture the resting view while keeping live keyboard navigation intact.
      await body.evaluate(e=>e.ownerDocument.activeElement?.blur())
      await body.screenshot({path:join(target,'setup-'+id+'.png'),animations:'disabled'})
    }
  }
  async function captureMeter(id){
    await reload()
    if(theme.mode==='dark')await el('#tc.dark').waitFor()
    await click('monitor')
    assert.equal(await el('#tc-meter-state').innerText(),'Fresh')
    const text=await el('#tc-meter-body').innerText()
    assert.match(text,/4 s ago/)
    assert.match(text,/Charger report 8 s ago/)
    assert.match(text,/Session confirmed · Stop available/)
    assert.deepEqual(await el('#tc-meter-values dt').allTextContents(),
      ['Power','Energy register','Current drawn','Current offered','Voltage','Temperature'])
    assert.deepEqual(await el('#tc-meter-values dd:not(.phase)').allTextContents(),
      ['10.92 kW','1,028.45 kWh','16 A','31.5 °C'])
    assert.deepEqual(await el('#tc-meter-values .phase > span').allTextContents(),
      ['L1','L2','L3','L1-N','L2-N','L3-N'])
    assert.deepEqual(await el('#tc-meter-values .phase b').allTextContents(),
      ['15.8 A','15.9 A','16 A','230 V','231 V','229 V'])
    await capture(id)
  }
  try{
    await reload()
    await capture('welcome')
    await click('demo');await click('sim-Charging')
    assert.match(await el('#tc-view').innerText(),/drawing power/)
    await click('sim-Offline');assert.equal(staged,undefined)
    await click('step-1')
    await capture('bridge')
    await fill('serial','SAMPLE-TEST-000')
    await click('network')
    await capture('security')
    await click('provision')
    assert.ok(await el('#tc-note.issue').isVisible())
    await check('unplugged');await check('backup');await click('provision')
    assert.equal(await el('#tc-secret').getAttribute('type'),'password')
    assert.match(secret,/^[\da-f]{40}$/)
    const download=page.waitForEvent('download')
    await click('download')
    const cert=await download
    assert.equal(fs.readFileSync(await cert.path(),'utf8').trim(),setup.root().trim())
    await click('stage-current');await click('commit')
    assert.equal(saves,0)
    assert.equal(staged,undefined)
    await click('back-review')
    assert.equal(await el('#tc-secret').inputValue(),secret)
    await click('forget');await click('stage-current')
    await capture('save')
    assert.equal(enabled,false)
    assert.equal(saves,0)
    await click('commit')
    assert.match(await el('#tc h2').innerText(),/settings verified/)
    assert.equal(saves,1)
    assert.equal(blocks[0].mode,'inspect')
    assert.ok(!JSON.stringify(blocks).includes(secret))
    assert.ok(!JSON.stringify(blocks).includes('SAMPLE-TEST-000'))
    blocks[0]._bridge={username:'02:01:02:03:04:05',port:51931};save()
    const report=(v='1',connector='Available',extra={})=>bridgeFiles(join(storage,'teltocharge'),setup.state().revision).publishStatus({
      listening:true,authenticated:true,identified:true,connector,connectorAt:Date.now(),nativeActive:setup.state().nativeNoAuth,
      offlineSettings:{LocalAuthorizeOffline:true,AllowOfflineTxForUnknownId:false,LocalAuthListEnabled:false,
        AuthorizationCacheEnabled:null,LocalPreAuthorize:null},
      native:{value:v,readOnly:false,verified:true,state:'verified'},...extra
    })
    report()
    await reload();await click('step-3')
    await capture('phone')
    await page.setViewportSize({width:390,height:1400});await capture('mobile')
    await page.setViewportSize({width:730,height:1250})
    await click('step-4')
    await el('#tc-offline summary').click()
    assert.deepEqual(await el('#tc-offline strong').allTextContents(),
      ['Enabled','Disabled','Unknown','Disabled','Unknown'])
    await capture('checks')
    report('1','Preparing')
    await el('.checkrow b').filter({hasText:'Preparing'}).waitFor({timeout:8000})
    assert.ok(await el('#tc-offline').evaluate(e=>e.open))
    report()
    await click('step-5');await check('home');await check('card')
    await check('unplugged');await check('agree');await click('configure')
    assert.equal(blocks[0].mode,'inspect')
    assert.equal(saves,1)
    await click('commit')
    assert.match(await el('#tc h2').innerText(),/settings verified/)
    assert.equal(saves,2)
    assert.equal(blocks[0].mode,'manual')
    assert.equal(blocks[0]._bridge.port,51931)
    assert.equal(setup.state().nativeNoAuth,true)
    report()
    await reload();await click('step-5');await capture('access')
    await check('consent');await click('native-2')
    assert.equal(routes['/state']().queued.to,'2')
    await click('step-5');await click('cancel')
    assert.equal(routes['/state']().queued,null)
    assert.equal(routes['/state']().original,null)
    assert.doesNotMatch(await el('#tc').innerText(),/Before the first guided change attempt/)
    await click('step-6');await capture('home')
    theme.mode='dark'
    await page.setViewportSize({width:350,height:1500})
    report('2');await reload()
    await el('#tc.dark').waitFor()
    await capture('dark')
    // An inherited profile can have earlier history outside the setup guide.
    fs.writeFileSync(join(storage,'teltocharge','original-mode.json'),JSON.stringify({value:'1'}),{flag:'wx',mode:0o600})
    await reload()
    for(const id of [0,1,2,3,4,5,6]){
      await click('step-'+id)
      if(id===4) await el('#tc-offline summary').click()
      if(id===5){
        const details=await el('#tc').innerText()
        assert.match(details,/Before the first guided change attempt, the charger reported mode 1/)
        assert.match(details,/Earlier settings may differ/)
        assert.match(details,/Default ID · mode 2/)
        assert.doesNotMatch(details,/Original recorded mode/)
      }
      assert.ok(await el('#tc').evaluate(e=>e.scrollWidth<=e.clientWidth+1),'mobile overflow '+id)
    }
    for(const [extra,line,note] of [
      [{session:true,pending:true},'Session confirmed · Request pending',/Avoid another tap/],
      [{session:false,uncertain:true},'Charger reports charging · Stop unavailable',/session is uncertain/],
      [{session:true,recovered:true},'Session recovered · Stop unavailable',/Use the vehicle controls/],
      [{session:true,recovered:true,canStop:true},'Session recovered · Stop available',/Verify each change/]
    ]){
      report('2','Charging',extra)
      await reload();await click('step-4')
      const text=await el('#tc').innerText()
      assert.ok(text.includes(line),line)
      assert.match(text,note)
      if(extra.session)assert.doesNotMatch(text,/session is uncertain/)
      assert.ok(await el('#tc').evaluate(e=>e.scrollWidth<=e.clientWidth+1),'mobile session status')
    }
    for(const unconfirmed of ['start','stop']){
      report('2','Unknown',{authenticated:false,identified:false,unconfirmed,error:'disconnected'})
      await reload();await click('step-4')
      const message=unconfirmed==='start'?'Start was not confirmed':'Stop was not confirmed'
      assert.ok((await el('#tc').innerText()).includes(message))
      await click('monitor')
      assert.ok((await el('#tc-meter-body').innerText()).includes(message))
      assert.equal(await el('#tc-meter-state').innerText(),'Offline')
      assert.ok(await el('#tc').evaluate(e=>e.scrollWidth<=e.clientWidth+1))
      assert.deepEqual(meterRequests,[])
    }
    report('2','Unknown',{recognized:true,connectorAt:null,session:false,pending:false,
      canStart:false,canStop:false,uncertain:true,monitoring:false,reporting:{state:'unverified',busy:false},
      reconnect:{status:'rejected',meter:'rejected',phase:'quiet',heartbeat:true}})
    const advisory=/declined all three status requests and the meter check/
    assert.equal(routes['/state']().live.reconnect?.status,'rejected')
    await reload();await click('step-4')
    assert.match(await el('#tc-check-status').innerText(),advisory)
    assert.equal(await el('#tc-connection').innerText(),'Connected')
    await capture('reconnect')
    await click('monitor')
    assert.match(await el('#tc-meter-body').innerText(),advisory)
    assert.equal(await el('#tc-meter-state').innerText(),'Unverified')
    assert.deepEqual(meterRequests,[])
    for(const resume of ['new','matched']){
      report('2','SuspendedEVSE',{resume,sessionMismatch:true,displayStopped:true,
        session:false,pending:false,uncertain:true,canStart:true,canStop:false,nativeActive:true})
      await reload();await click('step-4')
      const details=await el('#tc').innerText()
      assert.match(details,/Start available in Home/)
      assert.match(details,resume==='new'?/new session only\. The charger may decline/:/Homebridge declined on this cable/)
      assert.doesNotMatch(details,/End paused transaction|Start, Stop and live readings are unavailable/)
      assert.ok(await el('#tc').evaluate(e=>e.scrollWidth<=e.clientWidth+1),'mobile same-cable recovery')
      await capture('recovery-'+resume)
    }
    report('2');await reload();await click('step-1')
    await fill('name','A cancelled name');await click('stage-current')
    await reload();await click('step-1')
    assert.notEqual(await el('#tc-name').inputValue(),'A cancelled name')
    assert.equal(saves,2)
    await fill('name','Lab Charger');await click('stage-current');await click('commit')
    assert.equal(saves,3)
    await reload();await click('step-1')
    assert.equal(await el('#tc-name').inputValue(),'Lab Charger')
    await click('stage-current')
    blocks[0]._bridge.name='Child edited elsewhere'
    save()
    await click('commit')
    assert.ok(await el('#tc-note.issue').isVisible())
    assert.equal(saves,3)
    assert.equal(blocks[0]._bridge.name,'Child edited elsewhere')
    await reload();await click('step-1')
    blocks[0].name='Changed elsewhere'
    save()
    await click('stage-current')
    assert.ok(await el('#tc-note.issue').isVisible())
    assert.equal(enabled,false)
    // A Matter review must leave the existing HAP child and private consent
    // alone. Reopen to verify both directions against the saved host block.
    theme.mode='light'
    await page.setViewportSize({width:730,height:1250})
    blocks[0]._bridge.matter={port:5541}
    save()
    const before=structuredClone(blocks[0])
    report('2')
    for(const on of [true,false]){
      await reload();await click('step-6')
      assert.equal(await el('#tc-matter').isChecked(),!on)
      assert.ok(await btn('stage-matter').isDisabled())
      await el('#tc-matter').setChecked(on)
      await click('stage-matter')
      assert.equal(staged,undefined)
      assert.equal(blocks[0].matterOutlet===true,!on)
      await click('commit')
      assert.match(await el('#tc h2').innerText(),/settings verified/)
      assert.deepEqual(blocks[0],{...before,matterOutlet:on})
      assert.equal(routes['/state']().childMatter,true)
      assert.equal(routes['/state']().hostMatterOutlet,on)
    }
    assert.equal(saves,5)
    const charger=sampleCharger()
    charger.report()
    await reload();await click('monitor')
    assert.equal(await el('#tc-meter-state').innerText(),'Monitoring off')
    await el('#tc-reporting summary').click()
    await click('meter-enable')
    assert.ok(await el('#tc-note.issue').isVisible())
    await check('meter-enable');await click('refresh')
    assert.deepEqual(meterRequests,[])
    await click('meter-enable')
    assert.deepEqual(meterRequests,['enable'])
    charger.complete('enable')
    // Freeze only the browser clock. The worker still validates real file
    // timestamps and the editor computes both sample ages.
    const anchor=Date.now()+1000
    charger.sample(anchor-4000)
    charger.report(anchor-8000)
    await page.clock.setFixedTime(anchor)
    await captureMeter('monitor')
    theme.mode='dark'
    await page.setViewportSize({width:390,height:1500})
    await captureMeter('monitor-mobile')
    await el('#tc-reporting summary').click()
    await check('meter-restore')
    assert.deepEqual(meterRequests,['enable'])
    await click('meter-restore')
    assert.deepEqual(meterRequests,['enable','restore'])
    charger.complete('restore')
    charger.report()
    await page.clock.setFixedTime(Date.now()+1000)
    await click('refresh')
    assert.match(await el('#tc-reporting').innerText(),/confirmed its original reporting settings/)
    assert.equal(await el('#tc-meter-state').innerText(),'Monitoring off')
    assert.equal(await el('#tc-meter-values .no-value').count(),6)
    assert.equal(saves,5)
    assert.deepEqual(blocks[0],{...before,matterOutlet:false})
    assert.equal(enabled,false)
    assert.deepEqual(issues,[])
    console.log('Browser checks passed with Homebridge UI '+version+' and synthetic charger data.')
  } catch(e){
    const status=await el('#tc-note').innerText({timeout:500}).catch(()=>'no editor message')
    console.error('Editor status:',status.slice(0,180),'Browser errors:',issues.slice(0,3))
    throw e
  }
}
async function main(){
  let browser
  try{
    if(target)fs.mkdirSync(target,{recursive:true})
    browser=await chromium.launch({executablePath:process.env.CHROME_EXECUTABLE,headless:true})
    await verify(browser)
  }finally{
    if(browser)await browser.close()
    fs.rmSync(storage,{recursive:true,force:true})
  }
}
main().catch(e=>{console.error(e.message.slice(0,600));process.exitCode=1})
