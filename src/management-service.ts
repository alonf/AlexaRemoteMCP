import { z } from 'zod';
import type { CatalogService } from './catalog-service.js';
import type { OperationContext, SqliteJournal } from './sqlite-journal.js';
import type { ManagementPermissionAction, ManagementPermissionScope, StandingGrantStore } from './standing-grant-store.js';
import type { ManagementApprovalStore } from './management-approval-store.js';
import { serializeCatalog } from './catalog.js';
import type { StandingGrantAdmin } from './standing-grant-admin.js';

const requestSchema = z.object({
  target: z.string().min(1).max(256),
  patch: z.object({
    room: z.string().max(100).optional(),
    floor: z.string().max(100).optional(),
    description: z.string().max(300).optional(),
  }).strict().refine((patch) => Object.keys(patch).length > 0),
}).strict();
const ownerChangeSchema = z.object({
  set: z.record(z.string().min(1).max(256), z.unknown()).optional(),
  remove: z.array(z.string().min(1).max(256)).max(20).optional(),
}).strict();
const speechChangeSchema = z.object({
  client: z.string().min(1).max(256), target: z.string().min(1).max(256),
  action: z.enum(['announce', 'volume', 'urgent']), mode: z.enum(['inherit', 'allow', 'ask', 'off']),
  revision: z.number().int().min(0),
}).strict();
const targetGrantChangeSchema = z.object({
  client: z.string().min(1).max(256), target: z.string().min(1).max(256),
  policy: z.enum(['echo-notifications', 'scheduled-announcements']), allowed: z.boolean(),
  revision: z.number().int().min(0),
}).strict();
const taskOverrideChangeSchema = z.object({
  client: z.string().min(1).max(256), target: z.string().min(1).max(256),
  task: z.enum(['create-reminder', 'create-timer']), override: z.enum(['inherit', 'allow', 'ask', 'deny']),
  revision: z.number().int().min(0),
}).strict();
const masterChangeSchema = z.object({
  target: z.string().min(1).max(256), masterDisabled: z.boolean(), revision: z.number().int().min(0),
}).strict();
const policyGrantChangeSchema = z.object({
  client: z.string().min(1).max(256), policy: z.enum(['echo-notifications', 'list-items', 'scheduled-announcements']),
  mode: z.enum(['ask', 'selected', 'all']), targets: z.array(z.string().min(1).max(256)).max(5000),
  recurring: z.boolean(), revision: z.number().int().min(0),
}).strict().refine((input) => (input.mode === 'ask') === (input.targets.length === 0)
  && (input.policy === 'echo-notifications' || !input.recurring) && (input.mode !== 'ask' || !input.recurring)
  && new Set(input.targets).size === input.targets.length);
const assistantLabelsChangeSchema = z.object({
  client: z.string().min(1).max(256), labels: z.array(z.string().trim().min(1).max(80)).max(25),
  revision: z.number().int().min(0),
}).strict().refine((input) => new Set(input.labels.map((label) => label.toLowerCase())).size === input.labels.length);

export class ManagementService {
  constructor(
    private readonly grants: StandingGrantStore,
    private readonly catalog: CatalogService,
    private readonly journal: SqliteJournal,
    private readonly now: () => Date = () => new Date(),
    private readonly approvals?: ManagementApprovalStore,
    private readonly clientName?: (client: string) => Promise<string | undefined>,
    private readonly ownerPage?: string,
    private readonly admin?: StandingGrantAdmin,
  ) {}

  recover(): void { this.approvals?.recover(this.now()); }

  pending(principal: string) { return this.approvals?.pending(principal, this.now()) ?? []; }
  history(principal: string) { return this.approvals?.history(principal, this.now()) ?? []; }

  decide(principal: string, id: string, approved: boolean): boolean {
    return this.approvals?.decide(principal, id, approved, this.now()) ?? false;
  }

  private delegatedScope(context: OperationContext, subject: string, target: string, action: ManagementPermissionAction): ManagementPermissionScope | undefined {
    if (subject === context.client) return undefined;
    const scope = this.grants.managementPermissions(context.principal, context.client);
    return scope?.clients.includes(subject) && scope.targets.includes(target) && scope.actions.includes(action) ? scope : undefined;
  }

