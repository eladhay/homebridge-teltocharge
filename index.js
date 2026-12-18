'use strict'
const {openServer,readBinding}=require('./lib/server')
const {simulate}=require('./lib/simulator')
const {createHash}=require('node:crypto')
const ID='homebridge-teltocharge'
const ALIAS='TeltoCharge'

module.exports=function register(api) {
  const {Service,Characteristic:C,HapStatusError,HAPStatus:H,uuid}=api.hap
  const unavailable=()=>new HapStatusError(H.SERVICE_COMMUNICATION_FAILURE)
  function disable(accessory) {
    const outlet=accessory.getService(Service.Outlet)
    if (!outlet) return
    const fail=async()=>{throw unavailable()}
    outlet.getCharacteristic(C.On).onGet(fail).onSet(fail).updateValue(unavailable())
    outlet.getCharacteristic(C.OutletInUse).onGet(fail).updateValue(unavailable())
  }
  class Platform {
    constructor(log,config) {
      this.log=log
      this.config=config
      this.cached=[]
      api.once('shutdown',()=>{
        this.stopped=true
        clearInterval(this.demoPulse)
        this.connection?.close()
        if (this.device) disable(this.device)
      })
      api.once('didFinishLaunching',()=>{
        if (this.stopped) return
        try { this.launch() }
        catch {
          this.connection?.close()
          if (this.device) disable(this.device)
          log.error('TeltoCharge inactive. Check the mode, private binding, permissions and TLS files.')
        }
      })
    }

    configureAccessory(accessory) {
      disable(accessory)
      this.cached.push(accessory)
    }

    launch() {
      const config=this.config
      if (!config || !config.mode || config.mode==='off') return
      if (!['demo','inspect','manual'].includes(config.mode)) throw Error('Invalid mode')
      const demo=config.mode==='demo'
      const binding=demo ? null : readBinding(api.user.storagePath(),config)
      const name=demo ? 'EV Charger Demo' : (config.name??'EV Charger')
      if (typeof name!=='string' || !name.trim() || name.length>48 || /[\x00-\x1f\x7f]/.test(name))
        throw Error('Invalid name')
      const key=demo?'simulator':'charger/'+binding.serial
      const uid=uuid.generate(ID+'/'+key)
      const cached=this.cached.find(a=>a.UUID===uid)
      const a=this.device=cached || new api.platformAccessory(name,uid)
      const outlet=a.getService(Service.Outlet) || a.addService(Service.Outlet,name)
      const on=outlet.getCharacteristic(C.On)
      const used=outlet.getCharacteristic(C.OutletInUse)
      a.getService(Service.AccessoryInformation)
        .setCharacteristic(C.Manufacturer,demo?'Demo':'Teltonika')
        .setCharacteristic(C.Model,demo?'Simulated EVC121':'TeltoCharge EVC121')
        .setCharacteristic(C.SerialNumber,demo?'SAMPLE':createHash('sha256').update(uid).digest('hex').slice(0,12))
      const refresh=state=>{
        on.updateValue(state.on ?? unavailable())
        used.updateValue(state.inUse ?? unavailable())
      }
      if (demo) {
        this.connection=simulate(refresh)
        this.demoPulse=setInterval(this.connection.pulse,30000)
        this.demoPulse.unref()
        this.log.info('EV Charger Demo uses a virtual car. No listener is running.')
      } else {
        this.connection=openServer(binding,refresh,this.log)
        this.connection.ready.catch(()=>disable(a))
        if (config.mode==='inspect') this.log.warn('Inspection only. Authorizations are denied. Keep the car unplugged.')
      }
      const station=this.connection.station
      const read=field=>()=>{
        const value=station.read()[field]
        if (value===null) throw unavailable()
        return value
      }
      used.onGet(read('inUse'))
      on.onGet(read('on')).onSet(async value=>{
        if (this.stopped || !station.manual) throw new HapStatusError(H.READ_ONLY_CHARACTERISTIC)
        try {
          await station.write(value)
          if (this.stopped || station.read().on!==value) throw Error('unknown')
        } catch (error) {
          if (error.message==='unknown') this.log.warn('Session command unconfirmed. Check the car before any further action.')
          if (error.message==='busy') throw new HapStatusError(H.RESOURCE_BUSY)
          throw unavailable()
        }
      })
      if (!cached) api.registerPlatformAccessories(ID,ALIAS,[a])
      else api.updatePlatformAccessories([a])
    }
  }
  api.registerPlatform(ID,ALIAS,Platform)
}
