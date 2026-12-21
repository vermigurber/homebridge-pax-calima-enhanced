// BlueZ D-Bus transport for homebridge-pax-calima-enhanced.
'use strict';

const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const { UUID, normalise, check, FanError } = require('./protocol');
const { SessionQueue, authenticate, bounded, writeAllowed } = require('./transport');

const BLUEZ = 'org.bluez';
const ADAPTER = BLUEZ + '.Adapter1';
const DEVICE = BLUEZ + '.Device1';
const CHAR = BLUEZ + '.GattCharacteristic1';
const PROPS = 'org.freedesktop.DBus.Properties';
const MANAGER = 'org.freedesktop.DBus.ObjectManager';

class BluezTransport extends SessionQueue {
  constructor(dbus, { timeout = 7000, connectTimeout = 18_000, authSettle = 200, poll = 250 } = {}) {
    super();
    this.dbus = dbus;
    this.timeout = timeout;
    this.connectTimeout = connectTimeout;
    this.authSettle = authSettle;
    this.poll = poll;
    this.bus = this.openBus();
  }

  openBus() {
    const bus = this.dbus.systemBus();
    bus.on('error', () => {}); // Calls report failure through their own rejected promises or deadlines.
    return bus;
  }

  async call(bus, path, iface, member, signature, body) {
    const reply = await bus.call(new this.dbus.Message({
      destination: BLUEZ, path, interface: iface, member, signature, body,
    }));
    return reply.body?.[0];
  }

  objects(bus = this.bus) {
    return this.call(bus, '/', MANAGER, 'GetManagedObjects');
  }

  async waitFor(probe, deadline, code) {
    while (performance.now() < deadline) {
      check(!this.closed, 'BLE_UNAVAILABLE');
      const remaining = deadline - performance.now();
      const result = await bounded(probe(), Math.min(this.timeout, remaining), code);
      if (result) return result;
      await delay(Math.min(this.poll, Math.max(0, deadline - performance.now())));
    }
    throw new FanError(code);
  }

  async find(mac) {
    const objects = await bounded(this.objects(), this.timeout);
    const adapters = Object.keys(objects).filter(path => objects[path][ADAPTER]?.Powered?.value);
    const requested = process.env.NOBLE_HCI_DEVICE_ID;
    const adapter = requested === undefined ? adapters.sort()[0] :
      adapters.find(path => path.endsWith('/hci' + requested));
    check(adapter, 'BLUETOOTH_NOT_READY');

    const lookup = entries => Object.keys(entries).find(path => {
      const device = entries[path][DEVICE];
      return device?.Adapter?.value === adapter && device.Address?.value.toLowerCase() === mac;
    });
    const known = lookup(objects);
    if (known) return known;

    // A dedicated D-Bus client owns discovery. Closing it releases only its scan,
    // even if StartDiscovery or StopDiscovery times out.
    const scan = this.openBus();
    try {
      await bounded(this.call(scan, adapter, ADAPTER, 'SetDiscoveryFilter', 'a{sv}',
        [{ Transport: new this.dbus.Variant('s', 'le') }]), this.timeout);
      await bounded(this.call(scan, adapter, ADAPTER, 'StartDiscovery'), this.timeout);
      return await this.waitFor(async () => lookup(await this.objects(scan)),
        performance.now() + this.timeout, 'FAN_NOT_FOUND');
    } finally {
      scan.disconnect();
    }
  }

  async recover() {
    const link = this.link;
    if (!link) return;
    try {
      try {
        await bounded(this.call(this.bus, link.path, DEVICE, 'Disconnect'), this.timeout);
        // BlueZ documents that Disconnect can cancel a pending Connect.
        link.connectPending = false;
      } catch (error) {
        if (['UnknownObject', 'UnknownMethod'].some(name => error.type === 'org.freedesktop.DBus.Error.' + name)) {
          const objects = await bounded(this.objects(), this.timeout);
          check(!objects[link.path]?.[DEVICE], 'BLE_RECOVERY_REQUIRED');
          this.link = undefined;
          return;
        }
        if (error.type !== 'org.bluez.Error.NotConnected' || link.connectPending) throw error;
      }
      const connected = await bounded(this.call(this.bus, link.path, PROPS, 'Get', 'ss',
        [DEVICE, 'Connected']), this.timeout);
      check(connected?.value === false, 'BLE_RECOVERY_REQUIRED');
      this.link = undefined;
    } catch (_) {
      throw new FanError('BLE_RECOVERY_REQUIRED');
    }
  }

  async session(mac, pin, action) {
    check(!this.closed, 'BLE_UNAVAILABLE');
    await this.recover();
    const path = await this.find(mac);
    check(!this.closed, 'BLE_UNAVAILABLE');
    const link = { path, connectPending: true };
    this.link = link;
    try {
      const deadline = performance.now() + this.connectTimeout;
      const connecting = this.call(this.bus, path, DEVICE, 'Connect').then(() => {
        link.connectPending = false;
      }, error => {
        link.connectPending = ['org.bluez.Error.InProgress', 'org.freedesktop.DBus.Error.NoReply'].includes(error.type);
        if (error.type !== 'org.bluez.Error.AlreadyConnected') throw error;
      });
      await bounded(connecting, this.connectTimeout);
      const objects = await this.waitFor(async () => {
        const entries = await this.objects();
        const device = entries[path]?.[DEVICE];
        return device?.Connected?.value && device.ServicesResolved?.value && entries;
      }, deadline, 'BLE_TIMEOUT');

      const chars = new Map();
      for (const [charPath, ifaces] of Object.entries(objects)) {
        const char = ifaces[CHAR];
        if (char && charPath.startsWith(path + '/')) chars.set(normalise(char.UUID.value), [charPath, char.Flags.value]);
      }
      const get = (name, flag) => {
        check(!this.closed, 'BLE_UNAVAILABLE');
        const char = chars.get(UUID[name]);
        check(char?.[1].includes(flag), 'CHARACTERISTIC_UNAVAILABLE');
        return char[0];
      };
      const read = async name => Buffer.from(await bounded(this.call(this.bus,
        get(name, 'read'), CHAR, 'ReadValue', 'a{sv}', [{}]), this.timeout));
      const write = (name, bytes) => {
        writeAllowed(name);
        return bounded(this.call(this.bus, get(name, 'write'), CHAR, 'WriteValue', 'aya{sv}',
          [Array.from(bytes), { type: new this.dbus.Variant('s', 'request') }]), this.timeout);
      };
      await authenticate({ read, write }, pin, this.authSettle);
      check(!this.closed, 'BLE_UNAVAILABLE');
      return await action({ read, write });
    } finally {
      // This session's result remains valid after verified readback. A failed
      // disconnect gates the next session until BlueZ confirms the link is down.
      await this.recover().catch(() => {});
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.tail.finally(() => this.bus.disconnect()).catch(() => {});
  }
}

module.exports = { BluezTransport };
