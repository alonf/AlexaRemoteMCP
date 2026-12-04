import assert from 'node:assert/strict';
import { test } from 'node:test';
import './support/no-network.js';
import { parseActionPolicy } from '../src/action-policy.js';
import { ApprovalSigner } from '../src/approval.js';
import { CatalogStore } from '../src/catalog.js';
import { MutationService, type DeviceCommand } from '../src/mutation-service.js';
import { SqliteJournal } from '../src/sqlite-journal.js';
import { readThermostatState } from '../src/thermostat.js';
import { FakeAlexa, type FakeAlexaOptions } from './support/fake-alexa.js';

const now = new Date('2026-01-01T10:00:00Z');
const target = 'entity-1';
const appliance = 'appliance-1';
const controller = 'Alexa.ThermostatController';
const configuration = `${controller}.Configuration`;
const ctx = { principal: 'owner', client: 'test' };
const ask = { canElicit: true };
const accept = (requestState: string) => ({
  canElicit: true, requestState, inputResponses: { approval: { action: 'accept', content: { approve: true } } },
});
const temperature = (value: number, scale = 'CELSIUS') => ({ value, scale });

function state(mode: string, setpoints: Array<[string, unknown]>, extra: Array<[string, string, unknown]> = [], stamp = now.toISOString()) {
  const states: Array<[string, string, unknown]> = [[controller, 'thermostatMode', mode], ...setpoints.map(([name, value]): [string, string, unknown] => [controller, name, value]), ...extra];
  return {
    deviceStates: [{ entity: { entityId: appliance }, capabilityStates: states.map(([namespace, name, value]) => JSON.stringify({ namespace, name, value, timeOfSample: stamp })) }],
    errors: [],
  };
}
const single = (value = 22) => state('COOL', [['targetSetpoint', temperature(value)]]);
const dual = () => state('AUTO', [['lowerSetpoint', temperature(18)], ['upperSetpoint', temperature(25)]]);
const device = (capability: Record<string, unknown> = { interfaceName: controller, properties: { supported: [{ name: 'targetSetpoint' }, { name: 'lowerSetpoint' }, { name: 'upperSetpoint' }] }, configuration: { supportedModes: ['HEAT', 'COOL', 'AUTO', 'OFF'] } }) => ({
  entityId: target,
  displayCategories: { primary: { value: 'THERMOSTAT' } },
  legacyAppliance: { entityId: target, applianceId: appliance, capabilities: [capability] },
});

function setup(initial: unknown = single(), options: { policy?: string; capability?: Record<string, unknown>; catalog?: CatalogStore; write?: FakeAlexaOptions['write']; retries?: number[] } = {}) {
  const states: Record<string, unknown> = { [appliance]: initial };
  const adapter = new FakeAlexa({ devices: { smarthomeDevices: [device(options.capability)] }, state: states, ...(options.write ? { write: options.write } : {}) });
  const journal = new SqliteJournal(':memory:');
  const service = new MutationService(adapter, journal, {
    allowedTargets: new Set(['*']),
    modes: parseActionPolicy(options.policy ?? 'ac=allow'),
    ...(options.catalog ? { catalog: options.catalog } : {}),
  }, () => now, options.retries ?? [], async () => undefined, undefined, new ApprovalSigner(Buffer.alloc(32, 9)));
  const request = (command: DeviceCommand) => service.execute(ctx, target, command, ask);
  const approve = async (command: DeviceCommand) => {
    const result = await request(command);
    assert.equal(result.status, 'approval_required');
    assert.ok(result.approval);
    return service.execute(ctx, target, command, accept(result.approval.requestState));
  };
  return { adapter, journal, service, states, request, approve };
}

test('thermostat writes always require bound approval and use separate control and state IDs', async () => {
  const s = setup();
  const command: DeviceCommand = { kind: 'temperature', temperature: 22, scale: 'CELSIUS' };
  const requested = await s.request(command);
  assert.equal(requested.status, 'approval_required');
  assert.equal(s.adapter.writes.length, 0);
  assert.match(JSON.stringify(requested.approval?.inputRequests), /22 CELSIUS/);
  const altered = await s.service.execute(ctx, target, { ...command, temperature: 23 }, accept(requested.approval!.requestState));
  assert.deepEqual([altered.status, altered.reason], ['rejected', 'approval_invalid']);
  const result = await s.approve(command);
  assert.equal(result.status, 'verified');
  assert.deepEqual(s.adapter.writes[0]?.args, [target, { action: 'setTargetTemperature', 'targetTemperature.value': 22, 'targetTemperature.scale': 'celsius' }]);
  assert.ok(s.adapter.calls.filter((call) => call.method === 'deviceState').every((call) => call.args[0] === appliance));
  assert.equal((await s.journal.read()).length, 1);
});