  private async delegatedReplay(context: OperationContext, change: unknown) {
    if (!context.operationKey || !await this.journal.getByOperationKey(context.principal, context.operationKey)) return undefined;
    const reference = this.grants.managementRequestRef(context, change);
    const opened = await this.journal.open(context, 'management-permissions', { reference }, ['management:1'], this.now());
    if (opened.kind !== 'replayed' || opened.record.operation !== 'management-permissions') return { status: 'key_conflict' };
    return { status: opened.record.outcome?.status === 'accepted' ? 'completed' : opened.record.outcome?.status ?? 'unknown' };
  }

  private async applyDelegated(context: OperationContext, change: unknown, subject: string, target: string,
    action: ManagementPermissionAction, scope: ManagementPermissionScope, apply: (authorize: () => boolean) => Promise<unknown>) {
    const reference = this.grants.managementRequestRef(context, change);
    const opened = await this.journal.open(context, 'management-permissions', { reference }, ['management:1'], this.now());
    if (opened.kind === 'key_conflict') return { status: 'key_conflict' };
    if (opened.kind === 'replayed') {
      if (opened.record.operation !== 'management-permissions') return { status: 'key_conflict' };
      return { status: opened.record.outcome?.status === 'accepted' ? 'completed' : opened.record.outcome?.status ?? 'unknown' };
    }
    const operationId = opened.record.operationId;
    try {
      this.grants.audit(context.principal, context.client, 'management-permissions', target, undefined, 'dispatch_reserved', this.now(), operationId);
      await apply(() => this.delegatedScope(context, subject, target, action)?.version === scope.version);
      await this.journal.end(operationId, { status: 'accepted' }, this.now());
      return { status: 'completed' };
    } catch { return { status: 'unknown' }; }
  }

  async requestOwnerChange(context: OperationContext, request: unknown) {
    const parsed = ownerChangeSchema.safeParse(request);
    if (!parsed.success || !this.approvals || !context.client || !context.operationKey
      || context.operationKey.length < 8 || context.operationKey.length > 128) {
      return { status: 'rejected', reason: 'invalid_request' };
    }
    const proposed = this.catalog.previewOwnerChange({
      ...(parsed.data.set ? { set: parsed.data.set } : {}),
      ...(parsed.data.remove ? { remove: parsed.data.remove } : {}),
    });
    if ('reply' in proposed) return proposed.reply;
    const precondition = this.approvals.precondition(serializeCatalog(proposed.snapshot));
    let record = this.approvals.get(context, proposed.change, this.now());
    if (!record) {
      if (await this.journal.getByOperationKey(context.principal, context.operationKey)) return { status: 'key_conflict' };
      const name = await this.clientName?.(context.client) ?? 'Connected assistant';
      this.approvals.create(context, { clientId: context.client, clientName: name, change: proposed.change,
        before: proposed.before, after: proposed.after }, precondition, this.now());
      record = this.approvals.get(context, proposed.change, this.now());
      if (!record) throw new Error('Management approval unavailable');
    }
    if (record.state === 'key_conflict') return { status: 'key_conflict' };
    if (record.state === 'pending') return { status: 'owner_approval_required', ownerPage: this.ownerPage };
    if (record.state !== 'approved') return { status: record.state };
    if (record.precondition !== precondition) return { status: 'rejected', reason: 'settings_changed' };
    if (!this.approvals.claim(context, proposed.change, precondition, this.now())) return { status: 'not_dispatched' };
    try {
      const reply = await this.catalog.editOwnerChange(proposed.change, proposed.snapshot,
        () => this.approvals?.dispatching(context, this.now()) === true);
      const state = reply.status === 'saved' ? 'completed' : 'not_dispatched';
      if (!this.approvals.finish(context, state, this.now())) return { status: 'unknown' };
      return { status: state };
    } catch {
      try { this.approvals.finish(context, 'unknown', this.now()); } catch { /* never repeat an uncertain change */ }
      return { status: 'unknown' };
    }
  }

