import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage, RequestOptions } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import AlexaRemoteImport from 'alexa-remote2';
import { AlexaAdapter, type AlexaProbeClient } from '../src/alexa-adapter.js';
import { dispatchPersonalWrite, type PersonalWrite, type PersonalWriteClient } from '../src/personal-alexa-write.js';

type Remote = PersonalWriteClient & {
  _options: { amazonPage: string; apiUserAgentPostfix: string; logger: (message: string) => void; proofNoImplicitAuth?: boolean };
  lastAuthCheck: number;
  checkAuthentication(callback: (authenticated: boolean, error: Error | null) => void): void;
};
const AlexaRemote = AlexaRemoteImport as unknown as { new (): Remote; personalProofPatchVersion?: number };

const commands: Array<{ command: PersonalWrite; path: string; response: string }> = [
  { command: { kind: 'create-list', name: 'Synthetic list' }, path: '/alexashoppinglists/api/v2/lists', response: '{"listInfo":{"listId":"list-1"}}' },
  { command: { kind: 'delete-list', listId: 'list-1', version: 3 }, path: '/alexashoppinglists/api/v2/lists/list-1?version=3', response: '' },
  { command: { kind: 'add-item', listId: 'list-1', text: 'Synthetic item' }, path: '/alexashoppinglists/api/v2/lists/list-1/items', response: '{"itemInfoList":[{"itemId":"item-1"}]}' },
  { command: { kind: 'update-item', listId: 'list-1', itemId: 'item-1', version: 2, text: 'Synthetic item', completed: true }, path: '/alexashoppinglists/api/v2/lists/list-1/items/item-1?version=2', response: '{"itemInfo":{"itemId":"item-1","itemName":"Synthetic item","itemStatus":"COMPLETE"}}' },
  { command: { kind: 'delete-item', listId: 'list-1', itemId: 'item-1', version: 2 }, path: '/alexashoppinglists/api/v2/lists/list-1/items/item-1?version=2', response: '' },
  { command: { kind: 'create-reminder', deviceSerial: 'echo-1', deviceType: 'type-1', alarmTime: 1800000000000, timeZone: 'UTC', label: 'Synthetic reminder' }, path: '/api/notifications/createReminder', response: '{"id":"reminder-1","type":"Reminder"}' },
  { command: { kind: 'create-timer', deviceSerial: 'echo-1', deviceType: 'type-1', customerId: 'private-customer', durationMs: 60000, label: '' }, path: '/api/behaviors/preview', response: '' },
  { command: { kind: 'delete-timer', notificationId: 'timer-1' }, path: '/api/notifications/timer-1', response: '' },
  { command: { kind: 'create-timer', deviceSerial: 'echo-1', deviceType: 'type-1', customerId: 'private-customer', durationMs: 60000, label: 'Laundry', locale: 'en-US' }, path: '/api/behaviors/preview', response: '' },
];

test('personal transport uses fixed endpoints, safe flags and conservative response contracts', async () => {
  const calls: Array<{ path: string; flags: Parameters<PersonalWriteClient['httpsGet']>[2] }> = [];
  let response: unknown;
  const client: PersonalWriteClient = {
    httpsGet(path, callback, flags) {
      calls.push({ path, flags });
      callback(null, response);
    },
  };
  for (const { command, path, response: body } of commands) {
    response = body ? JSON.parse(body) : { success: true };
    assert.equal((await dispatchPersonalWrite(client, 'amazon.com', command)).status, 'response_received');
    const call = calls.at(-1)!;
    assert.ok(call.path.endsWith(path));
    assert.equal(call.flags.proofSafeWrite, true);
    assert.equal(call.flags.proofPrivate, true);
    assert.equal(call.flags.isRetry, true);
    assert.equal(typeof call.flags.proofPrivateError, command.kind === 'create-timer' ? 'function' : 'undefined');
    response = {};
    assert.equal((await dispatchPersonalWrite(client, 'amazon.com', command)).status, 'unknown');
  }
  assert.equal((await dispatchPersonalWrite(client, 'example.org', commands[0]!.command)).status, 'not_dispatched');
  assert.equal((await dispatchPersonalWrite(client, 'amazon.com', { kind: 'delete-item', listId: 'list', itemId: 'item', version: 0 })).status, 'not_dispatched');
  assert.equal((await dispatchPersonalWrite(client, 'amazon.com', { kind: 'delete-item', listId: '..', itemId: 'item', version: 1 })).status, 'not_dispatched');
  response = { itemInfoList: [{ itemId: 'item-1' }], failures: [{ code: 'failed' }] };
  assert.equal((await dispatchPersonalWrite(client, 'amazon.com', commands[2]!.command)).status, 'unknown');
});

