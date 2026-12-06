import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { DeliveryError, type Delivery } from './events/delivery.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { type CatalogService, MAX_CHANGES } from './catalog-service.js';
import { PERMISSION_GROUPS, type Catalog } from './catalog.js';
import { findDevices, listDevices, MAX_FIND_TERMS, MAX_STATE_IDS, readStates } from './inventory.js';
import type { ApprovalInput } from './approval-gate.js';
import type { DeviceCommand, MutationService } from './mutation-service.js';
import type { TemperatureScale, ThermostatMode } from './thermostat.js';
import type { AlexaPort } from './ports.js';
import type { PersonalCommand, PersonalService } from './personal-service.js';
import type { SessionHealth } from './session-manager.js';
import { MAX_SPEECH_CHARS, type SpeechService } from './speech-service.js';
import type { ScheduledAnnouncementService } from './scheduled-announcement-service.js';
import type { AllEchoAnnouncementService } from './all-echo-announcement-service.js';
import type { StandingGrantAdmin } from './standing-grant-admin.js';
import type { StandingGrantStore } from './standing-grant-store.js';
import { ownerInventory } from './owner-inventory.js';
import type { ManagementService } from './management-service.js';
import { summarizeListItems, summarizeLists, summarizeReminders } from './lists-reminders.js';

export const MCP_PATH = '/mcp';
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

export type EventsApi = Pick<Delivery, 'eventTypes' | 'subscribe' | 'unsubscribe'>;

export interface HttpServerOptions {
  adapter: AlexaPort;
  sessionHealth: () => SessionHealth;
  authenticate: (request: IncomingMessage) => Promise<AuthInfo | undefined>;
  allowedOrigins: readonly string[];
  resourceMetadataUrl: string;
  maxBodyBytes?: number;
  // Handles every path other than the MCP endpoint (authorization server, metadata, sign-in).
  fallback?: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>;
  now?: () => Date;
  // Enables the device mutation tools. Omitted means the server is read-only.
  mutations?: MutationService;
  // Reads and, with owner approval, edits the private device catalog.
  catalog?: CatalogService;
  events?: EventsApi;
  // The caller's undecided approvals, for get_status. Omitted hides that part of the tool's answer.
  pendingApprovals?: (principal: string, now: Date) => Array<{ operation: string; requestedSecondsAgo: number; expiresInSeconds: number }>;
  // Speaks short texts on allowed Echo devices. Omitted means speech is off.
  speech?: SpeechService;
  scheduledAnnouncements?: ScheduledAnnouncementService;
  allEchoAnnouncements?: AllEchoAnnouncementService;
  management?: { grants: StandingGrantStore; admin: StandingGrantAdmin; catalog: CatalogService; service: ManagementService };
  ownerManagedSettings?: boolean;
  // Enables the read-only list and reminder tools (personal data, so opt-in).
  personalReads?: boolean;
  personal?: PersonalService;
  personalWrites?: boolean;
  urgentReasons?: readonly string[];
  // False hides the read tools (ACTION_POLICY query=deny). Defaults to true.
  readsAllowed?: boolean;
}

class BodyTooLarge extends Error {}

function readBody(request: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(request.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      reject(new BodyTooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new BodyTooLarge());
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', () => reject(new Error('Request read failed')));
  });
}

