// Modified for homebridge-pax-calima-enhanced from upstream v2.5.2.
'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const {hap,entry} = require('./homebridge');
const { FanAccessory } = require('../lib/accessory');
const { createPlatform, validateConfig } = require('../lib/platform');
const { Transport } = require('../lib/transport');
const { fakeRadio } = require('./helpers');
let homebridge;
const mac='58:2b:db:11:22:33';
const fan={name:'Kitchen Fan',mac,pin:'00123456'};
test.before(async()=>{
  const {PlatformAccessory}=await import(pathToFileURL(path.join(path.dirname(entry),'platformAccessory.js')));
  homebridge={hap,platformAccessory:PlatformAccessory};
});
function fixture(t,config={},configuredFan=fan) {
  const r=fakeRadio(),logs=[],platform={now:()=>Date.now(),config:{showPauseSwitch:true,...config},log:{info:v=>logs.push(v),warn:v=>logs.push(v)},transport:new Transport(r.noble,50,0),save:()=>{}};
  const a=new homebridge.platformAccessory('Kitchen Fan',hap.uuid.generate('pax-calima-'+mac),hap.Categories.FAN);a.context.mac=mac;
  const h=new FanAccessory(platform,homebridge,a,configuredFan);
  t.after(()=>{h.close();platform.transport.close();});
  return {r,platform,a,h,logs};
}
async function get(service,type) { return service.getCharacteristic(type).handleGetRequest(); }
async function flush(handler, channel = 'manual') {
  const command = handler.commands.get(channel);
  if (command) await handler.attemptCommand(command);
}
async function set(handler, service, type, value, connection) {
  try { await service.getCharacteristic(type).handleSetRequest(value, connection); }
  catch (error) {
    // A write accepted while offline has no verified value for a HAP response.
    if (!handler.commands.size) throw error;
  }
  const channel = service === handler.silentService ? 'silent' : service === handler.baselineService ? 'baseline' : 'manual';
  await flush(handler, channel);
}
const C=hap.Characteristic,S=hap.Service;

