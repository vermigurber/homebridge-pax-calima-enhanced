// Modified for homebridge-pax-calima-enhanced from upstream v2.5.2.
'use strict';
const { check, bytes, FanError, publicError, decodeStatus, decodeManual, encodeManual,
  verifyManual, decodeSilent, configuredSchedule, decodeFanSpeeds, verifyFanSpeedReferences, MAX_RPM } = require('./protocol');
const DEFAULT_POLL_SECONDS = 60;
const COMMAND_COALESCE_MS = 200;
const COMMAND_RETRY_MS = 5000;
const MAX_COMMAND_ATTEMPTS = 3;
const COMMAND_LIFETIME_MS = 30000;
const OPTIONAL_PROFILE_ERRORS = new Set(['CHARACTERISTIC_UNAVAILABLE', 'INVALID_PAYLOAD', 'INVALID_PROFILE',
  'BASELINE_REFERENCE_REQUIRED', 'BASELINE_REFERENCE_MISMATCH']);
// Both tested fans turn a rejected 2450 RPM request into Pause. Use the
// verified 2400 target by default; explicit per-fan limits remain available.
const DEFAULT_MANUAL_MAX_RPM = 2400;
const RETRYABLE = new Set(['BLE_OPERATION_FAILED', 'BLE_TIMEOUT', 'BLE_RECOVERY_REQUIRED', 'BLE_UNAVAILABLE',
  'FAN_NOT_FOUND', 'SCAN_FAILED', 'SCAN_STOP_FAILED', 'BLUETOOTH_NOT_READY', 'BLUETOOTH_ERROR']);

