'use strict'

// Shared by the offline installation check and the release metadata check.
const allow = [
  'package.json', 'config.schema.json', 'index.js', 'README.md', 'LICENSE', 'demo/TeltoCharge.html',
  'lib/server.js','lib/monitor.js','lib/meters.js','lib/measurements.js','lib/matter.js', 'lib/simulator.js', 'lib/station.js', 'lib/native.js',
  'lib/diagnostics.js','lib/logging.js','lib/paused.js','lib/hoobs.js','tools/hoobs-setup.cjs','docs/HOOBS.md',
  'lib/certificates.js','lib/commission.js','lib/onboarding.js','lib/recovery.js','lib/setup.js','lib/import-registration.js','lib/profile.js',
  'homebridge-ui/server.js','homebridge-ui/public/index.html','homebridge-ui/public/setup.css',
  'homebridge-ui/public/editor.js',
  ...['welcome','bridge','security','save','phone','checks','access','home','mobile','dark','hoobs','monitor','monitor-mobile','reconnect',
    'generic','generic-wizard','generic-format','generic-result','generic-connection','generic-monitor']
    .map(s=>'docs/images/setup-'+s+'.png'),
  'SECURITY.md','DEVELOPMENT.md','CHANGELOG.md','docs/INSTALL.md','docs/MONITORING.md','docs/GENERIC.md',
  'docs/images/preview.png','docs/images/charging.png'
]
const wsFiles = [
  'LICENSE', 'README.md', 'package.json', 'index.js', 'browser.js', 'wrapper.mjs',
  'lib/buffer-util.js', 'lib/constants.js', 'lib/event-target.js', 'lib/extension.js',
  'lib/limiter.js', 'lib/permessage-deflate.js', 'lib/receiver.js', 'lib/sender.js',
  'lib/stream.js', 'lib/subprotocol.js', 'lib/validation.js', 'lib/websocket-server.js',
  'lib/websocket.js'
].map(name=>'node_modules/ws/'+name)
const uiFiles=['LICENSE','README.md','package.json','dist/ui.d.ts',
  ...['index','server','ui.interface','ui.mock'].flatMap(s=>['d.ts','js','js.map'].map(ext=>'dist/'+s+'.'+ext)),
  'dist/ui.js','dist/ui.js.map'].map(name=>'node_modules/@homebridge/plugin-ui-utils/'+name)

module.exports = [...allow,...wsFiles,...uiFiles].sort()