test('fallback limits apply in Celsius and Fahrenheit; unverified changes remain accepted', async () => {
  const s = setup();
  for (const command of [
    { kind: 'temperature', temperature: 9.9, scale: 'CELSIUS' },
    { kind: 'temperature', temperature: 86.1, scale: 'FAHRENHEIT' },
  ] as DeviceCommand[]) {
    assert.equal((await s.request(command)).reason, 'invalid_thermostat_request');
  }
  const result = await s.approve({ kind: 'temperature', temperature: 50, scale: 'FAHRENHEIT' });
  assert.equal(result.status, 'accepted');
  assert.equal(s.adapter.writes.length, 1);
});

test('device limits override fallback, including conversions and malformed bounds', async () => {
  const extras: Array<[string, string, unknown]> = [
    [configuration, 'temperatureScale', 'FAHRENHEIT'],
    [configuration, 'allowedTemperatureRange', { cooling: { minimum: 60, maximum: 90 } }],
  ];
  const s = setup(state('COOL', [['targetSetpoint', temperature(70, 'FAHRENHEIT')]], extras));
  assert.equal((await s.request({ kind: 'temperature', temperature: 59, scale: 'FAHRENHEIT' })).reason, 'invalid_thermostat_request');
  assert.equal((await s.approve({ kind: 'temperature', temperature: 89, scale: 'FAHRENHEIT' })).status, 'accepted');
  s.states[appliance] = state('COOL', [['targetSetpoint', temperature(70, 'FAHRENHEIT')]], [
    [configuration, 'allowedTemperatureRange', { cooling: { minimum: 60, maximum: 90 } }],
  ]);
  assert.equal((await s.request({ kind: 'temperature', temperature: 22, scale: 'CELSIUS' })).reason, 'invalid_thermostat_request');
  assert.equal(s.adapter.writes.length, 1);
});

test('dual setpoints require both fresh values, ordered bounds and an appropriate mode', async () => {
  const s = setup(dual());
  const good: DeviceCommand = { kind: 'temperature', lower: 18, upper: 25, scale: 'CELSIUS' };
  assert.equal((await s.request({ ...good, lower: 26 })).reason, 'invalid_thermostat_request');
  assert.equal((await s.request({ kind: 'temperature', temperature: 22, scale: 'CELSIUS' })).reason, 'invalid_thermostat_request');
  assert.equal((await s.approve(good)).status, 'verified');
  assert.deepEqual(s.adapter.writes[0]?.args, [target, {
    action: 'setTargetTemperature', 'lowerSetTemperature.value': 18, 'lowerSetTemperature.scale': 'celsius',
    'upperSetTemperature.value': 25, 'upperSetTemperature.scale': 'celsius',
  }]);
  s.states[appliance] = state('HEAT', [['lowerSetpoint', temperature(18)], ['upperSetpoint', temperature(25)]]);
  assert.equal((await s.request(good)).reason, 'invalid_thermostat_request');
  assert.equal(s.adapter.writes.length, 1);
});

test('dual setpoints use separate heating and cooling ranges, including ECO mode', async () => {
  const ranges = [configuration, 'allowedTemperatureRange', {
    heating: { minimum: temperature(50, 'FAHRENHEIT'), maximum: temperature(68, 'FAHRENHEIT') },
    cooling: { minimum: temperature(24), maximum: temperature(32) },
  }] as [string, string, unknown];
  const s = setup(state('ECO', [['lowerSetpoint', temperature(18)], ['upperSetpoint', temperature(25)]], [ranges]));
  assert.equal((await s.request({ kind: 'temperature', lower: 21, upper: 25, scale: 'CELSIUS' })).reason, 'invalid_thermostat_request');
  assert.equal((await s.request({ kind: 'temperature', lower: 18, upper: 23, scale: 'CELSIUS' })).reason, 'invalid_thermostat_request');
  assert.equal((await s.approve({ kind: 'temperature', lower: 18, upper: 25, scale: 'CELSIUS' })).status, 'verified');
  assert.equal(s.adapter.writes.length, 1);
});

test('only advertised thermostat modes are accepted and approved', async () => {
  const s = setup();
  assert.equal((await s.request({ kind: 'thermostat_mode', mode: 'ECO' })).reason, 'unsupported_capability');
  assert.equal((await s.approve({ kind: 'thermostat_mode', mode: 'COOL' })).status, 'verified');
  assert.deepEqual(s.adapter.writes[0]?.args, [target, { action: 'setThermostatMode', 'thermostatMode.value': 'COOL' }]);
  const missing = setup(single(), { capability: { interfaceName: controller } });
  assert.equal((await missing.request({ kind: 'thermostat_mode', mode: 'OFF' })).reason, 'unsupported_capability');
  assert.equal(missing.adapter.writes.length, 0);
});

test('setpoint properties must be advertised by the thermostat capability', async () => {
  const s = setup(single(), { capability: { interfaceName: controller, configuration: { supportedModes: ['COOL'] } } });
  assert.equal((await s.request({ kind: 'temperature', temperature: 22, scale: 'CELSIUS' })).reason, 'unsupported_capability');
  assert.equal(s.adapter.writes.length, 0);
});

