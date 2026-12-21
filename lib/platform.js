// Modified for homebridge-pax-calima-enhanced from upstream v2.5.2.
'use strict';
const { createRequire } = require('node:module');
const { Transport } = require('./transport');
const { BluezTransport } = require('./bluez');
const { FanError, check, publicError, configuredSchedule, encodePin, baselineRpmValid, baselineReferencesValid } = require('./protocol');
const { FanAccessory } = require('./accessory');
const { name: PLUGIN } = require('../package.json');
const MAC = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/;

function loadDbus() {
  check(process.platform === 'linux', 'BLUEZ_REQUIRES_LINUX');
  const fromNoble = createRequire(require.resolve('@stoprocent/noble/package.json'));
  try { fromNoble.resolve('dbus-next'); }
  catch (_) { throw new FanError('BLUEZ_DEPENDENCY_REQUIRED'); }
  return fromNoble('dbus-next');
}

function validateConfig(config) {
  check(config.bluetoothBackend === undefined || ['default', 'bluez'].includes(config.bluetoothBackend),
    'INVALID_BLUETOOTH_BACKEND');
  const fans = new Map();
  fans.issues = [];
  const duplicates = new Set();
  check(Array.isArray(config.fans), 'CONFIGURE_FANS');
  for (const fan of config.fans) {
    try {
      check(fan && typeof fan.mac === 'string', 'FAN_ADDRESS_REQUIRED');
      const mac = fan.mac.toLowerCase();
      check(MAC.test(mac), 'INVALID_ADDRESS');
      if (fans.has(mac) || duplicates.has(mac)) {
        fans.delete(mac); duplicates.add(mac); throw new FanError('DUPLICATE_ADDRESS');
      }
      const secret = encodePin(fan.pin); secret.fill(0);
      if (fan.maxManualRpm !== undefined) check(Number.isInteger(fan.maxManualRpm) && fan.maxManualRpm >= 1000 &&
        fan.maxManualRpm <= 2500 && fan.maxManualRpm % 25 === 0, 'INVALID_SPEED');
      const settings = { ...fan, mac };
      const profile = settings.baselineVentilation;
      if (profile !== undefined) {
        const isObject = profile && typeof profile === 'object' && !Array.isArray(profile);
        const enabled = isObject && baselineRpmValid(profile.awayRpm) && baselineRpmValid(profile.homeRpm) &&
          profile.homeRpm > profile.awayRpm && baselineReferencesValid(profile);
        if (!enabled) {
          delete settings.baselineVentilation;
          if (!isObject || Object.keys(profile).length) fans.issues.push('INVALID_BASELINE_PROFILE');
        }
      }
      fans.set(mac, settings);
    } catch (error) { fans.issues.push(publicError(error)); }
  }
  for (const key of ['boostMinutes', 'pauseMinutes']) {
    if (config[key] !== undefined) check(Number.isInteger(config[key]) && config[key] >= 1 && config[key] <= 60, 'INVALID_DURATION');
  }
  if (config.boostRpm !== undefined) check(Number.isInteger(config.boostRpm) && config.boostRpm >= 1000 && config.boostRpm <= 2500 && config.boostRpm % 25 === 0, 'INVALID_SPEED');
  if (config.pollIntervalSeconds !== undefined) check(Number.isInteger(config.pollIntervalSeconds) &&
    config.pollIntervalSeconds >= 10 && config.pollIntervalSeconds <= 300, 'INVALID_POLL_INTERVAL');
  configuredSchedule(config.silentHoursStart, config.silentHoursEnd);
  return fans;
}
function createPlatform(homebridge, dependencies = {}) {
  return class PaxCalimaPlatform {
    constructor(log, config, api) {
      this.log = log; this.config = config || {}; this.api = api;
      this.cached = new Map(); this.handlers = []; this.transport = null; this.stopped = false;
      this.valid = false;
      try {
        this.fans = validateConfig(this.config); this.valid = this.fans.size > 0;
        for (const code of this.fans.issues) {
          const subject = code === 'INVALID_BASELINE_PROFILE' ? 'baseline profiles' : 'fan setup';
          this.log.warn('SvaraHome skipped ' + subject + ': ' + code + '. Check its settings in Plugin Config.');
        }
      }
      catch (error) {
        this.log.warn('SvaraHome setup needs attention: ' + publicError(error) + '. Check the settings in Plugin Config.');
      }
      api.on('didFinishLaunching', () => this.launch());
      api.on('shutdown', () => this.shutdown());
    }
    configureAccessory(accessory) {
      const mac = String(accessory.context.mac || '').toLowerCase();
      if (MAC.test(mac)) this.cached.set(mac, accessory);
    }
    launch() {
      if (this.launched || this.stopped) return;
      this.launched = true;
      // Retain cached identities but fault them when config cannot be routed.
      for (const [mac, accessory] of this.cached) {
        const fan = this.valid && this.fans.get(mac);
        this.handlers.push(new FanAccessory(this, homebridge, accessory, fan || null));
      }
      if (!this.valid) return;
      try {
        if (dependencies.transport) {
          this.transport = dependencies.transport;
        } else if (this.config.bluetoothBackend === 'bluez') {
          this.transport = new BluezTransport((dependencies.loadDbus || loadDbus)());
          this.log.info('SvaraHome configured to use the BlueZ D-Bus backend.');
        } else {
          const noble = dependencies.noble || require('@stoprocent/noble');
          this.transport = new Transport(noble);
          this.onState = state => {
            if (state === 'poweredOn') for (const handler of this.handlers) handler.schedule(0);
            else for (const handler of this.handlers) handler.fail(new FanError('BLUETOOTH_NOT_READY'));
          };
          this.onError = () => { for (const handler of this.handlers) handler.fail(new FanError('BLUETOOTH_ERROR')); };
          this.noble = noble;
          noble.on('stateChange', this.onState);
          noble.on('error', this.onError);
        }
        for (const [mac, fan] of this.fans) {
          if (this.cached.has(mac)) continue;
          const uuid = homebridge.hap.uuid.generate('pax-calima-' + mac);
          const accessory = new homebridge.platformAccessory(fan.name || 'SvaraHome Fan', uuid, homebridge.hap.Categories.FAN);
          accessory.context.mac = mac;
          this.handlers.push(new FanAccessory(this, homebridge, accessory, fan));
          this.api.registerPlatformAccessories(PLUGIN, 'PaxCalima', [accessory]);
        }
        for (const handler of this.handlers) handler.schedule(0);
      } catch (error) {
        this.log.error('SvaraHome Bluetooth could not start: ' + publicError(error) +
          '. Check adapter access and plugin dependencies.');
        this.shutdown();
      }
    }
    save(accessory) { this.api.updatePlatformAccessories([accessory]); }
    shutdown() {
      this.stopped = true;
      for (const handler of this.handlers) handler.close();
      if (this.noble) {
        this.noble.removeListener('stateChange', this.onState); this.noble.removeListener('error', this.onError);
      }
      if (this.transport) this.transport.close();
    }
  };
}
module.exports = { createPlatform, validateConfig };