function send(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

const hasScope = (auth: AuthInfo | undefined, scope: string) => auth?.scopes.includes(scope) === true;

const MRTR_VERSION = '2026-07-28';
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// MRTR fields travel in the tools/call params; elicitation support is declared in the request `_meta`. A client on an
// older protocol revision cannot answer an MRTR input request, so it is treated as unable to elicit.
function approvalInputOf(body: unknown): ApprovalInput {
  const params = isRecord(body) && body.method === 'tools/call' && isRecord(body.params) ? body.params : {};
  const meta = isRecord(params._meta) ? params._meta : {};
  const version = meta['io.modelcontextprotocol/protocolVersion'];
  const capabilities = meta['io.modelcontextprotocol/clientCapabilities'];
  const elicitation = isRecord(capabilities) ? capabilities.elicitation : undefined;
  const canElicit = typeof version === 'string' && version >= MRTR_VERSION
    && isRecord(elicitation) && (Object.keys(elicitation).length === 0 || elicitation.form !== undefined);
  return { canElicit, requestState: params.requestState, inputResponses: params.inputResponses };
}

// Diagnostic for approval negotiation: key names and version strings only (never argument values or credentials),
// logged once per distinct shape so it cannot flood the log.
const seenShapes = new Set<string>();
const keysOf = (value: unknown): string => (isRecord(value) ? Object.keys(value).slice(0, 12).map((k) => k.slice(0, 48)).join('|') : '-');
const shortText = (value: unknown): string => (typeof value === 'string' ? value.replace(/[^\w.:/-]/g, '?').slice(0, 24) : '-');

function logClientShape(body: unknown, header: string | string[] | undefined, canElicit: boolean): void {
  if (!isRecord(body) || (body.method !== 'initialize' && body.method !== 'tools/call')) return;
  const params = isRecord(body.params) ? body.params : {};
  const meta = isRecord(params._meta) ? params._meta : {};
  const caps = body.method === 'initialize' ? params.capabilities : meta['io.modelcontextprotocol/clientCapabilities'];
  const elicitation = isRecord(caps) ? caps.elicitation : undefined;
  const shape = [
    `method=${body.method}`,
    `header=${shortText(Array.isArray(header) ? header[0] : header)}`,
    `version=${shortText(body.method === 'initialize' ? params.protocolVersion : meta['io.modelcontextprotocol/protocolVersion'])}`,
    `meta=${keysOf(meta)}`,
    `capabilities=${keysOf(caps)}`,
    `elicitation=${keysOf(elicitation)}`,
    `extensions=${keysOf(isRecord(caps) ? caps.extensions : undefined)}`,
    `params=${keysOf(params)}`,
    `canElicit=${canElicit}`,
  ].join(' ');
  if (seenShapes.has(shape) || seenShapes.size > 50) return;
  seenShapes.add(shape);
  console.log(`client-shape ${shape}`);
}

// Logs one value-free line per tool call (name, duration, outcome) so slow or unused tools can be seen.
function logToolCalls(server: McpServer): void {
  const original = server.registerTool.bind(server) as (name: string, config: unknown, handler: (...args: unknown[]) => unknown) => unknown;
  (server as unknown as { registerTool: typeof original }).registerTool = (name, config, handler) =>
    original(name, config, async (...args: unknown[]) => {
      const started = Date.now();
      let status = 'threw';
      try {
        const result = await handler(...args);
        status = isRecord(result) && result.isError ? 'error' : 'ok';
        return result;
      } finally {
        console.log(`tool-call name=${name} ms=${Date.now() - started} status=${status}`);
      }
    });
}

function buildMcpServer(options: HttpServerOptions, approval: ApprovalInput): McpServer {
  const server = new McpServer({ name: 'alexa-remote-mcp', version: '0.0.0' });
  logToolCalls(server);
  const now = () => (options.now ? options.now() : new Date());
  const asText = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
  const denied = () => ({
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify({ status: 'rejected', reason: 'missing_scope' }) }],
  });
  const clientCatalog = (): Catalog | undefined => {
    const catalog = options.catalog?.read();
    return catalog && new Map([...catalog].map(([id, entry]) => {
      const { room, floor, ...visible } = entry;
      void room;
      void floor;
      return [id, visible];
    }));
  };

  if (options.management) {
    const management = options.management;
    server.registerTool('get_management_settings', {
      description: 'Read owner management settings, including devices, connections and existing grants. The owner must separately enable View management settings for this verified connection. This permission never allows edits.',
    }, async (extra) => {
      const principal = extra.authInfo?.extra?.principal;
      const client = extra.authInfo?.clientId;
      if (!hasScope(extra.authInfo, 'read') || typeof principal !== 'string' || !client) return denied();
      try {
        if (!management.grants.canViewManagement(principal, client)) return denied();
        const revision = management.grants.policyRevision(principal, client, 'management-view');
        const [inventory, scope, speechPermissions] = await Promise.all([
          ownerInventory({ adapter: options.adapter, sessionHealth: options.sessionHealth, catalog: management.catalog,
            ...(options.personal ? { personal: options.personal } : {}) }),
          management.admin.scope(principal),
          management.admin.allSpeechPermissions(principal),
        ]);
        if (!management.grants.canViewManagement(principal, client)
          || management.grants.policyRevision(principal, client, 'management-view') !== revision) return denied();
        return asText({ inventory, ...scope, ...management.admin.list(principal), speechPermissions });
      } catch {
        return { isError: true, ...asText({ status: 'not_dispatched' }) };
      }
    });
    server.registerTool('get_effective_permissions', {
      description: 'Read the same per-device speech, volume, urgent, reminder, timer and scheduled-announcement settings and effective reasons shown in the owner console for one verified connection. The owner must enable View management settings.',
      inputSchema: { client: z.string().min(1).max(256) },
    }, async ({ client: subject }, extra) => {
      const principal = extra.authInfo?.extra?.principal;
      const client = extra.authInfo?.clientId;
      if (!hasScope(extra.authInfo, 'read') || typeof principal !== 'string' || !client) return denied();
      try {
        if (!management.grants.canViewManagement(principal, client)) return denied();
        const revision = management.grants.policyRevision(principal, client, 'management-view');
        const result = await management.admin.permissionMatrix(principal, subject);
        if (!management.grants.canViewManagement(principal, client)
          || management.grants.policyRevision(principal, client, 'management-view') !== revision) return denied();
        return asText(result);
      } catch { return { isError: true, ...asText({ status: 'not_dispatched' }) }; }
    });
    server.registerTool('update_managed_device_metadata', {
      description: 'Update only room, floor or description on a cataloged device within the owner-delegated metadata scope. This cannot change device permissions. Use an operationKey unique to this exact request; a retry will not repeat a change.',
      inputSchema: {
        target: z.string().min(1).max(256),
        patch: z.object({ room: z.string().max(100).optional(), floor: z.string().max(100).optional(),
          description: z.string().max(300).optional() }).strict(),
        operationKey: z.string().min(8).max(128),
      },
    }, async (input, extra) => {
      const principal = extra.authInfo?.extra?.principal;
      const client = extra.authInfo?.clientId;
      if (!hasScope(extra.authInfo, 'mutate') || typeof principal !== 'string' || !client) return denied();
      try {
        const reply = await management.service.editMetadata({ principal, client, operationKey: input.operationKey },
          { target: input.target, patch: input.patch });
        return { ...(['rejected', 'key_conflict', 'not_dispatched'].includes(reply.status) ? { isError: true } : {}), ...asText(reply) };
      } catch {
        return { isError: true, ...asText({ status: 'not_dispatched' }) };
      }
    });
    server.registerTool('request_catalog_settings_change', {
      description: 'Request an exact catalog change, including device restrictions and group rules, for the owner to review in the bridge. Only the owner can approve it; retry the identical request with the same operationKey after approval. Changes to the catalog since the review prevent the edit. A retry never replays an uncertain edit.',
      inputSchema: {
        set: z.record(z.string().min(1).max(256), z.unknown()).optional(),
        remove: z.array(z.string().min(1).max(256)).max(MAX_CHANGES).optional(),
        operationKey: z.string().min(8).max(128),
      },
    }, async (input, extra) => {
      const principal = extra.authInfo?.extra?.principal;
      const client = extra.authInfo?.clientId;
      if (!hasScope(extra.authInfo, 'mutate') || typeof principal !== 'string' || !client) return denied();
      try {
        const reply = await management.service.requestOwnerChange(
          { principal, client, operationKey: input.operationKey },
          { ...(input.set ? { set: input.set } : {}), ...(input.remove ? { remove: input.remove } : {}) },
        );
        return { ...(['rejected', 'key_conflict', 'not_dispatched'].includes(reply.status) ? { isError: true } : {}), ...asText(reply) };
      } catch { return { isError: true, ...asText({ status: 'not_dispatched' }) }; }
    });
    server.registerTool('request_speech_permission_change', {
      description: 'Change one connection and speaker speech permission within an owner-delegated scope, or request exact owner approval. Self-grants always need owner approval. Retry the identical request with the same operationKey; uncertain edits are never replayed.',
      inputSchema: {
        client: z.string().min(1).max(256), target: z.string().min(1).max(256),
        action: z.enum(['announce', 'volume', 'urgent']), mode: z.enum(['inherit', 'allow', 'ask', 'off']),
        revision: z.number().int().min(0), operationKey: z.string().min(8).max(128),
      },
    }, async (input, extra) => {
      const principal = extra.authInfo?.extra?.principal;
      const client = extra.authInfo?.clientId;
      if (!hasScope(extra.authInfo, 'mutate') || typeof principal !== 'string' || !client) return denied();
      try {
        const reply = await management.service.requestSpeechPermissionChange(
          { principal, client, operationKey: input.operationKey },
          { client: input.client, target: input.target, action: input.action, mode: input.mode, revision: input.revision },
        );
        return { ...(['rejected', 'key_conflict', 'not_dispatched'].includes(reply.status) ? { isError: true } : {}), ...asText(reply) };
      } catch { return { isError: true, ...asText({ status: 'not_dispatched' }) }; }
    });
    server.registerTool('request_target_grant_change', {
      description: 'Add or remove one target from a connection’s reminder/timer or scheduled-announcement standing grant within an owner-delegated scope, or request exact owner approval. Existing targets and recurrence are preserved. Retry the identical request with the same operationKey.',
      inputSchema: {
        client: z.string().min(1).max(256), target: z.string().min(1).max(256),
        policy: z.enum(['echo-notifications', 'scheduled-announcements']), allowed: z.boolean(),
        revision: z.number().int().min(0), operationKey: z.string().min(8).max(128),
      },
    }, async (input, extra) => {
      const principal = extra.authInfo?.extra?.principal;
      const client = extra.authInfo?.clientId;
      if (!hasScope(extra.authInfo, 'mutate') || typeof principal !== 'string' || !client) return denied();
      try {
        const reply = await management.service.requestTargetGrantChange({ principal, client, operationKey: input.operationKey },
          { client: input.client, target: input.target, policy: input.policy, allowed: input.allowed, revision: input.revision });
        return { ...(['rejected', 'key_conflict', 'not_dispatched'].includes(reply.status) ? { isError: true } : {}), ...asText(reply) };
      } catch { return { isError: true, ...asText({ status: 'not_dispatched' }) }; }
    });
    server.registerTool('request_task_override_change', {
      description: 'Change one reminder or timer override on one Echo and connection within an owner-delegated scope, or request exact owner approval. Allow never creates a standing grant. Retry the identical request with the same operationKey.',
      inputSchema: {
        client: z.string().min(1).max(256), target: z.string().min(1).max(256),
        task: z.enum(['create-reminder', 'create-timer']), override: z.enum(['inherit', 'allow', 'ask', 'deny']),
        revision: z.number().int().min(0), operationKey: z.string().min(8).max(128),
      },
    }, async (input, extra) => {
      const principal = extra.authInfo?.extra?.principal;
      const client = extra.authInfo?.clientId;
      if (!hasScope(extra.authInfo, 'mutate') || typeof principal !== 'string' || !client) return denied();
      try {
        const reply = await management.service.requestTaskOverrideChange({ principal, client, operationKey: input.operationKey },
          { client: input.client, target: input.target, task: input.task, override: input.override, revision: input.revision });
        return { ...(['rejected', 'key_conflict', 'not_dispatched'].includes(reply.status) ? { isError: true } : {}), ...asText(reply) };
      } catch { return { isError: true, ...asText({ status: 'not_dispatched' }) }; }
    });
    server.registerTool('request_master_notification_change', {
      description: 'Request exact owner approval to enable or disable personal notifications globally on one Echo for all connections. This cannot be delegated. Retry the identical request with the same operationKey after owner approval.',
      inputSchema: {
        target: z.string().min(1).max(256), masterDisabled: z.boolean(), revision: z.number().int().min(0),
        operationKey: z.string().min(8).max(128),
      },
    }, async (input, extra) => {
      const principal = extra.authInfo?.extra?.principal;
      const client = extra.authInfo?.clientId;
      if (!hasScope(extra.authInfo, 'mutate') || typeof principal !== 'string' || !client) return denied();
      try {
        const reply = await management.service.requestMasterDisabledChange({ principal, client, operationKey: input.operationKey },
          { target: input.target, masterDisabled: input.masterDisabled, revision: input.revision });
        return { ...(['rejected', 'key_conflict', 'not_dispatched'].includes(reply.status) ? { isError: true } : {}), ...asText(reply) };
      } catch { return { isError: true, ...asText({ status: 'not_dispatched' }) }; }
    });
    server.registerTool('request_policy_grant_change', {
      description: 'Request exact owner approval for a connection’s complete reminder/timer, list-item or scheduled-announcement grant, including frozen targets and reminder recurrence. All means the current eligible snapshot, not future targets. Use policyRevisions and eligible targets from get_management_settings. Retry the identical request with the same operationKey.',
      inputSchema: {
        client: z.string().min(1).max(256), policy: z.enum(['echo-notifications', 'list-items', 'scheduled-announcements']),
        mode: z.enum(['ask', 'selected', 'all']), targets: z.array(z.string().min(1).max(256)).max(5000),
        recurring: z.boolean(), revision: z.number().int().min(0), operationKey: z.string().min(8).max(128),
      },
    }, async (input, extra) => {
      const principal = extra.authInfo?.extra?.principal;
      const client = extra.authInfo?.clientId;
      if (!hasScope(extra.authInfo, 'mutate') || typeof principal !== 'string' || !client) return denied();
      try {
        const reply = await management.service.requestPolicyGrantChange({ principal, client, operationKey: input.operationKey },
          { client: input.client, policy: input.policy, mode: input.mode, targets: input.targets,
            recurring: input.recurring, revision: input.revision });
        return { ...(['rejected', 'key_conflict', 'not_dispatched'].includes(reply.status) ? { isError: true } : {}), ...asText(reply) };
      } catch { return { isError: true, ...asText({ status: 'not_dispatched' }) }; }
    });
    server.registerTool('request_assistant_labels_change', {
      description: 'Request exact owner approval to change the descriptive assistant labels on one verified connection. Labels do not identify callers or change permissions. Retry with the same operationKey after approval.',
      inputSchema: {
        client: z.string().min(1).max(256), labels: z.array(z.string().min(1).max(80)).max(25),
        revision: z.number().int().min(0), operationKey: z.string().min(8).max(128),
      },
    }, async (input, extra) => {
      const principal = extra.authInfo?.extra?.principal;
      const client = extra.authInfo?.clientId;
      if (!hasScope(extra.authInfo, 'mutate') || typeof principal !== 'string' || !client) return denied();
      try {
        const reply = await management.service.requestAssistantLabelsChange({ principal, client, operationKey: input.operationKey },
          { client: input.client, labels: input.labels, revision: input.revision });
        return { ...(['rejected', 'key_conflict', 'not_dispatched'].includes(reply.status) ? { isError: true } : {}), ...asText(reply) };
      } catch { return { isError: true, ...asText({ status: 'not_dispatched' }) }; }
    });
  }

  if (options.readsAllowed !== false) {
    server.registerTool(
      'list_devices',
      { description: 'List every smart-home device with stable IDs and declared capabilities. Large and slow: to act on one device, use find_device with several hints instead. Read-only.' },
      async (extra) => {
        if (!hasScope(extra.authInfo, 'read')) return denied();
        return asText(await listDevices(options.adapter, options.sessionHealth(), now(), clientCatalog()));
      },
    );

    server.registerTool(
      'get_status',
      { description: 'Alexa session health and the user\'s approvals that are still waiting (no personal content). Read-only: it cannot approve anything. Use after an approval or session-attention notification.' },
      async (extra) => {
        if (!hasScope(extra.authInfo, 'read')) return denied();
        const principal = extra.authInfo?.extra?.principal;
        const pending = typeof principal === 'string' && options.pendingApprovals ? options.pendingApprovals(principal, now()) : [];
        try {
          const personalPending = typeof principal === 'string' && options.personal ? options.personal.pendingOwnerReviewCount(principal) : undefined;
          return asText({
            session: options.sessionHealth(), pendingApprovals: pending,
            ...(personalPending !== undefined ? { personalApprovalsWaiting: personalPending } : {}),
            ...(personalPending && options.personal?.ownerReviewPage() ? { personalApprovalPage: options.personal.ownerReviewPage() } : {}),
          });
        } catch { return { isError: true, ...asText({ status: 'unavailable' }) }; }
      },
    );

    server.registerTool(
      'find_device',
      {
        description: 'Find devices by name, room, kind or the owner\'s notes, and get only the best matches with their IDs. Much faster than list_devices; prefer it. Give several hints at once (for example ["boiler", "water", "heater"] or ["office", "west", "shutter"]): the more hints, the better the match. Read-only.',
        inputSchema: {
          terms: z.array(z.string().min(1).max(64)).min(1).max(MAX_FIND_TERMS),
          limit: z.number().int().min(1).max(20).optional(),
        },
      },
      async ({ terms, limit }, extra) => {
        if (!hasScope(extra.authInfo, 'read')) return denied();
        return asText(await findDevices(options.adapter, options.sessionHealth(), terms, limit ?? 8, now(), clientCatalog()));
      },
    );

    server.registerTool(
      'get_device_state',
      {
        description: 'Read current state for up to 25 devices. Stale or missing values are marked, never presented as current.',
        inputSchema: { ids: z.array(z.string().min(1).max(256)).min(1).max(MAX_STATE_IDS) },
      },
      async ({ ids }, extra) => {
        if (!hasScope(extra.authInfo, 'read')) return denied();
        return asText(await readStates(options.adapter, options.sessionHealth(), ids, now(), undefined, clientCatalog()));
      },
    );
  }

  const catalog = options.catalog;
  if (catalog) {
    if (options.readsAllowed !== false) {
      server.registerTool(
        'get_device_catalog',
        { description: 'Read the owner\'s device catalog: per-device category, permission group, traits and notes. Read-only.' },
        async (extra) => {
          if (!hasScope(extra.authInfo, 'read')) return denied();
          return asText({ version: 1, groups: PERMISSION_GROUPS, devices: Object.fromEntries([...(clientCatalog() ?? [])].filter(([, entry]) => !entry.disabled)) });
        },
      );
    }
    server.registerTool(
      'update_device_catalog',
      {
        description: options.ownerManagedSettings || options.management
          ? 'Unavailable while owner-managed settings are enabled. Ask the owner to change settings in the bridge; delegated metadata edits use update_managed_device_metadata.'
          : `Add, change or remove device catalog entries (at most ${MAX_CHANGES} per call). Every edit needs the owner's approval before it is saved. Entry: {category, group?, operations?, disabled?, groupKind?, members?, description?}. operations overrides the mode per operation (power_on, power_off, brightness, open, close, stop, step) with allow, approve or deny.`,
        inputSchema: {
          set: z.record(z.string().min(1).max(256), z.unknown()).optional(),
          remove: z.array(z.string().min(1).max(256)).max(MAX_CHANGES).optional(),
        },
      },
      async (input: { set?: Record<string, unknown> | undefined; remove?: string[] | undefined }, extra) => {
        if (!hasScope(extra.authInfo, 'mutate')) return denied();
        if (options.ownerManagedSettings || options.management) return { isError: true, ...asText({ status: 'rejected', reason: 'owner_management_required' }) };
        const principal = extra.authInfo?.extra?.principal;
        if (typeof principal !== 'string') return denied();
        const reply = await catalog.update(
          { principal, client: extra.authInfo?.clientId ?? 'unknown' },
          { ...(input.set ? { set: input.set } : {}), ...(input.remove ? { remove: input.remove } : {}) },
          approval,
        );
        if (reply.status === 'approval_required' && reply.approval) {
          return { resultType: 'input_required', ...reply.approval } as never;
        }
        return { ...(reply.status === 'saved' ? {} : { isError: true }), ...asText(reply) };
      },
    );
  }

  const speech = options.speech;
  if (options.personalReads && options.readsAllowed !== false) {
    server.registerTool(
      'list_lists',
      { description: 'List the owner\'s Alexa lists (shopping, to-do and others) with ids and active item counts. Read-only.' },
      async (extra) => {
        if (!hasScope(extra.authInfo, 'read')) return denied();
        try { return asText({ lists: summarizeLists(await options.adapter.lists()) }); } catch { return { isError: true, ...asText({ status: 'unavailable' }) }; }
      },
    );
    server.registerTool(
      'get_list_items',
      {
        description: 'Read the items of one Alexa list by id from list_lists. Read-only.',
        inputSchema: { listId: z.string().min(1).max(256), limit: z.number().int().min(1).max(100).optional() },
      },
      async ({ listId, limit }, extra) => {
        if (!hasScope(extra.authInfo, 'read')) return denied();
        try { return asText({ items: summarizeListItems(await options.adapter.listItems(listId, limit ?? 50), limit ?? 50) }); } catch { return { isError: true, ...asText({ status: 'unavailable' }) }; }
      },
    );
    server.registerTool(
      'list_reminders',
      { description: 'List the owner\'s Alexa reminders, alarms and timers: type, label, status and time. Reminder repeat rules are included when recognized; next occurrence is unknown without a proven source field. Read-only.' },
      async (extra) => {
        if (!hasScope(extra.authInfo, 'read')) return denied();
        try { return asText({ reminders: summarizeReminders(await options.adapter.reminders()) }); } catch { return { isError: true, ...asText({ status: 'unavailable' }) }; }
      },
    );
  }
  const personal = options.personal;
  if (personal && (options.personalWrites !== false || (options.personalReads && options.readsAllowed !== false))) {
    server.registerTool(
      'list_notification_devices',
      { description: 'List the online, explicitly allowed Echo targets for personal notifications using opaque references.' },
      async (extra) => {
        const read = options.personalReads && options.readsAllowed !== false && hasScope(extra.authInfo, 'read');
        const write = options.personalWrites !== false && hasScope(extra.authInfo, 'mutate');
        if ((!read && !write) || typeof extra.authInfo?.extra?.principal !== 'string') return denied();
        try { return asText({ devices: await personal.notificationDevices() }); }
        catch { return { isError: true, ...asText({ status: 'unavailable' }) }; }
      },
    );
  }
  if (personal && options.personalReads && options.readsAllowed !== false) {
    const registerRead = (name: string, description: string, shape: z.ZodRawShape, read: (input: Record<string, unknown>, context: { principal: string; client: string }) => Promise<unknown>) =>
      server.registerTool(name, { description, inputSchema: shape, annotations: { readOnlyHint: true, destructiveHint: false } },
        async (input: Record<string, unknown>, extra) => {
          const principal = extra.authInfo?.extra?.principal;
          if (!hasScope(extra.authInfo, 'read') || typeof principal !== 'string') return denied();
          try { return asText(await read(input, { principal, client: extra.authInfo?.clientId ?? '' })); }
          catch { return { isError: true, ...asText({ status: 'unavailable' }) }; }
        });
    const deviceId = z.string().length(64);
    const id = z.string().min(1).max(256);
    const limit = z.number().int().min(1).max(100).optional();
    registerRead('list_timers', 'Read at most 50 timers on one allowed Echo. Timing and names are included when available; bounded absence does not prove a failed write.',
      { deviceId }, (input) => personal.timers(String(input.deviceId)));
    registerRead('get_timer', 'Read one timer by its exact ID on the allowed Echo, not by matching its name.',
      { deviceId, id }, (input) => personal.notification(String(input.deviceId), String(input.id), 'Timer'));
    registerRead('list_device_reminders', 'Read at most 50 reminders on one allowed Echo, excluding timers and alarms. Recognized native repeat rules include their timezone; the next occurrence is unknown unless Alexa provides a proven next-time field.',
      { deviceId }, (input) => personal.deviceReminders(String(input.deviceId)));
    registerRead('get_reminder', 'Read one reminder by exact ID on the allowed Echo. Local time is not silently interpreted as UTC; recurring next time is reported unknown unless Alexa provides a proven source field.',
      { deviceId, id }, (input) => personal.notification(String(input.deviceId), String(input.id), 'Reminder'));
    registerRead('inspect_reminder_version', 'Inspect only the shape of the version field on one exact reminder. Returns no version value or reminder content; does not inspect HTTP headers or establish conditional-write support.',
      { deviceId, id }, (input) => personal.reminderVersionDiagnostic(String(input.deviceId), String(input.id)));
    registerRead('inspect_list_inventory', 'Read list inventory and report only aggregate validation shapes and counts; returns no list names, IDs or contents.',
      {}, () => personal.listInventoryDiagnostic());
    registerRead('list_managed_lists', 'Read bounded list inventory with available type/version metadata. Existing list_lists remains unchanged.',
      { limit }, (input) => personal.managementLists(typeof input.limit === 'number' ? input.limit : 50));
    registerRead('get_list', 'Read one Alexa list by exact ID, with available management metadata.',
      { listId: id }, (input) => personal.managementList(String(input.listId)));
    registerRead('get_managed_list_items', 'Experimental, source-only and not live-verified: read one page of list items. Opaque continuations bind owner, OAuth connection and list; they expire within five minutes and may be invalidated by restart or capacity. At most 10 pages or 1,000 items; no consistent snapshot.',
      { listId: id, limit, cursor: z.string().length(43).optional() }, (input, context) =>
        personal.managementItemsPage(context, String(input.listId), typeof input.limit === 'number' ? input.limit : 50,
          typeof input.cursor === 'string' ? input.cursor : undefined));
    registerRead('get_list_item', 'Experimental, source-only and not live-verified: read one exact list/item reference within at most 10 pages and 1,000 items; unavailable does not prove deletion.',
      { listId: id, itemId: id }, (input) => personal.managementItemPaginated(String(input.listId), String(input.itemId)));
  }
  if (personal && options.personalWrites !== false) {
    server.registerTool(
      'get_personal_approval_status',
      {
        description: 'Check the owner-web approval state for your own operation key without sending anything to Alexa.',
        inputSchema: { operationKey: z.string().min(8).max(128) },
      },
      async ({ operationKey }, extra) => {
        const principal = extra.authInfo?.extra?.principal;
        if (!hasScope(extra.authInfo, 'mutate') || typeof principal !== 'string' || !extra.authInfo?.clientId) return denied();
        try { return asText({ status: personal.ownerReviewStatus({ principal, client: extra.authInfo.clientId, operationKey }) }); }
        catch { return { isError: true, ...asText({ status: 'unavailable' }) }; }
      },
    );
    const registerPersonal = (name: string, description: string, shape: z.ZodRawShape, command: (input: Record<string, unknown>) => PersonalCommand) =>
      server.registerTool(name, {
        description,
        inputSchema: {
          ...shape,
          operationKey: z.string().min(8).max(128).describe('Unique key for this exact request; reuse it to avoid duplicate writes.'),
          approvalChannel: z.enum(['mcp', 'web']).optional().describe('Prefer MCP approval; choose web to explicitly use the authenticated owner-page alternative.'),
          approvalId: z.string().max(2048).optional().describe('Signed ID from confirmation_required; use only after asking the user and receiving their own answer.'),
          confirmed: z.boolean().optional().describe('The user answer to a signed confirmation request, never authorization by itself.'),
        },
      }, async (input: Record<string, unknown>, extra) => {
        if (!hasScope(extra.authInfo, 'mutate')) return denied();
        const principal = extra.authInfo?.extra?.principal;
        if (typeof principal !== 'string' || !extra.authInfo?.clientId) return denied();
        const reply = await personal.execute(
          { principal, client: extra.authInfo.clientId, operationKey: String(input.operationKey) },
          command(input),
          { ...approval, ...(input.approvalChannel === 'web' ? { channel: 'web' as const } : {}),
            confirmation: { approvalId: input.approvalId, confirmed: input.confirmed } },
        );
        if (reply.status === 'approval_required' && reply.approval) {
          return { resultType: 'input_required', ...reply.approval } as never;
        }
        const failed = reply.status === 'rejected' || reply.status === 'key_conflict' || reply.status === 'not_dispatched';
        return { ...(failed ? { isError: true } : {}), ...asText(reply) };
      });
    const listId = z.string().min(1).max(256);
    const itemId = z.string().min(1).max(256);
    const reminderRepeat = z.discriminatedUnion('pattern', [
      z.object({ pattern: z.literal('daily') }).strict(),
      z.object({ pattern: z.literal('weekdays') }).strict(),
      z.object({
        pattern: z.literal('weekly'),
        weekdays: z.array(z.enum(['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'])).min(1).max(7),
      }).strict(),
    ]);
    const unverified = 'Requires exact-operation approval: native MCP when supported, signed chat confirmation only when explicitly enabled, or the authenticated owner-page alternative. Repeat the same operationKey and exact request only after approval. Accepted is not live verification; unknown must not be retried automatically.';
    const echoGrant = 'A matching owner-approved standing grant may replace per-action approval only for its owner, authenticated connection and exact Echo target, subject to existing allowlists/capabilities, task overrides and master Disabled. Without a matching grant, use exact-request approval. Repeating reminders require separate explicit grant permission.';
    const listGrant = 'A matching owner-approved standing grant may replace per-action approval only for its owner, authenticated connection and exact list ID. Without a matching grant, use exact-request approval.';
    const grantOutcome = 'The grant does not satisfy confirmation the client or Alexa may still require. Accepted is not verified; unknown must not be retried automatically.';
    registerPersonal(
      'create_list', `Create a custom Alexa list. ${unverified}`,
      { name: z.string().min(1).max(100) },
      (input) => ({ kind: 'create-list', name: String(input.name) }),
    );
    registerPersonal(
      'delete_list', `Delete a custom Alexa list and its contents, if an upstream version is available. ${unverified}`,
      { listId }, (input) => ({ kind: 'delete-list', listId: String(input.listId) }),
    );
    server.registerTool(
      'rename_list',
      {
        description: 'Report that renaming an Alexa list is unavailable; no safe consumer route has been established.',
        inputSchema: { listId, name: z.string().min(1).max(100) },
      },
      async (_input, extra) => {
        if (!hasScope(extra.authInfo, 'mutate') || typeof extra.authInfo?.extra?.principal !== 'string') return denied();
        return { isError: true, ...asText({ status: 'unsupported', reason: 'route_not_established' }) };
      },
    );
    registerPersonal(
      'add_list_item', `Add an item to an Alexa list. ${listGrant} ${grantOutcome}`,
      { listId, text: z.string().min(1).max(200) },
      (input) => ({ kind: 'add-item', listId: String(input.listId), text: String(input.text) }),
    );
    registerPersonal(
      'update_list_item', `Change the text or completion state of an item using its current upstream version. ${unverified}`,
      { listId, itemId, text: z.string().min(1).max(200).optional(), completed: z.boolean().optional() },
      (input) => ({
        kind: 'update-item', listId: String(input.listId), itemId: String(input.itemId),
        ...(typeof input.text === 'string' ? { text: input.text } : {}),
        ...(typeof input.completed === 'boolean' ? { completed: input.completed } : {}),
      }),
    );
    registerPersonal(
      'delete_list_item', `Delete an item using its current upstream version. ${unverified}`,
      { listId, itemId }, (input) => ({ kind: 'delete-item', listId: String(input.listId), itemId: String(input.itemId) }),
    );
    registerPersonal(
      'create_reminder', `Create a one-time reminder on an allowed Echo. Supply an ISO timestamp with offset matching the IANA timezone. Optional intent defaults to direct; proactive-copy is client-declared and presence is client-delegated, not bridge-verified. Proactive copies are limited to 09:00 inclusive through before midnight in Asia/Jerusalem; missing grants, invalid schedules or unavailable targets are skipped without approval. The normal reminder remains the client's responsibility and is never changed by the bridge. Optional repeat patterns (daily, weekdays, or weekly with selected ISO weekdays MO-SU) are schema-recognized but currently unavailable: the pinned library does not establish a safe contract for this protected create route. Proactive repeating copies are skipped; direct repeating requests are rejected without approval or dispatch. ` +
        `${echoGrant} ${grantOutcome}`,
      {
        deviceId: z.string().length(64), when: z.string().min(20).max(25),
        timeZone: z.string().min(1).max(128), label: z.string().min(1).max(200), repeat: reminderRepeat.optional(),
        intent: z.enum(['direct', 'proactive-copy']).optional(),
      },
      (input) => {
        const repeat = input.repeat === undefined ? undefined : reminderRepeat.parse(input.repeat);
        return {
          kind: 'create-reminder', deviceId: String(input.deviceId), when: String(input.when),
          timeZone: String(input.timeZone), label: String(input.label), ...(repeat ? { repeat } : {}),
          ...(input.intent === 'direct' || input.intent === 'proactive-copy' ? { intent: input.intent } : {}),
        };
      },
    );
    registerPersonal(
      'create_timer', `Start a timer on an allowed Echo for 1 second to 24 hours using a constrained English command. Optional names use 1–3 alphabetic words (at most 40 characters), excluding command/reserved words. Only en-US is supported; named timers remain experimental. Alexa may announce confirmation. ${echoGrant} ${grantOutcome}`,
      { deviceId: z.string().length(64), durationSeconds: z.number().int().min(1).max(86_400), label: z.string().max(40).optional(), locale: z.string().min(2).max(16).optional() },
      (input) => ({ kind: 'create-timer', deviceId: String(input.deviceId), durationSeconds: Number(input.durationSeconds),
        label: typeof input.label === 'string' ? input.label : '', ...(typeof input.locale === 'string' ? { locale: input.locale } : {}) }),
    );
    const unsupportedNotification = (name: string, description: string) => server.registerTool(
      name, { description, inputSchema: { id: z.string().min(1).max(256) } },
      async (_input, extra) => {
        if (!hasScope(extra.authInfo, 'mutate') || typeof extra.authInfo?.extra?.principal !== 'string') return denied();
        return { isError: true, ...asText({ status: 'unsupported', reason: 'safe_route_not_established' }) };
      },
    );
    unsupportedNotification('update_reminder', 'Report that modifying a reminder is unavailable; conditional writes are not established.');
    unsupportedNotification('cancel_reminder', 'Report that cancelling a reminder occurrence is unavailable; conditional writes are not established.');
    unsupportedNotification('delete_reminder', 'Report that deleting a reminder is unavailable; conditional writes are not established.');
    unsupportedNotification('stop_reminder', 'Report that stopping a sounding reminder is unavailable; it will not be deleted or cancelled instead.');
    unsupportedNotification('update_timer', 'Report that modifying a timer is unavailable.');
    unsupportedNotification('cancel_timer', 'Report that cancelling a timer is unavailable; deletion is not substituted.');
    unsupportedNotification('pause_timer', 'Report that pausing a timer is unavailable.');
    unsupportedNotification('delete_timer', 'Report that deleting a timer is unavailable; safe conditional deletion is not established.');
    unsupportedNotification('stop_timer', 'Report that stopping a sounding timer is unavailable; it will not be deleted, cancelled or paused instead.');
  }
  if (speech) {
    if (options.allEchoAnnouncements) {
      const allEcho = options.allEchoAnnouncements;
      server.registerTool('announce_all_echoes', {
        description: 'Request one announcement to the exact eligible individual Echo speakers, excluding groups such as Everywhere. Review included and excluded speakers with the owner, who must approve in the bridge. Retry the same text and operationKey after approval. Alexa acceptance is not confirmed playback; uncertain sends are not replayed.',
        inputSchema: { text: z.string().min(1).max(MAX_SPEECH_CHARS), operationKey: z.string().min(8).max(128) },
      }, async (input, extra) => {
        const principal = extra.authInfo?.extra?.principal;
        if (!hasScope(extra.authInfo, 'mutate') || typeof principal !== 'string' || !extra.authInfo?.clientId) return denied();
        try {
          const result = await allEcho.announce({ principal, client: extra.authInfo.clientId, operationKey: input.operationKey }, input.text);
          return { ...(['rejected', 'key_conflict', 'not_dispatched'].includes(result.status) ? { isError: true } : {}), ...asText(result) };
        } catch { return { isError: true, ...asText({ status: 'not_dispatched' }) }; }
      });
    }
    if (options.scheduledAnnouncements) {
      const scheduled = options.scheduledAnnouncements;
      server.registerTool('schedule_announcement', {
        description: 'Schedule one ordinary announcement on a named speaker or group, or Everywhere. Supply an ISO timestamp with offset and a unique operationKey. The bridge checks owner approval or the separate scheduled-announcement grant at delivery; accepted is not confirmed playback. Retrying the same key never replays.',
        inputSchema: {
          text: z.string().min(1).max(MAX_SPEECH_CHARS),
          destination: z.string().min(1).max(128),
          dueAt: z.string().min(1).max(40),
          operationKey: z.string().min(8).max(128),
        },
      }, async (input, extra) => {
        const principal = extra.authInfo?.extra?.principal;
        if (!hasScope(extra.authInfo, 'mutate') || typeof principal !== 'string' || !extra.authInfo?.clientId) return denied();
        try {
          const result = await scheduled.schedule({ principal, client: extra.authInfo.clientId, operationKey: input.operationKey }, input);
          return { ...(['rejected', 'key_conflict'].includes(result.status) ? { isError: true } : {}), ...asText(result) };
        } catch { return { isError: true, ...asText({ status: 'not_dispatched' }) }; }
      });
      server.registerTool('get_scheduled_announcement_status', {
        description: 'Check the outcome of your scheduled announcement by its original operation key. Accepted does not confirm audible playback.',
        inputSchema: { operationKey: z.string().min(8).max(128) },
      }, async (input, extra) => {
        const principal = extra.authInfo?.extra?.principal;
        if (!hasScope(extra.authInfo, 'mutate') || typeof principal !== 'string' || !extra.authInfo?.clientId) return denied();
        return asText(scheduled.status({ principal, client: extra.authInfo.clientId, operationKey: input.operationKey }));
      });
    }
    const urgentHint = options.urgentReasons?.length
      ? `Only for something time-critical with significant impact. Allowed values: ${options.urgentReasons.join(', ')}. A listed reason sends the message without asking the owner, who is notified. Leave empty otherwise.`
      : 'Not used.';
    if (options.readsAllowed !== false) {
      server.registerTool(
        'list_speakers',
        { description: 'List the Echo devices the agent may speak on (names and whether they are online). Read-only.' },
        async (extra) => {
          if (!hasScope(extra.authInfo, 'read')) return denied();
          return asText({ speakers: await speech.speakers() });
        },
      );
      server.registerTool(
        'get_volume',
        {
          description: 'Read the current volume of one Echo from list_speakers, as an Alexa level 0-10. Read-only; the value may be slightly out of date, and unavailable means Alexa did not report one.',
          inputSchema: { device: z.string().min(1).max(128) },
        },
        async (input: { device: string }, extra) => {
          if (!hasScope(extra.authInfo, 'read')) return denied();
          const principal = extra.authInfo?.extra?.principal;
          if (typeof principal !== 'string') return denied();
          const reply = await speech.getVolume({ principal, client: extra.authInfo?.clientId ?? 'unknown' }, { device: input.device });
          return { ...(reply.status === 'ok' ? {} : { isError: true }), ...asText(reply) };
        },
      );
    }
    server.registerTool(
      'speak',
      {
        description: `Say a short plain text (at most ${MAX_SPEECH_CHARS} characters, no markup) on an Echo: mode speak uses one device, mode announce uses one or more. Use names from list_speakers. The owner may need to approve the exact text first. A reply of accepted means Alexa took the request, not that anyone heard it.`,
        inputSchema: {
          text: z.string().min(1).max(MAX_SPEECH_CHARS),
          mode: z.enum(['speak', 'announce']),
          devices: z.array(z.string().min(1).max(128)).min(1).max(10),
          approvalId: z.string().max(2048).optional().describe('From a confirmation_required reply. Only repeat the call with it after the user has said yes themselves.'),
          confirmed: z.boolean().optional().describe('true only if the user explicitly said yes; false if they said no.'),
          reason: z.string().max(32).optional().describe(urgentHint),
        },
      },
      async (input: { text: string; mode: 'speak' | 'announce'; devices: string[]; approvalId?: string | undefined; confirmed?: boolean | undefined; reason?: string | undefined }, extra) => {
        if (!hasScope(extra.authInfo, 'mutate')) return denied();
        const principal = extra.authInfo?.extra?.principal;
        if (typeof principal !== 'string') return denied();
        const reply = await speech.say(
          { principal, client: extra.authInfo?.clientId ?? 'unknown' },
          { text: input.text, mode: input.mode, devices: input.devices, ...(input.reason ? { reason: input.reason } : {}) },
          { ...approval, confirmation: { approvalId: input.approvalId, confirmed: input.confirmed } },
        );
        if (reply.status === 'approval_required' && reply.approval) {
          return { resultType: 'input_required', ...reply.approval } as never;
        }
        const failed = reply.status === 'rejected' || reply.status === 'not_dispatched' || reply.status === 'failed';
        return { ...(failed ? { isError: true } : {}), ...asText(reply) };
      },
    );
    server.registerTool(
      'set_volume',
      {
        description: 'Set one Echo from list_speakers to an Alexa volume level (0-10, e.g. 7 for "Alexa, volume 7"), capped by the server. Use levelAlexa, not the legacy level field. The owner may need to approve first. Accepted means Alexa took the request, not that the volume changed.',
        inputSchema: {
          device: z.string().min(1).max(128),
          levelAlexa: z.number().int().min(0).max(10).optional().describe('Preferred: Alexa voice volume from 0 to 10. Supply exactly one of levelAlexa or level.'),
          level: z.number().int().min(0).max(100).optional().describe('Legacy volume from 0 to 100. Do not combine with levelAlexa.'),
          approvalId: z.string().max(2048).optional().describe('From a confirmation_required reply. Only repeat the call with it after the user has said yes themselves.'),
          confirmed: z.boolean().optional().describe('true only if the user explicitly said yes; false if they said no.'),
        },
      },
      async (input: { device: string; levelAlexa?: number | undefined; level?: number | undefined; approvalId?: string | undefined; confirmed?: boolean | undefined }, extra) => {
        if (!hasScope(extra.authInfo, 'mutate')) return denied();
        const principal = extra.authInfo?.extra?.principal;
        if (typeof principal !== 'string') return denied();
        if ((input.levelAlexa === undefined) === (input.level === undefined)) {
          return { isError: true, ...asText({ status: 'rejected', reason: 'specify_one_volume_level' }) };
        }
        const reply = await speech.setVolume(
          { principal, client: extra.authInfo?.clientId ?? 'unknown' },
          { device: input.device, level: input.levelAlexa === undefined ? input.level : input.levelAlexa * 10 },
          { ...approval, confirmation: { approvalId: input.approvalId, confirmed: input.confirmed } },
        );
        if (reply.status === 'approval_required' && reply.approval) {
          return { resultType: 'input_required', ...reply.approval } as never;
        }
        const failed = reply.status === 'rejected' || reply.status === 'not_dispatched' || reply.status === 'failed';
        return { ...(failed ? { isError: true } : {}), ...asText({ ...reply, ...(reply.level === undefined ? {} : { levelAlexa: reply.level / 10 }) }) };
      },
    );
  }

  const mutations = options.mutations;
  if (mutations) {
    const idSchema = z.string().min(1).max(256);
    const keySchema = z.string().min(8).max(128).optional();
    // Approval normally goes through an MRTR elicitation. Only for devices the owner opted in, a client that cannot elicit
    // relays the user's answer with approvalId and confirmed; the server still checks the signed, single-use, expiring id.
    const confirmationShape = {
      approvalId: z.string().max(2048).optional().describe('From a confirmation_required reply. Only repeat the call with it after the user has said yes themselves.'),
      confirmed: z.boolean().optional().describe('true only if the user explicitly said yes; false if they said no.'),
    };
    const register = (
      name: string,
      description: string,
      shape: z.ZodRawShape,
      toCommand: (input: Record<string, unknown>) => DeviceCommand | undefined,
    ) => server.registerTool(name, { description, inputSchema: { ...shape, ...confirmationShape } }, async (input: Record<string, unknown>, extra) => {
      if (!hasScope(extra.authInfo, 'mutate')) return denied();
      const principal = extra.authInfo?.extra?.principal;
      if (typeof principal !== 'string') return denied();
      const command = toCommand(input);
      if (!command) return { isError: true, ...asText({ status: 'rejected', reason: 'invalid_arguments' }) };
      const operationKey = typeof input.operationKey === 'string' ? input.operationKey : undefined;
      const reply = await mutations.execute(
        { principal, client: extra.authInfo?.clientId ?? 'unknown', ...(operationKey ? { operationKey } : {}) },
        String(input.id),
        command,
        { ...approval, confirmation: { approvalId: input.approvalId, confirmed: input.confirmed } },
      );
      if (reply.status === 'approval_required' && reply.approval) {
        return { resultType: 'input_required', ...reply.approval } as never;
      }
      const failed = reply.status === 'rejected' || reply.status === 'key_conflict' || reply.status === 'not_dispatched';
      return { ...(failed ? { isError: true } : {}), ...asText(reply) };
    });

    register(
      'light_turn_on',
      'Turn on one light. Reports accepted, verified or unknown honestly.',
      { id: idSchema, operationKey: keySchema },
      () => ({ kind: 'power', on: true }),
    );
    register(
      'light_turn_off',
      'Turn off one light. Reports accepted, verified or unknown honestly.',
      { id: idSchema, operationKey: keySchema },
      () => ({ kind: 'power', on: false }),
    );
    register(
      'light_set_brightness',
      'Set brightness (0-100) of one dimmable light.',
      { id: idSchema, brightness: z.number().int().min(0).max(100), operationKey: keySchema },
      (input) => ({ kind: 'brightness', level: Number(input.brightness) }),
    );
    register(
      'thermostat_set_temperature',
      'Set a thermostat setpoint with owner approval. Supply either temperature, or both lower and upper for a dual-setpoint thermostat. The current mode and advertised limits are checked; the fallback is 10–30 Celsius (50–86 Fahrenheit) when limits are unavailable. This does not change mode.',
      {
        id: idSchema,
        scale: z.enum(['CELSIUS', 'FAHRENHEIT']),
        temperature: z.number().optional(),
        lower: z.number().optional(),
        upper: z.number().optional(),
        operationKey: keySchema,
      },
      (input) => {
        const scale = input.scale as TemperatureScale;
        if (typeof input.temperature === 'number' && input.lower === undefined && input.upper === undefined) {
          return { kind: 'temperature', scale, temperature: input.temperature };
        }
        if (input.temperature === undefined && typeof input.lower === 'number' && typeof input.upper === 'number') {
          return { kind: 'temperature', scale, lower: input.lower, upper: input.upper };
        }
        return undefined;
      },
    );
    register(
      'thermostat_set_mode',
      'Set an advertised thermostat mode with owner approval. This does not change its setpoints.',
      { id: idSchema, mode: z.enum(['HEAT', 'COOL', 'AUTO', 'OFF', 'ECO']), operationKey: keySchema },
      (input) => ({ kind: 'thermostat_mode', mode: input.mode as ThermostatMode }),
    );
    register(
      'set_device_state',
      'Act on one device: on, off, open or close (shutters), or set_brightness. For a shutter that is moving, stop it with action=stop and moving=up or down (the direction it is travelling now; this steps in that direction, so the motor is never reversed). step_up and step_down move a shutter a short step. For TVs, AV activities and hubs: on/off, set_volume (0-100, only for devices with Alexa.Speaker), volume_up/volume_down by steps (1-10, for devices with Alexa.StepSpeaker), mute and unmute. Turning an AV activity on or off starts or ends that activity. The owner configures per device kind whether this is allowed, needs the owner\'s approval, or is refused.',
      {
        id: idSchema,
        action: z.enum(['on', 'off', 'open', 'close', 'stop', 'step_up', 'step_down', 'set_brightness', 'set_volume', 'volume_up', 'volume_down', 'mute', 'unmute']),
        moving: z.enum(['up', 'down']).optional().describe('Required for stop: the direction the shutter is moving right now.'),
        brightness: z.number().int().min(0).max(100).optional(),
        volume: z.number().int().min(0).max(100).optional().describe('Required for set_volume.'),
        steps: z.number().int().min(1).max(10).optional().describe('For volume_up and volume_down; defaults to 1.'),
        operationKey: keySchema,
      },
      (input) => {
        const steps = typeof input.steps === 'number' ? input.steps : 1;
        switch (input.action) {
          case 'on': return { kind: 'power', on: true };
          case 'off': return { kind: 'power', on: false };
          case 'open': return { kind: 'position', direction: 'open' };
          case 'close': return { kind: 'position', direction: 'close' };
          case 'step_up': return { kind: 'position', direction: 'step_up' };
          case 'step_down': return { kind: 'position', direction: 'step_down' };
          case 'stop':
            return input.moving === 'up' || input.moving === 'down' ? { kind: 'position', direction: input.moving === 'up' ? 'stop_up' : 'stop_down' } : undefined;
          case 'set_volume': return typeof input.volume === 'number' ? { kind: 'volume', level: input.volume } : undefined;
          case 'volume_up': return { kind: 'volume_step', steps };
          case 'volume_down': return { kind: 'volume_step', steps: -steps };
          case 'mute': return { kind: 'mute', muted: true };
          case 'unmute': return { kind: 'mute', muted: false };
          default: return typeof input.brightness === 'number' ? { kind: 'brightness', level: input.brightness } : undefined;
        }
      },
    );
  }

  if (options.events) registerEventMethods(server, options.events);

  return server;
}

