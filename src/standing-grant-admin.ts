import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { PersonalService } from './personal-service.js';
import type { EchoTask, StandingGrantStore, StandingPolicyGrant } from './standing-grant-store.js';
import type { Echo, SpeechService } from './speech-service.js';
import type { CatalogService } from './catalog-service.js';

export interface GrantConnection { id: string; name: string }
export const GRANT_CONTEXT_NOTICE = 'Home presence and direct/proactive intent are decided by this MCP client, not verified by the bridge. Proactive Alexa copies are optional and limited to 09:00 inclusive through before midnight in Asia/Jerusalem; the client remains responsible for its normal reminder, which the bridge never changes. Repeating reminder writes remain unavailable until the protected route is verified. All assistants and conversations sharing this OAuth connection share its grants. Client/provider confirmation may still be required.';
const previewSchema = z.object({
  client: z.string().min(1).max(256),
  policy: z.enum(['echo-notifications', 'list-items', 'scheduled-announcements']),
  mode: z.enum(['ask', 'selected', 'all']),
  targets: z.array(z.string().min(1).max(256)).min(1).max(5000).optional(),
  recurring: z.boolean().optional(),
}).strict()
  .refine((input) => (input.policy === 'echo-notifications' || input.recurring === undefined))
  .refine((input) => (input.mode === 'selected' ? input.targets !== undefined : input.targets === undefined))
  .refine((input) => input.mode !== 'ask' || input.recurring === undefined);
const activateSchema = z.object({ draftId: z.uuid(), confirmed: z.literal(true) }).strict();
const revokeSchema = z.object({ id: z.uuid(), confirmed: z.literal(true) }).strict();
const assistantLabelsSchema = z.object({
  client: z.string().min(1).max(256),
  labels: z.array(z.string().min(1).max(80)).max(25),
  revision: z.number().int().min(0).optional(),
}).strict();
const managementViewSchema = z.object({
  client: z.string().min(1).max(256),
  allowed: z.boolean(),
  revision: z.number().int().min(0),
}).strict();
const managementMetadataSchema = z.object({
  client: z.string().min(1).max(256),
  targets: z.array(z.string().min(1).max(256)).max(2000),
  revision: z.number().int().min(0),
}).strict();
const managementPermissionsSchema = z.object({
  client: z.string().min(1).max(256),
  clients: z.array(z.string().min(1).max(256)).max(50),
  targets: z.array(z.string().min(1).max(256)).max(500),
  actions: z.array(z.enum(['speech', 'notifications', 'scheduled'])).max(3),
  revision: z.number().int().min(0),
}).strict();
const speechPermissionSchema = z.object({
  client: z.string().min(1).max(256),
  target: z.string().min(1).max(256),
  action: z.enum(['announce', 'volume', 'urgent']),
  mode: z.enum(['inherit', 'allow', 'ask', 'off']),
  revision: z.number().int().min(0),
}).strict();
const targetGrantSchema = z.object({
  client: z.string().min(1).max(256),
  policy: z.enum(['echo-notifications', 'scheduled-announcements']),
  target: z.string().min(1).max(256),
  allowed: z.boolean(),
  revision: z.number().int().min(0),
}).strict();
const policyGrantSchema = z.object({
  client: z.string().min(1).max(256),
  policy: z.enum(['echo-notifications', 'list-items', 'scheduled-announcements']),
  mode: z.enum(['ask', 'selected', 'all']),
  targets: z.array(z.string().min(1).max(256)).max(5000),
  recurring: z.boolean(),
  revision: z.number().int().min(0),
}).strict().refine((input) => (input.mode === 'ask') === (input.targets.length === 0)
  && (input.policy === 'echo-notifications' || !input.recurring) && (input.mode !== 'ask' || !input.recurring)
  && new Set(input.targets).size === input.targets.length);
const policySchema = z.union([
  z.object({ target: z.string().min(1).max(256), masterDisabled: z.boolean(), revision: z.number().int().min(0).optional() }).strict(),
  z.object({
    client: z.string().min(1).max(256),
    target: z.string().min(1).max(256),
    task: z.enum(['create-reminder', 'create-timer']),
    override: z.enum(['ask', 'allow', 'deny', 'inherit']),
    revision: z.number().int().min(0).optional(),
  }).strict(),
]);
interface Draft {
  id: string;
  owner: string;
  client: string;
  policy: StandingPolicyGrant['policy'];
  mode: 'ask' | 'selected' | 'all';
  targets: string[];
  recurring?: boolean;
  policyRevision: number;
  expires: number;
}

