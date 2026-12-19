'use strict'
// Exercise the actual host cache. Only the station's temporary TLS listener
// may bind to loopback. The HAP bridge is never published.
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const {once}=require('node:events')
const {randomBytes,createHash}=require('node:crypto')
const {tmpdir}=require('node:os')
const {join,resolve}=require('node:path')
const {pathToFileURL}=require('node:url')
const net=require('node:net')

test('A saved demo retires only after the real listener starts and never replaces a cached station',async t=>{
  const host=process.env.HOMEBRIDGE_ROOT || '/usr/local/lib/node_modules/homebridge'
  const root=resolve(process.env.TELTO_PACKAGE || join(__dirname,'..'))
  const dir=fs.existsSync(join(host,'dist/server.js'))?'dist':'lib'
  const load=name=>import(pathToFileURL(join(host,dir,name+'.js')))
  const {User}=await load('user')
  const {Server}=await load('server')
  const storage=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'telto-switch-')))
  t.after(()=>fs.rmSync(storage,{recursive:true,force:true}))
  User.setStoragePath(storage)
  const id='homebridge-teltocharge',modules=join(storage,'node_modules')
  fs.mkdirSync(modules,{mode:0o700})
  fs.symlinkSync(root,join(modules,id),'dir')
  const username=['02',...randomBytes(5).toString('hex').match(/../g)].join(':').toUpperCase()
  const pin=randomBytes(8).map(n=>n%10).join('').replace(/^(...)(..)(...)$/,'$1-$2-$3')
  const bridge={name:'Test Bridge',username,pin,disableIpc:true}
  const bindAddress='127.0.0.1'
  const held=net.createServer().listen(0,bindAddress)
  t.after(()=>{if(held.listening)held.close()})
  await once(held,'listening')
  const port=held.address().port
  const profile=join(storage,'teltocharge')
  fs.mkdirSync(profile,{mode:0o700})
  const {cert,key}=require(join(root,'lib/certificates')).issueCertificate(bindAddress,storage)
  const put=(file,data)=>fs.writeFileSync(join(profile,file),data,{mode:0o600})
  put('cert.pem',cert)
  put('key.pem',key)
  const passwordHash=createHash('sha256').update(randomBytes(20)).digest('hex')
  const cache=join(storage,'accessories','cachedAccessories')
  let simulator,physical
  async function boot(mode,outcome){
    // A user can rename a real station. Never remove anything by its name.
    const config={platform:'TeltoCharge',name:'EV Charger Demo',mode,bindAddress,port}
    put('connection.json',JSON.stringify({...config,serial:'EXAMPLE',identity:'Lab',passwordHash}))
    fs.writeFileSync(join(storage,'config.json'),JSON.stringify({bridge,plugins:[id],
      platforms:[config],accessories:[]}),{mode:0o600})
    const server=new Server({customPluginPath:modules,strictPluginResolution:true,hideQRCode:true})
    assert.deepEqual([...server.pluginManager.searchPaths],[modules])
    server.publishBridge=()=>{}
    server.bridgeService.bridge.setupURI=()=>null
    server.bridgeService.checkBridgePort=async()=>{}
    const removed=[]
    server.api.on('unregisterPlatformAccessories',items=>removed.push(...items.map(a=>a.UUID)))
    if(outcome==='cleanup-error')server.api.unregisterPlatformAccessories=()=>{throw Error('host refused')}
    try{
      await server.start()
      const plugin=server.pluginManager.getPluginForPlatform('TeltoCharge')
      const active=plugin.getActiveDynamicPlatform('TeltoCharge')
      assert.ok(active?.connection)
      if(mode==='demo')simulator=active.device.UUID
      else{
        physical??=active.device.UUID
        assert.equal(active.device.UUID,physical)
        assert.notEqual(physical,simulator)
        if(outcome==='occupied')await assert.rejects(active.connection.ready)
        else {
          await active.connection.ready
          await new Promise(resolve=>setImmediate(resolve))
          assert.equal(active.connection.station.manual,mode==='manual')
          if(mode==='inspect'){
            const {Service,Characteristic,HAPStatus}=server.api.hap
            const on=active.device.getService(Service.Outlet).getCharacteristic(Characteristic.On)
            await assert.rejects(on.handleSetRequest(true),code=>code===HAPStatus.READ_ONLY_CHARACTERISTIC)
          }
        }
      }
      const expected=outcome==='remove'?[simulator]:[]
      assert.deepEqual(removed,expected)
      const ids=server.bridgeService.bridge.bridgedAccessories.map(a=>a.UUID).sort()
      if(outcome==='occupied'||outcome==='cleanup-error'||outcome==='return')assert.deepEqual(ids,[physical,simulator].sort())
      else assert.deepEqual(ids,[mode==='demo'?simulator:physical])
      return ids
    }finally{await server.teardown()}
  }
  for(const [mode,expected] of [['demo','first'],['inspect','occupied'],['inspect','cleanup-error'],
      ['inspect','remove'],['manual','again'],['demo','return'],['manual','remove'],['manual','again']]){
    const ids=await boot(mode,expected)
    assert.deepEqual(JSON.parse(fs.readFileSync(cache,'utf8')).map(a=>a.UUID).sort(),ids)
    if(expected==='occupied')await new Promise(resolve=>held.close(resolve))
  }
})