test('default controls are Fan and Boost Fan; an explicitly enabled Pause Fan retains its service identity',async t=>{
  const {h,a,platform}=fixture(t,{showPauseSwitch:undefined});
  assert.equal(h.pauseService,null);assert.ok(h.fanService);assert.ok(h.boostService);
  assert.equal(require('../config.schema.json').schema.properties.showPauseSwitch.default,false);
  const uuid=a.UUID,primary=h.fanService,boost=h.boostService;h.close();
  platform.config.showPauseSwitch=true;
  const shown=new FanAccessory(platform,homebridge,a,fan);t.after(()=>shown.close());
  const pause=shown.pauseService;assert.ok(pause);shown.close();
  boost.setCharacteristic(C.ConfiguredName,'Boost');pause.setCharacteristic(C.ConfiguredName,'Pause');
  const restored=new FanAccessory(platform,homebridge,a,fan);t.after(()=>restored.close());
  assert.equal(a.UUID,uuid);assert.equal(restored.fanService,primary);
  assert.equal(restored.boostService,boost);assert.equal(restored.pauseService,pause);
  assert.equal(boost.getCharacteristic(C.ConfiguredName).value,'PAX - Boost');
  assert.equal(pause.getCharacteristic(C.ConfiguredName).value,'Pause Fan');
  assert.equal(a.services.filter(s=>s.UUID===S.Switch.UUID).length,2);
});
test('main Fan off starts a timed Pause without a Pause tile; Fan on clears either override without changing presets',async t=>{
  const {r,h}=fixture(t,{showPauseSwitch:undefined,pauseMinutes:3});await h.poll();
  await set(h,h.fanService,C.Active,0);
  assert.equal(r.values.manual.toString('hex'),'010000b400');
  assert.equal(await get(h.fanService,C.Active),0);assert.equal(h.pauseService,null);
  await set(h,h.fanService,C.Active,1);assert.equal(r.values.manual.toString('hex'),'0000000000');
  await set(h,h.boostService,C.On,true);assert.equal(await get(h.boostService,C.On),true);
  await set(h,h.fanService,C.Active,1);assert.equal(r.values.manual.toString('hex'),'0000000000');
  assert.equal(await get(h.boostService,C.On),false);
  const writes=r.writes.filter(w=>w.name==='manual').length;
  await set(h,h.fanService,C.Active,1);assert.equal(r.writes.filter(w=>w.name==='manual').length,writes);
  assert.ok(r.writes.every(w=>['auth','manual'].includes(w.name)));
});
test('failed Fan on cannot report automatic success after an ignored cancellation write',async t=>{
  const {r,h}=fixture(t);await h.poll();await set(h,h.boostService,C.On,true);
  r.chars.find(c=>c.uuid===require('../lib/protocol').UUID.manual).writeAsync=async()=>{};
  await set(h,h.fanService,C.Active,1);
  assert.equal(h.commands.size,0);assert.equal(h.fault,true);assert.equal(r.values.manual[0],1);
  await assert.rejects(get(h.fanService,C.Active));
});
test('native Home services expose working boost/pause with mutually exclusive readback',async t=>{
  const {r,h}=fixture(t);await h.poll();
  assert.equal(h.boostService.getCharacteristic(C.ConfiguredName).value,'PAX - Boost');
  assert.equal(h.pauseService.getCharacteristic(C.ConfiguredName).value,'Pause Fan');
  assert.equal(await get(h.boostService,C.On),false);assert.equal(await get(h.pauseService,C.On),false);
  await set(h,h.boostService,C.On,true);
  assert.equal(await get(h.boostService,C.On),true);assert.equal(await get(h.pauseService,C.On),false);
  assert.equal(r.values.manual.readUInt16LE(1),2000);assert.equal(r.values.manual.readUInt16LE(3),600);
  await set(h,h.pauseService,C.On,true);
  assert.equal(r.values.manual.toString('hex'),'0100005802');assert.equal(await get(h.boostService,C.On),false);
  assert.equal(await get(h.pauseService,C.On),true);assert.equal(await get(h.fanService,C.Active),0);
  // A delayed Boost-off after Pause-on must not cancel Pause.
  const count=r.writes.length;await set(h,h.boostService,C.On,false);
  assert.equal(r.writes.length,count+1); // authentication only
  assert.equal(await get(h.pauseService,C.On),true);
  await set(h,h.pauseService,C.On,false);assert.equal(r.values.manual.toString('hex'),'0000000000');
  assert.equal(await get(h.pauseService,C.On),false);
  assert.ok(r.writes.every(w=>['auth','manual'].includes(w.name)));
});
test('restart reads a live manual pause; native expiry clears switches without writes',async t=>{
  const {r,h}=fixture(t);r.values.manual=Buffer.from('0100000d00','hex');r.values.status.writeUInt16LE(0,6);
  await h.poll();assert.equal(await get(h.pauseService,C.On),true);
  r.values.manual=Buffer.from('00dc050000','hex');r.values.status.writeUInt16LE(1000,6);
  const count=r.writes.length;await h.poll();
  assert.equal(await get(h.pauseService,C.On),false);assert.equal(await get(h.boostService,C.On),false);
  assert.equal(await get(h.fanService,C.Active),1);assert.equal(r.writes.length,count+1);
});
test('auth rejection and rejected readback return HomeKit failures; no fake successful command',async t=>{
  const {r,h,logs}=fixture(t);r.values.confirmation=Buffer.from([0]);
  await set(h,h.boostService,C.On,true);
  assert.equal(r.writes.filter(w=>w.name==='manual').length,0);await assert.rejects(get(h.boostService,C.On));
  r.values.confirmation=Buffer.from([1]);
  r.chars.find(c=>c.uuid===require('../lib/protocol').UUID.manual).writeAsync=async()=>{};
  await set(h,h.boostService,C.On,true);await assert.rejects(get(h.boostService,C.On));
  assert.ok(logs.some(v=>v.includes('COMMAND_NOT_CONFIRMED')));
  assert.equal(h.commands.size,0);assert.equal(h.commandTimer,null);
  assert.ok(logs.every(v=>!v.includes(fan.pin)));
});
test('invalid RPM and stale telemetry are communication faults, not plausible speed percentages',async t=>{
  const {r,h}=fixture(t);await h.poll();
  r.values.status.writeUInt16LE(50237,6);await h.poll();await assert.rejects(get(h.fanService,C.RotationSpeed));
  r.values.status.writeUInt16LE(1000,6);await h.poll();assert.equal(await get(h.fanService,C.RotationSpeed),40);
  h.last.at-=h.staleMs;await assert.rejects(get(h.fanService,C.Active));
});
test('a transient background failure retains only fresh verified state; commands and stale state fault',async t=>{
  const {h,platform}=fixture(t);await h.poll();const run=platform.transport.run.bind(platform.transport);
  platform.transport.run=async()=>{throw Error('radio dropped');};
  await h.poll();assert.equal(await get(h.fanService,C.RotationSpeed),41);
  await set(h,h.boostService,C.On,true);await assert.rejects(get(h.fanService,C.RotationSpeed));
  platform.transport.run=run;await h.poll();h.last.at-=h.staleMs;
  platform.transport.run=async()=>{throw Error('radio dropped');};
  await h.poll();await assert.rejects(get(h.fanService,C.RotationSpeed));
});
test('fresh mode gate refuses commands without writing mode or manual state',async t=>{
  const {r,h}=fixture(t);r.values.mode=Buffer.from([4]);
  await set(h,h.pauseService,C.On,true);
  assert.equal(r.writes.filter(w=>w.name!=='auth').length,0);
});
test('changed native schedule is applied once; app edits survive polling and restart',async t=>{
  const config={silentHoursStart:'23:00',silentHoursEnd:'07:00',showSilentSwitch:true};
  const {r,h,a,platform}=fixture(t,config);let saves=0;platform.save=()=>{saves++;};
  await h.poll();assert.equal(r.values.silent.toString('hex'),'0117000700');assert.equal(saves,1);
  r.values.silent=Buffer.from('0016000600','hex');await h.poll();assert.equal(r.values.silent.toString('hex'),'0016000600');
  assert.equal(await get(h.silentService,C.On),false);
  await set(h,h.silentService,C.On,true);assert.equal(r.values.silent.toString('hex'),'0116000600');
  h.close();const restarted=new FanAccessory(platform,homebridge,a,fan);t.after(()=>restarted.close());
  await restarted.poll();assert.equal(r.values.silent.toString('hex'),'0116000600');
  assert.equal(r.writes.filter(w=>w.name==='silent').length,2);
});
test('legacy services migrate with stable fan UUID/subtype and no duplicates',async t=>{
  const {h,a,platform}=fixture(t);h.close();
  const uuid=a.UUID, original=a.getService(S.Fanv2);
  a.addService(new S.StatelessProgrammableSwitch('Kitchen Boost','boost'));
  a.addService(new S.TemperatureSensor('Kitchen Temperature','temperature'));
  a.addService(new S.HumiditySensor('Kitchen Humidity','humidity'));
  a.addService(new S.LightSensor('Kitchen Light','light'));
  const next=new FanAccessory(platform,homebridge,a,fan);t.after(()=>next.close());
  assert.equal(a.UUID,uuid);assert.equal(next.fanService,original);
  for(const type of [S.StatelessProgrammableSwitch,S.TemperatureSensor,S.HumiditySensor,S.LightSensor])assert.equal(a.getService(type),undefined);
  assert.equal(a.services.filter(s=>s.UUID===S.Switch.UUID).length,2);
  assert.equal(a.getServiceById(S.Switch,'boost'),next.boostService);
});
test('unconfigured platform has no Bluetooth work; cached fan remains faulted',async t=>{
  let radioUsed=false;const r=fakeRadio();r.noble.startScanning=()=>{radioUsed=true;};
  const api=new EventEmitter();api.registerPlatformAccessories=()=>{throw Error('unexpected registration');};
  const P=createPlatform(homebridge,{noble:r.noble});const p=new P({warn:()=>{}},{},api);t.after(()=>p.shutdown());
  const a=new homebridge.platformAccessory('Existing Fan',hap.uuid.generate('cached'),hap.Categories.FAN);a.context.mac=mac;
  p.configureAccessory(a);api.emit('didFinishLaunching');assert.equal(radioUsed,false);assert.equal(p.transport,null);
  assert.equal(p.handlers.length,1);await assert.rejects(get(p.handlers[0].fanService,C.Active));
});
test('launch handles only configured addresses and keeps cached identities',async t=>{
  const r=fakeRadio(),api=new EventEmitter(),registered=[],logs=[];
  api.registerPlatformAccessories=(plugin,alias,list)=>registered.push(...list);api.updatePlatformAccessories=()=>{};
  const P=createPlatform(homebridge,{noble:r.noble});const p=new P({warn:v=>logs.push(v),info:()=>{},error:()=>{}},{fans:[{name:'Old',pin:'123456'},fan]},api);t.after(()=>p.shutdown());
  const a=new homebridge.platformAccessory('Kitchen Fan',hap.uuid.generate('pax-calima-'+mac),hap.Categories.FAN);a.context.mac=mac;
  p.configureAccessory(a);api.emit('didFinishLaunching');api.emit('didFinishLaunching');
  assert.equal(p.handlers.length,1);assert.equal(registered.length,0);assert.equal(p.handlers[0].accessory,a);
  assert.ok(logs.some(v=>v.includes('FAN_ADDRESS_REQUIRED')));
  r.noble.emit('error',Error('secret backend info'));assert.equal(p.handlers[0].fault,true);
  api.emit('shutdown');assert.equal(r.noble.listenerCount('stateChange'),0);assert.equal(r.noble.listenerCount('error'),0);
});
test('a per-fan validated ceiling caps Boost targets without capping measured telemetry or other fans',async t=>{
  const limited=fixture(t,{boostRpm:2450});limited.h.fan={...fan,maxManualRpm:2400};
  await set(limited.h,limited.h.boostService,C.On,true);assert.equal(limited.r.values.manual.readUInt16LE(1),2400);
  limited.r.values.status.writeUInt16LE(2475,6);await limited.h.poll();
  assert.equal(await get(limited.h.fanService,C.RotationSpeed),99);
  const unrestricted=fixture(t,{boostRpm:2450});unrestricted.h.fan={...fan,maxManualRpm:2500};await set(unrestricted.h,unrestricted.h.boostService,C.On,true);
  assert.equal(unrestricted.r.values.manual.readUInt16LE(1),2450);
});
test('default ceiling fixes the same CO2 automation HAP action that fails with an explicitly unsafe higher limit',async t=>{
  const {r,h,a,platform,logs}=fixture(t,{boostRpm:2450});
  h.fan={...fan,maxManualRpm:2500}; // reproduce the previous unrestricted target
  const manual=r.chars.find(c=>c.uuid===require('../lib/protocol').UUID.manual);
  const write=manual.writeAsync;
  manual.writeAsync=async(value,...args)=>{
    await write(value,...args);
    // Exact valid-but-different readback observed on Kitchen, 26 October.
    if(value[0]===1 && value.readUInt16LE(1)>2400) r.values.manual.writeUInt16LE(0,1);
  };
  const connection={}; // Exercise HAP client validation, including numeric bool.
  await set(h,h.boostService,C.On,1,connection);
  assert.equal(r.values.manual.toString('hex'),'0100005802');
  assert.equal(h.commands.size,0);assert.equal(a.context.pendingManual,undefined);
  assert.ok(logs.some(line=>line.includes('requested boost 2450 RPM/600s, received pause 0 RPM/600s')));
  await h.poll();assert.equal(await get(h.pauseService,C.On),true);
  // Same accessory/service and automation action; no per-fan limit required.
  h.close();const service=h.boostService,uuid=a.UUID;
  const limited=new FanAccessory(platform,homebridge,a,fan);
  t.after(()=>limited.close());
  await set(limited,limited.boostService,C.On,1,connection);
  assert.equal(a.UUID,uuid);assert.equal(limited.boostService,service);
  assert.equal(r.values.manual.toString('hex'),'0160095802');
  assert.equal(await get(limited.boostService,C.On),true);
  assert.equal(await get(limited.pauseService,C.On),false);
  await set(limited,limited.boostService,C.On,0,connection);
  assert.equal(r.values.manual.toString('hex'),'0000000000');
  assert.ok(r.writes.every(w=>['auth','manual'].includes(w.name)));
});
test('default temporary target ceiling protects Boost, preserves measured RPM and explicit per-fan overrides',async t=>{
  const {r,h}=fixture(t,{boostRpm:2500});
  await set(h,h.boostService,C.On,true);assert.equal(r.values.manual.readUInt16LE(1),2400);
  r.values.status.writeUInt16LE(2475,6);await h.poll();
  assert.equal(await get(h.fanService,C.RotationSpeed),99);
  h.fan={...fan,maxManualRpm:1500};await set(h,h.boostService,C.On,true);
  assert.equal(r.values.manual.readUInt16LE(1),1500);
  h.fan={...fan,maxManualRpm:2500};await set(h,h.boostService,C.On,true);
  assert.equal(r.values.manual.readUInt16LE(1),2500);
  assert.equal(require('../config.schema.json').schema.properties.fans.items.properties.maxManualRpm.placeholder,'2400');
});
test('failed schedule verification does not persist an applied marker',async t=>{
  const {r,h,a}=fixture(t,{silentHoursStart:'23:00',silentHoursEnd:'07:00'});
  r.chars.find(c=>c.uuid===require('../lib/protocol').UUID.silent).writeAsync=async()=>{};
  await h.poll();assert.equal(a.context.appliedSchedule,undefined);await assert.rejects(get(h.fanService,C.Active));
});
test('hiding optional controls preserves the active device action',async t=>{
  const {r,h,a,platform}=fixture(t);r.values.manual=Buffer.from('0100000d00','hex');await h.poll();h.close();
  const count=r.writes.length;platform.config={showBoostSwitch:false,showPauseSwitch:false};
  const hidden=new FanAccessory(platform,homebridge,a,fan);t.after(()=>hidden.close());await hidden.poll();
  assert.equal(a.getServiceById(S.Switch,'boost'),undefined);assert.equal(a.getServiceById(S.Switch,'pause'),undefined);
  assert.equal(hidden.last.manual.state,'pause');assert.equal(r.writes.length,count+1);
});
test('a rejected PIN stops unattended retries; an explicit successful command restores polling',async t=>{
  const {r,h}=fixture(t);r.values.confirmation=Buffer.from([0]);await h.poll();
  const count=r.writes.length;await h.poll();assert.equal(r.writes.length,count);assert.equal(h.authRejected,true);
  r.values.confirmation=Buffer.from([1]);await set(h,h.boostService,C.On,true);
  assert.equal(h.authRejected,false);assert.ok(h.pollTimer);assert.equal(await get(h.boostService,C.On),true);
});