export class StandingGrantAdmin {
  private readonly drafts = new Map<string, Draft>();
  constructor(
    private readonly store: StandingGrantStore,
    private readonly personal: PersonalService | undefined,
    private readonly connections: (owner: string) => Promise<GrantConnection[]>,
    private readonly now: () => Date = () => new Date(),
    private readonly speech?: SpeechService,
    private readonly catalog?: CatalogService,
  ) {}

  private async eligible(policy: StandingPolicyGrant['policy']) {
    if (policy === 'scheduled-announcements') {
      if (!this.speech) return { targets: [], complete: false };
      return this.speech.scheduledGrantTargets();
    }
    if (!this.personal) return { targets: [], complete: false };
    if (policy === 'list-items') return this.personal.grantTargets('add-item');
    const [reminders, timers] = await Promise.all([
      this.personal.grantTargets('create-reminder'),
      this.personal.grantTargets('create-timer'),
    ]);
    return {
      targets: reminders.targets,
      complete: reminders.complete && timers.complete,
    };
  }

  async scope(owner: string) {
    const unavailable = { targets: [], complete: false };
    const inventory = (operation: EchoTask | 'add-item') => this.personal
      ? this.personal.grantTargets(operation).catch(() => unavailable) : Promise.resolve(unavailable);
    const [connections, reminders, timers, lists, announcements] = await Promise.all([
      this.connections(owner), inventory('create-reminder'), inventory('create-timer'), inventory('add-item'),
      this.eligible('scheduled-announcements').catch(() => unavailable),
    ]);
    return {
      connections: connections.map((connection) => ({
        ...connection, assistantLabels: this.store.assistantLabels(owner, connection.id),
        assistantLabelsRevision: this.store.policyRevision(owner, connection.id, 'assistant-labels'),
        viewManagement: this.store.canViewManagement(owner, connection.id),
        managementViewRevision: this.store.policyRevision(owner, connection.id, 'management-view'),
        managementMetadataTargets: this.store.managementMetadata(owner, connection.id)?.targets ?? [],
        managementMetadataRevision: this.store.policyRevision(owner, connection.id, 'management-metadata'),
        managementPermissionScope: this.store.managementPermissions(owner, connection.id),
        managementPermissionRevision: this.store.policyRevision(owner, connection.id, 'management-permissions'),
        policyRevisions: {
          'echo-notifications': this.store.policyRevision(owner, connection.id, 'echo-notifications'),
          'list-items': this.store.policyRevision(owner, connection.id, 'list-items'),
          'scheduled-announcements': this.store.policyRevision(owner, connection.id, 'scheduled-announcements'),
        },
      })),
      echoes: reminders.targets,
      notificationDevices: reminders.targets,
      reminders: reminders.targets,
      timers: timers.targets,
      lists: lists.targets,
      announcementSpeakers: announcements.targets,
      complete: { reminders: reminders.complete, timers: timers.complete, lists: lists.complete, announcements: announcements.complete },
      notice: GRANT_CONTEXT_NOTICE,
    };
  }

  list(owner: string) { return { grants: this.store.listPolicies(owner) }; }

  async auditHistory(owner: string) {
    const scope = await this.scope(owner);
    const speakers = this.speech ? await this.speech.permissionInventory().catch(() => []) : [];
    return { records: this.store.recentAudit(owner, scope.connections, [
      ...scope.reminders, ...scope.lists, ...scope.announcementSpeakers,
      ...speakers.map((speaker) => ({ id: speaker.serial, name: speaker.name })),
    ]) };
  }

  async updateAssistantLabels(owner: string, body: unknown, authorize: () => boolean = () => true) {
    const input = assistantLabelsSchema.parse(body);
    if (!(await this.connections(owner)).some((connection) => connection.id === input.client)) throw new Error('Invalid connection');
    if (!authorize()) throw new Error('Authorization expired');
    this.store.setAssistantLabels(owner, input.client, input.labels, this.now(), input.revision);
    return { status: 'saved' };
  }