  async requestSpeechPermissionChange(context: OperationContext, request: unknown) {
    const parsed = speechChangeSchema.safeParse(request);
    if (!parsed.success || !this.approvals || !this.admin || !context.client || !context.operationKey
      || context.operationKey.length < 8 || context.operationKey.length > 128) {
      return { status: 'rejected', reason: 'invalid_request' };
    }
    const input = parsed.data;
    const change = { kind: 'speech-permission' as const, ...input };
    const record = this.approvals.get(context, change, this.now());
    if (record?.state === 'key_conflict') return { status: 'key_conflict' };
    if (!record) {
      const replay = await this.delegatedReplay(context, change);
      if (replay) return replay;
    }
    if (record?.state === 'pending') return { status: 'owner_approval_required', ownerPage: this.ownerPage };
    if (record && record.state !== 'approved') return { status: record.state };
    const inventory = await this.admin.speechPermissions(context.principal, input.client);
    const target = inventory.devices.find((device) => device.id === input.target);
    const current = target?.permissions[input.action];
    if (!target || !current || current.revision !== input.revision) return { status: 'rejected', reason: 'settings_changed' };
    const precondition = this.approvals.precondition([input.client, input.target, input.action, current.revision, current.mode]);
    if (!record) {
      const scope = this.delegatedScope(context, input.client, input.target, 'speech');
      if (scope) return this.applyDelegated(context, change, input.client, input.target, 'speech', scope,
        (authorize) => this.admin!.updateSpeechPermission(context.principal, input, authorize));
      const requester = await this.clientName?.(context.client) ?? 'Connected assistant';
      const subject = await this.clientName?.(input.client) ?? 'Connected assistant';
      this.approvals.create(context, {
        clientId: context.client, clientName: requester, change,
        before: [{ id: input.target, entry: { connection: subject, action: input.action, mode: current.mode } }],
        after: [{ id: input.target, entry: { connection: subject, action: input.action, mode: input.mode } }],
      }, precondition, this.now());
      return { status: 'owner_approval_required', ownerPage: this.ownerPage };
    }
    if (record.precondition !== precondition) return { status: 'rejected', reason: 'settings_changed' };
    if (!this.approvals.claim(context, change, precondition, this.now())) return { status: 'not_dispatched' };
    try {
      await this.admin.updateSpeechPermission(context.principal, input,
        () => this.approvals?.dispatching(context, this.now()) === true);
      if (!this.approvals.finish(context, 'completed', this.now())) return { status: 'unknown' };
      return { status: 'completed' };
    } catch {
      try { this.approvals.finish(context, 'unknown', this.now()); } catch { /* never repeat an uncertain change */ }
      return { status: 'unknown' };
    }
  }