test('Pause automation accepts numeric HAP On; reports motor coast-down and native expiry without inventing speed',async t=>{
  const {r,h}=fixture(t,{pauseMinutes:2});const connection={};
  await set(h,h.pauseService,C.On,1,connection);
  assert.equal(r.values.manual.toString('hex'),'0100007800');
  assert.equal(await get(h.pauseService,C.On),true);
  assert.equal(await get(h.boostService,C.On),false);
  assert.equal(await get(h.fanService,C.Active),0);
  assert.equal(await get(h.fanService,C.RotationSpeed),41); // still coasting
  r.values.status.writeUInt16LE(0,6);await h.poll();
  assert.equal(await get(h.fanService,C.RotationSpeed),0);
  assert.equal(await get(h.fanService,C.CurrentFanState),1);
  r.values.manual=Buffer.alloc(5);r.values.status.writeUInt16LE(1000,6);
  const writes=r.writes.filter(w=>w.name==='manual').length;await h.poll();
  assert.equal(await get(h.pauseService,C.On),false);
  assert.equal(await get(h.fanService,C.Active),1);
  assert.equal(r.writes.filter(w=>w.name==='manual').length,writes);
});

const turn = () => new Promise(resolve => setImmediate(resolve));
const manualWrites = radio => radio.writes.filter(write => write.name === 'manual');
const fakeTime = t => t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });

test('60-second polling by default, configurable cadence and freshness', async t => {
  fakeTime(t);
  const standard = fixture(t);
  assert.equal(standard.h.pollMs, 60000);
  standard.h.close();
  const { h, r } = fixture(t, { pollIntervalSeconds: 75 });
  await h.poll();
  const writes = r.writes.length;
  t.mock.timers.tick(74999);
  await turn();
  assert.equal(r.writes.length, writes);
  t.mock.timers.tick(1);
  await turn();
  assert.equal(r.writes.length, writes + 1);
  assert.equal(h.staleMs, 165000);
  assert.throws(() => validateConfig({ fans: [fan], pollIntervalSeconds: 9 }), /INVALID_POLL_INTERVAL/);
});

test('HAP acknowledges a queued command with verified state while the radio is blocked', async t => {
  fakeTime(t);
  const { h, r, platform } = fixture(t);
  await h.poll();
  const run = platform.transport.run.bind(platform.transport);
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  platform.transport.run = async (...args) => { await gate; return run(...args); };
  const boost = h.boostService.getCharacteristic(C.On);
  const events = [];
  boost.on('change', event => events.push(event.newValue));
  assert.equal(await boost.handleSetRequest(1, {}), false);
  t.mock.timers.tick(200);
  assert.equal(h.runningCommand.kind, 'boost');
  assert.equal(await get(h.boostService, C.On), false);
  assert.equal(boost.value, false);
  assert.deepEqual(events, []);
  assert.equal(manualWrites(r).length, 0);
  resume();
  await turn();
  assert.equal(await get(h.boostService, C.On), true);
  assert.deepEqual(events, [true]);
});