  async updateManagementView(owner: string, body: unknown) {
    const input = managementViewSchema.parse(body);
    if (!(await this.connections(owner)).some((connection) => connection.id === input.client)) throw new Error('Invalid connection');
    this.store.setManagementView(owner, input.client, input.allowed, this.now(), input.revision);
    return { status: input.allowed ? 'allowed' : 'revoked' };
  }

  async updateManagementMetadata(owner: string, body: unknown) {
    const input = managementMetadataSchema.parse(body);
    if (!(await this.connections(owner)).some((connection) => connection.id === input.client)) throw new Error('Invalid connection');
    if (input.targets.length && (!this.catalog || input.targets.some((target) => !this.catalog!.read().has(target)))) {
      throw new Error('Invalid metadata target');
    }
    this.store.setManagementMetadata(owner, input.client, input.targets, this.now(), input.revision);
    return { status: input.targets.length ? 'allowed' : 'revoked' };
  }

  async updateManagementPermissions(owner: string, body: unknown) {
    const input = managementPermissionsSchema.parse(body);
    const connections = await this.connections(owner);
    if (!connections.some((connection) => connection.id === input.client)
      || input.clients.some((id) => !connections.some((connection) => connection.id === id))) throw new Error('Invalid connection');
    if (input.targets.length && (!this.speech || input.targets.some((id) => !id)
      || input.targets.some((id) => id === '*'))) throw new Error('Invalid target');
    if (input.targets.length) {
      const inventory = await this.speech!.permissionInventory();
      if (input.targets.some((id) => !inventory.some((echo) => echo.serial === id))) throw new Error('Invalid target');
    }
    this.store.setManagementPermissions(owner, input.client, {
      clients: input.clients, targets: input.targets, actions: input.actions,
    }, this.now(), input.revision);
    return { status: input.clients.length ? 'allowed' : 'revoked' };
  }

  private speechPermissionDevices(owner: string, client: string, inventory: Echo[]) {
    return inventory.map((echo) => ({
        id: echo.serial, name: echo.name, online: echo.online,
        permissions: Object.fromEntries((['announce', 'volume', 'urgent'] as const).map((action) => [
          action, { ...this.store.speechPermission(owner, client, echo.serial, action),
            ...this.speech!.permissionStatus({ principal: owner, client }, echo, action) },
        ])),
      }));
  }

  async speechPermissions(owner: string, client: string) {
    if (!this.speech || !(await this.connections(owner)).some((connection) => connection.id === client)) throw new Error('Invalid connection');
    return { devices: this.speechPermissionDevices(owner, client, await this.speech.permissionInventory()) };
  }

  async allSpeechPermissions(owner: string) {
    if (!this.speech) return null;
    const [connections, inventory] = await Promise.all([this.connections(owner), this.speech.permissionInventory()]);
    return connections.map((connection) => ({
      client: connection.id, name: connection.name,
      devices: this.speechPermissionDevices(owner, connection.id, inventory),
    }));
  }

