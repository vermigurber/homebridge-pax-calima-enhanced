'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const { hap, entry } = require('./homebridge');
const { name: pluginName } = require('../package.json');

const mac = '58:2b:db:11:22:33';
const oldPlugin = 'homebridge-pax-calima';

test('Homebridge restores a v2.5.2 child bridge accessory under the renamed package', async t => {
  const importHomebridge = name => import(pathToFileURL(path.join(path.dirname(entry), name + '.js')));
  const [{ HomebridgeAPI }, { PluginManager }, { BridgeService }, { PlatformAccessory }] = await Promise.all(
    ['api', 'pluginManager', 'bridgeService', 'platformAccessory'].map(importHomebridge));
  const { pluginAlias } = require('../config.schema.json');
  const config = { platform: pluginAlias, fans: [] };
  assert.equal(pluginAlias, pluginName + '.PaxCalima');
  const api = new HomebridgeAPI();
  const manager = new PluginManager(api);
  const plugin = manager.loadPlugin(path.resolve(__dirname, '..'));
  await plugin.load();
  await manager.initializePlugin(plugin, pluginName);
  assert.equal(manager.getPluginForPlatform(config.platform), plugin);
  const Platform = plugin.getPlatformConstructor(config.platform);
  const platform = new Platform({ warn() {} }, config, api);
  plugin.assignDynamicPlatform(config.platform, platform);
  t.after(() => platform.shutdown());

  const cacheDir = mkdtempSync(path.join(tmpdir(), 'calima-migration-'));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  const bridge = new BridgeService(api, manager, {}, {
    cachedAccessoriesDir: cacheDir,
    cachedAccessoriesItemName: 'cachedAccessories.027272000004',
    externalAccessoriesItemName: 'externalAccessories.027272000004',
  }, { name: 'Kitchen Test Bridge' });

  const fanUUID = hap.uuid.generate('pax-calima-' + mac);
  const legacy = new PlatformAccessory('Kitchen Fan', fanUUID, hap.Categories.FAN);
  legacy._associatedPlugin = oldPlugin;
  legacy._associatedPlatform = 'PaxCalima';
  legacy.context.mac = mac;
  legacy.addService(new hap.Service.Fanv2('Kitchen Fan', 'fan'));
  legacy.addService(new hap.Service.Switch('Kitchen Fan Boost Fan', 'boost'));
  const restored = PlatformAccessory.deserialize(PlatformAccessory.serialize(legacy));

  bridge.cachedPlatformAccessories = [restored];
  bridge.restoreCachedPlatformAccessories();
  platform.launch();
  assert.equal(bridge.cachedPlatformAccessories.length, 1);
  assert.equal(restored._associatedPlugin, pluginName);
  assert.equal(platform.cached.get(mac), restored);
  assert.equal(restored.UUID, fanUUID);
  assert.equal(restored.getService(hap.Service.Fanv2).subtype, 'fan');
  const boost = restored.getServiceById(hap.Service.Switch, 'boost');
  assert.equal(boost.getCharacteristic(hap.Characteristic.ConfiguredName).value, 'PAX - Boost');
  assert.equal(bridge.bridge.bridgedAccessories.length, 1);
});