test('recurring reminders fail closed until the protected route has a safe native contract', async () => {
  let dispatches = 0;
  const client: PersonalWriteClient = {
    httpsGet() { dispatches++; },
  };
  const schedules = [
    { pattern: 'daily' as const },
    { pattern: 'weekdays' as const },
    { pattern: 'weekly' as const, weekdays: ['MO', 'WE'] as const },
  ];
  for (const schedule of schedules) {
    const command = Object.assign({
      kind: 'create-reminder' as const,
      deviceSerial: 'echo-1',
      deviceType: 'type-1',
      alarmTime: Date.parse('2026-01-05T05:00:00Z'),
      timeZone: 'Asia/Jerusalem',
      label: 'Synthetic repeat',
    }, { repeat: schedule });
    assert.deepEqual(await dispatchPersonalWrite(client, 'amazon.com', command), { status: 'not_dispatched' });
    assert.deepEqual(await dispatchPersonalWrite(client, 'amazon.com', command), { status: 'not_dispatched' });
  }
  assert.equal(dispatches, 0);
});

test('personal transport fails closed without its specific patch', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(AlexaRemote, 'personalProofPatchVersion');
  assert.ok(descriptor);
  let called = false;
  try {
    Object.defineProperty(AlexaRemote, 'personalProofPatchVersion', { value: 1, configurable: true });
    const client: PersonalWriteClient = { httpsGet() { called = true; } };
    assert.deepEqual(await dispatchPersonalWrite(client, 'amazon.com', commands[0]!.command), { status: 'not_dispatched' });
    assert.equal(called, false);
    await assert.rejects(new AlexaAdapter({ getListsV2() { called = true; } } as unknown as AlexaProbeClient).lists(), { message: 'Alexa read failed' });
    await assert.rejects(new AlexaAdapter({ getDevices() { called = true; } } as unknown as AlexaProbeClient).personalEchoDevices(), { message: 'Alexa read failed' });
    await assert.rejects(new AlexaAdapter({ _options: { amazonPage: 'amazon.com' }, httpsGet() { called = true; } } as unknown as AlexaProbeClient)
      .listItemsPage('list', 10), { message: 'Alexa read failed' });
    assert.equal(called, false);
  } finally {
    Object.defineProperty(AlexaRemote, 'personalProofPatchVersion', descriptor);
  }
});