  async permissionMatrix(owner: string, client: string) {
    if (!this.speech || !(await this.connections(owner)).some((connection) => connection.id === client)) throw new Error('Invalid connection');
    const [speakers, notificationInventory, scheduled] = await Promise.all([
      this.speech.permissionInventory(),
      this.personal?.notificationPolicyInventory().catch(() => undefined),
      this.speech.scheduledDestinations().catch(() => undefined),
    ]);
    const policies = this.store.listPolicies(owner);
    const personalGrant = policies.find((grant) => grant.client === client && grant.policy === 'echo-notifications');
    const scheduledGrant = policies.find((grant) => grant.client === client && grant.policy === 'scheduled-announcements');
    const personalRevision = this.store.policyRevision(owner, client, 'echo-notifications');
    const scheduledRevision = this.store.policyRevision(owner, client, 'scheduled-announcements');
    return {
      devices: speakers.map((echo) => {
        const notification = notificationInventory?.find((item) => item.serial === echo.serial);
        const destination = scheduled?.find((item) => item.serial === echo.serial);
        const inPersonalGrant = !!notification && (personalGrant?.targets.includes(notification.id) ?? false);
        const inScheduledGrant = !!destination && (scheduledGrant?.targets.includes(destination.id) ?? false);
        const task = (operation: EchoTask) => {
          if (!notificationInventory) return { status: 'Off', reason: 'Notification inventory is unavailable.' };
          if (!notification) return { status: 'Off', reason: 'Alexa did not provide a usable personal-notification identity for this target.' };
          if (!notification.writesEnabled) return { status: 'Off', reason: 'Personal writes are disabled on the bridge.' };
          if (!notification.ownerAllowed) return { status: 'Off', reason: 'The owner has not enabled personal notifications for this Echo.' };
          if (!notification.online) return { status: 'Offline', reason: 'Alexa reports this Echo offline.' };
          if (operation === 'create-timer' && !notification.timerAvailable) {
            return { status: 'Off', reason: 'Alexa did not provide the owner identifier required to start timers.' };
          }
          const decision = this.store.decide(owner, client, operation, notification.id);
          if (decision === 'disabled') return { status: 'Off', reason: 'Master Disabled blocks personal notifications on this Echo.' };
          if (decision === 'denied') return { status: 'Off', reason: 'This connection is denied this action on this Echo.' };
          if (decision === 'approval') return { status: 'Ask', reason: 'No applicable standing permission covers this action.' };
          return { status: 'Allowed', reason: 'The standing grant and task override allow this action.' };
        };
        return {
          id: echo.serial, name: echo.name, online: echo.online,
          speech: this.speechPermissionDevices(owner, client, [echo])[0]!.permissions,
          notification: notification ? {
            target: notification.id, ownerAllowed: notification.ownerAllowed, generalGrant: inPersonalGrant, revision: personalRevision,
            masterDisabled: this.store.masterDisabled(owner, notification.id),
            masterRevision: this.store.masterDisabledRevision(owner, notification.id),
            canEditReminder: notification.writesEnabled && notification.ownerAllowed && notification.online,
            canEditTimer: notification.writesEnabled && notification.ownerAllowed && notification.online && notification.timerAvailable,
            reminder: { ...task('create-reminder'), override: this.store.taskOverride(owner, client, notification.id, 'create-reminder') ?? 'inherit',
              revision: this.store.taskOverrideRevision(owner, client, notification.id, 'create-reminder') },
            timer: { ...task('create-timer'), override: this.store.taskOverride(owner, client, notification.id, 'create-timer') ?? 'inherit',
              revision: this.store.taskOverrideRevision(owner, client, notification.id, 'create-timer') },
          } : { reminder: task('create-reminder'), timer: task('create-timer') },
          scheduled: {
            ...(destination ? { target: destination.id } : {}),
            standing: inScheduledGrant, revision: scheduledRevision,
            ...(scheduled ? this.speech!.scheduledPermissionStatus(owner, echo, !!destination, inScheduledGrant)
              : { status: 'Off', reason: 'Scheduled destination inventory is unavailable.' }),
          },
        };
      }),
    };
  }

  async updateTargetGrant(owner: string, body: unknown, authorize: () => boolean = () => true) {
    const input = targetGrantSchema.parse(body);
    if (!(await this.connections(owner)).some((connection) => connection.id === input.client)) throw new Error('Invalid connection');
    if (input.allowed) {
      const eligible = await this.eligible(input.policy);
      if (!eligible.targets.some((target) => target.id === input.target)) throw new Error('Invalid target');
    }
    const revision = this.store.policyRevision(owner, input.client, input.policy);
    if (revision !== input.revision || !authorize()) throw new Error('Policy changed or authorization expired');
    const current = this.store.listPolicies(owner).find((grant) => grant.client === input.client && grant.policy === input.policy);
    const targets = new Set(current?.targets ?? []);
    if (input.allowed === targets.has(input.target)) return { status: 'unchanged' };
    if (input.allowed) targets.add(input.target);
    else targets.delete(input.target);
    if (targets.size === 0) this.store.confirmAsk(owner, input.client, input.policy, this.now());
    else if (input.policy === 'echo-notifications') {
      this.store.replaceEchoGrant(owner, input.client, { mode: 'selected', targets: [...targets], recurring: current?.recurring === true }, this.now());
    } else this.store.replaceScheduledAnnouncementGrant(owner, input.client, { mode: 'selected', targets: [...targets] }, this.now());
    return { status: 'saved' };
  }

