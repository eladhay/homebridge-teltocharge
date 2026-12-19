'use strict'
const assert=require('node:assert/strict')
const test=require('node:test')
const {runtime}=require('./host.cjs')
test('Disabled without an explicit demo or valid binding',async()=>{
  for (const config of [undefined,{}, {mode:'off'}, {mode:'unexpected'}]) {
    const h=await runtime()
    if (config?.mode==='unexpected') h.api.user.setStoragePath(__dirname,'no-private-binding')
    h.launch(config)
    assert.equal(h.accessories.length,0)
    h.close()
  }
})
test('Real Homebridge outlet separates car wait, session stop and power status',async t=>{
  const h=await runtime()
  t.after(h.close)
  const p=h.launch({mode:'demo',name:'Ignored'})
  const a=h.accessories[0]
  assert.equal(a.displayName,'EV Charger Demo')
  const tile=h.home(a)
  assert.deepEqual(await tile.read(),[false,false])
  await tile.write(true)
  assert.deepEqual(await tile.read(),[true,true])
  await tile.write(false)
  assert.deepEqual(await tile.read(),[false,false])
  p.connection.scene('waiting')
  assert.deepEqual(await tile.read(),[true,false])
  p.connection.scene('charging')
  assert.deepEqual(await tile.read(),[true,true])
  p.connection.scene('waiting')
  assert.deepEqual(await tile.read(),[true,false])
  assert.deepEqual(p.connection.commands,['RemoteStartTransaction','RemoteStopTransaction'])
  await tile.write(false)
  await tile.write(true)
  assert.deepEqual(await tile.read(),[true,false])
  p.connection.scene('lost')
  await assert.rejects(tile.read())
  await assert.rejects(tile.write(true))
  assert.equal(p.connection.commands.length,4)
  t.diagnostic('Homebridge '+h.api.serverVersion)
})
test('Restart retains a demo identity and revokes disabled cached handlers',async()=>{
  const a=await runtime()
  a.launch({mode:'demo'})
  const device=a.accessories[0]
  await a.home(device).write(true)
  const cache=a.api.platformAccessory.serialize(device)
  a.close()
  const b=await runtime()
  const restored=b.api.platformAccessory.deserialize(JSON.parse(JSON.stringify(cache)))
  b.launch({mode:'off'},[restored])
  assert.equal(b.accessories.length,0)
  await assert.rejects(b.home(restored).read())
  await assert.rejects(b.home(restored).write(true))
  b.close()
  const c=await runtime()
  c.launch({mode:'demo'},[restored])
  assert.equal(c.accessories.length,0)
  assert.deepEqual(await c.home(restored).read(),[false,false])
  c.close()
})
test('Off and Demo reject reads and paired writes on every cached physical outlet',async t=>{
  const seed=await runtime()
  const {Service,Characteristic:C,uuid,HAPStatus:H}=seed.api.hap
  const id='homebridge-teltocharge'
  const device=new seed.api.platformAccessory('EV Charger',uuid.generate(id+'/charger/SAMPLE'))
  device.addService(Service.Outlet,'EV Charger')
  // A stray second service otherwise accepts writes locally without a handler.
  device.addService(Service.Outlet,'Old outlet','extra').updateCharacteristic(C.On,true)
  seed.api.registerPlatformAccessories(id,'TeltoCharge',[device])
  const cache=JSON.stringify(seed.api.platformAccessory.serialize(device))
  seed.close()
  const paired={isAuthenticated:()=>true}
  const unavailable=code=>code===H.SERVICE_COMMUNICATION_FAILURE
  for(const mode of ['off','demo']) {
    const host=await runtime()
    t.after(host.close)
    const restored=host.api.platformAccessory.deserialize(JSON.parse(cache))
    host.launch({mode},[restored])
    const outlets=restored.services.filter(service=>service.UUID===Service.Outlet.UUID)
    assert.equal(outlets.length,2)
    for(const outlet of outlets) {
      const on=outlet.getCharacteristic(C.On)
      for(const value of [false,true])
        await assert.rejects(on.handleSetRequest(value,paired),unavailable,`${mode} allowed ${outlet.displayName} to set On to ${value}`)
      await assert.rejects(on.handleGetRequest(),unavailable)
      await assert.rejects(outlet.getCharacteristic(C.OutletInUse).handleGetRequest(),unavailable)
    }
  }
})