test('an unrelated low-risk catalog setting does not enable thermostat actions', async () => {
  const catalog = new CatalogStore(new Map([[target, { category: 'ac', group: 'low-risk' }]]));
  const s = setup(single(), { policy: 'light=allow', catalog });
  assert.equal((await s.request({ kind: 'thermostat_mode', mode: 'OFF' })).status, 'rejected');
  catalog.replace(new Map([[target, { category: 'ac', group: 'low-risk', operations: { thermostat_mode: 'allow' } }]]));
  assert.equal((await s.request({ kind: 'thermostat_mode', mode: 'OFF' })).status, 'approval_required');
  catalog.replace(new Map([[target, { category: 'ac', group: 'low-risk', operations: { thermostat_mode: 'deny' } }]]));
  assert.equal((await s.request({ kind: 'thermostat_mode', mode: 'OFF' })).status, 'rejected');
  assert.equal(s.adapter.writes.length, 0);
});

test('stale, malformed, wrong-target and failed state reads cannot dispatch temperature writes', async () => {
  const command: DeviceCommand = { kind: 'temperature', temperature: 22, scale: 'CELSIUS' };
  const s = setup();
  for (const bad of [
    state('COOL', [['targetSetpoint', temperature(22)]], [], '2026-01-01T09:00:00Z'),
    state('COOL', [['targetSetpoint', temperature(22)], ['targetSetpoint', temperature(22)]]),
    state('COOL', [['targetSetpoint', 'not-a-temperature']]),
    { deviceStates: [{ entity: { entityId: 'another-device' }, capabilityStates: [] }], errors: [] },
    { deviceStates: [], errors: [{ code: 'ENDPOINT_UNREACHABLE' }] },
    { deviceStates: [{ entity: { entityId: appliance }, error: { code: 'FAIL' }, capabilityStates: [] }] },
  ]) {
    s.states[appliance] = bad;
    assert.equal((await s.request(command)).status, 'rejected');
  }
  assert.equal(s.adapter.writes.length, 0);
});

test('thermostat diagnostics distinguish failures without logging identifiers or upstream contents', async () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (line: string) => { lines.push(line); };
  try {
    const adapter = { deviceState: async (): Promise<unknown> => {
      const error = new Error('private upstream content');
      error.name = 'AlexaReadTimeout';
      throw error;
    } };
    assert.equal(await readThermostatState(adapter, appliance, now, 'preflight'), undefined);
    adapter.deviceState = async () => ({ deviceStates: [], errors: [{ code: 'ENDPOINT_UNREACHABLE', secret: 'private upstream content' }] });
    assert.equal(await readThermostatState(adapter, appliance, now, 'dispatch'), undefined);
    adapter.deviceState = async () => ({ deviceStates: [{ entity: { entityId: 'private-device' }, capabilityStates: [] }], errors: [] });
    assert.equal(await readThermostatState(adapter, appliance, now, 'verification'), undefined);
    adapter.deviceState = async () => single();
    assert.ok(await readThermostatState(adapter, appliance, now, 'verification'));
    assert.match(lines[0]!, /^thermostat-state stage=preflight ms=\d+ result=timeout$/);
    assert.match(lines[1]!, /^thermostat-state stage=dispatch ms=\d+ result=endpoint_unreachable$/);
    assert.match(lines[2]!, /^thermostat-state stage=verification ms=\d+ result=entity_mismatch$/);
    assert.match(lines[3]!, /^thermostat-state stage=verification ms=\d+ result=ok$/);
    assert.doesNotMatch(lines.join('\n'), /private|appliance-1/);
  } finally {
    console.log = original;
  }
});

test('state changes after approval are rechecked inside the ordered dispatch', async () => {
  const s = setup();
  const command: DeviceCommand = { kind: 'temperature', temperature: 22, scale: 'CELSIUS' };
  const requested = await s.request(command);
  assert.ok(requested.approval);
  const original = s.adapter.deviceState.bind(s.adapter);
  let reads = 0;
  s.adapter.deviceState = async (id) => {
    reads++;
    if (reads === 2) s.states[appliance] = dual();
    return original(id);
  };
  const result = await s.service.execute(ctx, target, command, accept(requested.approval.requestState));
  assert.equal(result.status, 'not_dispatched');
  assert.equal(s.adapter.writes.length, 0);
  assert.equal((await s.journal.read())[0]?.outcome?.status, 'not_dispatched');
});

test('a rate-limited retry rechecks the thermostat state before sending again', async () => {
  const s: ReturnType<typeof setup> = setup(single(), { retries: [0], write: () => {
    s.states[appliance] = dual();
    return { status: 'rate_limited' };
  } });
  const result = await s.approve({ kind: 'temperature', temperature: 22, scale: 'CELSIUS' });
  assert.equal(result.status, 'not_dispatched');
  assert.equal(s.adapter.writes.length, 1);
});