  async requestTargetGrantChange(context: OperationContext, request: unknown) {
    const parsed = targetGrantChangeSchema.safeParse(request);
    if (!parsed.success || !this.approvals || !this.admin || !context.client || !context.operationKey
      || context.operationKey.length < 8 || context.operationKey.length > 128) {
      return { status: 'rejected', reason: 'invalid_request' };
    }
    const input = parsed.data;
    const change = { kind: 'target-grant' as const, ...input };
    const record = this.approvals.get(context, change, this.now());
    if (record?.state === 'key_conflict') return { status: 'key_conflict' };
    if (!record) {
      const replay = await this.delegatedReplay(context, change);
      if (replay) return replay;
    }
    if (record?.state === 'pending') return { status: 'owner_approval_required', ownerPage: this.ownerPage };
    if (record && record.state !== 'approved') return { status: record.state };
    const matrix = await this.admin.permissionMatrix(context.principal, input.client);
    const device = matrix.devices.find((item) => input.policy === 'echo-notifications'
      ? item.notification.target === input.target : item.scheduled.target === input.target);
    if (!device) return { status: 'rejected', reason: 'target_unavailable' };
    const state = input.policy === 'echo-notifications' ? device.notification : device.scheduled;
    const existing = input.policy === 'echo-notifications'
      ? device.notification.generalGrant === true : device.scheduled.standing;
    if (state.revision !== input.revision) return { status: 'rejected', reason: 'settings_changed' };
    if (!record && existing === input.allowed) return { status: 'unchanged' };
    const notification = device.notification;
    const reminder = notification.reminder;
    const timer = notification.timer;
    const personalConditions = input.policy === 'echo-notifications' && 'masterDisabled' in notification
      && 'revision' in reminder && 'revision' in timer && 'override' in reminder && 'override' in timer
      ? { masterDisabled: notification.masterDisabled, masterRevision: notification.masterRevision, reminderRevision: reminder.revision, timerRevision: timer.revision,
        reminderOverride: reminder.override, timerOverride: timer.override }
      : undefined;
    const effective = input.policy === 'echo-notifications'
      ? { reminder: { status: reminder.status, reason: reminder.reason }, timer: { status: timer.status, reason: timer.reason } }
      : { status: device.scheduled.status, reason: device.scheduled.reason };
    const precondition = this.approvals.precondition([input.client, input.target, input.policy, input.revision,
      existing, personalConditions, effective]);
    const authorizationStillCurrent = () => !personalConditions || (
      this.grants.masterDisabled(context.principal, input.target) === personalConditions.masterDisabled
      && this.grants.masterDisabledRevision(context.principal, input.target) === personalConditions.masterRevision
      && this.grants.taskOverrideRevision(context.principal, input.client, input.target, 'create-reminder') === personalConditions.reminderRevision
      && this.grants.taskOverrideRevision(context.principal, input.client, input.target, 'create-timer') === personalConditions.timerRevision);
    if (!record) {
      const action = input.policy === 'echo-notifications' ? 'notifications' : 'scheduled';
      const scope = this.delegatedScope(context, input.client, device.id, action);
      if (scope) return this.applyDelegated(context, change, input.client, device.id, action, scope,
        (authorize) => this.admin!.updateTargetGrant(context.principal, input, () => authorize() && authorizationStillCurrent()));
      const requester = await this.clientName?.(context.client) ?? 'Connected assistant';
      const subject = await this.clientName?.(input.client) ?? 'Connected assistant';
      const description = input.policy === 'echo-notifications' ? 'standing grant for reminders and timers' : 'standing grant for scheduled announcements';
      const detail = { connection: subject, action: description, ...(personalConditions ? {
        masterDisabled: personalConditions.masterDisabled, reminderOverride: personalConditions.reminderOverride,
        timerOverride: personalConditions.timerOverride,
      } : {}), currentEffective: effective };
      this.approvals.create(context, {
        clientId: context.client, clientName: requester, change,
        before: [{ id: device.id, entry: { ...detail, allowed: existing } }],
        after: [{ id: device.id, entry: { ...detail, allowed: input.allowed } }],
      }, precondition, this.now());
      return { status: 'owner_approval_required', ownerPage: this.ownerPage };
    }
    if (record.precondition !== precondition) return { status: 'rejected', reason: 'settings_changed' };
    if (!this.approvals.claim(context, change, precondition, this.now())) return { status: 'not_dispatched' };
    try {
      await this.admin.updateTargetGrant(context.principal, input,
        () => this.approvals?.dispatching(context, this.now()) === true && authorizationStillCurrent());
      if (!this.approvals.finish(context, 'completed', this.now())) return { status: 'unknown' };
      return { status: 'completed' };
    } catch {
      try { this.approvals.finish(context, 'unknown', this.now()); } catch { /* never repeat an uncertain change */ }
      return { status: 'unknown' };
    }
  }