const CALLBACK_ENDPOINT_ERROR = -32015;
const SUBSCRIBE_SCHEMA = z.object({
  method: z.literal('events/subscribe'),
  params: z.looseObject({
    name: z.string(),
    delivery: z.looseObject({ mode: z.string(), url: z.string(), secret: z.string() }),
    ttlMs: z.number().nullish(),
  }),
});
const UNSUBSCRIBE_SCHEMA = z.object({ method: z.literal('events/unsubscribe'), params: z.looseObject({ id: z.string() }) });
const LIST_SCHEMA = z.object({ method: z.literal('events/list'), params: z.looseObject({}).optional() });

// MCP Events: a client subscribes with a webhook, and the server later rings it (see src/events). The `events` capability is
// not among the SDK's typed ones, so it is passed through and the three methods are served on the low-level server.
function registerEventMethods(server: McpServer, events: EventsApi): void {
  server.server.registerCapabilities({ events: {} } as never);
  const clientOf = (extra: { authInfo?: AuthInfo | undefined }): string => {
    if (!hasScope(extra.authInfo, 'read') || !extra.authInfo?.clientId) {
      throw new McpError(ErrorCode.InvalidRequest, 'Event subscriptions need a signed-in client with the read scope.');
    }
    return extra.authInfo.clientId;
  };
  const failure = (error: unknown): never => {
    if (!(error instanceof DeliveryError)) throw error;
    const data = { reason: error.reason };
    throw new McpError(error.kind === 'invalid' ? ErrorCode.InvalidParams : CALLBACK_ENDPOINT_ERROR, error.message, data);
  };
  server.server.setRequestHandler(LIST_SCHEMA, (_request, extra) => {
    clientOf(extra);
    return { events: [...events.eventTypes()] } as never;
  });
  server.server.setRequestHandler(SUBSCRIBE_SCHEMA, async ({ params }, extra) => {
    const clientId = clientOf(extra);
    try {
      const answer = await events.subscribe({
        clientId, name: params.name, mode: params.delivery.mode, url: params.delivery.url, secret: params.delivery.secret, ttlMs: params.ttlMs,
      });
      return { ...answer, cursor: null, truncated: false } as never;
    } catch (error) {
      return failure(error);
    }
  });
  server.server.setRequestHandler(UNSUBSCRIBE_SCHEMA, ({ params }, extra) => {
    events.unsubscribe(clientOf(extra), params.id);
    return {} as never;
  });
}

