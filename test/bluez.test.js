'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { BluezTransport } = require('../lib/bluez');
const { UUID } = require('../lib/protocol');

const adapter = '/org/bluez/hci0';
const device = adapter + '/dev_00_11_22_33_44_55';
const mac = '00:11:22:33:44:55';
const pin = '12345678';
const variant = value => ({ value });

function fixture(t) {
  const radio = { visible: true, ready: true, connected: false, events: [], connect: null, disconnect: null, readError: null };
  const chars = new Map(['auth', 'confirmation', 'status'].map((name, i) => [device + '/service1/char' + i, name]));
  const dbus = {
    Message: class { constructor(options) { Object.assign(this, options); } },
    Variant: class { constructor(signature, value) { Object.assign(this, { signature, value }); } },
    systemBus() {
      const bus = new EventEmitter();
      const client = radio.events.filter(event => event.member === 'open').length;
      radio.events.push({ client, member: 'open' });
      bus.disconnect = () => radio.events.push({ client, member: 'close' });
      bus.call = async ({ path, member, body }) => {
        radio.events.push({ client, path, member, args: member === 'WriteValue' ? [body[1]] : body });
        switch (member) {
          case 'GetManagedObjects': {
            const objects = { [adapter]: { 'org.bluez.Adapter1': { Powered: variant(true) } } };
            if (!radio.visible) return { body: [objects] };
            objects[device] = { 'org.bluez.Device1': {
              Adapter: variant(adapter), Address: variant(mac),
              Connected: variant(radio.connected), ServicesResolved: variant(radio.ready),
            } };
            for (const [charPath, name] of chars) {
              objects[charPath] = { 'org.bluez.GattCharacteristic1': {
                UUID: variant(UUID[name]), Flags: variant([name === 'auth' ? 'write' : 'read']),
              } };
            }
            return { body: [objects] };
          }
          case 'StartDiscovery': radio.visible = true; break;
          case 'Connect': if (radio.connect) await radio.connect(); else radio.connected = true; break;
          case 'Disconnect': if (radio.disconnect) await radio.disconnect(); else radio.connected = false; break;
          case 'Get': return { body: [variant(radio.connected)] };
          case 'ReadValue':
            if (chars.get(path) === 'confirmation') return { body: [Buffer.from([1])] };
            if (radio.readError) throw radio.readError;
            return { body: [Buffer.from([42])] };
        }
        return { body: [] };
      };
      return bus;
    },
  };
  const transport = new BluezTransport(dbus, { timeout: 70, connectTimeout: 70, authSettle: 0, poll: 1 });
  t.after(() => transport.close());
  return { radio, run: () => transport.run(mac, pin, io => io.read('status')), transport };
}

test('BlueZ cancels a hung connect and then reads telemetry in the next session', async t => {
  const { radio, run } = fixture(t);
  radio.connect = () => new Promise(() => {});
  await assert.rejects(run(), /BLE_TIMEOUT/);
  assert.equal(radio.events.filter(event => event.member === 'WriteValue').length, 0);
  assert.deepEqual(radio.events.slice(-2).map(e => e.member), ['Disconnect', 'Get']);

  radio.connect = null;
  const result = await run();
  assert.deepEqual(result, Buffer.from([42]));
  const [auth] = radio.events.filter(event => event.member === 'WriteValue');
  assert.equal(auth.args[0].type.value, 'request');
  assert.equal(radio.connected, false);
});

test('BlueZ blocks new connects until it confirms the previous link is down', async t => {
  const { radio, run } = fixture(t);
  radio.disconnect = async () => {};
  await run();
  await assert.rejects(run(), /BLE_RECOVERY_REQUIRED/);
  assert.equal(radio.events.filter(event => event.member === 'Connect').length, 1);

  radio.disconnect = null;
  await run();
  assert.equal(radio.events.filter(event => event.member === 'Connect').length, 2);
});

test('BlueZ never treats NotConnected as cancellation of a pending Connect', async t => {
  const { radio, run } = fixture(t);
  radio.connect = () => new Promise(() => {});
  radio.disconnect = async () => {
    throw Object.assign(new Error(), { type: 'org.bluez.Error.NotConnected' });
  };
  await assert.rejects(run(), /BLE_TIMEOUT/);
  await assert.rejects(run(), /BLE_RECOVERY_REQUIRED/);
  assert.equal(radio.events.filter(event => event.member === 'Connect').length, 1);
});

test('BlueZ releases its scan and requires service discovery before authenticating', async t => {
  const { radio, run } = fixture(t);
  radio.visible = false;
  radio.ready = false;
  await assert.rejects(run(), /BLE_TIMEOUT/);
  const discovery = radio.events.find(event => event.member === 'StartDiscovery');
  const close = radio.events.findIndex(event => event.client === discovery.client && event.member === 'close');
  assert.ok(close >= 0 && close < radio.events.findIndex(event => event.member === 'Connect'));
  assert.equal(radio.events.some(event => event.member === 'WriteValue'), false);
});


test('BlueZ reconnects after a lost GATT read without replaying the failed action', async t => {
  const { radio, run, transport } = fixture(t);
  radio.readError = new Error('GATT failed');
  let attempts = 0;
  await assert.rejects(transport.run(mac, pin, io => {
    attempts++;
    return io.read('status');
  }), /GATT failed/);
  assert.equal(radio.connected, false);
  radio.readError = null;
  assert.deepEqual(await run(), Buffer.from([42]));
  assert.equal(attempts, 1);
});