test('measured RotationSpeed is read-only and telemetry changes never write Boost', async t => {
  const { h, r } = fixture(t);
  r.values.status.writeUInt16LE(250, 6);
  await h.poll();
  const speed = h.fanService.getCharacteristic(C.RotationSpeed);
  assert.ok(!speed.props.perms.includes(hap.Perms.PAIRED_WRITE));
  assert.equal(speed.setHandler, undefined);
  assert.equal(await get(h.fanService, C.RotationSpeed), 10);
  r.values.status.writeUInt16LE(400, 6);
  await h.poll();
  assert.equal(await get(h.fanService, C.RotationSpeed), 16);
  assert.equal(manualWrites(r).length, 0);
});

test('rapid writes coalesce and duplicate requests do not extend age or add BLE work', async t => {
  fakeTime(t);
  const { h, r } = fixture(t);
  await h.poll();
  const boost = h.boostService.getCharacteristic(C.On);
  const pause = h.pauseService.getCharacteristic(C.On);
  await boost.handleSetRequest(true, {});
  t.mock.timers.tick(100);
  await pause.handleSetRequest(true, {});
  const pending = h.commands.get('manual');
  await pause.handleSetRequest(true, {});
  await boost.handleSetRequest(false, {});
  assert.equal(h.commands.get('manual'), pending);
  t.mock.timers.tick(199);
  await turn();
  assert.equal(manualWrites(r).length, 0);
  t.mock.timers.tick(1);
  await turn();
  assert.deepEqual(manualWrites(r).map(write => write.value.readUInt16LE(1)), [0]);
  assert.equal(h.commands.size, 0);
});

