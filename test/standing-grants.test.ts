import assert from 'node:assert/strict';
import { createCipheriv, createHmac, hkdfSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import './support/no-network.js';
import { SqliteJournal } from '../src/sqlite-journal.js';

type EchoTask = 'create-reminder' | 'create-timer';
type Task = EchoTask | 'add-item';
type Decision = 'disabled' | 'approval' | 'grant' | 'denied';
type Override = 'ask' | 'allow' | 'deny';
interface Scope { mode: 'selected' | 'all'; targets: string[]; recurring?: boolean }
interface Grant { id: string; client: string; revision: number; mode: 'selected' | 'all'; targets: string[]; recurring?: boolean }
interface PolicyStore {
  replaceEchoGrant(owner: string, client: string, scope: Scope, now: Date): Grant;
  replaceListGrant(owner: string, client: string, scope: Scope, now: Date): Grant;
  setMasterDisabled(owner: string, target: string, disabled: boolean, now: Date): void;
  setTaskOverride(owner: string, client: string, target: string, task: EchoTask, override: Override, now: Date): void;
  decide(owner: string, client: string, task: Task, target: string, recurring?: boolean): Decision;
  revoke(owner: string, id: string, now: Date): boolean;
  setAssistantLabels(owner: string, client: string, labels: string[], now: Date): void;
  assistantLabels(owner: string, client: string): string[];
}

const key = Buffer.alloc(32, 31);
const now = new Date('2026-01-01T00:00:00Z');

test('speech permissions are connection and target bound, revision checked and audit atomic', () => {
  const journal = new SqliteJournal(':memory:');
  try {
    const grants = journal.standingGrants(key);
    const db = Reflect.get(journal, 'db') as DatabaseSync;
    assert.deepEqual(grants.speechPermission('owner', 'client', 'echo-a', 'announce'), { mode: 'inherit', revision: 0 });
    grants.setSpeechPermission('owner', 'client', 'echo-a', 'announce', 'allow', 0, now);
    assert.deepEqual(grants.speechPermission('owner', 'client', 'echo-a', 'announce'), { mode: 'allow', revision: 1 });
    assert.equal(grants.speechPermission('owner', 'other', 'echo-a', 'announce').mode, 'inherit');
    assert.equal(grants.speechPermission('owner', 'client', 'echo-b', 'announce').mode, 'inherit');
    assert.equal(grants.speechPermission('owner', 'client', 'echo-a', 'volume').mode, 'inherit');
    assert.throws(() => grants.setSpeechPermission('owner', 'client', 'echo-a', 'announce', 'off', 0, now));
    db.exec(`CREATE TRIGGER fail_speech_audit BEFORE INSERT ON standing_policy_audit BEGIN SELECT RAISE(ABORT, 'audit failure'); END`);
    assert.throws(() => grants.setSpeechPermission('owner', 'client', 'echo-a', 'announce', 'off', 1, now));
    assert.deepEqual(grants.speechPermission('owner', 'client', 'echo-a', 'announce'), { mode: 'allow', revision: 1 });
    const raw = JSON.stringify(db.prepare('SELECT * FROM standing_speech_permissions').all().map((row) => Object.values(row)));
    assert.doesNotMatch(raw, /echo-a|client|owner|allow/);
  } finally { journal.close(); }
});

test('task override revisions prevent stale edits even after the setting returns to inherit', () => {
  const journal = new SqliteJournal(':memory:');
  try {
    const grants = journal.standingGrants(key);
    grants.setTaskOverride('owner', 'client', 'echo', 'create-timer', 'deny', now, 0);
    assert.equal(grants.taskOverrideRevision('owner', 'client', 'echo', 'create-timer'), 1);
    grants.clearTaskOverride('owner', 'client', 'echo', 'create-timer', now, 1);
    assert.equal(grants.taskOverrideRevision('owner', 'client', 'echo', 'create-timer'), 2);
    assert.throws(() => grants.setTaskOverride('owner', 'client', 'echo', 'create-timer', 'allow', now, 0));
    const db = Reflect.get(journal, 'db') as DatabaseSync;
    db.exec(`CREATE TRIGGER fail_override_audit BEFORE INSERT ON standing_policy_audit BEGIN SELECT RAISE(ABORT, 'audit failure'); END`);
    assert.throws(() => grants.setTaskOverride('owner', 'client', 'echo', 'create-timer', 'ask', now, 2));
    assert.equal(grants.taskOverrideRevision('owner', 'client', 'echo', 'create-timer'), 2);
    assert.equal(grants.taskOverride('owner', 'client', 'echo', 'create-timer'), undefined);
  } finally { journal.close(); }
});

function store(journal: SqliteJournal): PolicyStore {
  const factory: unknown = Reflect.get(journal, 'standingGrants');
  assert.equal(typeof factory, 'function', 'journal must expose the protected standing-grant store');
  return (factory as (key: Buffer) => PolicyStore).call(journal, key);
}

test('notification and list policy default to per-action approval without importing legacy state', () => {
  const journal = new SqliteJournal(':memory:');
  try {
    journal.ownerReviews(key);
    const db = Reflect.get(journal, 'db') as DatabaseSync;
    db.exec(`CREATE TABLE standing_grants (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, client TEXT NOT NULL, operation TEXT NOT NULL,
      revision INTEGER NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, sealed TEXT
    )`);
    const bindingKey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'alexa-mcp standing grant binding', 32));
    const encryptionKey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'alexa-mcp standing grant encryption', 32));
    const digest = (value: unknown) => createHmac('sha256', bindingKey).update(JSON.stringify(value)).digest('hex');
    const legacy = { id: 'legacy-grant', client: 'client', operation: 'create-timer', mode: 'selected',
      targets: ['echo-a'], revision: 1 };
    const row = { id: legacy.id, owner: digest(['owner', 'owner']), client: digest(['client', 'client']),
      operation: 'create-timer', revision: 1, state: 'active', created_at: now.toISOString() };
    const iv = Buffer.alloc(12, 4);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
    cipher.setAAD(Buffer.from(JSON.stringify([row.id, row.owner, row.client, row.operation, row.revision, row.state, row.created_at])));
    const body = Buffer.concat([cipher.update(JSON.stringify(legacy), 'utf8'), cipher.final()]);
    const sealed = Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
    db.prepare(`INSERT INTO standing_grants(id, owner, client, operation, revision, state, created_at, sealed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(row.id, row.owner, row.client, row.operation, row.revision, row.state, row.created_at, sealed);
    const policy = store(journal);
    assert.equal(policy.decide('owner', 'client', 'create-reminder', 'echo-a'), 'approval');
    assert.equal(policy.decide('owner', 'client', 'create-timer', 'echo-a'), 'approval');
    assert.equal(policy.decide('owner', 'client', 'add-item', 'list-a'), 'approval');
    assert.equal(policy.decide('owner', 'client', 'create-reminder', 'echo-a', true), 'approval');
  } finally { journal.close(); }
});

test('one general Echo grant covers reminder and timer creation only within its frozen owner/client scope', () => {
  const journal = new SqliteJournal(':memory:');
  try {
    const policy = store(journal);
    const grant = policy.replaceEchoGrant('owner', 'client', { mode: 'all', targets: ['echo-a', 'echo-b'] }, now);
    assert.equal(policy.decide('owner', 'client', 'create-reminder', 'echo-a'), 'grant');
    assert.equal(policy.decide('owner', 'client', 'create-timer', 'echo-b'), 'grant');
    assert.equal(policy.decide('owner', 'client', 'create-timer', 'echo-new'), 'approval');
    assert.equal(policy.decide('other-owner', 'client', 'create-timer', 'echo-a'), 'approval');
    assert.equal(policy.decide('owner', 'other-client', 'create-timer', 'echo-a'), 'approval');
    assert.equal(policy.decide('owner', 'client', 'create-reminder', 'echo-a', true), 'approval');

    const next = policy.replaceEchoGrant('owner', 'client', { mode: 'selected', targets: ['echo-b'], recurring: true }, now);
    assert.equal(next.revision, grant.revision + 1);
    assert.equal(policy.decide('owner', 'client', 'create-reminder', 'echo-a'), 'approval');
    assert.equal(policy.decide('owner', 'client', 'create-reminder', 'echo-b', true), 'grant');
  } finally { journal.close(); }
});

test('per-task overrides inherit, require approval, allow within the grant, or deny without widening scope', () => {
  const journal = new SqliteJournal(':memory:');
  try {
    const policy = store(journal);
    policy.replaceEchoGrant('owner', 'client', { mode: 'selected', targets: ['echo-a'] }, now);
    assert.equal(policy.decide('owner', 'client', 'create-reminder', 'echo-a'), 'grant');

    policy.setTaskOverride('owner', 'client', 'echo-a', 'create-reminder', 'ask', now);
    policy.setTaskOverride('owner', 'client', 'echo-a', 'create-timer', 'deny', now);
    assert.equal(policy.decide('owner', 'client', 'create-reminder', 'echo-a'), 'approval');
    assert.equal(policy.decide('owner', 'client', 'create-timer', 'echo-a'), 'denied');

    policy.setTaskOverride('owner', 'client', 'echo-a', 'create-reminder', 'allow', now);
    assert.equal(policy.decide('owner', 'client', 'create-reminder', 'echo-a'), 'grant');
    policy.setTaskOverride('owner', 'client', 'echo-new', 'create-reminder', 'allow', now);
    assert.equal(policy.decide('owner', 'client', 'create-reminder', 'echo-new'), 'approval');
  } finally { journal.close(); }
});

test('master Disabled denies all clients before grants or task overrides and re-enabling does not grant access', () => {
  const journal = new SqliteJournal(':memory:');
  try {
    const policy = store(journal);
    policy.replaceEchoGrant('owner', 'client', { mode: 'selected', targets: ['echo-a'] }, now);
    policy.setTaskOverride('owner', 'client', 'echo-a', 'create-timer', 'allow', now);
    policy.setMasterDisabled('owner', 'echo-a', true, now);
    assert.equal(policy.decide('owner', 'client', 'create-timer', 'echo-a'), 'disabled');
    assert.equal(policy.decide('owner', 'other-client', 'create-reminder', 'echo-a'), 'disabled');

    policy.setMasterDisabled('owner', 'echo-a', false, now);
    assert.equal(policy.decide('owner', 'client', 'create-timer', 'echo-a'), 'grant');
    assert.equal(policy.decide('owner', 'other-client', 'create-timer', 'echo-a'), 'approval');
  } finally { journal.close(); }
});

test('account-level list grants stay independent and all-eligible scopes exclude newly discovered lists', () => {
  const journal = new SqliteJournal(':memory:');
  try {
    const policy = store(journal);
    policy.replaceEchoGrant('owner', 'client', { mode: 'selected', targets: ['echo-a'] }, now);
    policy.replaceListGrant('owner', 'client', { mode: 'all', targets: ['list-a', 'list-b'] }, now);
    assert.equal(policy.decide('owner', 'client', 'add-item', 'list-a'), 'grant');
    assert.equal(policy.decide('owner', 'client', 'add-item', 'list-new'), 'approval');
    assert.equal(policy.decide('owner', 'other-client', 'add-item', 'list-a'), 'approval');
    assert.equal(policy.decide('owner', 'client', 'create-timer', 'list-a'), 'approval');

    const grant = policy.replaceListGrant('owner', 'client', { mode: 'selected', targets: ['list-b'] }, now);
    assert.equal(policy.decide('owner', 'client', 'add-item', 'list-a'), 'approval');
    assert.equal(policy.decide('owner', 'client', 'add-item', 'list-b'), 'grant');
    assert.equal(policy.revoke('owner', grant.id, now), true);
    assert.equal(policy.decide('owner', 'client', 'add-item', 'list-b'), 'approval');
    assert.equal(policy.revoke('other-owner', grant.id, now), false);
  } finally { journal.close(); }
});

test('failed grant activation, policy updates and revocation roll back without changing authorization', () => {
  const dir = mkdtempSync(join(tmpdir(), 'grant-policy-fault-'));
  const path = join(dir, 'journal.sqlite');
  const journal = new SqliteJournal(path);
  const db = new DatabaseSync(path);
  try {
    const policy = store(journal);
    db.exec(`CREATE TRIGGER fail_policy_audit BEFORE INSERT ON standing_policy_audit
      BEGIN SELECT RAISE(ABORT, 'synthetic fault'); END`);
    assert.throws(() => policy.replaceEchoGrant('owner', 'client', { mode: 'selected', targets: ['echo-a'] }, now));
    assert.equal(policy.decide('owner', 'client', 'create-timer', 'echo-a'), 'approval');

    db.exec('DROP TRIGGER fail_policy_audit');
    const grant = policy.replaceEchoGrant('owner', 'client', { mode: 'selected', targets: ['echo-a'] }, now);
    db.exec(`CREATE TRIGGER fail_policy_audit BEFORE INSERT ON standing_policy_audit
      BEGIN SELECT RAISE(ABORT, 'synthetic fault'); END`);
    assert.throws(() => policy.setTaskOverride('owner', 'client', 'echo-a', 'create-timer', 'ask', now));
    assert.equal(policy.decide('owner', 'client', 'create-timer', 'echo-a'), 'grant');
    assert.throws(() => policy.setMasterDisabled('owner', 'echo-a', true, now));
    assert.equal(policy.decide('owner', 'client', 'create-timer', 'echo-a'), 'grant');
    assert.throws(() => policy.revoke('owner', grant.id, now));
    assert.equal(policy.decide('owner', 'client', 'create-timer', 'echo-a'), 'grant');
  } finally { db.close(); journal.close(); rmSync(dir, { recursive: true }); }
});

test('policy scopes are sealed, persist across restart, and revoked grants stay revoked', () => {
  const dir = mkdtempSync(join(tmpdir(), 'grant-policy-restart-'));
  const path = join(dir, 'journal.sqlite');
  let journal = new SqliteJournal(path);
  let db = new DatabaseSync(path);
  let journalClosed = false;
  let dbClosed = false;
  try {
    let policy = store(journal);
    const echo = policy.replaceEchoGrant('private-owner', 'private-client', { mode: 'selected', targets: ['private-echo'] }, now);
    const list = policy.replaceListGrant('private-owner', 'private-client', { mode: 'selected', targets: ['private-list'] }, now);
    policy.setTaskOverride('private-owner', 'private-client', 'private-echo', 'create-timer', 'ask', now);
    policy.setMasterDisabled('private-owner', 'private-echo', true, now);
    policy.setAssistantLabels('private-owner', 'private-client', ['private-assistant'], now);
    const inspected = JSON.stringify({
      grants: db.prepare('SELECT * FROM standing_policy_grants').all(),
      audit: db.prepare('SELECT * FROM standing_policy_audit').all(),
      disabled: db.prepare('SELECT * FROM standing_policy_master_disabled').all(),
      overrides: db.prepare('SELECT * FROM standing_policy_task_overrides').all(),
      assistants: db.prepare('SELECT * FROM standing_assistant_labels').all(),
    });
    assert.doesNotMatch(inspected, /private-owner|private-client|private-echo|private-list|private-assistant/);

    db.close();
    dbClosed = true;
    journal.close();
    journalClosed = true;
    journal = new SqliteJournal(path);
    journalClosed = false;
    db = new DatabaseSync(path);
    dbClosed = false;
    policy = store(journal);
    assert.deepEqual(policy.assistantLabels('private-owner', 'private-client'), ['private-assistant']);
    assert.deepEqual(policy.assistantLabels('private-owner', 'other-client'), []);
    assert.equal(policy.decide('private-owner', 'private-client', 'create-timer', 'private-echo'), 'disabled');
    assert.equal(policy.decide('private-owner', 'other-client', 'create-timer', 'private-echo'), 'disabled');
    assert.equal(policy.decide('private-owner', 'private-client', 'add-item', 'private-list'), 'grant');
    policy.setMasterDisabled('private-owner', 'private-echo', false, now);
    assert.equal(policy.decide('private-owner', 'private-client', 'create-timer', 'private-echo'), 'approval');
    assert.equal(policy.revoke('private-owner', echo.id, now), true);
    assert.equal(policy.revoke('private-owner', list.id, now), true);

    db.close();
    dbClosed = true;
    journal.close();
    journalClosed = true;
    journal = new SqliteJournal(path);
    journalClosed = false;
    policy = store(journal);
    assert.equal(policy.decide('private-owner', 'private-client', 'create-timer', 'private-echo'), 'approval');
    assert.equal(policy.decide('private-owner', 'private-client', 'add-item', 'private-list'), 'approval');
  } finally {
    if (!dbClosed) db.close();
    if (!journalClosed) journal.close();
    rmSync(dir, { recursive: true });
  }
});

test('changed grant keys and corrupted sealed policy fail closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'grant-policy-integrity-'));
  const path = join(dir, 'journal.sqlite');
  const journal = new SqliteJournal(path);
  const db = new DatabaseSync(path);
  try {
    const policy = store(journal);
    const grant = policy.replaceEchoGrant('owner', 'client', { mode: 'selected', targets: ['echo-a'] }, now);
    const factory = Reflect.get(journal, 'standingGrants') as (key: Buffer) => PolicyStore;
    assert.throws(() => factory.call(journal, Buffer.alloc(32, 32)), /key does not match/);
    db.prepare('UPDATE standing_policy_grants SET revision = revision + 1 WHERE id = ?').run(grant.id);
    assert.throws(() => policy.decide('owner', 'client', 'create-timer', 'echo-a'));
  } finally { db.close(); journal.close(); rmSync(dir, { recursive: true }); }
});
