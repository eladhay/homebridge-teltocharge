'use strict'
// Run the host's real Server and PluginManager on a private, isolated root.
// Stop at the HAP publication boundary. Never announce a test accessory,
// listen for a phone, create a pairing or open a wallbox listener here.
const assert=require('node:assert/strict')
const {test}=require('node:test')
const fs=require('node:fs')
const {tmpdir}=require('node:os')
const {join,resolve}=require('node:path')
const {pathToFileURL}=require('node:url')
const {randomBytes}=require('node:crypto')

test('Clean server start, inert configuration, single outlet and cache restore without advertising',async t=>{
  const storage=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'telto-host-')))
  t.after(()=>fs.rmSync(storage,{recursive:true,force:true}))
  const host=process.env.HOMEBRIDGE_ROOT || '/usr/local/lib/node_modules/homebridge'
  const dir=fs.existsSync(join(host,'dist/server.js'))?'dist':'lib'
  const load=part=>import(pathToFileURL(join(host,dir,part+'.js')))
  const {User}=await load('user')
  User.setStoragePath(storage)
  const {Server}=await load('server')
  const id='homebridge-teltocharge'
  const modules=join(storage,'node_modules')
  fs.mkdirSync(modules,{mode:0o700})
  fs.symlinkSync(resolve(process.env.TELTO_PACKAGE||join(__dirname,'..')),join(modules,id),'dir')
  const username=['02',...randomBytes(5).toString('hex').match(/../g)].join(':').toUpperCase()
  const pin=randomBytes(8).map(n=>n%10).join('').replace(/^(...)(..)(...)$/,'$1-$2-$3')
  const bridge={name:'Test Bridge',username,pin,disableIpc:true}
  let identifier
  for (const mode of ['off','demo','demo']) {
    fs.writeFileSync(join(storage,'config.json'),JSON.stringify({bridge,plugins:[id],
      platforms:[{platform:'TeltoCharge',mode}],accessories:[]}),{mode:0o600})
    const server=new Server({customPluginPath:modules,strictPluginResolution:true,hideQRCode:true})
    assert.equal(server.api.user.storagePath(),storage)
    assert.deepEqual([...server.pluginManager.searchPaths],[modules])
    let published=0,registered=0
    server.api.on('registerPlatformAccessories',items=>{registered+=items.length})
    server.publishBridge=()=>{published++}
    // Homebridge 1 reads the pairing URI even on shutdown with IPC
    // disabled. An unpublished bridge has no setup URI.
    server.bridgeService.bridge.setupURI=()=>null
    // Some host versions check the system port table immediately before
    // publication. No port is used in this test.
    server.bridgeService.checkBridgePort=async()=>{}
    try {
      await server.start()
      assert.equal(published,1)
      assert.equal(server.pluginManager.getPluginForPlatform('TeltoCharge').getPluginIdentifier(),id)
      const accessories=server.bridgeService.bridge.bridgedAccessories
      assert.equal(accessories.length,mode==='off'?0:1)
      assert.equal(registered,mode==='off'||identifier?0:1)
      assert.equal(fs.existsSync(join(storage,'teltocharge')),false)
      if(mode==='off')continue
      const [device]=accessories
      assert.match(device.UUID,/^[0-9a-f-]{36}$/i)
      if(identifier) assert.equal(device.UUID,identifier)
      identifier=device.UUID
      const {Service,Characteristic}=server.api.hap
      assert.equal(device.services.filter(s=>s.UUID===Service.Outlet.UUID).length,1)
      const outlet=device.getService(Service.Outlet)
      const on=outlet.getCharacteristic(Characteristic.On)
      const power=outlet.getCharacteristic(Characteristic.OutletInUse)
      assert.equal(await on.handleGetRequest(),false)
      await on.handleSetRequest(true)
      assert.equal(await power.handleGetRequest(),true)
      await on.handleSetRequest(false)
      assert.equal(await power.handleGetRequest(),false)
    } finally { await server.teardown() }
  }
  const cached=JSON.parse(fs.readFileSync(join(storage,'accessories','cachedAccessories'),'utf8'))
  assert.equal(cached.length,1)
  assert.equal(cached[0].UUID,identifier)
})