class FanAccessory {
  constructor(platform, homebridge, accessory, fan) {
    this.platform = platform; this.hap = homebridge.hap; this.accessory = accessory; this.fan = fan;
    this.config = platform.config; this.last = null; this.fault = true; this.closed = false;
    this.pollPending = false; this.errorCode = null; this.controls = [];
    this.now = platform.now || (() => performance.now());
    this.pollMs = (this.config.pollIntervalSeconds ?? DEFAULT_POLL_SECONDS) * 1000;
    this.staleMs = this.pollMs * 2 + 15000;
    this.commands = new Map();
    if (Object.hasOwn(accessory.context, 'pendingManual')) {
      delete accessory.context.pendingManual;
      if (fan) this.platform.save(accessory);
    }
    this.setup();
  }
  hapError() { return new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE); }
  ready() {
    if (this.fault || !this.last || this.now() - this.last.at >= this.staleMs) throw this.hapError();
    return this.last;
  }
  characteristic(service, type, get, set) {
    const c = service.getCharacteristic(type).onGet(() => {
      const value = get(this.ready());
      if (value === undefined) throw this.hapError();
      return value;
    });
    if (set) {
      c.setProps({ perms: [...new Set([...c.props.perms, this.hap.Perms.WRITE_RESPONSE])] });
      c.onSet(value => {
        try { set(value); }
        catch (_) { throw this.hapError(); }
        const verified = !this.fault && this.last && this.now() - this.last.at < this.staleMs ?
          get(this.last) : undefined;
        if (verified === undefined) throw this.hapError();
        // HAP accepts the intent immediately and retains the last verified value.
        return verified;
      });
    } else {
      c.removeOnSet();
      c.setProps({ perms: c.props.perms.filter(perm =>
        perm !== this.hap.Perms.PAIRED_WRITE && perm !== this.hap.Perms.WRITE_RESPONSE) });
    }
    this.controls.push({ characteristic: c, get });
    c.updateValue(this.hapError());
    return c;
  }
  setup() {
    const { Service: S, Characteristic: C } = this.hap, a = this.accessory, name = a.displayName;
    this.fanService = a.getService(S.Fanv2) || a.addService(new S.Fanv2(name, 'fan'));
    this.fanService.setPrimaryService(true);
    this.characteristic(this.fanService, C.Active, s => s.manual.state === 'pause' ? 0 : Number(s.status.rpm > 0),
      value => { check(value === 0 || value === 1, 'INVALID_COMMAND'); return value === 0 ? this.manual('pause', true) : this.manual('automatic', false); });
    this.characteristic(this.fanService, C.RotationSpeed, s => Math.round(s.status.rpm * 100 / MAX_RPM)).setProps({ minValue: 0, maxValue: 100, minStep: 1 });
    this.characteristic(this.fanService, C.CurrentFanState, s => s.status.rpm > 0 ? 2 : 1);
    // Preserve fan accessory identity; retire unsupported readings/event button.
    for (const type of [S.StatelessProgrammableSwitch, S.TemperatureSensor, S.HumiditySensor, S.LightSensor]) {
      for (const service of [...a.services]) if (service.UUID === type.UUID) a.removeService(service);
    }
    this.boostService = this.switchService('boost', 'PAX - Boost', this.config.showBoostSwitch !== false,
      s => s.manual.state === 'boost', value => this.manual('boost', value));
    this.pauseService = this.switchService('pause', 'Pause Fan', this.config.showPauseSwitch === true,
      s => s.manual.state === 'pause', value => this.manual('pause', value));
    this.silentService = this.switchService('silent-hours', 'Silent Hours', this.config.showSilentSwitch === true,
      s => s.silent.enabled, value => this.enqueue('silent', { on: value }));
    this.baselineService = this.switchService('baseline', 'PAX - Higher baseline', Boolean(this.fan?.baselineVentilation),
      s => this.baselineState(s), on => this.enqueue('baseline', { on }));
    const info = a.getService(S.AccessoryInformation);
    if (info) info.setCharacteristic(C.Manufacturer, 'Pax / Vent-Axia').setCharacteristic(C.Model, 'Calima / Svara');
  }
  switchService(id, label, show, get, set) {
    const { Service: S, Characteristic: C } = this.hap;
    const existing = this.accessory.getServiceById(S.Switch, id);
    if (!show) { if (existing) this.accessory.removeService(existing); return null; }
    const service = existing || this.accessory.addService(new S.Switch(this.accessory.displayName + ' ' + label, id));
    service.displayName = this.accessory.displayName + ' ' + label;
    service.setCharacteristic(C.Name, service.displayName);
    if (!service.testCharacteristic(C.ConfiguredName)) service.addCharacteristic(C.ConfiguredName);
    service.setCharacteristic(C.ConfiguredName, label);
    this.characteristic(service, C.On, get, value => { check(typeof value === 'boolean', 'INVALID_COMMAND'); return set(value); });
    return service;
  }
  schedule(delay = this.pollMs) {
    if (this.closed || !this.fan || this.authRejected) return;
    if (delay === 0 && this.pollPending) {
      this.pollAgain = true;
      return;
    }
    clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => this.poll(), delay);
  }
  async readBaselinePreset(io) {
    return verifyFanSpeedReferences(decodeFanSpeeds(await io.read('fanSpeeds')), this.fan.baselineVentilation);
  }
  async snapshot(io, verifiedManual) {
    const mode = bytes(await io.read('mode'), 1)[0];
    const manual = verifiedManual || decodeManual(await io.read('manual'));
    const silent = decodeSilent(await io.read('silent'));
    let baselineRpm;
    if (this.fan.baselineVentilation && mode === 0) {
      try { baselineRpm = (await this.readBaselinePreset(io)).readUInt16LE(4); }
      catch (error) { if (!OPTIONAL_PROFILE_ERRORS.has(publicError(error))) throw error; }
    }
    const status = decodeStatus(await io.read('status'));
    return { mode, manual, silent, status, baselineRpm, at: this.now() };
  }
  nextPoll(state) {
    const seconds = state?.manual.seconds;
    return state?.manual.enabled ? Math.min(this.pollMs, (seconds + 1) * 1000) : this.pollMs;
  }
  async session(action, beforeStart) {
    check(!this.closed && this.fan && this.platform.transport, 'FAN_NOT_CONFIGURED');
    return this.platform.transport.run(this.fan.mac, this.fan.pin, action, beforeStart);
  }
  async poll() {
    if (this.closed || this.pollPending || this.authRejected) return;
    if (this.runningCommand) { this.schedule(); return; }
    let nextDelay = this.pollMs;
    this.pollPending = true;
    try {
      const state = await this.session(async io => {
        const schedule = configuredSchedule(this.config.silentHoursStart, this.config.silentHoursEnd);
        const signature = schedule && schedule.toString('hex');
        const state = await this.snapshot(io);
        // An explicitly changed plugin schedule is applied once, after readback.
        // Subsequent app edits remain untouched, including after restart.
        if (signature && this.accessory.context.appliedSchedule !== signature) {
          if (!state.silent.value.equals(schedule)) {
            await io.write('silent', schedule);
            const rb = await io.read('silent');
            check(rb.equals(schedule), 'SCHEDULE_NOT_CONFIRMED');
            state.silent = decodeSilent(rb);
          }
          this.accessory.context.appliedSchedule = signature;
          this.platform.save(this.accessory);
        } else if (!signature && this.accessory.context.appliedSchedule) {
          delete this.accessory.context.appliedSchedule; this.platform.save(this.accessory);
        }
        return state;
      });
      this.publish(state);
      nextDelay = this.nextPoll(state);
    } catch (error) { this.fail(error, true); }
    finally {
      this.pollPending = false;
      if (this.pollAgain) nextDelay = 0;
      this.pollAgain = false;
      this.schedule(nextDelay);
    }
  }
  manual(kind, on) {
    check(['boost', 'pause', 'automatic'].includes(kind) && typeof on === 'boolean' &&
      (kind !== 'automatic' || !on), 'INVALID_COMMAND');
    const pending = this.commands.get('manual');
    // An individual switch-off must not cancel a queued override of another kind.
    if (!on && kind !== 'automatic' && pending && pending.kind !== kind) return;
    this.enqueue('manual', { kind, on });
  }
  traceCommand(command, phase) {
    if (this.config.logCommandTiming !== true || command.channel !== 'manual') return;
    const elapsed = Math.round(this.now() - command.receivedAt);
    const label = command.kind === 'automatic' ? 'return to automatic' : command.kind + (command.on ? ' on' : ' off');
    this.platform.log.info('SvaraHome ' + this.accessory.displayName + ': ' + label +
      ' +' + elapsed + 'ms (attempt ' + command.attempts + '): ' + phase);
  }
  enqueue(channel, { kind, on }) {
    check(!this.closed && this.fan && this.platform.transport, 'FAN_NOT_CONFIGURED');
    const current = this.commands.get(channel);
    if (current?.kind === kind && current?.on === on) {
      this.traceCommand(current, 'duplicate received');
      return;
    }
    const receivedAt = this.now();
    const command = { channel, kind, on, attempts: 0, attempted: false, receivedAt,
      expiresAt: receivedAt + COMMAND_LIFETIME_MS, dueAt: receivedAt + COMMAND_COALESCE_MS };
    this.commands.set(channel, command);
    this.traceCommand(command, 'queued');
    this.scheduleCommands();
  }
  scheduleCommands() {
    clearTimeout(this.commandTimer);
    this.commandTimer = null;
    if (this.closed || this.runningCommand || !this.commands.size) return;
    const next = [...this.commands.values()].reduce((first, command) =>
      command.dueAt < first.dueAt ? command : first);
    this.commandTimer = setTimeout(() => {
      this.commandTimer = null;
      this.attemptCommand(next);
    }, Math.max(0, next.dueAt - this.now()));
  }
  checkCommand(command, checkAge = true) {
    check(!this.closed && this.commands.get(command.channel) === command, 'COMMAND_SUPERSEDED');
    if (checkAge) check(this.now() < command.expiresAt, 'COMMAND_EXPIRED');
  }
  async attemptCommand(command) {
    if (!command || this.closed || this.runningCommand || this.commands.get(command.channel) !== command) return;
    this.runningCommand = command;
    command.attempts++;
    try {
      this.checkCommand(command);
      const result = await this.session(io => {
        this.checkCommand(command);
        this.traceCommand(command, 'BLE authenticated');
        if (command.channel === 'manual') return this.applyManual(io, command);
        if (command.channel === 'silent') return this.applySilent(io, command);
        return this.applyBaseline(io, command);
      }, () => {
        this.checkCommand(command);
        this.traceCommand(command, 'BLE session started');
      });
      this.checkCommand(command, false);
      this.commands.delete(command.channel);
      this.publish(result, true);
      this.traceCommand(command, 'verified state published');
      this.schedule(Math.min(2000, this.nextPoll(result)));
    } catch (error) {
      if (!this.closed && this.commands.get(command.channel) === command) {
        const code = publicError(error);
        this.traceCommand(command, 'attempt failed: ' + code);
        const next = this.now() + COMMAND_RETRY_MS;
        this.fail(error);
        if (RETRYABLE.has(code) && command.attempts < MAX_COMMAND_ATTEMPTS && next < command.expiresAt) {
          if (command.attempts === 1) this.platform.log.info('SvaraHome ' + this.accessory.displayName +
            ': ' + (command.kind || command.channel) + ' request pending; retrying within 30 seconds.');
          command.dueAt = next;
        } else {
          this.commands.delete(command.channel);
          this.platform.log.warn('SvaraHome ' + this.accessory.displayName +
            ': ' + (command.kind || command.channel) + ' request ended without confirmation (' + code + ').');
          this.schedule(2000);
        }
      }
    } finally {
      this.runningCommand = null;
      this.scheduleCommands();
    }
  }
  async applyManual(io, command) {
    const { kind, on } = command;
    const mode = bytes(await io.read('mode'), 1)[0];
    check(mode === 0, 'CONTROL_REQUIRES_MULTIMODE');
    const current = decodeManual(await io.read('manual'));
    // Fan On clears either override. Switch-off affects only its own kind.
    if (!on && (kind === 'automatic' ? current.state === 'automatic' : current.state !== kind)) return this.snapshot(io);
    const seconds = (kind === 'pause' ? this.config.pauseMinutes || 10 : this.config.boostMinutes || 10) * 60;
    const target = kind === 'pause' ? 0 : Math.min(this.fan.maxManualRpm || DEFAULT_MANUAL_MAX_RPM, this.config.boostRpm || 2000);
    const value = on ? encodeManual(target, seconds) : Buffer.alloc(5);
    // Adopt a timer read after a lost response without restarting it.
    const alreadyRunning = command.attempted && on && current.state === kind &&
      current.rpm === target && current.seconds <= seconds;
    if (!alreadyRunning) {
      this.checkCommand(command);
      command.attempted = true;
      this.traceCommand(command, 'writing manual override');
      await io.write('manual', value);
    }
    const actual = await io.read('manual');
    let verified;
    try { verified = verifyManual(actual, value); }
    catch (error) {
      if (publicError(error) === 'COMMAND_NOT_CONFIRMED') {
        const got = decodeManual(actual), want = decodeManual(value);
        this.platform.log.warn('SvaraHome ' + this.accessory.displayName + ': manual readback differs; requested ' +
          want.state + ' ' + want.rpm + ' RPM/' + want.seconds + 's, received ' + got.state + ' ' + got.rpm + ' RPM/' + got.seconds + 's.');
      }
      throw error;
    }
    this.traceCommand(command, 'manual readback verified');
    return this.snapshot(io, verified);
  }
  async applySilent(io, command) {
    const current = decodeSilent(await io.read('silent'));
    const value = Buffer.from(current.value); value[0] = Number(command.on);
    if (!current.value.equals(value)) {
      this.checkCommand(command);
      await io.write('silent', value);
    }
    const state = await this.snapshot(io);
    check(state.silent.value.equals(value), 'SCHEDULE_NOT_CONFIRMED');
    return state;
  }
  baselineState(state) {
    const { awayRpm, homeRpm } = this.fan.baselineVentilation;
    if (state.baselineRpm === awayRpm) return false;
    if (state.baselineRpm === homeRpm) return true;
    return undefined;
  }
  async applyBaseline(io, command) {
    const { awayRpm, homeRpm } = this.fan.baselineVentilation;
    check(bytes(await io.read('mode'), 1)[0] === 0, 'CONTROL_REQUIRES_MULTIMODE');
    const current = await this.readBaselinePreset(io);
    const target = command.on ? homeRpm : awayRpm;
    const value = Buffer.from(current);
    value.writeUInt16LE(target, 4);
    if (!current.equals(value)) {
      this.checkCommand(command);
      await io.write('fanSpeeds', value);
    }
    const readback = decodeFanSpeeds(await io.read('fanSpeeds'));
    check(readback.equals(value), 'BASELINE_NOT_CONFIRMED');
    const state = await this.snapshot(io);
    check(state.baselineRpm === target, 'BASELINE_NOT_CONFIRMED');
    return state;
  }
  publish(state, confirm = false) {
    if (this.closed) return;
    const notify = confirm || this.fault;
    this.last = state; this.fault = false; this.authRejected = false;
    if (this.errorCode) this.platform.log.info('SvaraHome ' + this.accessory.displayName + ': communication restored.');
    this.errorCode = null;
    for (const { characteristic, get } of this.controls) {
      const value = get(state);
      if (value !== undefined && notify) characteristic.sendEventNotification(value);
      else characteristic.updateValue(value ?? this.hapError());
    }
    clearTimeout(this.staleTimer);
    this.staleTimer = setTimeout(() => this.fail(new FanError('TELEMETRY_STALE')), Math.max(0, this.staleMs - (this.now() - state.at)));
  }
  fail(error, polling = false) {
    if (this.closed) return;
    const code = publicError(error);
    // A missed background poll need not flicker Home to No Response. Keep
    // the last verified snapshot only within the existing freshness limit.
    // Authentication, malformed telemetry and failed commands still fault.
    const fresh = polling && RETRYABLE.has(code) && !this.fault && this.last && this.now() - this.last.at < this.staleMs;
    if (!fresh) this.fault = true;
    // Do not repeatedly submit a known-rejected PIN during unattended polling.
    // A user command can explicitly retry, or a config restart can replace it.
    if (code === 'AUTH_REJECTED') {
      this.authRejected = true; clearTimeout(this.pollTimer);
      this.commands.clear(); this.scheduleCommands();
    }
    if (this.errorCode !== code) this.platform.log.warn('SvaraHome ' + this.accessory.displayName +
      (fresh ? ' retrying communication: ' : ' unavailable: ') + code + '. Check Bluetooth access, fan address and PIN in Plugin Config.');
    this.errorCode = code;
    if (!fresh) for (const { characteristic } of this.controls) characteristic.updateValue(this.hapError());
  }
  close() { this.closed = true; clearTimeout(this.pollTimer); clearTimeout(this.staleTimer); clearTimeout(this.commandTimer); this.commands.clear(); }
}
module.exports = { FanAccessory, DEFAULT_POLL_SECONDS };
