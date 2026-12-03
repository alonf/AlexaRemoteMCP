import { createHmac, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { exportJWK, generateKeyPair } from 'jose';
import { CatalogError, CatalogStore, loadCatalogFile } from './catalog.js';
import { ADMIN_PAGE_PATH, createAdminHandler } from './admin-api.js';
import { type BackupFn, createBlobBackup, throttleBackup } from './catalog-backup.js';
import { CatalogService } from './catalog-service.js';
import { type ActionModes, ActionPolicyError, CATEGORIES, parseActionPolicy } from './action-policy.js';
import { ApprovalSigner, APPROVAL_TTL_MS } from './approval.js';
import { createHttpServer, MCP_PATH } from './http-server.js';
import { createIssuer } from './issuer.js';
import type { VaultClient } from './keyvault-session-store.js';
import { KeyVaultSessionStore } from './keyvault-session-store.js';
import { MutationService } from './mutation-service.js';
import { PersonalService, personalDeviceId } from './personal-service.js';
import { OidcSignIn } from './oidc-sign-in.js';
import { OidcStore } from './oidc-store.js';
import type { AlexaPort } from './ports.js';
import type { SessionHealth } from './session-manager.js';
import { httpsCallbackTransport } from './events/callback-transport.js';
import { Delivery } from './events/delivery.js';
import { healthWatcher } from './events/health-watch.js';
import { SubscriptionStore } from './events/subscriptions.js';
import { DEFAULT_VOLUME_MAX, SHARED_SPEECH_LIMIT, SPEECH_429_COOLDOWN_MS, SpeechService, type SpeakPolicy } from './speech-service.js';
import { SqliteJournal } from './sqlite-journal.js';
import { UrgentVolume } from './urgent-volume.js';
import { ScheduledAnnouncementService } from './scheduled-announcement-service.js';
import { AllEchoAnnouncementService } from './all-echo-announcement-service.js';
import { StandingGrantAdmin } from './standing-grant-admin.js';
import { ManagementService } from './management-service.js';

export interface ServiceConfig {
  port: number;
  publicBaseUrl: string;
  journalPath: string;
  catalogPath: string;
  catalogBackupUrl?: string;
  catalogBackupContainer: string;
  oidcStorePath: string;
  entraTenantId: string;
  entraClientId: string;
  entraClientSecret?: string;
  approvedRedirectUris: string[];
  ownerAccountId: string;
  mutationTargets: string[];
  actionModes?: ActionModes;
  eventsPath: string;
  eventCallbackHosts: string[];
  speakPolicy: SpeakPolicy;
  speakTargets: string[];
  speakUrgentReasons: string[];
  speakUrgentLimit: number;
  speakSharedLimit: number;
  speak429CooldownMs: number;
  speakVolumeMax: number;
  personalReads: boolean;
  personalWrites: boolean;
  personalNotificationTargets: string[];
  personalChatConfirmation: boolean;
  personalDestructiveWrites: boolean;
}

export class ConfigError extends Error {}

const REQUIRED = [
  'PUBLIC_BASE_URL',
  'ENTRA_TENANT_ID',
  'ENTRA_CLIENT_ID',
  'OWNER_ACCOUNT_ID',
  'APPROVED_REDIRECT_URIS',
] as const;

const list = (value: string | undefined) => (value ?? '').split(',').map((item) => item.trim()).filter(Boolean);
const personalSwitch = (env: NodeJS.ProcessEnv, name: string): boolean => {
  const value = env[name]?.trim().toLowerCase() || 'off';
  if (value !== 'on' && value !== 'off') throw new ConfigError(`${name} must be on or off`);
  return value === 'on';
};

// Names only in the error: values may be private and must never reach logs.
export function loadConfig(env: NodeJS.ProcessEnv): ServiceConfig {
  const missing = REQUIRED.filter((name) => !env[name]?.trim());
  if (missing.length > 0) throw new ConfigError(`Missing required settings: ${missing.join(', ')}`);
  const base = (env.PUBLIC_BASE_URL as string).trim().replace(/\/$/, '');
  if (!base.startsWith('https://') && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base)) {
    throw new ConfigError('PUBLIC_BASE_URL must be https');
  }
  const home = env.HOME_DATA_DIR ?? '/home/data';
  const secret = env.ENTRA_CLIENT_SECRET?.trim();
  let actionModes: ActionModes | undefined;
  if (env.ACTION_POLICY?.trim()) {
    try {
      actionModes = parseActionPolicy(env.ACTION_POLICY);
    } catch (error) {
      throw new ConfigError(error instanceof ActionPolicyError ? error.message : 'ACTION_POLICY is invalid');
    }
  }
  const speakPolicy = (env.SPEAK_POLICY?.trim().toLowerCase() || 'off');
  if (speakPolicy !== 'off' && speakPolicy !== 'approve' && speakPolicy !== 'allow') throw new ConfigError('SPEAK_POLICY must be off, approve or allow');
  const urgentReasons = list(env.SPEAK_URGENT_REASONS).map((reason) => reason.toLowerCase());
  if (urgentReasons.some((reason) => !/^[a-z_]{1,32}$/.test(reason))) throw new ConfigError('SPEAK_URGENT_REASONS is invalid');
  const urgentLimit = env.SPEAK_URGENT_LIMIT?.trim() ? Number(env.SPEAK_URGENT_LIMIT) : 2;
  if (!Number.isInteger(urgentLimit) || urgentLimit < 1 || urgentLimit > 20) throw new ConfigError('SPEAK_URGENT_LIMIT must be 1 to 20');
  const sharedLimit = env.SPEAK_SHARED_LIMIT?.trim() ? Number(env.SPEAK_SHARED_LIMIT) : SHARED_SPEECH_LIMIT;
  if (!Number.isInteger(sharedLimit) || sharedLimit < 1 || sharedLimit > 100) throw new ConfigError('SPEAK_SHARED_LIMIT must be 1 to 100');
  const cooldownMinutes = env.SPEAK_429_COOLDOWN_MINUTES?.trim() ? Number(env.SPEAK_429_COOLDOWN_MINUTES) : SPEECH_429_COOLDOWN_MS / 60_000;
  if (!Number.isInteger(cooldownMinutes) || cooldownMinutes < 1 || cooldownMinutes > 10080) throw new ConfigError('SPEAK_429_COOLDOWN_MINUTES must be 1 to 10080');
  const volumeMax = env.SPEAK_VOLUME_MAX?.trim() ? Number(env.SPEAK_VOLUME_MAX) : DEFAULT_VOLUME_MAX;
  if (!Number.isInteger(volumeMax) || volumeMax < 0 || volumeMax > 100) throw new ConfigError('SPEAK_VOLUME_MAX must be 0 to 100');
  const personalNotificationTargets = list(env.PERSONAL_NOTIFICATION_TARGETS);
  if (personalNotificationTargets.some((target) => target === '*' || target.length > 256
    || [...target].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))) {
    throw new ConfigError('PERSONAL_NOTIFICATION_TARGETS must contain explicit device names or serials');
  }
  return {
    speakUrgentReasons: urgentReasons,
    speakUrgentLimit: urgentLimit,
    speakSharedLimit: sharedLimit,
    speak429CooldownMs: cooldownMinutes * 60_000,
    speakVolumeMax: volumeMax,
    personalReads: env.LISTS_REMINDERS_READ?.trim().toLowerCase() === 'on',
    personalWrites: env.LISTS_REMINDERS_WRITE?.trim().toLowerCase() === 'on',
    personalNotificationTargets,
    personalChatConfirmation: personalSwitch(env, 'PERSONAL_CHAT_CONFIRMATION'),
    personalDestructiveWrites: personalSwitch(env, 'PERSONAL_DESTRUCTIVE_WRITES'),
    speakPolicy,
    speakTargets: list(env.SPEAK_TARGETS),
    port: Number(env.PORT ?? 8080),
    publicBaseUrl: base,
    journalPath: env.JOURNAL_PATH ?? `${home}/journal.sqlite`,
    catalogPath: env.CATALOG_PATH ?? `${home}/device-catalog.json`,
    ...(env.CATALOG_BACKUP_URL?.trim() ? { catalogBackupUrl: env.CATALOG_BACKUP_URL.trim() } : {}),
    catalogBackupContainer: env.CATALOG_BACKUP_CONTAINER?.trim() || 'catalog-backups',
    oidcStorePath: env.OIDC_STORE_PATH ?? `${home}/oidc.sqlite`,
    entraTenantId: (env.ENTRA_TENANT_ID as string).trim(),
    entraClientId: (env.ENTRA_CLIENT_ID as string).trim(),
    ...(secret ? { entraClientSecret: secret } : {}),
    approvedRedirectUris: list(env.APPROVED_REDIRECT_URIS),
    ownerAccountId: (env.OWNER_ACCOUNT_ID as string).trim(),
    mutationTargets: list(env.MUTATION_ALLOWED_TARGETS),
    ...(actionModes ? { actionModes } : {}),
    eventsPath: env.EVENTS_STORE_PATH ?? `${home}/events.sqlite`,
    eventCallbackHosts: env.EVENT_CALLBACK_HOSTS === undefined ? ['connectors.api.openai.com'] : list(env.EVENT_CALLBACK_HOSTS).map((host) => host.toLowerCase()),
  };
}

