'use strict'
const assert=require('node:assert/strict')
const {join}=require('node:path')
const {pathToFileURL}=require('node:url')
const {runtime}=require('./host.cjs')

// Build a real endpoint on Homebridge's own matter.js copy. No start(),
// listeners, interface discovery, commissioning or pairing output. Every
// test node has a simulated network and a memory-only storage service.
async function fixture(t,bridge) {
  const host=process.env.HOMEBRIDGE_ROOT || '/usr/local/lib/node_modules/homebridge'
  bridge??=await runtime()
  const {api}=bridge
  if (!api.versionGreaterOrEqual('2.5.1')) {
    t.skip('Homebridge 1 has no native Matter API')
    return
  }
  await api.loadMatterAPI()
  const load=path=>import(pathToFileURL(path))
  const {MatterServer}=await load(join(host,'dist/matter/server.js'))
  const entry=require.resolve('@matter/main',{paths:[host]}).replace('/cjs/','/esm/')
  const {Environment,Entropy,Crypto,Network,NetworkSimulator,MockStorageService,ServerNode,
    RemoteActorContext,Observable}=await load(entry)
  const {AggregatorEndpoint}=await load(join(entry,'../forwards/endpoints/aggregator.js'))
  const env=new Environment('offline')
  env.set(Network,new NetworkSimulator().addHost(128))
  env.set(Crypto,Environment.default.get(Crypto))
  env.set(Entropy,Environment.default.get(Entropy))
  new MockStorageService(env)
  const server=new MatterServer({uniqueId:'testcharger',hideQRCode:true})
  async function restart() {
    if (server.serverNode) {
      assert.equal(server.serverNode.lifecycle.isOnline,false)
      await server.serverNode.close()
      server.accessories.clear()
      server.behaviorRegistry.clear()
      server.registryManager.clear()
    }
    server.serverNode=await ServerNode.create({id:'test',environment:env})
    server.aggregator=await server.serverNode.add(AggregatorEndpoint,{id:'bridge'})
  }
  await restart()
  t.after(async()=>{
    bridge.close()
    const node=server.serverNode
    assert.equal(node.lifecycle.isOnline,false)
    assert.equal(node.lifecycle.isCommissioned,false)
    await node.close()
    await env.close()
  })
  api._setMatterServer(server)
  api._setMatterManager({
    hasActiveMatter:()=>true,getBridgeStartFailure:()=>undefined,
    hasBridgeServerStopped:()=>false,isBridgeServerStarting:()=>false,getExternalServer:()=>undefined
  })
  api.on('registerMatterPlatformAccessories',(plugin,platform,items,track)=>
    track(server.registerPlatformAccessories(plugin,platform,items)))
  api.on('updateMatterAccessoryState',(id,cluster,fields,part,track)=>
    track(server.updateAccessoryState(id,cluster,fields,part)))
  // Test a real invocation context with synthetic transport and fabric
  // metadata. There is no commissioned controller or exchange on the wire.
  function invoke(endpoint,name) {
    const fabric={fabricIndex:1,isDeleting:false}
    const session={isSecure:true,isPase:false,isClosing:false,isClosed:false,
      isEstablishing:false,fabric,peerNodeId:33n,subjectFor:()=>({kind:'node',id:33n})}
    const exchange={session,via:'fixture',closing:Observable(),join:(...args)=>env.join(...args)}
    const node={lifecycle:{isCommissioned:true},state:{commissioning:{fabrics:{1:fabric}}}}
    return RemoteActorContext({node,exchange,command:true}).act(
      context=>endpoint.commandsOf('onOff')[name](undefined,context))
  }
  return {bridge,server,restart,invoke}
}

module.exports={fixture}
