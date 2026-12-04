import assert from 'node:assert/strict';
import { test } from 'node:test';
import AlexaRemote from 'alexa-remote2';
import { AlexaAdapter, type AlexaProbeClient } from '../src/alexa-adapter.js';
import { createLiveAlexaPort } from '../src/live-alexa-port.js';
import type { AlexaTransportDiagnostic } from '../src/ports.js';

type Captured = { path: string; flags: { method?: string; data?: string; proofDiagnostic?: (event: AlexaTransportDiagnostic) => void; proofSkipThrottleRetry?: boolean; proofPrivate?: boolean; proofSafeWrite?: boolean; isRetry?: boolean } };
type HttpCallback = (error: Error | null, result: unknown) => void;
type TestRemote = {
  _options: object;
  serialNumbers: Record<string, object>;
  names: Record<string, object>;
  httpsGet(path: string, callback: HttpCallback, flags?: Captured['flags']): void;
};

test('adapter invokes the pinned library with its actual probe signatures', async () => {
  const remote = new AlexaRemote() as unknown as TestRemote;
  remote._options = {};
  remote.serialNumbers['echo-test'] = {
    serialNumber: 'echo-test', deviceType: 'test-type', deviceOwnerCustomerId: 'owner-test',
  };
  const calls: Captured[] = [];
  remote.httpsGet = (path, callback, flags = {}) => {
    calls.push({ path, flags });
    callback(null, path === '/nexus/v1/graphql'
      ? { data: { endpoints: { items: [] } } }
      : { success: true });
  };
  const adapter = new AlexaAdapter(remote as unknown as AlexaProbeClient);
  await adapter.echoDevices();
  await adapter.smartHomeDevices();
  await adapter.smartHomeGroups();
  await adapter.routines(12);
  await adapter.deviceState('light-test');
  await adapter.dnd();
  const parameters = [{ name: 'powerState', value: 'ON' }];
  await adapter.controlDevice('light-test', parameters);
  await adapter.runRoutine('echo-test', {
    automationId: 'routine-test',
    sequence: { sequenceId: 'sequence-test' },
  });
  await adapter.setDnd('echo-test', true);

  assert.equal(calls.length, 9);
  assert.match(calls[0]!.path, /^\/api\/devices-v2\/device/);
  assert.equal(calls[1]!.path, '/nexus/v1/graphql');
  assert.match(calls[2]!.path, /^\/api\/phoenix\/group/);
  assert.equal(calls[3]!.path, '/api/behaviors/v2/automations?limit=12');
  assert.deepEqual(JSON.parse(calls[4]!.flags.data!), {
    stateRequests: [{ entityId: 'light-test', entityType: 'APPLIANCE' }],
  });
  assert.match(calls[5]!.path, /^\/api\/dnd\/device-status-list/);
  assert.deepEqual(JSON.parse(calls[6]!.flags.data!), {
    controlRequests: [{ entityId: 'light-test', entityType: 'APPLIANCE', parameters }],
  });
  assert.equal(calls[7]!.path, '/api/behaviors/preview');
  assert.equal(JSON.parse(calls[7]!.flags.data!).behaviorId, 'routine-test');
  assert.deepEqual(JSON.parse(calls[8]!.flags.data!), {
    deviceSerialNumber: 'echo-test', deviceType: 'test-type', enabled: true,
  });
});