test('personal reads hide identifiers and response bodies from upstream diagnostics', async () => {
  let dispatches = 0;
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      dispatches++;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(request.url?.includes('/items/fetch')
        ? '{"itemInfoList":[{"itemName":"Synthetic item"}],"nextToken":"private-page-token"}'
        : '{"listInfoList":[{"listName":"Synthetic list"}],"itemInfoList":[{"itemName":"Synthetic item"}],"notifications":[{"reminderLabel":"Synthetic reminder"}],"devices":[{"serialNumber":"private-echo-id"}]}');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const originalRequest = https.request;
  https.request = ((options: RequestOptions, callback: (response: IncomingMessage) => void) =>
    http.request({ ...options, hostname: '127.0.0.1', host: '127.0.0.1', port: address.port, timeout: 500 }, callback)
  ) as typeof https.request;
  const logs: string[] = [];
  try {
    const remote = new AlexaRemote();
    remote._options = { amazonPage: 'amazon.com', apiUserAgentPostfix: 'test', logger: (message) => logs.push(message) };
    remote.lastAuthCheck = Date.now();
    const adapter = new AlexaAdapter(remote as unknown as AlexaProbeClient);
    assert.deepEqual(await adapter.lists(), [{ listName: 'Synthetic list' }]);
    assert.deepEqual(await adapter.listItems('private-list-id', 3), [{ itemName: 'Synthetic item' }]);
    assert.deepEqual(await adapter.listItemsPage('private-list-id', 3, 'private-request-token'),
      { items: [{ itemName: 'Synthetic item' }], nextToken: 'private-page-token' });
    assert.deepEqual(await adapter.reminders(), { listInfoList: [{ listName: 'Synthetic list' }], itemInfoList: [{ itemName: 'Synthetic item' }], notifications: [{ reminderLabel: 'Synthetic reminder' }], devices: [{ serialNumber: 'private-echo-id' }] });
    await adapter.personalEchoDevices();
    assert.equal(dispatches, 5);
    assert.doesNotMatch(logs.join('\n'), /Synthetic|private-list-id|private-echo-id|private-page-token|private-request-token/);
  } finally {
    https.request = originalRequest;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('personal paths dispatch once and redact payloads on success and faults', async (t) => {
  const diagnostics: string[] = [];
  t.mock.method(console, 'log', (message: string) => diagnostics.push(message));
  let status = 200;
  let responseBody = '';
  let errorType = '';
  let dispatches = 0;
  let fault: 'none' | 'timeout' | 'reset' = 'none';
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      dispatches++;
      if (fault === 'timeout') return;
      if (fault === 'reset') return request.socket.destroy();
      response.writeHead(status, { 'content-type': 'application/json', ...(errorType ? { 'x-amzn-errortype': errorType } : {}) });
      response.end(responseBody);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const originalRequest = https.request;
  https.request = ((options: RequestOptions, callback: (response: IncomingMessage) => void) =>
    http.request({ ...options, hostname: '127.0.0.1', host: '127.0.0.1', port: address.port, timeout: 100 }, callback)
  ) as typeof https.request;
  const logs: string[] = [];
  try {
    const remote = new AlexaRemote();
    remote._options = { amazonPage: 'amazon.com', apiUserAgentPostfix: 'test', logger: (message) => logs.push(message) };
    remote.lastAuthCheck = Date.now();
    for (const entry of commands) {
      status = 200;
      responseBody = entry.response;
      const before = dispatches;
      assert.equal((await dispatchPersonalWrite(remote, 'amazon.com', entry.command)).status, 'response_received');
      assert.equal(dispatches, before + 1);
      for (const fault of [
        { status: 503, body: '{"secret":"Synthetic item"}' },
        { status: 401, body: '{"secret":"Synthetic item"}' },
        { status: 409, body: '{"secret":"Synthetic item"}' },
        { status: 429, body: '{"secret":"Synthetic item"}' },
        { status: 200, body: '{"error":"ThrottlingException","secret":"Synthetic item"}' },
        { status: 200, body: 'Synthetic item invalid JSON' },
      ]) {
        status = fault.status;
        responseBody = fault.body;
        const count = dispatches;
        assert.deepEqual(await dispatchPersonalWrite(remote, 'amazon.com', entry.command), { status: 'unknown' });
        assert.equal(dispatches, count + 1);
      }
      if (!entry.command.kind.startsWith('delete-') && entry.command.kind !== 'create-timer') {
        status = 200;
        responseBody = '';
        const count = dispatches;
        assert.deepEqual(await dispatchPersonalWrite(remote, 'amazon.com', entry.command), { status: 'unknown' });
        assert.equal(dispatches, count + 1);
      }
      const adapter = new AlexaAdapter(remote as unknown as AlexaProbeClient);
      for (const code of [401, 409, 429, 503]) {
        status = code;
        responseBody = '{"itemInfoList":[],"nextToken":"private-response-token"}';
        const before = dispatches;
        await assert.rejects(adapter.listItemsPage('private-list-id', 5, 'private-request-token'), { message: 'Alexa read failed' });
        assert.equal(dispatches, before + 1);
      }
      assert.doesNotMatch(logs.join('\n'), /private-list-id|private-request-token|private-response-token/);
    }
    status = 200;
    responseBody = '{"id":"timer-1","label":"Synthetic timer"}';
    const timerCount = dispatches;
    assert.deepEqual(await dispatchPersonalWrite(remote, 'amazon.com', commands[6]!.command), { status: 'unknown' });
    assert.equal(dispatches, timerCount + 1);
    for (const example of [
      { body: '{"code":"ValidationException","message":"Synthetic private message"}', header: '', expected: '"format":"json_object","category":"invalid_request"' },
      { body: '{"message":"Synthetic private message"}', header: 'example#InternalServerError:detail', expected: '"format":"json_object","category":"internal"' },
      { body: '{"error":{"code":"Synthetic private code"}}', header: '', expected: '"format":"json_object","category":"unrecognized"' },
      { body: '<html>Synthetic private message</html>', header: '', expected: '"format":"non_json","category":"absent"' },
      { body: '', header: '', expected: '"format":"empty","category":"absent"' },
      { body: '["Synthetic private message"]', header: '', expected: '"format":"json_other","category":"absent"' },
      { body: 'Synthetic'.repeat(8_000), header: '', expected: '"format":"too_large","category":"absent"' },
    ]) {
      status = 500;
      responseBody = example.body;
      errorType = example.header;
      const count = dispatches;
      assert.deepEqual(await dispatchPersonalWrite(remote, 'amazon.com', commands[6]!.command), { status: 'unknown' });
      assert.equal(dispatches, count + 1);
      assert.ok(diagnostics.at(-1)?.includes(example.expected));
    }
    errorType = '';
    for (const kind of ['timeout', 'reset'] as const) {
      fault = kind;
      const before = dispatches;
      assert.deepEqual(await dispatchPersonalWrite(remote, 'amazon.com', commands[2]!.command), { status: 'unknown' });
      assert.equal(dispatches, before + 1);
    }
    fault = 'none';
    remote.lastAuthCheck = 0;
    remote._options.proofNoImplicitAuth = true;
    remote.checkAuthentication = (callback) => callback(false, null);
    const before = dispatches;
    assert.deepEqual(await dispatchPersonalWrite(remote, 'amazon.com', commands[2]!.command), { status: 'unknown' });
    assert.equal(dispatches, before);
    assert.doesNotMatch(logs.join('\n'), /Synthetic|Laundry|list-1|item-1|timer-1|reminder-1|echo-1/);
    assert.ok(diagnostics.some((line) => line.includes('"httpStatus":429') && line.includes('"result":"callback_error"')));
    assert.ok(diagnostics.some((line) => line.includes('"httpStatus":200') && line.includes('"result":"invalid_json"')));
    assert.ok(diagnostics.some((line) => line.includes('"shape":{"hasId":false,"typeIsTimer":false,"rejected":false}')));
    assert.ok(diagnostics.some((line) => line.includes('"shape":{"hasId":true,"typeIsTimer":false,"rejected":false}')));
    assert.doesNotMatch(diagnostics.join('\n'), /Synthetic|Laundry|list-1|item-1|timer-1|reminder-1|echo-1|private-customer/);
  } finally {
    https.request = originalRequest;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('timer transport generates constrained unnamed/named commands and rejects unsafe names, locales and durations', async () => {
  const command = commands[6]!.command;
  assert.equal(command.kind, 'create-timer');
  if (command.kind !== 'create-timer') return;
  let calls = 0;
  let expectedText = 'set a timer for 3600 seconds';
  const client: PersonalWriteClient = {
    httpsGet(path, callback, flags) {
      calls++;
      assert.equal(path, '/api/behaviors/preview');
      assert.equal(flags.method, 'POST');
      assert.equal(flags.proofEmptyBodyOk, true);
      const request = JSON.parse(flags.data!) as { behaviorId: string; sequenceJson: string };
      const sequence = JSON.parse(request.sequenceJson);
      assert.equal(request.behaviorId, 'PREVIEW');
      assert.deepEqual(sequence, {
        '@type': 'com.amazon.alexa.behaviors.model.Sequence',
        startNode: {
          '@type': 'com.amazon.alexa.behaviors.model.OpaquePayloadOperationNode',
          type: 'Alexa.TextCommand', skillId: 'amzn1.ask.1p.tellalexa',
          operationPayload: {
            deviceSerialNumber: 'echo-1', deviceType: 'type-1', customerId: 'private-customer',
            locale: 'en-US', text: expectedText,
          },
        },
      });
      callback(null, { success: true });
    },
  };
  assert.equal((await dispatchPersonalWrite(client, 'amazon.com', { ...command, durationMs: 3_600_000 })).status, 'response_received');
  expectedText = 'set a laundry timer for 3600 seconds';
  assert.equal((await dispatchPersonalWrite(client, 'amazon.com', { ...command, durationMs: 3_600_000, label: 'laundry', locale: 'en-US' })).status, 'response_received');
  expectedText = 'set a tea brew timer for 3600 seconds';
  assert.equal((await dispatchPersonalWrite(client, 'amazon.com', { ...command, durationMs: 3_600_000, label: 'tea brew' })).status, 'response_received');
  for (const invalid of [
    ...['timer and turn off lights', 'sleep', '<speak>tea</speak>', 'tea\ncancel timer', 'tea; buy milk', 'tea timer', 'Tea 2', ' tea', 'tea ', 'tea  brew', 'too many words in name', 'x'.repeat(21), 'x'.repeat(41)].map((label) => ({ ...command, label })),
    { ...command, locale: 'de-DE' },
    ...[0, 999, 1001, 86_400_001, Number.NaN].map((durationMs) => ({ ...command, durationMs })),
    { ...command, customerId: '' },
  ]) {
    assert.deepEqual(await dispatchPersonalWrite(client, 'amazon.com', invalid), { status: 'not_dispatched' });
  }
  assert.equal(calls, 3);
});

test('timer diagnostics distinguish response shapes and transport failures without exposing content', async (t) => {
  const logs: string[] = [];
  t.mock.method(console, 'log', (message: string) => logs.push(message));
  const command = commands[6]!.command;
  const client: PersonalWriteClient = {
    httpsGet(_path, callback, flags) {
      flags.proofDiagnostic?.({ kind: 'response', status: 200, secret: 'private-response' });
      callback(null, { id: 'private-id', type: 'private-type', label: 'private-label' });
    },
  };
  assert.deepEqual(await dispatchPersonalWrite(client, 'amazon.com', command), { status: 'unknown' });
  assert.match(logs[0]!, /"httpStatus":200.*"hasId":true,"typeIsTimer":false,"rejected":false/);
  client.httpsGet = (_path, callback, flags) => {
    flags.proofDiagnostic?.({ kind: 'error', reason: 'timeout', secret: 'private-error' });
    callback(new Error('private-error'));
  };
  assert.deepEqual(await dispatchPersonalWrite(client, 'amazon.com', command), { status: 'unknown' });
  assert.match(logs[1]!, /"transportFailure":"timeout".*"result":"callback_error"/);
  assert.doesNotMatch(logs.join('\n'), /private-|Synthetic|echo-1/);
});