  async policyGrantState(owner: string, client: string, policy: StandingPolicyGrant['policy']) {
    if (!(await this.connections(owner)).some((connection) => connection.id === client)) throw new Error('Invalid connection');
    const inventory = await this.eligible(policy);
    return { inventory, grant: this.store.listPolicies(owner).find((grant) => grant.client === client && grant.policy === policy),
      revision: this.store.policyRevision(owner, client, policy) };
  }

  async updatePolicyGrant(owner: string, body: unknown, authorize: () => boolean = () => true) {
    const input = policyGrantSchema.parse(body);
    const state = await this.policyGrantState(owner, input.client, input.policy);
    if (state.revision !== input.revision || (input.mode === 'all' && !state.inventory.complete)
      || input.targets.some((target) => !state.inventory.targets.some((item) => item.id === target))
      || !authorize()) throw new Error('Scope or authorization changed');
    if (input.mode === 'ask') this.store.confirmAsk(owner, input.client, input.policy, this.now());
    else if (input.policy === 'echo-notifications') this.store.replaceEchoGrant(owner, input.client,
      { mode: input.mode, targets: input.targets, recurring: input.recurring }, this.now());
    else if (input.policy === 'list-items') this.store.replaceListGrant(owner, input.client,
      { mode: input.mode, targets: input.targets }, this.now());
    else this.store.replaceScheduledAnnouncementGrant(owner, input.client,
      { mode: input.mode, targets: input.targets }, this.now());
    return { status: 'saved' };
  }

  async updateSpeechPermission(owner: string, body: unknown, authorize: () => boolean = () => true) {
    const input = speechPermissionSchema.parse(body);
    if (!this.speech || !(await this.connections(owner)).some((connection) => connection.id === input.client)) throw new Error('Invalid connection');
    if (!(await this.speech.permissionInventory()).some((echo) => echo.serial === input.target)) throw new Error('Invalid speaker');
    if (!authorize()) throw new Error('Authorization expired');
    this.store.setSpeechPermission(owner, input.client, input.target, input.action, input.mode, input.revision, this.now());
    return { status: 'saved' };
  }

  async policyState(owner: string, target: string, client?: string) {
    if (!this.personal) throw new Error('Personal notifications unavailable');
    const reminders = await this.personal.grantTargets('create-reminder');
    if (!reminders.targets.some((item) => item.id === target)) throw new Error('Invalid Echo target');
    const state: {
      target: string;
      client?: string;
      masterDisabled: boolean;
      taskOverrides?: Record<EchoTask, string>;
      taskRevisions?: Record<EchoTask, number>;
    } = { target, masterDisabled: this.store.masterDisabled(owner, target) };
    if (client !== undefined) {
      if (!(await this.connections(owner)).some((connection) => connection.id === client)) throw new Error('Invalid connection');
      state.client = client;
      state.taskOverrides = {
        'create-reminder': this.store.taskOverride(owner, client, target, 'create-reminder') ?? 'inherit',
        'create-timer': this.store.taskOverride(owner, client, target, 'create-timer') ?? 'inherit',
      };
      state.taskRevisions = {
        'create-reminder': this.store.taskOverrideRevision(owner, client, target, 'create-reminder'),
        'create-timer': this.store.taskOverrideRevision(owner, client, target, 'create-timer'),
      };
    }
    return state;
  }

