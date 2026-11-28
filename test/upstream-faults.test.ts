import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage, RequestOptions } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import AlexaRemoteImport from 'alexa-remote2';
import { awaitWriteResponse } from '../src/write-outcome.js';
import type { AlexaTransportDiagnostic } from '../src/ports.js';

type Callback = (error: Error | null, body?: unknown) => void;
type Remote = {
  _options: { amazonPage: string; apiUserAgentPostfix: string };
  lastAuthCheck: number;
  executeSmarthomeDeviceAction(ids: string[], parameters: object, type: string, callback: Callback, diagnostic?: (event: AlexaTransportDiagnostic) => void): void;
  querySmarthomeDevices(ids: string[], type: string, timeout: number, callback: Callback, diagnostic?: (event: AlexaTransportDiagnostic) => void, skipThrottleRetry?: boolean): void;
  executeAutomationRoutine(device: object, routine: object, callback: Callback): void;
  setDoNotDisturb(device: object, enabled: boolean, callback: Callback): void;
};
const AlexaRemote = AlexaRemoteImport as unknown as {
  new (): Remote;
  connectivityProofPatchVersion?: number;
};
const device = { serialNumber: 'test-device', deviceType: 'test-type' };
const writes = {
  smartHome: (remote: Remote, callback: Callback) =>
    remote.executeSmarthomeDeviceAction(['test-device'], {}, 'APPLIANCE', callback),
  routine: (remote: Remote, callback: Callback) =>
    remote.executeAutomationRoutine(device, { automationId: 'test-routine', sequence: { sequenceId: 'test-sequence' } }, callback),
  dnd: (remote: Remote, callback: Callback) => remote.setDoNotDisturb(device, true, callback),
};
type Fault = 'timeout' | 'reset' | 'server-error' | 'unauthorized' | 'throttled';

test('write wrapper refuses dispatch without the upstream safety patch', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(AlexaRemote, 'connectivityProofPatchVersion');
  assert.ok(descriptor);
  let called = false;
  try {
    Object.defineProperty(AlexaRemote, 'connectivityProofPatchVersion', { value: 0, configurable: true });
    const outcome = await awaitWriteResponse(() => { called = true; });
    assert.deepEqual(outcome, { status: 'not_dispatched' });
    assert.equal(called, false);
  } finally {
    Object.defineProperty(AlexaRemote, 'connectivityProofPatchVersion', descriptor);
  }
});

test('a 429 carries only a valid Retry-After delay', async () => {
  const result = await awaitWriteResponse((callback) => callback(new Error('Uncertain write response status=429 err=undefined retry-after=120 reqid=undefined body=')));
  assert.deepEqual(result, { status: 'rate_limited', retryAfterMs: 120_000 });
  const missing = await awaitWriteResponse((callback) => callback(new Error('Uncertain write response status=429 err=undefined retry-after=undefined reqid=undefined body=')));
  assert.deepEqual(missing, { status: 'rate_limited' });
  const date = new Date(Date.now() + 120_000).toUTCString();
  const dated = await awaitWriteResponse((callback) => callback(new Error(`Uncertain write response status=429 err=undefined retry-after=${date} reqid=undefined body=`)));
  assert.equal(dated.status, 'rate_limited');
  if (dated.status === 'rate_limited') assert.ok(dated.retryAfterMs !== undefined && dated.retryAfterMs > 118_000 && dated.retryAfterMs <= 120_000);
});

test('429 text in an error body is not treated as an HTTP 429', async () => {
  for (const message of [
    'Uncertain write response status=200 err=undefined retry-after=undefined reqid=undefined body=ThrottlingException status=429',
    'Uncertain write response status=503 err=undefined retry-after=undefined reqid=undefined body=status=429',
    'unrelated error status=429',
  ]) {
    assert.deepEqual(await awaitWriteResponse((callback) => callback(new Error(message))), { status: 'unknown' });
  }
});

