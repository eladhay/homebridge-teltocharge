'use strict'
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {existsSync}=require('node:fs')
const {pathToFileURL}=require('node:url')

async function runtime(root=process.env.TELTO_PACKAGE || join(__dirname,'..')) {
  const base=process.env.HOMEBRIDGE_ROOT || '/usr/local/lib/node_modules/homebridge'
  const load=part=>{
    const file=['dist','lib'].map(dir=>join(base,dir,part+'.js')).find(existsSync)
    assert.ok(file,'Set HOMEBRIDGE_ROOT to the isolated Homebridge package')
    return import(pathToFileURL(file))
  }
  const {HomebridgeAPI}=await load('api')
  const api=new HomebridgeAPI()
  const accessories=[], messages=[]
  let Platform
  const log={debug:m=>messages.push(m),info:m=>messages.push(m),warn:m=>messages.push(m),error:m=>messages.push(m)}
  api.on('registerPlatformAccessories',items=>accessories.push(...items))
  api.on('registerPlatform',(name,type)=>{assert.equal(name,'TeltoCharge'); Platform=type})
  if (process.env.TELTO_PACKAGE) {
    const {PluginManager}=await load('pluginManager')
    const {dirname}=require('node:path')
    const parent=dirname(root)
    const manager=new PluginManager(api,{customPluginPath:parent,strictPluginResolution:true,
      activePlugins:['homebridge-teltocharge']})
    assert.deepEqual([...manager.searchPaths],[parent])
    await manager.initializeInstalledPlugins()
    const plugin=manager.getPluginForPlatform('TeltoCharge')
    assert.equal(plugin.getPluginIdentifier(),'homebridge-teltocharge')
    assert.equal(plugin.getPlatformConstructor('TeltoCharge'),Platform)
    assert.deepEqual([...manager.searchPaths],[parent])
  } else require(root)(api)
  function launch(config,cached=[]) {
    const instance=new Platform(log,config,api)
    for (const acc of cached) instance.configureAccessory(acc)
    api.emit('didFinishLaunching')
    return instance
  }
  function home(device) {
    const o=device.getService(api.hap.Service.Outlet)
    const on=o.getCharacteristic(api.hap.Characteristic.On)
    const use=o.getCharacteristic(api.hap.Characteristic.OutletInUse)
    return {on,use,read:async()=>[await on.handleGetRequest(),await use.handleGetRequest()],
      write:(value,connection,context)=>on.handleSetRequest(value,connection,context)}
  }
  return {api,messages,accessories,launch,home,close:()=>api.emit('shutdown')}
}
module.exports={runtime}