export interface AlexaRuntime {
  port: AlexaPort;
  health: () => SessionHealth;
  stop: () => void;
}

export interface ServiceDeps {
  vault: VaultClient;
  alexa: AlexaRuntime;
  fetchImpl?: typeof fetch;
  // Overrides the blob backup built from CATALOG_BACKUP_URL (used by tests).
  catalogBackup?: BackupFn;
}

interface IssuerKeys {
  signingKey: Record<string, unknown>;
  cookieKeys: string[];
}

// Signing and cookie keys live in Key Vault so tokens survive restarts and redeploys.
async function loadIssuerKeys(vault: VaultClient): Promise<IssuerKeys> {
  const store = new KeyVaultSessionStore(vault, 'issuer-keys');
  const existing = await store.load() as IssuerKeys | null;
  if (existing?.signingKey && Array.isArray(existing.cookieKeys)) return existing;
  const { privateKey } = await generateKeyPair('RS256', { extractable: true });
  const keys: IssuerKeys = {
    signingKey: { ...(await exportJWK(privateKey)), alg: 'RS256', use: 'sig', kid: randomBytes(8).toString('hex') },
    cookieKeys: [randomBytes(32).toString('hex')],
  };
  await store.save(keys);
  return keys;
}

// Signs MRTR approval state. Losing it only invalidates approvals that are still waiting for an answer.
async function loadApprovalKey(vault: VaultClient): Promise<Buffer> {
  const store = new KeyVaultSessionStore(vault, 'approval-key');
  const existing = await store.load() as { key?: string } | null;
  if (typeof existing?.key === 'string' && existing.key.length >= 64) return Buffer.from(existing.key, 'hex');
  const key = randomBytes(32);
  await store.save({ key: key.toString('hex') });
  return key;
}