test('private list pages preserve continuation and reject invalid requests and responses', async () => {
  const remote = new AlexaRemote() as unknown as TestRemote;
  remote._options = { amazonPage: 'amazon.com' };
  const calls: Captured[] = [];
  let response: unknown = { itemInfoList: [{ itemId: 'item-1' }], nextToken: 'private-token' };
  let failure: Error | null = null;
  remote.httpsGet = (path, callback, flags = {}) => {
    calls.push({ path, flags });
    callback(failure, response);
  };
  const adapter = new AlexaAdapter(remote as unknown as AlexaProbeClient) as unknown as {
    listItemsPage(list: string, limit: number, token?: string): Promise<unknown>;
  };
  assert.deepEqual(await adapter.listItemsPage('list/1', 100), { items: [{ itemId: 'item-1' }], nextToken: 'private-token' });
  assert.match(calls[0]!.path, /\/lists\/list%2F1\/items\/fetch\?limit=100$/);
  assert.equal(calls[0]!.flags.method, 'POST');
  assert.equal(calls[0]!.flags.proofPrivate, true);
  assert.equal(calls[0]!.flags.proofSafeWrite, true);
  assert.equal(calls[0]!.flags.isRetry, true);
  assert.deepEqual(JSON.parse(calls[0]!.flags.data!), {});
  response = { itemInfoList: [] };
  assert.deepEqual(await adapter.listItemsPage('list/1', 25, 'private-token'), { items: [] });
  assert.deepEqual(JSON.parse(calls[1]!.flags.data!), { nextToken: 'private-token' });
  const before = calls.length;
  for (const [list, limit, token] of [['', 1, undefined], ['..', 1, undefined], ['list', 0, undefined],
    ['list', 101, undefined], ['list', 1, ''], ['list', 1, 'x'.repeat(2049)]] as const) {
    await assert.rejects(adapter.listItemsPage(list, limit, token), { message: 'Alexa read failed' });
  }
  assert.equal(calls.length, before);
  for (response of [null, {}, { itemInfoList: 'bad' }, { itemInfoList: [], nextToken: 1 },
    { itemInfoList: [], nextToken: '' }, { itemInfoList: [], nextToken: 'x'.repeat(2049) },
    { itemInfoList: Array.from({ length: 26 }, () => ({})) }]) {
    await assert.rejects(adapter.listItemsPage('list', 25), { message: 'Alexa read failed' });
  }
  failure = new Error('private upstream token and list content');
  await assert.rejects(adapter.listItemsPage('list', 25), { message: 'Alexa read failed' });
});

test('live port forwards transport diagnostics through the pinned Alexa adapter for writes and reads', async () => {
  const remote = new AlexaRemote() as unknown as TestRemote;
  remote._options = {};
  const retries: Array<boolean | undefined> = [];
  remote.httpsGet = (_path, callback, flags = {}) => {
    flags.proofDiagnostic?.({ kind: 'response', status: 200, elapsedMs: 3 });
    if (flags.method === 'POST') retries.push(flags.proofSkipThrottleRetry);
    callback(null, { success: true });
  };
  const adapter = new AlexaAdapter(remote as unknown as AlexaProbeClient);
  const port = createLiveAlexaPort(() => adapter, async () => ({}));
  const writes: AlexaTransportDiagnostic[] = [];
  const reads: AlexaTransportDiagnostic[] = [];
  await port.controlDevice('light-test', { action: 'turnOn' }, (event) => writes.push(event));
  await port.deviceState('light-test', undefined, (event) => reads.push(event), { skipThrottleRetry: true });
  await port.deviceState('light-test');
  assert.deepEqual(writes, [{ kind: 'response', status: 200, elapsedMs: 3 }]);
  assert.deepEqual(reads, [{ kind: 'response', status: 200, elapsedMs: 3 }]);
  assert.deepEqual(retries, [true, false]);
});

test('read errors do not expose upstream messages', async () => {
  const adapter = new AlexaAdapter({
    getDevices() { throw new Error('private upstream content'); },
  } as unknown as AlexaProbeClient);
  await assert.rejects(adapter.echoDevices(), { message: 'Alexa read failed' });
});

test('state read timeouts are classified without exposing upstream error details', async () => {
  let error = new Error('Timeout');
  const adapter = new AlexaAdapter({
    querySmarthomeDevices(_ids: string[], _type: string, _timeout: number, callback: (error: Error) => void) {
      callback(error);
    },
  } as unknown as AlexaProbeClient);
  await assert.rejects(adapter.deviceState('device'), { name: 'AlexaReadTimeout', message: 'Alexa read failed' });
  error = new Error('private upstream content');
  await assert.rejects(adapter.deviceState('device'), { name: 'Error', message: 'Alexa read failed' });
});