test('a newer command supersedes a command already reading the fan before its write', async t => {
  fakeTime(t);
  const { h, r } = fixture(t);
  await h.poll();
  const manual = r.chars.find(char => char.uuid === require('../lib/protocol').UUID.manual);
  const read = manual.readAsync;
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  manual.readAsync = async () => { await gate; return read(); };
  h.manual('boost', true);
  t.mock.timers.tick(200);
  await turn();
  assert.equal(h.runningCommand.kind, 'boost');
  h.manual('pause', true);
  t.mock.timers.tick(200);
  resume();
  await turn();
  t.mock.timers.tick(1);
  await turn();
  assert.deepEqual(manualWrites(r).map(write => write.value.readUInt16LE(1)), [0]);
});

test('a command expires in the shared radio queue before any BLE connection or action', async t => {
  fakeTime(t);
  const { h, r, platform } = fixture(t);
  let resume;
  platform.transport.tail = new Promise(resolve => { resume = resolve; });
  h.manual('boost', true);
  t.mock.timers.tick(200);
  assert.equal(h.runningCommand.kind, 'boost');
  t.mock.timers.tick(30000);
  resume();
  await turn();
  assert.deepEqual(r.events, []);
  assert.equal(h.commands.size, 0);
});

for (const on of [true, false]) {
  test('manual pause ' + (on ? 'on' : 'off') + ' stops after three transient failures', async t => {
    fakeTime(t);
    const { h, r, platform, logs } = fixture(t);
    let attempts = 0;
    platform.transport.run = async () => { attempts++; throw Error('radio down'); };
    h.manual('pause', on);
    t.mock.timers.tick(200);
    await turn();
    for (let index = 0; index < 2; index++) {
      t.mock.timers.tick(5000);
      await turn();
    }
    assert.equal(attempts, 3);
    assert.equal(h.commands.size, 0);
    assert.equal(h.commandTimer, null);
    assert.equal(manualWrites(r).length, 0);
    await assert.rejects(get(h.pauseService, C.On));
    assert.equal(logs.filter(line => line.includes('ended without confirmation')).length, 1);
  });
}

test('a transient failure retries and adopts a verified native timer after lost confirmation', async t => {
  fakeTime(t);
  const { h, r } = fixture(t);
  const manual = r.chars.find(char => char.uuid === require('../lib/protocol').UUID.manual);
  const read = manual.readAsync;
  let reads = 0;
  manual.readAsync = async () => { if (++reads === 2) throw Error('reply lost'); return read(); };
  h.manual('boost', true);
  t.mock.timers.tick(200);
  await turn();
  assert.equal(h.commands.get('manual').attempted, true);
  r.values.manual.writeUInt16LE(590, 3);
  t.mock.timers.tick(5000);
  await turn();
  assert.equal(await get(h.boostService, C.On), true);
  assert.equal(manualWrites(r).length, 1);
  assert.equal(r.values.manual.readUInt16LE(3), 590);
});

