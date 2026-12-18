'use strict'

// This module is launched by Homebridge UI on demand. No HTTP API, external
// service, command runner or plugin-controlled network listener is exposed.
async function start() {
  // HOOBS also supplies the three HOMEBRIDGE_* values and logs IPC messages.
  // Homebridge UI 5.30.2 initializes both additional runtime markers.
  // This selects the integration. The host must still authenticate the user.
  if(!process.env.UIX_BASE_PATH || !process.env.UIX_PLUGIN_NAME) {
    if(process.connected)process.send({action:'ready',payload:{server:false}},error=>{
      if(error && process.connected)process.exitCode=1
    })
    return
  }
  const {createOnboarding}=require('../lib/onboarding')
  const {HomebridgePluginUiServer,RequestError}=await import('@homebridge/plugin-ui-utils')
  const server=new HomebridgePluginUiServer()
  const actions=createOnboarding(server.homebridgeStoragePath,server.homebridgeConfigPath)
  for(const [path,handle] of Object.entries(actions)) {
    server.onRequest(path,body=>{
      try {return handle(body)}
      catch(e) {
        const code=/^[A-Z_]{2,32}$/.test(e?.code)?e.code:'SETUP_FAILED'
        throw new RequestError(code,{code})
      }
    })
  }
  server.ready()
}
start().catch(()=>{console.error('TeltoCharge setup is unavailable. Check the Homebridge UI and Node versions.');process.exitCode=1})
