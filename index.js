// Modified for homebridge-pax-calima-enhanced from upstream v2.5.2.
'use strict';
const { name } = require('./package.json');
const { createPlatform } = require('./lib/platform');
module.exports = homebridge => {
  homebridge.registerPlatform(name, 'PaxCalima', createPlatform(homebridge));
};