test('shutdown and upgrade discard pending commands while reading current device state', async t => {
  fakeTime(t);
  const { h, a, r, platform } = fixture(t);
  h.manual('pause', true);
  h.close();
  a.context.pendingManual = { kind: 'boost', on: true, attempted: false };
  const restored = new FanAccessory(platform, homebridge, a, fan);
  t.after(() => restored.close());
  await restored.poll();
  t.mock.timers.tick(30100);
  await turn();
  assert.equal(a.context.pendingManual, undefined);
  assert.equal(restored.commands.size, 0);
  assert.equal(manualWrites(r).length, 0);
  assert.equal(await get(restored.boostService, C.On), false);
});

test('baseline profiles preserve the authenticated light and humidity presets byte for byte across restarts', async t => {
  const profile = { awayRpm: 1000, homeRpm: 1250, expectedLightRpm: 1680, expectedHumidityRpm: 2100 };
  const profiled = { ...fan, baselineVentilation: profile };
  const { h, a, r, platform } = fixture(t, {}, profiled);
  r.values.fanSpeeds = Buffer.from('34089006e803', 'hex');
  await h.poll();
  assert.equal(await get(h.baselineService, C.On), false);
  await set(h, h.baselineService, C.On, true);
  assert.equal(await get(h.baselineService, C.On), true);
  assert.equal(r.values.fanSpeeds.toString('hex'), '34089006e204');
  assert.ok(r.writes.every(write => ['auth', 'fanSpeeds'].includes(write.name)));
  h.close();
  const restored = new FanAccessory(platform, homebridge, a, profiled);
  t.after(() => restored.close());
  await restored.poll();
  assert.equal(restored.baselineService, h.baselineService);
  assert.equal(restored.baselineService.getCharacteristic(C.ConfiguredName).value, 'PAX - Higher baseline');
  assert.equal(await get(restored.baselineService, C.On), true);
  await set(restored, restored.baselineService, C.On, false);
  assert.equal(r.values.fanSpeeds.toString('hex'), '34089006e803');
});

test('baseline faults on unknown settings and refuses malformed data, unavailable characteristics or unsupported mode', async t => {
  const profiled = { ...fan, baselineVentilation: { awayRpm: 1000, homeRpm: 1525, expectedLightRpm: 1625, expectedHumidityRpm: 2250 } };
  const { h, r } = fixture(t, {}, profiled);
  r.values.fanSpeeds.writeUInt16LE(1025, 4);
  await h.poll();
  await assert.rejects(get(h.baselineService, C.On));
  assert.equal(await get(h.fanService, C.RotationSpeed), 41);
  for (const scenario of ['malformed', 'wrong mode', 'missing']) {
    r.values.fanSpeeds = scenario === 'malformed' ? Buffer.alloc(7) : Buffer.from('ca085906e803', 'hex');
    r.values.mode[0] = scenario === 'wrong mode' ? 4 : 0;
    if (scenario === 'missing') r.chars.splice(r.chars.findIndex(char => char.uuid === require('../lib/protocol').UUID.fanSpeeds), 1);
    await h.poll();
    await set(h, h.baselineService, C.On, true);
    assert.ok(r.writes.every(write => write.name === 'auth'));
    await assert.rejects(get(h.baselineService, C.On));
  }
});

test('baseline mismatch never reports the requested profile as confirmed', async t => {
  const profiled = { ...fan, baselineVentilation: { awayRpm: 1000, homeRpm: 1525, expectedLightRpm: 1625, expectedHumidityRpm: 2250 } };
  const { h, r, logs } = fixture(t, {}, profiled);
  r.chars.find(char => char.uuid === require('../lib/protocol').UUID.fanSpeeds).writeAsync = async () => {};
  await h.poll();
  await set(h, h.baselineService, C.On, true);
  await assert.rejects(get(h.baselineService, C.On));
  assert.ok(logs.some(line => line.includes('BASELINE_NOT_CONFIRMED')));
  await h.poll();
  assert.equal(await get(h.baselineService, C.On), false);
});

