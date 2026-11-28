import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { PersonalService } from './personal-service.js';
import type { EchoTask, StandingGrantStore, StandingPolicyGrant } from './standing-grant-store.js';

export interface GrantConnection { id: string; name: string }
export const GRANT_CONTEXT_NOTICE = 'Home presence and direct/proactive intent are decided by this MCP client, not verified by the bridge. Proactive Alexa copies are optional and limited to 09:00 inclusive through before midnight in Asia/Jerusalem; the client remains responsible for its normal reminder, which the bridge never changes. Repeating reminder writes remain unavailable until the protected route is verified. All assistants and conversations sharing this OAuth connection share its grants. Client/provider confirmation may still be required.';
const previewSchema = z.object({
  client: z.string().min(1).max(256),
  policy: z.enum(['echo-notifications', 'list-items']),
  mode: z.enum(['ask', 'selected', 'all']),
  targets: z.array(z.string().min(1).max(256)).min(1).max(5000).optional(),
  recurring: z.boolean().optional(),
}).strict()
  .refine((input) => (input.policy === 'echo-notifications' || input.recurring === undefined))
  .refine((input) => (input.mode === 'selected' ? input.targets !== undefined : input.targets === undefined))
  .refine((input) => input.mode !== 'ask' || input.recurring === undefined);
const activateSchema = z.object({ draftId: z.uuid(), confirmed: z.literal(true) }).strict();
const revokeSchema = z.object({ id: z.uuid(), confirmed: z.literal(true) }).strict();
const policySchema = z.union([
  z.object({ target: z.string().min(1).max(256), masterDisabled: z.boolean() }).strict(),
  z.object({
    client: z.string().min(1).max(256),
    target: z.string().min(1).max(256),
    task: z.enum(['create-reminder', 'create-timer']),
    override: z.enum(['ask', 'allow', 'deny', 'inherit']),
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
    private readonly personal: PersonalService,
    private readonly connections: (owner: string) => Promise<GrantConnection[]>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private async eligible(policy: StandingPolicyGrant['policy']) {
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
    const [connections, reminders, timers, lists] = await Promise.all([
      this.connections(owner), this.personal.grantTargets('create-reminder'),
      this.personal.grantTargets('create-timer'), this.personal.grantTargets('add-item'),
    ]);
    return {
      connections,
      echoes: reminders.targets,
      notificationDevices: reminders.targets,
      reminders: reminders.targets,
      timers: timers.targets,
      lists: lists.targets,
      complete: { reminders: reminders.complete, timers: timers.complete, lists: lists.complete },
      notice: GRANT_CONTEXT_NOTICE,
    };
  }

  list(owner: string) { return { grants: this.store.listPolicies(owner) }; }

  async policyState(owner: string, target: string, client?: string) {
    const reminders = await this.personal.grantTargets('create-reminder');
    if (!reminders.targets.some((item) => item.id === target)) throw new Error('Invalid Echo target');
    const state: {
      target: string;
      client?: string;
      masterDisabled: boolean;
      taskOverrides?: Record<EchoTask, string>;
    } = { target, masterDisabled: this.store.masterDisabled(owner, target) };
    if (client !== undefined) {
      if (!(await this.connections(owner)).some((connection) => connection.id === client)) throw new Error('Invalid connection');
      state.client = client;
      state.taskOverrides = {
        'create-reminder': this.store.taskOverride(owner, client, target, 'create-reminder') ?? 'inherit',
        'create-timer': this.store.taskOverride(owner, client, target, 'create-timer') ?? 'inherit',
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
    return this.store.replaceListGrant(owner, draft.client, { mode: draft.mode, targets: draft.targets }, this.now());
  }

  async updatePolicy(owner: string, body: unknown) {
    const input = policySchema.parse(body);
    if ('masterDisabled' in input) {
      const reminders = await this.personal.grantTargets('create-reminder');
      if (!reminders.targets.some((target) => target.id === input.target)) throw new Error('Invalid Echo target');
      this.store.setMasterDisabled(owner, input.target, input.masterDisabled, this.now());
      return { status: input.masterDisabled ? 'disabled' : 'enabled' };
    }
    if (!(await this.connections(owner)).some((connection) => connection.id === input.client)) throw new Error('Invalid connection');
    const taskTargets = await this.personal.grantTargets(input.task);
    if (!taskTargets.targets.some((target) => target.id === input.target)) throw new Error('Invalid task target');
    if (input.override === 'inherit') this.store.clearTaskOverride(owner, input.client, input.target, input.task as EchoTask, this.now());
    else this.store.setTaskOverride(owner, input.client, input.target, input.task, input.override, this.now());
    return { status: input.override };
  }

  revoke(owner: string, body: unknown) {
    const input = revokeSchema.parse(body);
    return this.store.revoke(owner, input.id, this.now());
  }
}
