import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import './support/no-network.js';
import type { VaultClient, VaultSecret } from '../src/keyvault-session-store.js';
import { buildService, ConfigError, loadConfig } from '../src/service.js';
import { FakeAlexa } from './support/fake-alexa.js';
import { SqliteJournal } from '../src/sqlite-journal.js';
import { personalDeviceId } from '../src/personal-service.js';

const ENV = {
  PUBLIC_BASE_URL: 'http://127.0.0.1:9',
  ENTRA_TENANT_ID: 'tenant-x',
  ENTRA_CLIENT_ID: 'client-x',
  OWNER_ACCOUNT_ID: 'owner-x',
  APPROVED_REDIRECT_URIS: 'https://client.example/cb',
};

class MemoryVault implements VaultClient {
  readonly secrets = new Map<string, VaultSecret>();
  private n = 0;
  async get(name: string) { return this.secrets.get(name); }
  async set(name: string, value: string) {
    const secret = { value, version: `v${++this.n}` };
    this.secrets.set(name, secret);
    return secret;
  }
  async remove(name: string) { this.secrets.delete(name); }
}

test('missing required settings fail fast and name only the settings, never values', () => {
  assert.throws(() => loadConfig({ ...ENV, OWNER_ACCOUNT_ID: '', ENTRA_CLIENT_ID: undefined }), (error: Error) =>
    error instanceof ConfigError && /ENTRA_CLIENT_ID, OWNER_ACCOUNT_ID/.test(error.message) && !error.message.includes('tenant-x'));
  assert.throws(() => loadConfig({ ...ENV, PUBLIC_BASE_URL: 'http://public.example' }), ConfigError);
});

test('speech throttle settings have conservative defaults and reject invalid values', () => {
  const defaults = loadConfig(ENV);
  assert.equal(defaults.speakSharedLimit, 2);
  assert.equal(defaults.speak429CooldownMs, 15 * 60_000);
  const configured = loadConfig({ ...ENV, SPEAK_SHARED_LIMIT: '3', SPEAK_429_COOLDOWN_MINUTES: '20' });
  assert.equal(configured.speakSharedLimit, 3);
  assert.equal(configured.speak429CooldownMs, 20 * 60_000);
  assert.throws(() => loadConfig({ ...ENV, SPEAK_SHARED_LIMIT: '0' }), ConfigError);
  assert.throws(() => loadConfig({ ...ENV, SPEAK_429_COOLDOWN_MINUTES: '-1' }), ConfigError);
});

test('personal writes are independently disabled by default', () => {
  assert.equal(loadConfig(ENV).personalWrites, false);
  assert.equal(loadConfig({ ...ENV, LISTS_REMINDERS_WRITE: 'on' }).personalWrites, true);
  assert.equal(loadConfig({ ...ENV, LISTS_REMINDERS_READ: 'on' }).personalWrites, false);
  assert.equal(loadConfig({ ...ENV, LISTS_REMINDERS_WRITE: 'on' }).personalReads, false);
  assert.deepEqual(loadConfig(ENV).personalNotificationTargets, []);
  assert.deepEqual(loadConfig({ ...ENV, PERSONAL_NOTIFICATION_TARGETS: 'Kitchen Echo,ABC123' }).personalNotificationTargets, ['Kitchen Echo', 'ABC123']);
  assert.throws(() => loadConfig({ ...ENV, PERSONAL_NOTIFICATION_TARGETS: '*' }), ConfigError);
});

test('personal chat and destructive permissions require separate explicit configuration', () => {
  const defaults = loadConfig({ ...ENV, CHAT_CONFIRMATION: 'on', LISTS_REMINDERS_WRITE: 'on' });
  assert.equal(defaults.personalChatConfirmation, false);
  assert.equal(defaults.personalDestructiveWrites, false);
  const enabled = loadConfig({ ...ENV, PERSONAL_CHAT_CONFIRMATION: 'on', PERSONAL_DESTRUCTIVE_WRITES: 'on' });
  assert.equal(enabled.personalChatConfirmation, true);
  assert.equal(enabled.personalDestructiveWrites, true);
  for (const name of ['PERSONAL_CHAT_CONFIRMATION', 'PERSONAL_DESTRUCTIVE_WRITES']) {
    assert.throws(() => loadConfig({ ...ENV, [name]: 'yes' }), ConfigError);
  }
});

