'use strict'
const {openServer,readBinding}=require('./lib/server')
const {createMatter,deactivateMatter}=require('./lib/matter')
const {simulate}=require('./lib/simulator')
const {createHash}=require('node:crypto')
const ID='homebridge-teltocharge'
const ALIAS='TeltoCharge'

// A fresh pause is useful to Home even when we did not see the transaction
// begin. Keep this display fallback out of authorization and write checks.
function homeValue(state,field) {
  if (field==='on' && state.on===null && state.inUse===false &&
      !state.uncertain && !state.pending &&
      ['SuspendedEVSE','SuspendedEV'].includes(state.status)) return false
  return state[field]
}

// A bridge can allow unauthenticated accessory requests. Only a verified
// HAP connection may send a physical command, regardless of that host option.
function paired(connection) {
  try { return connection?.isAuthenticated?.()===true }
  catch { return false }
}

module.exports=function register(api) {
  const {Service,Characteristic:C,HapStatusError,HAPStatus:H,uuid}=api.hap
  const unavailable=()=>new HapStatusError(H.SERVICE_COMMUNICATION_FAILURE)
  function disable(accessory) {
    const fail=async()=>{throw unavailable()}
    // Every cached Outlet starts inert, including any unexpected subtypes.
    for (const outlet of accessory.services) {
      if (outlet.UUID!==Service.Outlet.UUID) continue
      outlet.getCharacteristic(C.On).onGet(fail).onSet(fail).updateValue(unavailable())
      outlet.getCharacteristic(C.OutletInUse).onGet(fail).updateValue(unavailable())
    }
  }
  class Platform {
    constructor(log,config) {
      this.log=log
      this.config=config
      this.cached=[]
      this.cachedMatter=[]
      api.once('shutdown',()=>{
        this.stopped=true
        clearInterval(this.demoPulse)
        this.matter?.close()
        this.connection?.close()
        if (this.device) disable(this.device)
      })
      api.once('didFinishLaunching',()=>{
        if (this.stopped) return
        try {
          this.launch()
          if(!this.matter) void deactivateMatter(api,this.cachedMatter,this.log)
        }
        catch {
          this.matter?.close()
          void deactivateMatter(api,this.cachedMatter,this.log)
          this.connection?.close()
          if (this.device) disable(this.device)
          log.error('TeltoCharge inactive. Check the mode, private binding, permissions and TLS files.')
        }
      })
    }

    configureMatterAccessory(accessory) {
      this.cachedMatter.push(accessory)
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
      // The outlet follows the profile through pre-control typo corrections.
      // Older profiles keep the serial-based UUID they already use in Home.
      const key=demo?'simulator':'charger/'+(binding.outletKey??binding.serial)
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
        on.updateValue(homeValue(state,'on') ?? unavailable())
        used.updateValue(state.inUse ?? unavailable())
      }
      if (demo) {
        this.connection=simulate(refresh)
        this.demoPulse=setInterval(this.connection.pulse,30000)
        this.demoPulse.unref()
        this.log.info('EV Charger Demo uses a virtual car. No listener is running.')
      } else {
        const connection=this.connection=openServer(binding,refresh,this.log,(state,meter)=>{
          this.matter?.update(state,meter)
        })
        // Older hosts finish adding cached accessories after configureAccessory.
        // Retire only our simulator, after both registration and a successful bind.
        connection.ready.then(()=>{
          if (this.stopped || !this.registered || this.connection!==connection) return
          const demoId=uuid.generate(ID+'/simulator')
          const oldDemo=this.cached.filter(item=>item.UUID===demoId)
          if (!oldDemo.length || !binding.bindingCurrent()) return
          try {
            api.unregisterPlatformAccessories(ID,ALIAS,oldDemo)
            this.cached=this.cached.filter(item=>item.UUID!==demoId)
          } catch {
            this.log.warn('Demo outlet removal failed. The real outlet is still enabled. Check the cache on the next restart.')
          }
        },()=>{this.matter?.close();disable(a)})
        if (config.mode==='inspect') this.log.warn('Inspection only. Authorizations are denied. Keep the car unplugged.')
      }
      const station=this.connection.station
      const read=field=>()=>{
        const value=homeValue(station.read(),field)
        if (value===null) throw unavailable()
        return value
      }
      used.onGet(read('inUse'))
      on.onGet(read('on')).onSet(async (value,context,connection)=>{
        if (this.stopped || !station.manual) throw new HapStatusError(H.READ_ONLY_CHARACTERISTIC)
        if (!demo && !paired(connection)) throw new HapStatusError(H.INSUFFICIENT_AUTHORIZATION)
        try {
          if (!demo) this.log.info(value?'Home requested Start.':'Home requested Stop.')
          await station.write(value)
          if (this.stopped || station.read().on!==value) throw Error('unknown')
          if (!demo) this.log.info(value?'Session is on.':'Session is off.')
        } catch (error) {
          if (error.message==='unknown') this.log.warn('Session command unconfirmed. Reason '+(error.reason||'state changed')+
            '. Authorization '+(error.auth||'none')+'. Check the car before any further action.')
          if (error.message==='rejected') this.log.warn('The station declined the Home request.')
          if (error.message==='unsupported') this.log.warn((value?'Start':'Stop')+
            ' unsupported. Station returned '+error.reason+'. No automatic retry.')
          if (error.message==='unconfirmed') this.log.warn('No command sent. Check connector and session status.')
          if (error.message==='busy') throw new HapStatusError(H.RESOURCE_BUSY)
          if (['unsupported','rejected','unconfirmed'].includes(error.message) && station.read().inUse!==null) {
            // HAP caches the write error on the characteristic. Restore only
            // a current reading after HAP delivers the failed write to Home.
            setImmediate(()=>{
              if (this.stopped) return
              const current=station.read()
              if (!current.pending) refresh(current)
            })
            throw new HapStatusError(H.NOT_ALLOWED_IN_CURRENT_STATE)
          }
          throw unavailable()
        }
      })
      if (!cached) api.registerPlatformAccessories(ID,ALIAS,[a])
      else api.updatePlatformAccessories([a])
      this.registered=true
      // Opting in cannot change the existing HAP UUID, cache or permissions.
      if(config.mode==='manual' && config.matterOutlet===true){
        try {
          this.matter=createMatter({api,log:this.log,config,station,uid,name,cached:this.cachedMatter,homeValue})
          this.matter.update(station.read(),null)
        }catch{this.log.warn('Matter unavailable. Check the child bridge configuration.')}
      }
    }
  }
  api.registerPlatform(ID,ALIAS,Platform)
}