  async requestTaskOverrideChange(context: OperationContext, request: unknown) {
    const parsed = taskOverrideChangeSchema.safeParse(request);
    if (!parsed.success || !this.approvals || !this.admin || !context.client || !context.operationKey
      || context.operationKey.length < 8 || context.operationKey.length > 128) {
      return { status: 'rejected', reason: 'invalid_request' };
    }
    const input = parsed.data;
    const change = { kind: 'task-override' as const, ...input };
    const record = this.approvals.get(context, change, this.now());
    if (record?.state === 'key_conflict') return { status: 'key_conflict' };
    if (!record) {
      const replay = await this.delegatedReplay(context, change);
      if (replay) return replay;
    }
    if (record?.state === 'pending') return { status: 'owner_approval_required', ownerPage: this.ownerPage };
    if (record && record.state !== 'approved') return { status: record.state };
    const matrix = await this.admin.permissionMatrix(context.principal, input.client);
    const device = matrix.devices.find((item) => item.notification.target === input.target);
    const notification = device?.notification;
    const state = input.task === 'create-reminder' ? notification?.reminder : notification?.timer;
    const editable = input.task === 'create-reminder' ? notification?.canEditReminder : notification?.canEditTimer;
    if (!device || !notification || !state || !editable || !('revision' in state) || !('override' in state)) {
      return { status: 'rejected', reason: 'target_unavailable' };
    }
    if (state.revision !== input.revision) return { status: 'rejected', reason: 'settings_changed' };
    const generalRevision = notification.revision;
    const precondition = this.approvals.precondition([input.client, input.target, input.task, input.revision,
      state.override, generalRevision, notification.generalGrant, notification.masterDisabled, notification.masterRevision]);
    if (!record) {
      if (state.override === input.override) return { status: 'unchanged' };
      const scope = this.delegatedScope(context, input.client, device.id, 'notifications');
      if (scope) return this.applyDelegated(context, change, input.client, device.id, 'notifications', scope,
        (authorize) => this.admin!.updatePolicy(context.principal, input, () => authorize()
          && this.grants.policyRevision(context.principal, input.client, 'echo-notifications') === generalRevision
          && this.grants.masterDisabled(context.principal, input.target) === notification.masterDisabled
          && this.grants.masterDisabledRevision(context.principal, input.target) === notification.masterRevision));
      const requester = await this.clientName?.(context.client) ?? 'Connected assistant';
      const subject = await this.clientName?.(input.client) ?? 'Connected assistant';
      const detail = { connection: subject, action: input.task, generalGrant: notification.generalGrant,
        note: 'Allow applies only within the standing reminder/timer grant.' };
      this.approvals.create(context, {
        clientId: context.client, clientName: requester, change,
        before: [{ id: device.id, entry: { ...detail, override: state.override } }],
        after: [{ id: device.id, entry: { ...detail, override: input.override } }],
      }, precondition, this.now());
      return { status: 'owner_approval_required', ownerPage: this.ownerPage };
    }
    if (record.precondition !== precondition) return { status: 'rejected', reason: 'settings_changed' };
    if (!this.approvals.claim(context, change, precondition, this.now())) return { status: 'not_dispatched' };
    try {
      await this.admin.updatePolicy(context.principal, input, () =>
        this.approvals?.dispatching(context, this.now()) === true
        && this.grants.policyRevision(context.principal, input.client, 'echo-notifications') === generalRevision
        && this.grants.masterDisabled(context.principal, input.target) === notification.masterDisabled
        && this.grants.masterDisabledRevision(context.principal, input.target) === notification.masterRevision);
      if (!this.approvals.finish(context, 'completed', this.now())) return { status: 'unknown' };
      return { status: 'completed' };
    } catch {
      try { this.approvals.finish(context, 'unknown', this.now()); } catch { /* never repeat an uncertain change */ }
      return { status: 'unknown' };
    }
  }

  async requestMasterDisabledChange(context: OperationContext, request: unknown) {
    const parsed = masterChangeSchema.safeParse(request);
    if (!parsed.success || !this.approvals || !this.admin || !context.client || !context.operationKey
      || context.operationKey.length < 8 || context.operationKey.length > 128) {
      return { status: 'rejected', reason: 'invalid_request' };
    }
    const input = parsed.data;
    const change = { kind: 'master-disabled' as const, ...input };
    const record = this.approvals.get(context, change, this.now());
    if (record?.state === 'key_conflict') return { status: 'key_conflict' };
    if (!record && await this.journal.getByOperationKey(context.principal, context.operationKey)) return { status: 'key_conflict' };
    if (record?.state === 'pending') return { status: 'owner_approval_required', ownerPage: this.ownerPage };
    if (record && record.state !== 'approved') return { status: record.state };
    const matrix = await this.admin.permissionMatrix(context.principal, context.client);
    const device = matrix.devices.find((item) => item.notification.target === input.target);
    if (!device || !('masterDisabled' in device.notification)) return { status: 'rejected', reason: 'target_unavailable' };
    const current = device.notification.masterDisabled;
    if (device.notification.masterRevision !== input.revision) return { status: 'rejected', reason: 'settings_changed' };
    if (!record && current === input.masterDisabled) return { status: 'unchanged' };
    const precondition = this.approvals.precondition([input.target, input.revision, current]);
    if (!record) {
      const requester = await this.clientName?.(context.client) ?? 'Connected assistant';
      const description = { action: 'Master Disabled for personal notifications', scope: 'All connections on this Echo' };
      this.approvals.create(context, { clientId: context.client, clientName: requester, change,
        before: [{ id: device.id, entry: { ...description, disabled: current } }],
        after: [{ id: device.id, entry: { ...description, disabled: input.masterDisabled } }] }, precondition, this.now());
      return { status: 'owner_approval_required', ownerPage: this.ownerPage };
    }
    if (record.precondition !== precondition) return { status: 'rejected', reason: 'settings_changed' };
    if (!this.approvals.claim(context, change, precondition, this.now())) return { status: 'not_dispatched' };
    try {
      await this.admin.updatePolicy(context.principal, input, () => this.approvals?.dispatching(context, this.now()) === true);
      if (!this.approvals.finish(context, 'completed', this.now())) return { status: 'unknown' };
      return { status: 'completed' };
    } catch {
      try { this.approvals.finish(context, 'unknown', this.now()); } catch { /* never repeat an uncertain change */ }
      return { status: 'unknown' };
    }
  }

