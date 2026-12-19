'use strict'
const assert=require('node:assert/strict')

// No publishing commands here. A reviewed release requires an intentional
// manifest and lockfile change. Only the planned public version is accepted.
function distribution(pkg) {
  const name='homebridge-teltocharge'
  const project='https://github.com/eladhay/'+name
  assert.equal(pkg.name,name)
  assert.equal(pkg.main,'index.js')
  assert.equal(pkg.license,'MIT')
  assert.deepEqual(pkg.engines,{node:'^22.12.0 || ^24 || ^26',homebridge:'^1.11.4 || ^2.0.0'})
  assert.deepEqual(pkg.repository,{type:'git',url:'git+'+project+'.git'})
  assert.equal(pkg.homepage,project+'#readme')
  assert.equal(pkg.bugs?.url,project+'/issues')
  assert.ok(Array.isArray(pkg.keywords))
  for(const k of ['homebridge-plugin','supports-hap','supports-matter'])assert.ok(pkg.keywords.includes(k))
  assert.deepEqual(Object.keys(pkg.scripts).sort(),['check','demo','test'])
  if (pkg.private===true) {
    assert.match(pkg.version,/^0\.2\.0-preview\.[1-9]\d*$/)
    assert.equal(Object.hasOwn(pkg,'publishConfig'),false)
    return 'preview'
  }
  assert.equal(Object.hasOwn(pkg,'private'),false)
  assert.equal(pkg.version,'0.2.0')
  assert.deepEqual(pkg.publishConfig,{access:'public',registry:'https://registry.npmjs.org/'})
  return 'release'
}
module.exports={distribution}