  async preview(owner: string, body: unknown) {
    const input = previewSchema.parse(body);
    if (!(await this.connections(owner)).some((connection) => connection.id === input.client)) throw new Error('Invalid connection');
    const scope = input.mode === 'ask' ? { targets: [], complete: true } : await this.eligible(input.policy);
    if (input.mode === 'all' && !scope.complete) throw new Error('Incomplete inventory');
    const targets = input.mode === 'all' ? scope.targets.map((target) => target.id) : (input.targets ?? []);
    if ((input.mode !== 'ask' && targets.length === 0) || new Set(targets).size !== targets.length
      || targets.some((id) => !scope.targets.some((target) => target.id === id))) throw new Error('Invalid scope');
    for (const [id, draft] of this.drafts) if (draft.expires <= this.now().getTime()) this.drafts.delete(id);
    if (this.drafts.size >= 100) throw new Error('Draft limit');
    const draft: Draft = {
      id: randomUUID(), owner, client: input.client, policy: input.policy, mode: input.mode,
      targets: [...targets].sort(), expires: this.now().getTime() + 5 * 60_000,
      policyRevision: this.store.policyRevision(owner, input.client, input.policy),
      ...(input.recurring === undefined ? {} : { recurring: input.recurring }),
    };
    this.drafts.set(draft.id, draft);
    return {
      id: draft.id, client: draft.client, policy: draft.policy, mode: draft.mode, targets: draft.targets,
      names: draft.targets.map((id) => ({ id, name: scope.targets.find((target) => target.id === id)!.name })),
      recurring: draft.recurring === true, expiresAt: new Date(draft.expires).toISOString(), notice: GRANT_CONTEXT_NOTICE,
    };
  }

  async activate(owner: string, body: unknown) {
    const input = activateSchema.parse(body);
    const draft = this.drafts.get(input.draftId);
    if (!draft || draft.owner !== owner || draft.expires <= this.now().getTime()) throw new Error('Invalid draft');
    this.drafts.delete(input.draftId);
    if (!(await this.connections(owner)).some((connection) => connection.id === draft.client)) throw new Error('Invalid connection');
    if (draft.expires <= this.now().getTime()) throw new Error('Expired draft');
    if (draft.mode === 'ask') {
      if (this.store.policyRevision(owner, draft.client, draft.policy) !== draft.policyRevision) throw new Error('Policy changed');
      this.store.confirmAsk(owner, draft.client, draft.policy, this.now());
      return { status: 'ask' };
    }
    const current = await this.eligible(draft.policy);
    if (draft.expires <= this.now().getTime()
      || this.store.policyRevision(owner, draft.client, draft.policy) !== draft.policyRevision
      || (draft.mode === 'all' && !current.complete)
      || draft.targets.some((id) => !current.targets.some((target) => target.id === id))) throw new Error('Scope changed');
    if (draft.policy === 'echo-notifications') {
      return this.store.replaceEchoGrant(owner, draft.client, {
        mode: draft.mode, targets: draft.targets, recurring: draft.recurring === true,
      }, this.now());
    }
    if (draft.policy === 'scheduled-announcements') {
      return this.store.replaceScheduledAnnouncementGrant(owner, draft.client, { mode: draft.mode, targets: draft.targets }, this.now());
    }
    return this.store.replaceListGrant(owner, draft.client, { mode: draft.mode, targets: draft.targets }, this.now());
  }

  async updatePolicy(owner: string, body: unknown, authorize: () => boolean = () => true) {
    if (!this.personal) throw new Error('Personal notifications unavailable');
    const input = policySchema.parse(body);
    if ('masterDisabled' in input) {
      const reminders = await this.personal.grantTargets('create-reminder');
      if (!reminders.targets.some((target) => target.id === input.target)) throw new Error('Invalid Echo target');
      if (!authorize()) throw new Error('Authorization expired');
      this.store.setMasterDisabled(owner, input.target, input.masterDisabled, this.now(), input.revision);
      return { status: input.masterDisabled ? 'disabled' : 'enabled' };
    }
    if (!(await this.connections(owner)).some((connection) => connection.id === input.client)) throw new Error('Invalid connection');
    const taskTargets = await this.personal.grantTargets(input.task);
    if (!taskTargets.targets.some((target) => target.id === input.target)) throw new Error('Invalid task target');
    if (!authorize()) throw new Error('Authorization expired');
    if (input.override === 'inherit') this.store.clearTaskOverride(owner, input.client, input.target, input.task as EchoTask, this.now(), input.revision);
    else this.store.setTaskOverride(owner, input.client, input.target, input.task, input.override, this.now(), input.revision);
    return { status: input.override };
  }

  revoke(owner: string, body: unknown) {
    const input = revokeSchema.parse(body);
    return this.store.revoke(owner, input.id, this.now());
  }
}
