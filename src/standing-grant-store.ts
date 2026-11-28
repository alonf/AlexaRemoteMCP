import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type GrantOperation = 'create-reminder' | 'create-timer' | 'add-item';
export type EchoTask = Exclude<GrantOperation, 'add-item'>;
export type GrantMode = 'selected' | 'all';
export type TaskOverride = 'ask' | 'allow' | 'deny';
export type GrantDecision = 'disabled' | 'approval' | 'grant' | 'denied';
export interface DispatchAuthorization {
  allowed: boolean;
  decision: GrantDecision;
  grantId?: string;
  revision?: number;
}
export interface GrantScope { mode: GrantMode; targets: string[]; recurring?: boolean }
export interface LegacyGrantScope extends GrantScope { operation: GrantOperation }
export interface StandingGrant extends LegacyGrantScope {
  id: string;
  client: string;
  revision: number;
}
export interface StandingPolicyGrant extends GrantScope {
  id: string;
  client: string;
  policy: 'echo-notifications' | 'list-items';
  revision: number;
}
type StoredGrant = StandingPolicyGrant;
interface Row {
  id: string;
  owner: string;
  client: string;
  policy: StoredGrant['policy'];
  revision: number;
  state: 'active' | 'revoked';
  created_at: string;
  sealed: string | null;
}
const grantPolicies = new Set(['echo-notifications', 'list-items']);
const taskOverrides = new Set(['ask', 'allow', 'deny']);
const validIdentity = (value: string): boolean =>
  typeof value === 'string' && value.length > 0 && value.length <= 256
  && [...value].every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127);

export class StandingGrantStore {
  private readonly sealingKey: Buffer;
  private readonly bindingKey: Buffer;