test('personal writes initialize approval signing even when other features are off', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'personal-service-'));
  const vault = new MemoryVault();
  const config = loadConfig({ ...ENV, HOME_DATA_DIR: dir, LISTS_REMINDERS_WRITE: 'on', ACTION_POLICY: 'personal=approve', EVENT_CALLBACK_HOSTS: '' });
  const service = await buildService(config, {
    vault,
    alexa: { port: new FakeAlexa(), health: () => 'usable', stop: () => undefined },
  });
  try {
    assert.ok(vault.secrets.has('approval-key'));
    assert.ok(vault.secrets.has('personal-data-key'));
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('speech loads Master Disabled policy with personal reads and writes off and refuses a missing stored key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'speech-master-policy-'));
  const key = Buffer.alloc(32, 37);
  const vault = new MemoryVault();
  const config = loadConfig({
    ...ENV, HOME_DATA_DIR: dir, SPEAK_POLICY: 'allow', SPEAK_TARGETS: 'Kitchen Echo', EVENT_CALLBACK_HOSTS: '',
  });
  const journal = new SqliteJournal(config.journalPath);
  journal.ensurePersonalKey(createHmac('sha256', key).update('personal-journal-key-check').digest('hex'));
  journal.standingGrants(key).setMasterDisabled(
    'owner-x', personalDeviceId(key, 'echo-1', 'type-a'), true, new Date(),
  );
  journal.close();
  const deps = {
    vault,
    alexa: { port: new FakeAlexa(), health: () => 'usable' as const, stop: () => undefined },
  };
  let unexpectedlyStarted: Awaited<ReturnType<typeof buildService>> | undefined;
  try {
    assert.equal(config.personalReads, false);
    assert.equal(config.personalWrites, false);
    try { unexpectedlyStarted = await buildService(config, deps); } catch (error) {
      assert.match(error instanceof Error ? error.message : String(error), /Personal operation key is unavailable/);
    }
    if (unexpectedlyStarted) {
      unexpectedlyStarted.close();
      unexpectedlyStarted = undefined;
      assert.fail('service started without loading the stored Master Disabled policy key');
    }
    await vault.set('personal-data-key', JSON.stringify({ key: key.toString('hex') }));
    const service = await buildService(config, deps);
    service.close();
  } finally {
    unexpectedlyStarted?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('personal writes fail closed unless explicitly approved in the action policy', async () => {
  const config = loadConfig({ ...ENV, LISTS_REMINDERS_WRITE: 'on', ACTION_POLICY: 'read-only' });
  await assert.rejects(() => buildService(config, {
    vault: new MemoryVault(),
    alexa: { port: new FakeAlexa(), health: () => 'usable', stop: () => undefined },
  }), /Personal writes require ACTION_POLICY personal=approve/);
  const missing = loadConfig({ ...ENV, LISTS_REMINDERS_WRITE: 'on' });
  await assert.rejects(() => buildService(missing, {
    vault: new MemoryVault(),
    alexa: { port: new FakeAlexa(), health: () => 'usable', stop: () => undefined },
  }), /Personal writes require ACTION_POLICY personal=approve/);
});

test('personal writes refuse a lost or replaced journal key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'personal-key-'));
  const vault = new MemoryVault();
  const config = loadConfig({ ...ENV, HOME_DATA_DIR: dir, LISTS_REMINDERS_WRITE: 'on', ACTION_POLICY: 'personal=approve', EVENT_CALLBACK_HOSTS: '' });
  const deps = { vault, alexa: { port: new FakeAlexa(), health: () => 'usable' as const, stop: () => undefined } };
  try {
    const service = await buildService(config, deps);
    service.close();
    const journal = new SqliteJournal(config.journalPath);
    await journal.open({ principal: 'owner', client: 'test', operationKey: 'opaque-key' }, 'personal-create-list', { digest: 'opaque' }, ['opaque'], new Date());
    journal.close();
    const original = vault.secrets.get('personal-data-key');
    vault.secrets.delete('personal-data-key');
    await assert.rejects(() => buildService(config, deps), /Personal operation key is unavailable/);
    assert.ok(original);
    vault.secrets.set('personal-data-key', original);
    await vault.set('personal-data-key', JSON.stringify({ key: 'f'.repeat(64) }));
    await assert.rejects(() => buildService(config, deps), /does not match the journal/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a pending personal review also prevents silent replacement of its encryption key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'personal-review-key-'));
  const vault = new MemoryVault();
  const config = loadConfig({ ...ENV, HOME_DATA_DIR: dir, LISTS_REMINDERS_WRITE: 'on', ACTION_POLICY: 'personal=approve', EVENT_CALLBACK_HOSTS: '' });
  const deps = { vault, alexa: { port: new FakeAlexa(), health: () => 'usable' as const, stop: () => undefined } };
  try {
    const service = await buildService(config, deps);
    service.close();
    const stored = JSON.parse(vault.secrets.get('personal-data-key')!.value) as { key: string };
    const journal = new SqliteJournal(config.journalPath);
    journal.ownerReviews(Buffer.from(stored.key, 'hex')).request({ principal: 'owner', client: 'test', operationKey: 'opaque' }, 'digest', 'precondition', 'private review', new Date());
    journal.close();
    vault.secrets.delete('personal-data-key');
    await assert.rejects(() => buildService(config, deps), /Personal operation key is unavailable/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the assembled service serves health and metadata, challenges anonymous MCP calls, and persists issuer keys', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'svc-'));
  const vault = new MemoryVault();
  const config = loadConfig({ ...ENV, HOME_DATA_DIR: dir, MUTATION_ALLOWED_TARGETS: 'light-1' });
  const alexa = new FakeAlexa();
  const runtime = { port: alexa, health: () => 'usable' as const, stop: () => undefined };
  const service = await buildService(config, { vault, alexa: runtime });
  await new Promise<void>((resolve) => service.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(service.server.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal((await fetch(`${base}/readyz`)).status, 200);
    const mcp = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(mcp.status, 401);
    assert.equal((await fetch(`${base}/.well-known/oauth-protected-resource`)).status, 200);
    assert.equal(alexa.calls.length, 0);
    assert.ok(vault.secrets.has('issuer-keys'));
  } finally {
    await new Promise<void>((resolve) => service.server.close(() => resolve()));
    service.close();
  }

  const before = vault.secrets.get('issuer-keys')?.version;
  const again = await buildService(config, { vault, alexa: runtime });
  assert.equal(vault.secrets.get('issuer-keys')?.version, before);
  again.close();
  rmSync(dir, { recursive: true, force: true });
});
