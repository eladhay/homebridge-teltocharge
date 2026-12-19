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

test('Correcting inspection details keeps one outlet and verifies only the corrected station',async t=>{
  const {runtime}=require('./host.cjs')
  const root=resolve(process.env.TELTO_PACKAGE || join(__dirname,'..'))
  const {createSetup}=require(join(root,'lib/setup'))
  const {issueCertificate}=require(join(root,'lib/certificates'))
  const address='127.0.0.1'
  for(const older of [false,true]) {
    const storage=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'telto-correction-')))
    t.after(()=>fs.rmSync(storage,{recursive:true,force:true}))
    const probe=net.createServer().listen(0,address)
    await once(probe,'listening')
    const port=probe.address().port
    await new Promise(resolve=>probe.close(resolve))
    const setup=createSetup(storage)
    const confirm=()=>({confirm:true,revision:setup.state().revision})
    const dir=join(storage,'teltocharge')
    fs.mkdirSync(dir,{mode:0o700})
    const save=(name,body)=>fs.writeFileSync(join(dir,name),body,{mode:0o600})
    const tls=issueCertificate(address,storage)
    for(const field of ['key','cert','root']) save(field+'.pem',tls[field])
    const passwordHash=createHash('sha256').update(randomBytes(20)).digest('hex')
    const initial={setupVersion:1,identity:'LAB',serial:'MISTYPED',mode:'inspect',bindAddress:address,port,passwordHash}
    if(!older) initial.outletKey=randomBytes(12).toString('hex')
    save('connection.json',JSON.stringify(initial))
    const profile=()=>JSON.parse(fs.readFileSync(join(dir,'connection.json'),'utf8'))
    let cache,uuid
    async function restart(mode,serial) {
      const host=await runtime(root)
      try {
        host.api.user={storagePath:()=>storage}
        const restored=cache?[host.api.platformAccessory.deserialize(JSON.parse(cache))]:[]
        const platform=host.launch({mode,bindAddress:address,port},restored)
        await platform.connection.ready
        assert.equal(host.accessories.length,cache?0:1)
        uuid??=platform.device.UUID
        assert.equal(platform.device.UUID,uuid)
        if(older) assert.equal(uuid,host.api.hap.uuid.generate('homebridge-teltocharge/charger/MISTYPED'))
        const station=platform.connection.station
        station.attach(()=>{})
        const boot=name=>station.receive([2,'boot-'+name,'BootNotification',{chargePointVendor:'Teltonika',
          chargePointModel:'EVC121',chargePointSerialNumber:name}])[2].status
        if(serial!=='MISTYPED') assert.equal(boot('MISTYPED'),'Rejected')
        assert.equal(boot(serial),'Accepted')
        cache=JSON.stringify(host.api.platformAccessory.serialize(platform.device))
        for(const value of ['MISTYPED','FIXED',profile().outletKey].filter(Boolean))
          assert.equal(cache.includes(value),false)
      } finally {host.close()}
    }
    await restart('inspect','MISTYPED')
    setup.correct({...confirm(),identity:'LAB',serial:'FIXED'})
    await restart('inspect','FIXED')
    setup.correct({...confirm(),identity:'LAB-2',serial:'FIXED-2'})
    setup.configure({...confirm(),mode:'manual'})
    await restart('manual','FIXED-2')
    if(!older) assert.equal(JSON.stringify(profile()).includes('MISTYPED'),false)
    assert.equal(setup.state().canCorrect,false)
  }
})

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