  constructor(private readonly db: DatabaseSync, key: Buffer) {
    if (key.length !== 32) throw new Error('Invalid standing-grant key');
    this.sealingKey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'alexa-mcp standing grant encryption', 32));
    this.bindingKey = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'alexa-mcp standing grant binding', 32));
    db.exec(`CREATE TABLE IF NOT EXISTS standing_policy_grants (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, client TEXT NOT NULL, policy TEXT NOT NULL,
      revision INTEGER NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, sealed TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS standing_policy_grants_active
      ON standing_policy_grants(owner, client, policy) WHERE state = 'active';
    CREATE TABLE IF NOT EXISTS standing_policy_audit (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, client TEXT, policy TEXT NOT NULL,
      target TEXT, grant_id TEXT, revision INTEGER, outcome TEXT NOT NULL, operation_id TEXT, at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS standing_policy_master_disabled (
      owner TEXT NOT NULL, target TEXT NOT NULL, disabled INTEGER NOT NULL, at TEXT NOT NULL,
      PRIMARY KEY(owner, target)
    );
    CREATE TABLE IF NOT EXISTS standing_policy_versions (
      owner TEXT NOT NULL, client TEXT NOT NULL, policy TEXT NOT NULL, revision INTEGER NOT NULL,
      PRIMARY KEY(owner, client, policy)
    );
    CREATE TABLE IF NOT EXISTS standing_policy_task_overrides (
      owner TEXT NOT NULL, client TEXT NOT NULL, target TEXT NOT NULL, task TEXT NOT NULL,
      override TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(owner, client, target, task)
    );
    CREATE TABLE IF NOT EXISTS standing_grant_metadata (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS standing_grant_connections (
      owner TEXT NOT NULL, client TEXT NOT NULL, sealed TEXT NOT NULL, PRIMARY KEY(owner, client)
    );`);
    const fingerprint = this.digest(['key']);
    const stored = db.prepare("SELECT value FROM standing_grant_metadata WHERE name = 'key'").get() as { value: string } | undefined;
    if (stored && stored.value !== fingerprint) throw new Error('Standing-grant key does not match the journal');
    if (!stored) db.prepare("INSERT INTO standing_grant_metadata(name, value) VALUES ('key', ?)").run(fingerprint);
  }

  private digest(value: unknown): string {
    return createHmac('sha256', this.bindingKey).update(JSON.stringify(value)).digest('hex');
  }

  private ownerRef(owner: string): string {
    if (!validIdentity(owner)) throw new Error('Invalid standing-grant owner');
    return this.digest(['owner', owner]);
  }

  private clientRef(client: string): string {
    if (!validIdentity(client)) throw new Error('Invalid standing-grant client');
    return this.digest(['client', client]);
  }

  private targetRef(target: string): string {
    if (!validIdentity(target) || target === '*') throw new Error('Invalid standing-grant target');
    return this.digest(['target', target]);
  }

  private aad(row: Row): Buffer {
    return Buffer.from(JSON.stringify([row.id, row.owner, row.client, row.policy, row.revision, row.state, row.created_at]));
  }

  private seal(row: Row, grant: StoredGrant): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.sealingKey, iv);
    cipher.setAAD(this.aad(row));
    const body = Buffer.concat([cipher.update(JSON.stringify(grant), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }

  private unseal(row: Row): StoredGrant {
    if (!row.sealed) throw new Error('Missing standing-grant material');
    const raw = Buffer.from(row.sealed, 'base64');
    if (raw.length < 29) throw new Error('Invalid standing-grant material');
    const cipher = createDecipheriv('aes-256-gcm', this.sealingKey, raw.subarray(0, 12));
    cipher.setAAD(this.aad(row));
    cipher.setAuthTag(raw.subarray(12, 28));
    const grant = JSON.parse(Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]).toString('utf8')) as StoredGrant;
    if (grant.id !== row.id || grant.revision !== row.revision || grant.policy !== row.policy
      || this.digest(['client', grant.client]) !== row.client) throw new Error('Standing-grant binding mismatch');
    this.validateScope(grant.policy, grant);
    return grant;
  }

  private validateScope(policy: StoredGrant['policy'], scope: GrantScope): void {
    if (!grantPolicies.has(policy) || (scope.mode !== 'selected' && scope.mode !== 'all') || !Array.isArray(scope.targets)
      || scope.targets.length === 0 || scope.targets.length > 5000
      || scope.targets.some((target) => !validIdentity(target) || target === '*')
      || new Set(scope.targets).size !== scope.targets.length
      || (scope.recurring !== undefined && (typeof scope.recurring !== 'boolean' || policy !== 'echo-notifications'))) {
      throw new Error('Invalid standing-grant scope');
    }
  }

  transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  replaceEchoGrant(owner: string, client: string, scope: GrantScope, now: Date): Omit<StoredGrant, 'policy'> {
    return this.replacePolicy(owner, client, 'echo-notifications', scope, now);
  }

  replaceListGrant(owner: string, client: string, scope: GrantScope, now: Date): Omit<StoredGrant, 'policy' | 'recurring'> {
    if (scope.recurring !== undefined) throw new Error('List grants cannot include recurrence');
    return this.replacePolicy(owner, client, 'list-items', scope, now);
  }

  private replacePolicy(owner: string, client: string, policy: StoredGrant['policy'], scope: GrantScope, now: Date): Omit<StoredGrant, 'policy'> {
    this.validateScope(policy, scope);
    const ownerRef = this.ownerRef(owner);
    const clientRef = this.clientRef(client);
    return this.transaction(() => {
      const old = this.db.prepare('SELECT * FROM standing_policy_grants WHERE owner = ? AND client = ? AND policy = ? ORDER BY revision DESC LIMIT 1')
        .get(ownerRef, clientRef, policy) as unknown as Row | undefined;
      if (old?.state === 'active') {
        this.unseal(old);
        this.db.prepare("UPDATE standing_policy_grants SET state = 'revoked', sealed = NULL WHERE id = ?").run(old.id);
        this.audit(owner, client, policy, undefined, { id: old.id, revision: old.revision }, 'replaced', now);
      }
      const grant: StoredGrant = {
        id: randomUUID(), client, policy, mode: scope.mode, targets: [...scope.targets].sort(),
        revision: (old?.revision ?? 0) + 1,
        ...(policy === 'echo-notifications' ? { recurring: scope.recurring === true } : {}),
      };
      const row: Row = { id: grant.id, owner: ownerRef, client: clientRef, policy,
        revision: grant.revision, state: 'active', created_at: now.toISOString(), sealed: null };
      this.db.prepare(`INSERT INTO standing_policy_grants
        (id, owner, client, policy, revision, state, created_at, sealed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(row.id, row.owner, row.client, row.policy, row.revision, row.state, row.created_at, this.seal(row, grant));
      this.audit(owner, client, policy, undefined, grant, 'activated', now);
      this.advancePolicyRevision(ownerRef, clientRef, policy);
      const { policy: omittedPolicy, ...publicGrant } = grant;
      void omittedPolicy;
      return publicGrant;
    });
  }

  private current(owner: string, client: string, policy: StoredGrant['policy']): StoredGrant | undefined {
    const row = this.db.prepare("SELECT * FROM standing_policy_grants WHERE owner = ? AND client = ? AND policy = ? AND state = 'active'")
      .get(this.ownerRef(owner), this.clientRef(client), policy) as unknown as Row | undefined;
    return row ? this.unseal(row) : undefined;
  }

  private asLegacy(grant: StoredGrant, operation: GrantOperation): StandingGrant {
    return { id: grant.id, client: grant.client, operation, mode: grant.mode, targets: [...grant.targets],
      revision: grant.revision, ...(grant.recurring === undefined ? {} : { recurring: grant.recurring }) };
  }

  replace(owner: string, client: string, scope: LegacyGrantScope, now: Date): StandingGrant {
    const grant = scope.operation === 'add-item'
      ? this.replaceListGrant(owner, client, scope, now)
      : this.replaceEchoGrant(owner, client, scope, now);
    return { ...grant, operation: scope.operation };
  }

  list(owner: string): StandingGrant[] {
    const rows = this.db.prepare("SELECT * FROM standing_policy_grants WHERE owner = ? AND state = 'active' ORDER BY created_at, id")
      .all(this.ownerRef(owner)) as unknown as Row[];
    return rows.flatMap((row) => {
      const grant = this.unseal(row);
      return grant.policy === 'echo-notifications'
        ? [this.asLegacy(grant, 'create-reminder'), this.asLegacy(grant, 'create-timer')]
        : [this.asLegacy(grant, 'add-item')];
    });
  }

  listPolicies(owner: string): StandingPolicyGrant[] {
    const rows = this.db.prepare("SELECT * FROM standing_policy_grants WHERE owner = ? AND state = 'active' ORDER BY created_at, id")
      .all(this.ownerRef(owner)) as unknown as Row[];
    return rows.map((row) => this.unseal(row));
  }

  policyRevision(owner: string, client: string, policy: StoredGrant['policy']): number {
    return this.policyRevisionForRefs(this.ownerRef(owner), this.clientRef(client), policy);
  }

  private policyRevisionForRefs(ownerRef: string, clientRef: string, policy: StoredGrant['policy']): number {
    const version = this.db.prepare('SELECT revision FROM standing_policy_versions WHERE owner = ? AND client = ? AND policy = ?')
      .get(ownerRef, clientRef, policy) as { revision: number } | undefined;
    const latestGrant = this.db.prepare('SELECT MAX(revision) AS revision FROM standing_policy_grants WHERE owner = ? AND client = ? AND policy = ?')
      .get(ownerRef, clientRef, policy) as { revision: number | null };
    return Math.max(version?.revision ?? 0, latestGrant.revision ?? 0);
  }

  private advancePolicyRevision(ownerRef: string, clientRef: string, policy: StoredGrant['policy']): void {
    const revision = this.policyRevisionForRefs(ownerRef, clientRef, policy) + 1;
    this.db.prepare(`INSERT INTO standing_policy_versions(owner, client, policy, revision) VALUES (?, ?, ?, ?)
      ON CONFLICT(owner, client, policy) DO UPDATE SET revision = excluded.revision`)
      .run(ownerRef, clientRef, policy, revision);
  }

  masterDisabled(owner: string, target: string): boolean {
    return this.db.prepare('SELECT 1 FROM standing_policy_master_disabled WHERE owner = ? AND target = ? AND disabled = 1')
      .get(this.ownerRef(owner), this.targetRef(target)) !== undefined;
  }

  taskOverride(owner: string, client: string, target: string, task: EchoTask): TaskOverride | undefined {
    const result = this.db.prepare('SELECT override FROM standing_policy_task_overrides WHERE owner = ? AND client = ? AND target = ? AND task = ?')
      .get(this.ownerRef(owner), this.clientRef(client), this.targetRef(target), task) as { override: string } | undefined;
    if (result && !taskOverrides.has(result.override)) throw new Error('Invalid task override');
    return result?.override as TaskOverride | undefined;
  }

  decide(owner: string, client: string, operation: GrantOperation, target: string, recurring = false): GrantDecision {
    const ownerRef = this.ownerRef(owner);
    const clientRef = this.clientRef(client);
    const targetRef = this.targetRef(target);
    if (operation === 'create-reminder' || operation === 'create-timer') {
      if (this.db.prepare('SELECT 1 FROM standing_policy_master_disabled WHERE owner = ? AND target = ? AND disabled = 1')
        .get(ownerRef, targetRef)) return 'disabled';
      const taskOverride = this.db.prepare('SELECT override FROM standing_policy_task_overrides WHERE owner = ? AND client = ? AND target = ? AND task = ?')
        .get(ownerRef, clientRef, targetRef, operation) as { override: TaskOverride } | undefined;
      if (taskOverride && !taskOverrides.has(taskOverride.override)) throw new Error('Invalid task override');
      if (taskOverride?.override === 'deny') return 'denied';
      const grant = this.current(owner, client, 'echo-notifications');
      if (!grant || !grant.targets.includes(target) || (recurring && grant.recurring !== true)) return 'approval';
      if (taskOverride?.override === 'ask') return 'approval';
      return 'grant';
    }
    const grant = this.current(owner, client, 'list-items');
    return grant?.targets.includes(target) ? 'grant' : 'approval';
  }

  authorizeDispatch(
    owner: string,
    client: string,
    operation: GrantOperation,
    target: string,
    approvalSatisfied: boolean,
    operationId: string,
    now: Date,
    recurring = false,
  ): DispatchAuthorization {
    if (!validIdentity(operationId)) throw new Error('Invalid operation identifier');
    return this.transaction(() => {
      const decision = this.decide(owner, client, operation, target, recurring);
      if (decision === 'disabled' || decision === 'denied') {
        this.audit(owner, client, operation, target, undefined, decision, now, operationId);
        return { allowed: false, decision };
      }
      if (decision === 'approval' && !approvalSatisfied) {
        this.audit(owner, client, operation, target, undefined, 'approval_required', now, operationId);
        return { allowed: false, decision };
      }
      const grant = decision === 'grant'
        ? this.current(owner, client, operation === 'add-item' ? 'list-items' : 'echo-notifications')
        : undefined;
      if (decision === 'grant' && !grant) throw new Error('Standing grant disappeared during reservation');
      this.audit(owner, client, operation, target, grant, 'dispatch_reserved', now, operationId);
      return {
        allowed: true, decision,
        ...(grant ? { grantId: grant.id, revision: grant.revision } : {}),
      };
    });
  }

  setMasterDisabled(owner: string, target: string, disabled: boolean, now: Date): void {
    if (typeof disabled !== 'boolean') throw new Error('Invalid master notification setting');
    const ownerRef = this.ownerRef(owner);
    const targetRef = this.targetRef(target);
    this.transaction(() => {
      const old = this.db.prepare('SELECT disabled FROM standing_policy_master_disabled WHERE owner = ? AND target = ?')
        .get(ownerRef, targetRef) as { disabled: number } | undefined;
      this.db.prepare(`INSERT INTO standing_policy_master_disabled(owner, target, disabled, at) VALUES (?, ?, ?, ?)
        ON CONFLICT(owner, target) DO UPDATE SET disabled = excluded.disabled, at = excluded.at`)
        .run(ownerRef, targetRef, disabled ? 1 : 0, now.toISOString());
      if ((old?.disabled === 1) !== disabled) this.audit(owner, undefined, 'master-disabled', target, undefined, disabled ? 'disabled' : 'enabled', now);
    });
  }

  setTaskOverride(owner: string, client: string, target: string, task: EchoTask, override: TaskOverride, now: Date): void {
    if ((task !== 'create-reminder' && task !== 'create-timer') || !taskOverrides.has(override)) throw new Error('Invalid task override');
    const ownerRef = this.ownerRef(owner);
    const clientRef = this.clientRef(client);
    const targetRef = this.targetRef(target);
    this.transaction(() => {
      this.db.prepare(`INSERT INTO standing_policy_task_overrides(owner, client, target, task, override, at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner, client, target, task) DO UPDATE SET override = excluded.override, at = excluded.at`)
        .run(ownerRef, clientRef, targetRef, task, override, now.toISOString());
      this.audit(owner, client, `task-override:${task}`, target, undefined, override, now);
    });
  }

  clearTaskOverride(owner: string, client: string, target: string, task: EchoTask, now: Date): boolean {
    const ownerRef = this.ownerRef(owner);
    const clientRef = this.clientRef(client);
    const targetRef = this.targetRef(target);
    return this.transaction(() => {
      const result = this.db.prepare('DELETE FROM standing_policy_task_overrides WHERE owner = ? AND client = ? AND target = ? AND task = ?')
        .run(ownerRef, clientRef, targetRef, task);
      if (result.changes > 0) this.audit(owner, client, `task-override:${task}`, target, undefined, 'inherit', now);
      return result.changes > 0;
    });
  }

  match(owner: string, client: string, operation: GrantOperation, target: string, recurring = false): StandingGrant | undefined {
    if (this.decide(owner, client, operation, target, recurring) !== 'grant') return undefined;
    const grant = this.current(owner, client, operation === 'add-item' ? 'list-items' : 'echo-notifications');
    return grant ? this.asLegacy(grant, operation) : undefined;
  }

  revoke(owner: string, id: string, now: Date): boolean {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM standing_policy_grants WHERE id = ? AND owner = ? AND state = 'active'")
        .get(id, this.ownerRef(owner)) as unknown as Row | undefined;
      if (!row) return false;
      const grant = this.unseal(row);
      this.db.prepare("UPDATE standing_policy_grants SET state = 'revoked', sealed = NULL WHERE id = ?").run(id);
      this.audit(owner, grant.client, grant.policy, undefined, grant, 'revoked', now);
      this.advancePolicyRevision(this.ownerRef(owner), this.clientRef(grant.client), grant.policy);
      return true;
    });
  }

  confirmAsk(owner: string, client: string, policy: StandingPolicyGrant['policy'], now: Date): void {
    if (!grantPolicies.has(policy)) throw new Error('Invalid standing-grant policy');
    const ownerRef = this.ownerRef(owner);
    const clientRef = this.clientRef(client);
    this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM standing_policy_grants WHERE owner = ? AND client = ? AND policy = ? AND state = 'active'")
        .get(ownerRef, clientRef, policy) as unknown as Row | undefined;
      if (row) {
        const grant = this.unseal(row);
        this.db.prepare("UPDATE standing_policy_grants SET state = 'revoked', sealed = NULL WHERE id = ?").run(row.id);
        this.audit(owner, client, policy, undefined, grant, 'revoked', now);
      }
      this.advancePolicyRevision(ownerRef, clientRef, policy);
      this.audit(owner, client, policy, undefined, undefined, 'ask', now);
    });
  }

  audit(owner: string, client: string | undefined, policy: string, target: string | undefined,
    grant: Pick<StoredGrant, 'id' | 'revision'> | undefined, outcome: string, now: Date, operationId?: string): void {
    this.db.prepare(`INSERT INTO standing_policy_audit
      (id, owner, client, policy, target, grant_id, revision, outcome, operation_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), this.ownerRef(owner), client === undefined ? null : this.clientRef(client), policy,
        target === undefined ? null : this.targetRef(target), grant?.id ?? null, grant?.revision ?? null,
        outcome, operationId ?? null, now.toISOString());
  }

  observeConnection(owner: string, client: string): void {
    const ownerRef = this.ownerRef(owner);
    const clientRef = this.clientRef(client);
    const count = this.db.prepare('SELECT COUNT(*) AS count FROM standing_grant_connections WHERE owner = ?').get(ownerRef) as { count: number };
    const existing = this.db.prepare('SELECT 1 FROM standing_grant_connections WHERE owner = ? AND client = ?').get(ownerRef, clientRef);
    if (existing) return;
    if (count.count >= 1000) throw new Error('Connection registry full');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.sealingKey, iv);
    cipher.setAAD(Buffer.from(JSON.stringify(['connection', ownerRef, clientRef])));
    const body = Buffer.concat([cipher.update(client, 'utf8'), cipher.final()]);
    this.db.prepare('INSERT INTO standing_grant_connections(owner, client, sealed) VALUES (?, ?, ?)')
      .run(ownerRef, clientRef, Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64'));
  }

  connections(owner: string): string[] {
    const ownerRef = this.ownerRef(owner);
    const rows = this.db.prepare('SELECT client, sealed FROM standing_grant_connections WHERE owner = ?').all(ownerRef) as unknown as Array<{ client: string; sealed: string }>;
    return rows.map((row) => {
      const raw = Buffer.from(row.sealed, 'base64');
      if (raw.length < 29) throw new Error('Invalid connection material');
      const cipher = createDecipheriv('aes-256-gcm', this.sealingKey, raw.subarray(0, 12));
      cipher.setAAD(Buffer.from(JSON.stringify(['connection', ownerRef, row.client])));
      cipher.setAuthTag(raw.subarray(12, 28));
      const client = Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]).toString('utf8');
      if (this.digest(['client', client]) !== row.client) throw new Error('Connection binding mismatch');
      return client;
    });
  }
}