export function createHttpServer(options: HttpServerOptions): Server {
  const limit = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (request.method === 'GET' && (url.pathname === '/healthz' || url.pathname === '/readyz')) {
      // Anonymous and deliberately coarse: no account, device or session detail.
      if (url.pathname === '/healthz') return send(response, 200, { status: 'ok' });
      const ready = options.sessionHealth() === 'usable';
      return send(response, ready ? 200 : 503, { status: ready ? 'ready' : 'not_ready' });
    }
    if (url.pathname !== MCP_PATH) {
      if (options.fallback) return options.fallback(request, response);
      return send(response, 404, { error: 'not_found' });
    }

    const origin = request.headers.origin;
    if (origin !== undefined && !options.allowedOrigins.includes(origin)) {
      return send(response, 403, { error: 'origin_not_allowed' });
    }

    if (request.method !== 'POST') {
      return send(response, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
    }

    const auth = await options.authenticate(request).catch(() => undefined);
    if (!auth) {
      return send(response, 401, { error: 'unauthorized' }, {
        'www-authenticate': `Bearer resource_metadata="${options.resourceMetadataUrl}"`,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(await readBody(request, limit));
    } catch (error) {
      if (error instanceof BodyTooLarge) return send(response, 413, { error: 'payload_too_large' });
      return send(response, 400, { error: 'invalid_json' });
    }

    const approval = approvalInputOf(parsed);
    logClientShape(parsed, request.headers['mcp-protocol-version'], approval.canElicit);
    const server = buildMcpServer(options, approval);
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    response.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    const authed = request as IncomingMessage & { auth?: AuthInfo };
    authed.auth = auth;
    await transport.handleRequest(authed, response, parsed);
  }

  return createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) send(response, 500, { error: 'internal_error' });
      else response.end();
    });
  });
}
