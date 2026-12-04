import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { CatalogService } from './catalog-service.js';
import { adminPage } from './admin-page.js';
import { ownerInventory } from './owner-inventory.js';
import type { AlexaPort } from './ports.js';
import type { SessionHealth } from './session-manager.js';
import { volumeRecoveryStatus } from './urgent-volume.js';
import type { VolumeRecoveryStore } from './volume-recovery-store.js';
import type { PersonalService } from './personal-service.js';
import type { StandingGrantStore } from './standing-grant-store.js';
import { StandingGrantAdmin, type GrantConnection } from './standing-grant-admin.js';
import type { SpeechService } from './speech-service.js';
import type { ScheduledAnnouncementStore } from './scheduled-announcement-store.js';
import type { AllEchoAnnouncementService } from './all-echo-announcement-service.js';
import type { ManagementService } from './management-service.js';

export const ADMIN_PAGE_PATH = '/admin/catalog';
const MAX_BODY = 512 * 1024;

export interface AdminOptions {
  baseUrl: string;
  authenticate: (request: IncomingMessage) => Promise<AuthInfo | undefined>;
  catalog: CatalogService;
  adapter: AlexaPort;
  sessionHealth: () => SessionHealth;
  volumeRecovery: VolumeRecoveryStore;
  personal?: PersonalService;
  grants?: StandingGrantStore;
  ownerAccountId?: string;
  grantConnections?: (owner: string) => Promise<GrantConnection[]>;
  grantAdmin?: StandingGrantAdmin;
  speech?: SpeechService;
  scheduledAnnouncements?: ScheduledAnnouncementStore;
  allEchoAnnouncements?: AllEchoAnnouncementService;
  managementService?: ManagementService;
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const statusOf = (reply: { status: string; reason?: string }) =>
  reply.status === 'saved' ? 200 : reply.reason === 'backup_failed' ? 503 : reply.reason === 'catalog_changed' ? 409 : reply.status === 'not_dispatched' ? 500 : 400;

// The page is a static shell with no data; every /admin/api call needs the owner's admin-scoped token.
export function createAdminHandler(options: AdminOptions): (request: IncomingMessage, response: ServerResponse) => Promise<boolean> {
  const origin = new URL(options.baseUrl).origin;
  const grants = options.grantAdmin ?? (options.grants && options.grantConnections
    ? new StandingGrantAdmin(options.grants, options.personal, options.grantConnections, undefined, options.speech, options.catalog) : undefined);

  return async (request, response) => {
    const url = new URL(request.url ?? '/', options.baseUrl);
    if (url.pathname === ADMIN_PAGE_PATH && request.method === 'GET') {
      const nonce = randomBytes(16).toString('base64');
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      response.end(adminPage(nonce));
      return true;
    }
    if (!url.pathname.startsWith('/admin/api/')) return false;

    const auth = await options.authenticate(request).catch(() => undefined);
    if (!auth) { send(response, 401, { error: 'unauthorized' }); return true; }
    const sentOrigin = request.headers.origin;
    if (sentOrigin !== undefined && sentOrigin !== origin) { send(response, 403, { error: 'origin_not_allowed' }); return true; }

    if (url.pathname === '/admin/api/management-approvals' || url.pathname === '/admin/api/management-approvals/decision'
      || url.pathname === '/admin/api/management-approvals/history') {
      const principal = auth.extra?.principal;
      if (!options.managementService || !options.ownerAccountId) { send(response, 404, { error: 'not_found' }); return true; }
      if (principal !== options.ownerAccountId) { send(response, 403, { error: 'forbidden' }); return true; }
      if (request.method === 'GET' && url.pathname === '/admin/api/management-approvals') {
        try { send(response, 200, { requests: options.managementService.pending(principal) }); }
        catch { send(response, 503, { error: 'unavailable' }); }
        return true;
      }
      if (request.method === 'GET' && url.pathname === '/admin/api/management-approvals/history') {
        try { send(response, 200, { requests: options.managementService.history(principal) }); }
        catch { send(response, 503, { error: 'unavailable' }); }
        return true;
      }
      if (request.method !== 'POST' || url.pathname !== '/admin/api/management-approvals/decision'
        || sentOrigin !== origin || request.headers['content-type'] !== 'application/json') {
        send(response, 403, { error: 'origin_not_allowed' }); return true;
      }
      const text = await readBody(request);
      if (text === undefined) { send(response, 413, { error: 'payload_too_large' }); return true; }
      try {
        const body: unknown = JSON.parse(text);
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid request');
        const decision = body as Record<string, unknown>;
        if (Object.keys(decision).some((key) => key !== 'id' && key !== 'approved')
          || typeof decision.id !== 'string' || typeof decision.approved !== 'boolean') throw new Error('Invalid request');
        const saved = options.managementService.decide(principal, decision.id, decision.approved);
        send(response, saved ? 200 : 409, { status: saved ? 'recorded' : 'not_pending' });
      } catch { send(response, 400, { error: 'invalid_request' }); }
      return true;
    }

    if (url.pathname === '/admin/api/all-echo-announcements' || url.pathname === '/admin/api/all-echo-announcements/decision'
      || url.pathname === '/admin/api/all-echo-announcements/history') {
      const principal = auth.extra?.principal;
      if (!options.allEchoAnnouncements || !options.ownerAccountId) { send(response, 404, { error: 'not_found' }); return true; }
      if (principal !== options.ownerAccountId) { send(response, 403, { error: 'forbidden' }); return true; }
      if (request.method === 'GET' && url.pathname === '/admin/api/all-echo-announcements') {
        try { send(response, 200, { requests: options.allEchoAnnouncements.pending(principal) }); }
        catch { send(response, 503, { error: 'unavailable' }); }
        return true;
      }
      if (request.method === 'GET' && url.pathname === '/admin/api/all-echo-announcements/history') {
        try { send(response, 200, { requests: options.allEchoAnnouncements.history(principal) }); }
        catch { send(response, 503, { error: 'unavailable' }); }
        return true;
      }
      if (request.method !== 'POST' || url.pathname !== '/admin/api/all-echo-announcements/decision'
        || sentOrigin !== origin || request.headers['content-type'] !== 'application/json') {
        send(response, 403, { error: 'origin_not_allowed' }); return true;
      }
      const text = await readBody(request);
      if (text === undefined) { send(response, 413, { error: 'payload_too_large' }); return true; }
      try {
        const body: unknown = JSON.parse(text);
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid request');
        const decision = body as Record<string, unknown>;
        if (Object.keys(decision).some((key) => key !== 'id' && key !== 'approved')
          || typeof decision.id !== 'string' || typeof decision.approved !== 'boolean') throw new Error('Invalid request');
        const saved = options.allEchoAnnouncements.decide(principal, decision.id, decision.approved);
        send(response, saved ? 200 : 409, { status: saved ? 'recorded' : 'not_pending' });
      } catch { send(response, 400, { error: 'invalid_request' }); }
      return true;
    }

    if (url.pathname === '/admin/api/scheduled-announcements' || url.pathname === '/admin/api/scheduled-announcements/decision'
      || url.pathname === '/admin/api/scheduled-announcements/cancel' || url.pathname === '/admin/api/scheduled-announcements/history') {
      const principal = auth.extra?.principal;
      if (!options.scheduledAnnouncements || !options.ownerAccountId) { send(response, 404, { error: 'not_found' }); return true; }
      if (principal !== options.ownerAccountId) { send(response, 403, { error: 'forbidden' }); return true; }
      if (request.method === 'GET' && url.pathname === '/admin/api/scheduled-announcements') {
        try {
          const connections = await options.grantConnections?.(principal) ?? [];
          send(response, 200, { requests: options.scheduledAnnouncements.pending(principal).map((item) => ({
            ...item, clientName: connections.find((connection) => connection.id === item.clientId)?.name ?? 'Connected assistant',
          })) });
        }
        catch { send(response, 503, { error: 'unavailable' }); }
        return true;
      }
      if (request.method === 'GET' && url.pathname === '/admin/api/scheduled-announcements/history') {
        try {
          const connections = await options.grantConnections?.(principal) ?? [];
          send(response, 200, { requests: options.scheduledAnnouncements.history(principal, new Date()).map((item) => ({
            ...item, clientName: connections.find((connection) => connection.id === item.clientId)?.name ?? 'Connected assistant',
          })) });
        } catch { send(response, 503, { error: 'unavailable' }); }
        return true;
      }
      if (request.method !== 'POST' || url.pathname === '/admin/api/scheduled-announcements'
        || sentOrigin !== origin || request.headers['content-type'] !== 'application/json') {
        send(response, 403, { error: 'origin_not_allowed' }); return true;
      }
      const text = await readBody(request);
      if (text === undefined) { send(response, 413, { error: 'payload_too_large' }); return true; }
      try {
        const body: unknown = JSON.parse(text);
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid request');
        const decision = body as Record<string, unknown>;
        const cancel = url.pathname.endsWith('/cancel');
        if (Object.keys(decision).some((key) => key !== 'id' && (!cancel && key !== 'approved'))
          || typeof decision.id !== 'string' || (!cancel && typeof decision.approved !== 'boolean')) throw new Error('Invalid request');
        const saved = cancel ? options.scheduledAnnouncements.cancel(principal, decision.id)
          : options.scheduledAnnouncements.decide(principal, decision.id, decision.approved === true, new Date());
        send(response, saved ? 200 : 409, { status: saved ? 'recorded' : 'not_pending' });
      } catch { send(response, 400, { error: 'invalid_request' }); }
      return true;
    }

    if (url.pathname === '/admin/api/personal-grants' || url.pathname.startsWith('/admin/api/personal-grants/')) {
      const principal = auth.extra?.principal;
      if (!grants || !options.ownerAccountId) { send(response, 404, { error: 'not_found' }); return true; }
      if (principal !== options.ownerAccountId) { send(response, 403, { error: 'forbidden' }); return true; }
      if (request.method === 'GET') {
        try {
          if (url.pathname === '/admin/api/personal-grants') send(response, 200, grants.list(principal));
          else if (url.pathname === '/admin/api/personal-grants/scope') send(response, 200, await grants.scope(principal));
          else if (url.pathname === '/admin/api/personal-grants/policy') {
            const target = url.searchParams.get('target');
            const client = url.searchParams.get('client');
            if (!target) { send(response, 400, { error: 'invalid_request' }); return true; }
            send(response, 200, await grants.policyState(principal, target, client ?? undefined));
          }
          else if (url.pathname === '/admin/api/personal-grants/speech-permissions') {
            const client = url.searchParams.get('client');
            send(response, 200, client ? await grants.speechPermissions(principal, client)
              : { connections: await grants.allSpeechPermissions(principal) });
          }
          else if (url.pathname === '/admin/api/personal-grants/permission-matrix') {
            const client = url.searchParams.get('client');
            if (!client) { send(response, 400, { error: 'invalid_request' }); return true; }
            send(response, 200, await grants.permissionMatrix(principal, client));
          }
          else if (url.pathname === '/admin/api/personal-grants/audit') send(response, 200, await grants.auditHistory(principal));
          else if (url.pathname === '/admin/api/personal-grants/health') send(response, 200, { health: options.sessionHealth() });
          else send(response, 404, { error: 'not_found' });
        } catch { send(response, 503, { error: 'grants_unavailable' }); }
        return true;
      }
      if (request.method !== 'POST' || sentOrigin !== origin || request.headers['content-type'] !== 'application/json') {
        send(response, 403, { error: 'origin_not_allowed' }); return true;
      }
      const text = await readBody(request);
      if (text === undefined) { send(response, 413, { error: 'payload_too_large' }); return true; }
      let body: unknown;
      try { body = JSON.parse(text); } catch { send(response, 400, { error: 'invalid_json' }); return true; }
      try {
        if (url.pathname === '/admin/api/personal-grants/preview') send(response, 200, await grants.preview(principal, body));
        else if (url.pathname === '/admin/api/personal-grants/activate') send(response, 200, await grants.activate(principal, body));
        else if (url.pathname === '/admin/api/personal-grants/policy') send(response, 200, await grants.updatePolicy(principal, body));
        else if (url.pathname === '/admin/api/personal-grants/assistants') send(response, 200, await grants.updateAssistantLabels(principal, body));
        else if (url.pathname === '/admin/api/personal-grants/management-view') send(response, 200, await grants.updateManagementView(principal, body));
        else if (url.pathname === '/admin/api/personal-grants/management-metadata') send(response, 200, await grants.updateManagementMetadata(principal, body));
        else if (url.pathname === '/admin/api/personal-grants/management-permissions') send(response, 200, await grants.updateManagementPermissions(principal, body));
        else if (url.pathname === '/admin/api/personal-grants/speech-permissions') send(response, 200, await grants.updateSpeechPermission(principal, body));
        else if (url.pathname === '/admin/api/personal-grants/target-grant') send(response, 200, await grants.updateTargetGrant(principal, body));
        else if (url.pathname === '/admin/api/personal-grants/revoke') {
          const revoked = grants.revoke(principal, body);
          send(response, revoked ? 200 : 409, { status: revoked ? 'revoked' : 'not_active' });
        } else send(response, 404, { error: 'not_found' });
      } catch { send(response, 400, { error: 'grant_change_refused' }); }
      return true;
    }

    if ((url.pathname === '/admin/api/personal-reviews' || url.pathname === '/admin/api/personal-reviews/history') && request.method === 'GET') {
      const principal = auth.extra?.principal;
      if (!options.personal || typeof principal !== 'string') { send(response, 404, { error: 'not_found' }); return true; }
      if (url.pathname.endsWith('/history') && (!options.ownerAccountId || principal !== options.ownerAccountId)) {
        send(response, 403, { error: 'forbidden' }); return true;
      }
      try {
        const connections = await options.grantConnections?.(principal) ?? [];
        const reviews = url.pathname.endsWith('/history') ? options.personal.ownerReviewHistory(principal)
          : options.personal.pendingOwnerReviews(principal);
        send(response, 200, { reviews: reviews.map((item) => ({
          ...item, clientName: connections.find((connection) => connection.id === item.clientId)?.name ?? 'Connected assistant',
        })) });
      }
      catch { send(response, 503, { error: 'review_unavailable' }); }
      return true;
    }

    if (url.pathname === '/admin/api/personal-reviews/decision' && request.method === 'POST') {
      const principal = auth.extra?.principal;
      if (!options.personal || typeof principal !== 'string') { send(response, 404, { error: 'not_found' }); return true; }
      if (sentOrigin !== origin || request.headers['content-type'] !== 'application/json') {
        send(response, 403, { error: 'origin_not_allowed' }); return true;
      }
      const text = await readBody(request);
      if (text === undefined) { send(response, 413, { error: 'payload_too_large' }); return true; }
      let body: unknown;
      try { body = JSON.parse(text); } catch { send(response, 400, { error: 'invalid_json' }); return true; }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) { send(response, 400, { error: 'invalid_request' }); return true; }
      const item = body as { id?: unknown; approved?: unknown };
      if (typeof item.id !== 'string' || !/^[0-9a-f-]{36}$/.test(item.id) || typeof item.approved !== 'boolean') {
        send(response, 400, { error: 'invalid_request' }); return true;
      }
      try {
        const decided = options.personal.decideOwnerReview(principal, item.id, item.approved);
        send(response, decided ? 200 : 409, decided ? { status: 'recorded' } : { error: 'not_pending' });
      } catch { send(response, 503, { error: 'review_unavailable' }); }
      return true;
    }

    if (url.pathname === '/admin/api/volume-recovery' && request.method === 'GET') {
      try { send(response, 200, { records: volumeRecoveryStatus(options.volumeRecovery) }); }
      catch { send(response, 503, { error: 'recovery_unavailable' }); }
      return true;
    }

    if (url.pathname === '/admin/api/volume-recovery/acknowledge' && request.method === 'POST') {
      const text = await readBody(request);
      if (text === undefined) { send(response, 413, { error: 'payload_too_large' }); return true; }
      let body: unknown;
      try { body = JSON.parse(text); } catch { send(response, 400, { error: 'invalid_json' }); return true; }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) {
        send(response, 400, { error: 'invalid_request' }); return true;
      }
      const item = body as { id?: unknown; targetRef?: unknown; confirmed?: unknown };
      if (typeof item.id !== 'string' || typeof item.targetRef !== 'string' || item.confirmed !== true) {
        send(response, 400, { error: 'invalid_request' }); return true;
      }
      try {
        const acknowledged = options.volumeRecovery.ownerAcknowledge(item.id, item.targetRef);
        send(response, acknowledged ? 200 : 409, acknowledged ? { status: 'owner_acknowledged' } : { error: 'not_eligible' });
      } catch { send(response, 503, { error: 'recovery_unavailable' }); }
      return true;
    }