async function loadPersonalKey(vault: VaultClient, mustExist: boolean): Promise<Buffer> {
  const store = new KeyVaultSessionStore(vault, 'personal-data-key');
  const existing = await store.load() as { key?: string } | null;
  if (typeof existing?.key === 'string' && /^[0-9a-f]{64}$/i.test(existing.key)) return Buffer.from(existing.key, 'hex');
  if (mustExist) throw new ConfigError('Personal operation key is unavailable; refusing to replace it');
  const key = randomBytes(32);
  await store.save({ key: key.toString('hex') });
  return key;
}

export async function buildService(config: ServiceConfig, deps: ServiceDeps): Promise<{ server: Server; close: () => void }> {
  if (config.personalWrites && config.actionModes?.personal !== 'approve') {
    throw new ConfigError('Personal writes require ACTION_POLICY personal=approve');
  }
  const keys = await loadIssuerKeys(deps.vault);
  const oidcStore = new OidcStore(config.oidcStorePath);
  const journal = new SqliteJournal(config.journalPath);
  journal.recoverOnStart();

  const signIn = new OidcSignIn({
    issuerUrl: `https://login.microsoftonline.com/${config.entraTenantId}/v2.0`,
    clientId: config.entraClientId,
    ...(config.entraClientSecret ? { clientSecret: async () => config.entraClientSecret as string } : {}),
    redirectUri: `${config.publicBaseUrl}/signin/callback`,
    accountClaim: 'oid',
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  const issuer = createIssuer({
    baseUrl: config.publicBaseUrl,
    resource: `${config.publicBaseUrl}${MCP_PATH}`,
    approvedRedirectUris: config.approvedRedirectUris,
    adminRedirectUri: `${config.publicBaseUrl}${ADMIN_PAGE_PATH}`,
    ownerAccountId: config.ownerAccountId,
    store: oidcStore,
    signingKey: keys.signingKey as never,
    cookieKeys: keys.cookieKeys,
    signIn,
    trustProxy: true,
  });

  const modes = config.actionModes;
  // An invalid catalog stops startup: falling back to class-only categories could widen or narrow access silently.
  let catalog;
  try {
    catalog = new CatalogStore(loadCatalogFile(config.catalogPath), config.catalogPath);
  } catch (error) {
    throw new ConfigError(error instanceof CatalogError ? error.message : 'device catalog could not be read');
  }
  const catalogEnabled = modes !== undefined || catalog.get().size > 0;
  const mutates = catalogEnabled
    || (modes ? CATEGORIES.some((category) => category !== 'query' && modes[category] !== 'deny') : config.mutationTargets.length > 0);
  // Catalog edits always need the signer, whatever the category modes are.
  const needsApproval = catalogEnabled || (modes !== undefined && CATEGORIES.some((category) => modes[category] === 'approve'));
  const eventsEnabled = config.eventCallbackHosts.length > 0;
  const speechOn = config.speakPolicy !== 'off';
  let approvalSecret: Buffer | undefined;
  let personalKey: Buffer | undefined;
  try {
    approvalSecret = needsApproval || eventsEnabled || config.speakPolicy === 'approve' || config.personalWrites
      ? await loadApprovalKey(deps.vault) : undefined;
    if (config.personalWrites || config.personalReads || speechOn) {
      personalKey = await loadPersonalKey(deps.vault, journal.hasPersonalOperations() || journal.hasPersonalReviews() || journal.hasStandingGrants());
      journal.ensurePersonalKey(createHmac('sha256', personalKey).update('personal-journal-key-check').digest('hex'));
    }
  } catch (error) {
    oidcStore.close();
    journal.close();
    throw error;
  }
  const urgentVolume = new UrgentVolume(deps.alexa.port, journal.volumeRecovery, {
    canRestore: (serial, original, boost) => {
      const speaker = catalog.get().get(serial)?.speaker;
      const ceiling = Math.min(speaker?.volumeMax ?? config.speakVolumeMax, config.speakVolumeMax);
      return speechOn && speaker?.announce === true && speaker.urgent === true && speaker.volume === true
        && speaker.urgentBoost === true && original <= ceiling && boost <= ceiling;
    },
  });
  urgentVolume.start();
  const approvals = (needsApproval || config.speakPolicy === 'approve' || config.personalWrites) && approvalSecret ? new ApprovalSigner(approvalSecret) : undefined;
  const ownerReviews = personalKey ? journal.ownerReviews(personalKey) : undefined;
  const notificationKey = personalKey;
  const grants = personalKey ? journal.standingGrants(personalKey) : undefined;
  ownerReviews?.cleanup(new Date());
  const reviewCleanup = ownerReviews ? setInterval(() => {
    try { ownerReviews.cleanup(new Date()); } catch { /* subsequent operations fail closed */ }
  }, 60_000) : undefined;
  reviewCleanup?.unref();
  const personal = (config.personalWrites || config.personalReads) && personalKey
    ? new PersonalService(deps.alexa.port, journal, personalKey, undefined, config.personalNotificationTargets, ownerReviews, `${config.publicBaseUrl}${ADMIN_PAGE_PATH}`, () => catalog.get(),
      { ...(approvals ? { approvals } : {}), chatConfirmation: config.personalChatConfirmation,
        destructiveWrites: config.personalDestructiveWrites, writesEnabled: config.personalWrites, ...(grants ? { grants } : {}) })
    : undefined;
  const speech = speechOn
    ? new SpeechService(deps.alexa.port, journal, {
      policy: config.speakPolicy, targets: config.speakTargets, urgentReasons: config.speakUrgentReasons,
      urgentLimit: config.speakUrgentLimit, sharedLimit: config.speakSharedLimit,
      cooldownMs: config.speak429CooldownMs, volumeMax: config.speakVolumeMax, catalog: () => catalog.get(),
      ...(grants ? { clientPermission: (context, echo, action) =>
        grants.speechPermission(context.principal, context.client, echo.serial, action).mode } : {}),
      ...(grants && notificationKey ? {
        masterDisabled: (principal, echo) => !echo.deviceType
          || grants.masterDisabled(principal, personalDeviceId(notificationKey, echo.serial, echo.deviceType)),
      } : {}),
    }, approvals, undefined, urgentVolume)
    : undefined;
  const scheduledStore = speech && grants && personalKey ? journal.scheduledAnnouncements(personalKey) : undefined;
  const scheduledAnnouncements = scheduledStore && grants && speech
    ? new ScheduledAnnouncementService(scheduledStore, grants, speech, undefined, `${config.publicBaseUrl}${ADMIN_PAGE_PATH}`) : undefined;
  scheduledAnnouncements?.start();
  const allEchoStore = speech && personalKey ? journal.allEchoAnnouncements(personalKey) : undefined;
  const allEchoAnnouncements = allEchoStore && speech
    ? new AllEchoAnnouncementService(allEchoStore, speech, async (id) => (await issuer.clientInfo(id))?.name,
      `${config.publicBaseUrl}${ADMIN_PAGE_PATH}`) : undefined;
  allEchoAnnouncements?.recover();
  // With ACTION_POLICY set and no device list, the modes alone decide; a list only narrows them.
  const allowedTargets = new Set(config.mutationTargets.length > 0 ? config.mutationTargets : ['*']);
  const mutations = mutates
    ? new MutationService(
      deps.alexa.port, journal, { allowedTargets, catalog, ...(modes ? { modes } : {}) },
      undefined, undefined, undefined, undefined, approvals,
    )
    : undefined;
  // Pre-edit snapshots go to blob storage; an edit is refused if the snapshot cannot be taken.
  const backup = deps.catalogBackup
    ?? (config.catalogBackupUrl
      ? throttleBackup(createBlobBackup(config.catalogBackupUrl, config.catalogBackupContainer), 5 * 60 * 1000)
      : undefined);
  const catalogService = new CatalogService(catalog, journal, approvals, undefined, backup);
  const grantConnections = grants ? async (owner: string) => {
    const connections = await Promise.all(grants.connections(owner).map((id) => issuer.clientInfo(id)));
    return connections.filter((connection) => connection !== undefined);
  } : undefined;
  const grantAdmin = grants && grantConnections
    ? new StandingGrantAdmin(grants, personal, grantConnections, undefined, speech, catalogService) : undefined;
  const managementApprovals = grants && personalKey ? journal.managementApprovals(personalKey, grants) : undefined;
  const managementService = grants && managementApprovals
    ? new ManagementService(grants, catalogService, journal, undefined, managementApprovals,
      async (id) => (await issuer.clientInfo(id))?.name, `${config.publicBaseUrl}${ADMIN_PAGE_PATH}`, grantAdmin) : undefined;
  managementService?.recover();
  const managementCleanup = managementApprovals ? setInterval(() => {
    try { managementApprovals.cleanupHistory(new Date()); scheduledStore?.cleanupHistory(new Date()); } catch { /* subsequent operations fail closed */ }
  }, 60_000) : undefined;
  managementCleanup?.unref();

  // Doorbell events: signed, content-free webhooks to the allowed callback hosts (see src/events).
  let delivery: Delivery | undefined;
  let eventsStore: SubscriptionStore | undefined;
  let healthTimer: NodeJS.Timeout | undefined;
  if (eventsEnabled && approvalSecret) {
    eventsStore = new SubscriptionStore(config.eventsPath, approvalSecret);
    delivery = new Delivery({
      store: eventsStore,
      transport: httpsCallbackTransport({ allowedHosts: config.eventCallbackHosts, timeoutMs: 10_000, maxResponseBytes: 16 * 1024 }),
      allowedHosts: config.eventCallbackHosts,
    });
    const ring = delivery;
    const onApproval = (summary: string): void => ring.publish('approval.requested', { summary, action: 'approve_or_decline' });
    if (mutations) {
      mutations.onApprovalRequested = onApproval;
      mutations.onCompleted = (summary, status) => ring.publish('action.completed', { summary, status });
    }
    catalogService.onApprovalRequested = onApproval;
    if (personal) {
      personal.onApprovalRequested = () => ring.publish('approval.requested', { summary: 'A personal action is waiting for approval.', action: 'approve_or_decline' });
    }
    if (speech) {
      speech.onApprovalRequested = onApproval;
      speech.onUrgent = (reason) => ring.publish('speech.urgent', { summary: 'An urgent announcement was made on an Echo.', reason });
    }
    // Announce a transition into a state the owner must act on, once per transition.
    const watch = healthWatcher(deps.alexa.health(), (health) => ring.publish('session.attention', { summary: 'The Alexa session needs attention.', health }));
    healthTimer = setInterval(() => watch(deps.alexa.health()), 15_000);
    healthTimer.unref();
  }
  const admin = createAdminHandler({
    baseUrl: config.publicBaseUrl,
    authenticate: (request) => issuer.authenticateAdmin(request),
    catalog: catalogService,
    adapter: deps.alexa.port,
    sessionHealth: deps.alexa.health,
    volumeRecovery: journal.volumeRecovery,
    ...(personal ? { personal } : {}),
    ...(speech ? { speech } : {}),
    ...(scheduledStore ? { scheduledAnnouncements: scheduledStore } : {}),
    ...(allEchoAnnouncements ? { allEchoAnnouncements, ownerAccountId: config.ownerAccountId } : {}),
    ...(managementService ? { managementService, ownerAccountId: config.ownerAccountId } : {}),
    ...(grants && grantAdmin && grantConnections ? { grants, grantAdmin, grantConnections, ownerAccountId: config.ownerAccountId } : {}),
  });
  const server = createHttpServer({
    adapter: deps.alexa.port,
    sessionHealth: deps.alexa.health,
    authenticate: async (request) => {
      const auth = await issuer.authenticate(request);
      if (auth && auth.extra?.principal === config.ownerAccountId && !auth.scopes.includes('admin')) {
        try { grants?.observeConnection(config.ownerAccountId, auth.clientId); } catch { /* registry failure cannot widen authority */ }
      }
      return auth;
    },
    allowedOrigins: [],
    resourceMetadataUrl: `${config.publicBaseUrl}/.well-known/oauth-protected-resource`,
    ownerManagedSettings: true,
    fallback: async (request, response) => {
      if (!(await admin(request, response))) await issuer.handle(request, response);
    },
    ...(mutations ? { mutations } : {}),
    ...(config.personalReads ? { personalReads: true } : {}),
    ...(personal ? { personal } : {}),
    personalWrites: config.personalWrites,
    ...(speech ? { speech, urgentReasons: config.speakUrgentReasons } : {}),
    ...(scheduledAnnouncements ? { scheduledAnnouncements } : {}),
    ...(allEchoAnnouncements ? { allEchoAnnouncements } : {}),
    ...(grants && grantAdmin && managementService ? { management: { grants, admin: grantAdmin, catalog: catalogService, service: managementService } } : {}),
    ...(catalogEnabled ? { catalog: catalogService } : {}),
    ...(delivery ? { events: delivery } : {}),
    pendingApprovals: (principal, at) => journal.pendingApprovals(principal, at, APPROVAL_TTL_MS),
    ...(modes ? { readsAllowed: modes.query === 'allow' } : {}),
  });
  return {
    server,
    close: () => {
      urgentVolume.close();
      scheduledAnnouncements?.close();
      deps.alexa.stop();
      if (healthTimer) clearInterval(healthTimer);
      if (reviewCleanup) clearInterval(reviewCleanup);
      if (managementCleanup) clearInterval(managementCleanup);
      void delivery?.stop();
      eventsStore?.close();
      oidcStore.close();
      journal.close();
    },
  };
}