  async requestPolicyGrantChange(context: OperationContext, request: unknown) {
    const parsed = policyGrantChangeSchema.safeParse(request);
    if (!parsed.success || !this.approvals || !this.admin || !context.client || !context.operationKey
      || context.operationKey.length < 8 || context.operationKey.length > 128) return { status: 'rejected', reason: 'invalid_request' };
    const input = { ...parsed.data, targets: [...parsed.data.targets].sort() };
    const change = { kind: 'policy-grant' as const, ...input };
    const record = this.approvals.get(context, change, this.now());
    if (record?.state === 'key_conflict') return { status: 'key_conflict' };
    if (!record && await this.journal.getByOperationKey(context.principal, context.operationKey)) return { status: 'key_conflict' };
    if (record?.state === 'pending') return { status: 'owner_approval_required', ownerPage: this.ownerPage };
    if (record && record.state !== 'approved') return { status: record.state };
    const state = await this.admin.policyGrantState(context.principal, input.client, input.policy);
    if (state.revision !== input.revision || (input.mode === 'all' && !state.inventory.complete)
      || input.targets.some((target) => !state.inventory.targets.some((item) => item.id === target))
      || (!record && input.mode === 'all'
        && JSON.stringify(input.targets) !== JSON.stringify(state.inventory.targets.map((item) => item.id).sort()))) {
      return { status: 'rejected', reason: 'settings_changed' };
    }
    const current = state.grant ? { mode: state.grant.mode, targets: state.grant.targets, recurring: state.grant.recurring === true }
      : { mode: 'ask', targets: [], recurring: false };
    const precondition = this.approvals.precondition([input.client, input.policy, state.revision, current]);
    if (!record) {
      if (current.mode === input.mode && current.recurring === input.recurring
        && JSON.stringify([...current.targets].sort()) === JSON.stringify(input.targets)) return { status: 'unchanged' };
      const requester = await this.clientName?.(context.client) ?? 'Connected assistant';
      const subject = await this.clientName?.(input.client) ?? 'Connected assistant';
      const ids = [...new Set([...current.targets, ...input.targets])];
      const details = (mode: string, targets: string[], recurring: boolean) => ids.map((id) => ({
        id, entry: { connection: subject, policy: input.policy, mode, recurring,
          name: state.inventory.targets.find((item) => item.id === id)?.name ?? 'Unavailable target', included: targets.includes(id) },
      }));
      this.approvals.create(context, { clientId: context.client, clientName: requester, change,
        before: details(current.mode, current.targets, current.recurring),
        after: details(input.mode, input.targets, input.recurring) }, precondition, this.now());
      return { status: 'owner_approval_required', ownerPage: this.ownerPage };
    }
    if (record.precondition !== precondition) return { status: 'rejected', reason: 'settings_changed' };
    if (!this.approvals.claim(context, change, precondition, this.now())) return { status: 'not_dispatched' };
    try {
      await this.admin.updatePolicyGrant(context.principal, input, () => this.approvals?.dispatching(context, this.now()) === true);
      if (!this.approvals.finish(context, 'completed', this.now())) return { status: 'unknown' };
      return { status: 'completed' };
    } catch {
      try { this.approvals.finish(context, 'unknown', this.now()); } catch { /* never repeat an uncertain change */ }
      return { status: 'unknown' };
    }
  }