test('patched transport distinguishes an HTTP 429 from a 200 response containing 429 text', async () => {
  let dispatches = 0;
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      dispatches++;
      response.writeHead(dispatches === 1 ? 429 : 200, { 'content-type': 'application/json', 'retry-after': '120' });
      response.end(dispatches === 1 ? '{}' : '{"error":"ThrottlingException status=429"}');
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
  try {
    const remote = new AlexaRemote();
    remote._options = { amazonPage: 'invalid.test', apiUserAgentPostfix: 'test' };
    remote.lastAuthCheck = Date.now();
    assert.deepEqual(await awaitWriteResponse((callback) => writes.routine(remote, callback)), { status: 'rate_limited', retryAfterMs: 120_000 });
    assert.deepEqual(await awaitWriteResponse((callback) => writes.routine(remote, callback)), { status: 'unknown' });
    assert.equal(dispatches, 2);
  } finally {
    https.request = originalRequest;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
});

test('smart-home transport diagnostics report status and read retries without request or response content', async () => {
  let reads = 0;
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      if (request.method === 'PUT') {
        response.writeHead(429);
        response.end('private response content');
      } else {
        response.writeHead(++reads === 1 ? 503 : 200);
        response.end('{"private":"response content"}');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const originalRequest = https.request;
  https.request = ((options: RequestOptions, callback: (response: IncomingMessage) => void) =>
    http.request({ ...options, hostname: '127.0.0.1', host: '127.0.0.1', port: address.port, timeout: 1000 }, callback)
  ) as typeof https.request;
  try {
    const remote = new AlexaRemote();
    remote._options = { amazonPage: 'invalid.test', apiUserAgentPostfix: 'test' };
    remote.lastAuthCheck = Date.now();
    const writes: AlexaTransportDiagnostic[] = [];
    const outcome = await awaitWriteResponse((callback) => remote.executeSmarthomeDeviceAction(
      ['private-device'], { private: 'request content' }, 'APPLIANCE', callback, (event) => writes.push(event),
    ));
    assert.equal(outcome.status, 'rate_limited');
    assert.equal(writes.length, 1);
    assert.equal(writes[0]?.kind, 'response');
    if (writes[0]?.kind === 'response') assert.equal(writes[0].status, 429);

    const events: AlexaTransportDiagnostic[] = [];
    await new Promise<void>((resolve, reject) => remote.querySmarthomeDevices(
      ['private-device'], 'APPLIANCE', 15000,
      (error) => error ? reject(error) : resolve(), (event) => events.push(event),
    ));
    assert.deepEqual(events.map((event) => event.kind), ['response', 'retry', 'response']);
    assert.equal(events[0]?.kind === 'response' && events[0].status, 503);
    assert.equal(events[1]?.kind === 'retry' && events[1].reason, 'unavailable');
    assert.equal(events[2]?.kind === 'response' && events[2].status, 200);
    assert.doesNotMatch(JSON.stringify([writes, events]), /private|device|content/i);

    await new Promise<void>((resolve, reject) => remote.querySmarthomeDevices(
      ['private-device'], 'APPLIANCE', 15000,
      (error) => error ? reject(error) : resolve(), () => { throw new Error('diagnostic failure'); },
    ));
  } finally {
    https.request = originalRequest;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
});

test('verification reads fail fast on throttling without retrying, even for empty or HTTP 200 responses', async () => {
  let dispatches = 0;
  let status = 429;
  let body = '';
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      dispatches++;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(body);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const originalRequest = https.request;
  const originalSetTimeout = globalThis.setTimeout;
  https.request = ((options: RequestOptions, callback: (response: IncomingMessage) => void) =>
    http.request({ ...options, hostname: '127.0.0.1', host: '127.0.0.1', port: address.port, timeout: 1000 }, callback)
  ) as typeof https.request;
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    originalSetTimeout(fn, ms && ms >= 10_000 ? 1 : ms, ...args)) as typeof setTimeout;
  try {
    const remote = new AlexaRemote();
    remote._options = { amazonPage: 'invalid.test', apiUserAgentPostfix: 'test' };
    remote.lastAuthCheck = Date.now();
    for (const [responseStatus, responseBody] of [
      [429, ''],
      [429, '{"error":"Too many requests"}'],
      [200, '{"error":"ThrottlingException"}'],
    ] as const) {
      status = responseStatus;
      body = responseBody;
      const before = dispatches;
      const events: AlexaTransportDiagnostic[] = [];
      const error = await new Promise<Error | null>((resolve) => remote.querySmarthomeDevices(
        ['private-device'], 'APPLIANCE', 15000, (failure) => resolve(failure), (event) => events.push(event), true,
      ));
      assert.equal(error?.message, 'Read throttled');
      assert.equal(dispatches - before, 1);
      assert.equal(events.length, 1);
      assert.equal(events[0]?.kind === 'response' && events[0].status, responseStatus);
    }
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    https.request = originalRequest;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
});

test('patched write methods dispatch at most once and report uncertain failures', async () => {
  assert.equal(AlexaRemote.connectivityProofPatchVersion, 1, 'required upstream safety patch is missing');
  for (const [name, invoke] of Object.entries(writes)) {
    for (const fault of ['timeout', 'reset', 'server-error', 'unauthorized', 'throttled'] as Fault[]) {
      let dispatches = 0;
      const server = http.createServer((request, response) => {
        request.resume();
        request.on('end', () => {
          dispatches++;
          if (fault === 'timeout') return;
          if (fault === 'reset') return request.socket.destroy();
          const status = fault === 'server-error' ? 503 : fault === 'unauthorized' ? 401 : 200;
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(fault === 'throttled' ? '{"error":"ThrottlingException"}' : '{}');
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
      try {
        const remote = new AlexaRemote();
        remote._options = { amazonPage: 'invalid.test', apiUserAgentPostfix: 'test' };
        remote.lastAuthCheck = Date.now();
        const outcome = await awaitWriteResponse((callback) => invoke(remote, callback));
        assert.equal(dispatches, 1, `${name}: ${fault}`);
        assert.deepEqual(outcome, { status: 'unknown' }, `${name}: ${fault}`);
      } finally {
        https.request = originalRequest;
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
      }
    }
  }
});
