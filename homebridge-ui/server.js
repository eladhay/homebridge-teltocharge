'use strict'

// This module is launched by Homebridge UI on demand. No HTTP API, external
// service, command runner or plugin-controlled network listener is exposed.
const {createOnboarding}=require('../lib/onboarding')

async function start() {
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