test('media volume uses the pinned media endpoint and validates its response', async () => {
  const remote = new AlexaRemote() as unknown as TestRemote;
  remote._options = {};
  remote.serialNumbers['echo-test'] = { serialNumber: 'echo-test', deviceType: 'test-type' };
  let response: unknown = { volume: 30 };
  let path = '';
  remote.httpsGet = (requested, callback) => { path = requested; callback(null, response); };
  const adapter = new AlexaAdapter(remote as unknown as AlexaProbeClient);
  const available = await adapter.mediaVolume('echo-test');
  assert.match(path, /^\/api\/media\/state\?deviceSerialNumber=echo-test&deviceType=test-type/);
  assert.equal(available.status, 'available');
  if (available.status === 'available') assert.equal(available.level, 30);
  assert.equal(available.freshness, 'unknown');
  assert.ok(Number.isFinite(Date.parse(available.fetchedAt)));
  for (const body of [null, {}, { volume: null }, { volume: '30' }, { volume: -1 }, { volume: 101 }, { volume: 3.5 }, { volume: 30, stale: true }]) {
    response = body;
    assert.equal((await adapter.mediaVolume('echo-test')).status, 'unavailable');
  }
  response = { volume: 0 };
  const zero = await adapter.mediaVolume('echo-test');
  assert.equal(zero.status, 'available');
  if (zero.status === 'available') assert.equal(zero.level, 0);
});

test('announcement payload is identical whether the earlier probe uses a name or the proof uses a serial', async () => {
  const remote = new AlexaRemote() as unknown as TestRemote;
  remote._options = { amazonPage: 'amazon.com' };
  const device = { serialNumber: 'echo-test', deviceType: 'test-type', deviceOwnerCustomerId: 'owner-test' };
  remote.serialNumbers['echo-test'] = device;
  remote.names['Synthetic Echo'] = device;
  const calls: Captured[] = [];
  remote.httpsGet = (path, callback, flags = {}) => { calls.push({ path, flags }); callback(null, {}); };
  const adapter = new AlexaAdapter(remote as unknown as AlexaProbeClient);
  await adapter.speak(['Synthetic Echo'], 'announce', 'A synthetic announcement.');
  await adapter.speak(['echo-test'], 'announce', 'A synthetic announcement.');
  assert.equal(calls[0]?.path, '/api/behaviors/preview');
  assert.deepEqual(JSON.parse(calls[0]?.flags.data ?? ''), JSON.parse(calls[1]?.flags.data ?? ''));
});

test('volume test sends the ordered delayed sequence through the patched library', async () => {
  const remote = new AlexaRemote() as unknown as TestRemote;
  remote._options = { amazonPage: 'amazon.com' };
  remote.serialNumbers['echo-test'] = {
    serialNumber: 'echo-test', deviceType: 'test-type', deviceOwnerCustomerId: 'owner-test',
  };
  let payload = '';
  remote.httpsGet = (_path, callback, flags = {}) => {
    payload = flags.data ?? '';
    callback(null, {});
  };
  const result = await new AlexaAdapter(remote as unknown as AlexaProbeClient).testVolumeSequence('echo-test');
  assert.equal(result.status, 'response_received');
  const request = JSON.parse(payload) as { sequenceJson: string };
  const sequence = JSON.parse(request.sequenceJson) as { startNode: { nodesToExecute: Array<{ type: string; operationPayload: Record<string, unknown> }> } };
  const nodes = sequence.startNode.nodesToExecute;
  assert.deepEqual(nodes.map((n) => n.type), [
    'Alexa.DeviceControls.Volume', 'Alexa.System.Wait', 'AlexaAnnouncement', 'Alexa.System.Wait', 'Alexa.DeviceControls.Volume',
  ]);
  assert.equal(nodes[0]?.operationPayload.value, 70);
  assert.equal(nodes[1]?.operationPayload.waitTimeInSeconds, 2);
  assert.equal(nodes[3]?.operationPayload.waitTimeInSeconds, 10);
  assert.equal(nodes[4]?.operationPayload.value, 10);
});