    if (url.pathname === '/admin/api/devices' && request.method === 'GET') {
      send(response, 200, await ownerInventory(options));
      return true;
    }

    if (url.pathname === '/admin/api/catalog' && (request.method === 'PATCH' || request.method === 'PUT')) {
      const revision = request.headers['if-match'];
      if (typeof revision !== 'string' || !revision) { send(response, 428, { error: 'catalog_revision_required' }); return true; }
      const text = await readBody(request);
      if (text === undefined) { send(response, 413, { error: 'payload_too_large' }); return true; }
      let reply;
      if (request.method === 'PUT') {
        reply = await options.catalog.adminReplace(text, revision);
      } else {
        let change: unknown;
        try { change = JSON.parse(text); } catch { send(response, 400, { error: 'invalid_json' }); return true; }
        if (change === null || typeof change !== 'object' || Array.isArray(change)) { send(response, 400, { error: 'invalid_json' }); return true; }
        const c = change as { set?: unknown; remove?: unknown; patch?: unknown };
        const okSet = c.set === undefined || (c.set !== null && typeof c.set === 'object' && !Array.isArray(c.set));
        const okRemove = c.remove === undefined || (Array.isArray(c.remove) && c.remove.every((id) => typeof id === 'string'));
        const okPatch = c.patch === undefined || (c.patch !== null && typeof c.patch === 'object' && !Array.isArray(c.patch));
        if (!okSet || !okRemove || !okPatch || Object.keys(c).some((key) => !['set', 'remove', 'patch'].includes(key))
          || (c.patch !== undefined && (c.set !== undefined || c.remove !== undefined))) {
          send(response, 400, { error: 'invalid_json' }); return true;
        }
        reply = c.patch !== undefined ? await options.catalog.adminPatch(c.patch as Record<string, unknown>, revision)
          : await options.catalog.adminEdit(c as { set?: Record<string, unknown>; remove?: string[] }, revision);
      }
      send(response, statusOf(reply), reply);
      return true;
    }
    send(response, 404, { error: 'not_found' });
    return true;
  };
}