  async requestAssistantLabelsChange(context: OperationContext, request: unknown) {
    const parsed = assistantLabelsChangeSchema.safeParse(request);
    if (!parsed.success || !this.approvals || !this.admin || !context.client || !context.operationKey
      || context.operationKey.length < 8 || context.operationKey.length > 128) return { status: 'rejected', reason: 'invalid_request' };
    const input = parsed.data;
    const change = { kind: 'assistant-labels' as const, ...input };
    const record = this.approvals.get(context, change, this.now());
    if (record?.state === 'key_conflict') return { status: 'key_conflict' };
    if (!record && await this.journal.getByOperationKey(context.principal, context.operationKey)) return { status: 'key_conflict' };
    if (record?.state === 'pending') return { status: 'owner_approval_required', ownerPage: this.ownerPage };
    if (record && record.state !== 'approved') return { status: record.state };
    const scope = await this.admin.scope(context.principal);
    const subject = scope.connections.find((item) => item.id === input.client);
    if (!subject || subject.assistantLabelsRevision !== input.revision) return { status: 'rejected', reason: 'settings_changed' };
    const precondition = this.approvals.precondition([input.client, input.revision, subject.assistantLabels]);
    if (!record) {
      if (JSON.stringify(subject.assistantLabels) === JSON.stringify(input.labels)) return { status: 'unchanged' };
      const requester = await this.clientName?.(context.client) ?? 'Connected assistant';
      const description = { connection: subject.name, action: 'Assistant labels only; shared permissions do not change' };
      this.approvals.create(context, { clientId: context.client, clientName: requester, change,
        before: [{ id: input.client, entry: { ...description, labels: subject.assistantLabels } }],
        after: [{ id: input.client, entry: { ...description, labels: input.labels } }] }, precondition, this.now());
      return { status: 'owner_approval_required', ownerPage: this.ownerPage };
    }
    if (record.precondition !== precondition) return { status: 'rejected', reason: 'settings_changed' };
    if (!this.approvals.claim(context, change, precondition, this.now())) return { status: 'not_dispatched' };
    try {
      await this.admin.updateAssistantLabels(context.principal, input, () => this.approvals?.dispatching(context, this.now()) === true);
      if (!this.approvals.finish(context, 'completed', this.now())) return { status: 'unknown' };
      return { status: 'completed' };
    } catch {
      try { this.approvals.finish(context, 'unknown', this.now()); } catch { /* never repeat an uncertain change */ }
      return { status: 'unknown' };
    }
  }

  async editMetadata(context: OperationContext, request: unknown) {
    const parsed = requestSchema.safeParse(request);
    if (!parsed.success || !context.operationKey || context.operationKey.length < 8 || context.operationKey.length > 128) {
      return { status: 'rejected', reason: 'invalid_request' };
    }
    const { target, patch } = parsed.data;
    const delegation = this.grants.managementMetadata(context.principal, context.client);
    if (!delegation?.targets.includes(target)) return { status: 'rejected', reason: 'not_authorized' };
    const normalized = {
      target,
      patch: {
        ...(patch.room === undefined ? {} : { room: patch.room }),
        ...(patch.floor === undefined ? {} : { floor: patch.floor }),
        ...(patch.description === undefined ? {} : { description: patch.description }),
      },
    };
    const reference = this.grants.managementRequestRef(context, normalized);
    const opened = await this.journal.open(context, 'management-metadata', { reference }, ['management:1'], this.now());
    if (opened.kind === 'key_conflict') return { status: 'key_conflict' };
    if (opened.kind === 'replayed') {
      if (opened.record.operation !== 'management-metadata') return { status: 'key_conflict' };
      return { status: opened.record.outcome?.status === 'accepted' ? 'saved' : opened.record.outcome?.status ?? 'unknown' };
    }
    const operationId = opened.record.operationId;
    try {
      this.grants.audit(context.principal, context.client, 'management-metadata', target, undefined, 'dispatch_reserved', this.now(), operationId);
      const reply = await this.catalog.editMetadata(target, normalized.patch, () => {
        const current = this.grants.managementMetadata(context.principal, context.client);
        return current?.version === delegation.version && current.targets.includes(target);
      });
      await this.journal.end(operationId, { status: reply.status === 'saved' ? 'accepted' : 'not_dispatched' }, this.now());
      return reply;
    } catch {
      return { status: 'unknown' };
    }
  }
}