test('optional command timing distinguishes repeated Boost Off from verified BLE cancellation', async t => {
  fakeTime(t);
  const { h, r, logs } = fixture(t, { logCommandTiming: true });
  r.values.manual = Buffer.from('01d0075802', 'hex');
  await h.poll();
  const boost = h.boostService.getCharacteristic(C.On);
  assert.equal(await boost.handleSetRequest(false, {}), true);
  t.mock.timers.tick(100);
  await boost.handleSetRequest(false, {});
  t.mock.timers.tick(100);
  await turn();
  assert.equal(await get(h.boostService, C.On), false);
  assert.deepEqual(logs.map(line => line.split('): ')[1]), [
    'queued', 'duplicate received', 'BLE session started', 'BLE authenticated',
    'writing manual override', 'manual readback verified', 'verified state published'
  ]);
  assert.ok(logs.every(line => line.includes('boost off') && !line.includes(fan.pin)));
  assert.equal(manualWrites(r).length, 1);
});

test('baseline requires matching references and cannot overwrite the mismatched live light preset', async t => {
  const profile = { awayRpm: 1000, homeRpm: 1250, expectedLightRpm: 1680, expectedHumidityRpm: 2100 };
  const missingReference = { awayRpm: 1000, homeRpm: 1250 };
  const humidityMismatch = { ...profile, expectedHumidityRpm: 2125 };
  for (const [settings, payload, error] of [
    [profile, '3408f003e803', 'BASELINE_REFERENCE_MISMATCH'],
    [humidityMismatch, '34089006e803', 'BASELINE_REFERENCE_MISMATCH'],
    [missingReference, '34089006e803', 'BASELINE_REFERENCE_REQUIRED'],
  ]) {
    const { h, r, logs } = fixture(t, {}, { ...fan, baselineVentilation: settings });
    r.values.fanSpeeds = Buffer.from(payload, 'hex');
    await h.poll();
    await assert.rejects(get(h.baselineService, C.On));
    assert.equal(await get(h.fanService, C.RotationSpeed), 41);
    await set(h, h.baselineService, C.On, true);
    assert.equal(r.values.fanSpeeds.toString('hex'), payload);
    assert.ok(r.writes.every(write => write.name === 'auth'));
    assert.ok(logs.some(line => line.includes(error)));
  }
});

test('baseline never confirms or retries a write that changed the protected light field', async t => {
  const profile = { awayRpm: 1000, homeRpm: 1250, expectedLightRpm: 1680, expectedHumidityRpm: 2100 };
  const { h, r, logs } = fixture(t, {}, { ...fan, baselineVentilation: profile });
  r.values.fanSpeeds = Buffer.from('34089006e803', 'hex');
  const preset = r.chars.find(char => char.uuid === require('../lib/protocol').UUID.fanSpeeds);
  const write = preset.writeAsync;
  preset.writeAsync = async (...args) => {
    await write(...args);
    r.values.fanSpeeds.writeUInt16LE(1250, 2);
  };
  await h.poll();
  await set(h, h.baselineService, C.On, true);
  assert.equal(r.writes.filter(write => write.name === 'fanSpeeds').length, 1);
  assert.equal(h.commands.size, 0);
  assert.ok(logs.some(line => line.includes('BASELINE_NOT_CONFIRMED')));
  await h.poll();
  await assert.rejects(get(h.baselineService, C.On));
  assert.equal(await get(h.fanService, C.RotationSpeed), 41);
});

test('an opted-in BlueZ backend is selected only for the configured platform and closed at shutdown', async t => {
  const api = new EventEmitter();
  api.registerPlatformAccessories = () => {};
  const bus = new EventEmitter();
  let stopped = false;
  bus.disconnect = () => { stopped = true; };
  let loads = 0;
  const Platform = createPlatform(homebridge, {
    loadDbus() {
      loads++;
      return { systemBus: () => bus };
    },
  });
  const log = { info() {}, warn() {}, error() {} };
  const platform = new Platform(log, { fans: [fan], bluetoothBackend: 'bluez' }, api);
  t.after(() => platform.shutdown());
  api.emit('didFinishLaunching');
  assert.equal(loads, 1);
  assert.equal(platform.transport.bus, bus);
  assert.equal(platform.transport.connectTimeout, 18_000);
  assert.equal(platform.transport.timeout, 7000);
  assert.throws(() => validateConfig({ fans: [fan], bluetoothBackend: 'unknown' }), /INVALID_BLUETOOTH_BACKEND/);
  api.emit('shutdown');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, true);
});
