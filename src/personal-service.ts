import { createHmac, randomBytes } from 'node:crypto';
import type { AlexaPort } from './ports.js';
import type { SqliteJournal, OperationContext } from './sqlite-journal.js';
import { hashArguments, type JournalRecord } from './journal.js';
import type { PersonalWrite } from './personal-alexa-write.js';
import {
  normalizeNativeReminderRepeat, normalizeReminderRepeat, reminderInstant, reminderLocalParts, reminderRecurrenceSource, validTimeZone,
  type NormalizedReminderRepeat, type ReminderRepeat,
} from './personal-time.js';
import type { OwnerReviewStore, ReviewResult } from './owner-review-store.js';
import type { Catalog } from './catalog.js';
import type { ApprovalSigner } from './approval.js';
import { gateApproval, type ApprovalInput } from './approval-gate.js';
import { timerText } from './personal-timer.js';
import type { GrantOperation, StandingGrantStore } from './standing-grant-store.js';

export interface PersonalOptions {
  approvals?: ApprovalSigner;
  chatConfirmation?: boolean;
  destructiveWrites?: boolean;
  writesEnabled?: boolean;
  grants?: StandingGrantStore;
}

export interface PersonalApprovalInput extends ApprovalInput {
  channel?: 'mcp' | 'web';
}

export type PersonalCommand =
  | { kind: 'create-list'; name: string }
  | { kind: 'delete-list'; listId: string }
  | { kind: 'add-item'; listId: string; text: string }
  | { kind: 'update-item'; listId: string; itemId: string; text?: string; completed?: boolean }
  | { kind: 'delete-item'; listId: string; itemId: string }
  | { kind: 'create-reminder'; deviceId: string; when: string; timeZone: string; label: string; repeat?: ReminderRepeat;
      intent?: 'direct' | 'proactive-copy' }
  | { kind: 'create-timer'; deviceId: string; durationSeconds: number; label: string; locale?: string };
export type PersonalReply = {
  status: 'accepted' | 'unknown' | 'not_dispatched' | 'rejected' | 'skipped' | 'key_conflict' | 'owner_approval_required' | 'approval_required' | 'confirmation_required';
  context?: { intent: 'client-declared'; presence: 'client-delegated' };
  operationId?: string;
  replayed?: boolean;
  reason?: string;
  ownerPage?: string;
  instructions?: string;
  question?: string;
  approvalId?: string;
  approval?: { inputRequests: Record<string, unknown>; requestState: string };
};

function replay(record: JournalRecord): PersonalReply {
  const state = record.outcome?.status;
  return {
    status: state === 'accepted' || state === 'not_dispatched' ? state : 'unknown',
    operationId: record.operationId,
    replayed: true,
  };
}

const validId = (id: string): boolean => /^[A-Za-z0-9_-]{1,256}$/.test(id);
const validText = (text: string, max: number): boolean =>
  text.trim().length > 0 && text.length <= max && [...text].every((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127);
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const version = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export const personalDeviceId = (key: Buffer, serial: string, deviceType: string): string =>
  createHmac('sha256', key).update('personal-device\0').update(JSON.stringify([serial, deviceType])).digest('hex');

interface Prepared {
  write: PersonalWrite;
  target: string;
  review: unknown;
  summary: string;
}

interface NotificationDevice {
  id: string;
  name: string;
  serial: string;
  deviceType: string;
  customerId?: string;
}

type ReminderVersionShape = 'absent' | 'null' | 'positive_integer' | 'other_number' | 'string' | 'other';

function reminderVersionShape(item: Record<string, unknown>): ReminderVersionShape {
  if (!Object.hasOwn(item, 'version')) return 'absent';
  if (item.version === null) return 'null';
  if (version(item.version)) return 'positive_integer';
  if (typeof item.version === 'number') return 'other_number';
  if (typeof item.version === 'string') return 'string';
  return 'other';
}

interface ManagedNotification {
  id: string;
  status: string;
  label?: string;
  version?: number;
  durationSeconds?: number;
  remainingSeconds?: number;
  when?: string;
  localTime?: string;
  timeZone?: string;
  repeat?: NormalizedReminderRepeat;
  nextOccurrence?: { state: 'unknown'; reason: 'source_semantics_unavailable' };
  recurrenceSource?: Record<string, unknown>;
  versionShape?: ReminderVersionShape;
}

const unknownNextOccurrence = { state: 'unknown' as const, reason: 'source_semantics_unavailable' as const };

const safeReference = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && validText(value, 256);
const timestamp = (value: unknown): string | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000
    ? new Date(value).toISOString() : undefined;
const metadata = (now: Date, limit: number, truncated: boolean) => ({
  fetchedAt: now.toISOString(), cached: false as const, limit, truncated,
});
interface ItemCursor {
  principal: string;
  client: string;
  listId: string;
  token: string;
  expiresAt: number;
  pages: number;
  itemIds: Set<string>;
  tokens: Set<string>;
}
const itemPageLimit = 10;
const itemLookupLimit = 1000;
const itemCursorLifetimeMs = 5 * 60_000;
const maxItemCursors = 256;

function managedListName(item: Record<string, unknown>): string | undefined {
  for (const candidate of [item.listName, item.name, item.listType]) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    return typeof candidate === 'string' && validText(candidate, 200) ? candidate : undefined;
  }
  return undefined;
}

function managedList(item: Record<string, unknown>) {
  const name = managedListName(item);
  if (!safeReference(item.listId) || name === undefined) return undefined;
  return { id: item.listId, name,
    ...(typeof item.listType === 'string' && validText(item.listType, 32) ? { type: item.listType } : {}),
    ...(version(item.version) ? { version: item.version } : {}) };
}
function managedItem(item: Record<string, unknown>) {
  if (!safeReference(item.itemId) || typeof item.itemName !== 'string' || !validText(item.itemName, 200)) return undefined;
  return { id: item.itemId, text: item.itemName,
    ...(item.itemStatus === 'ACTIVE' || item.itemStatus === 'COMPLETE' ? { completed: item.itemStatus === 'COMPLETE' } : {}),
    ...(version(item.version) ? { version: item.version } : {}) };
}

export class PersonalService {
  onApprovalRequested?: () => void;
  private readonly itemCursors = new Map<string, ItemCursor>();
  private itemCursorExpiry: NodeJS.Timeout | undefined;

  constructor(
    private readonly adapter: AlexaPort,
    private readonly journal: SqliteJournal,
    private readonly key: Buffer,
    private readonly now: () => Date = () => new Date(),
    private readonly notificationTargets: readonly string[] = [],
    private readonly ownerReviews?: OwnerReviewStore,
    private readonly ownerPage?: string,
    private readonly catalog?: () => Catalog,
    private readonly options: PersonalOptions = {},
  ) {}

  pendingOwnerReviews(principal: string): Array<{ id: string; summary: string; expiresAt: string; clientId?: string }> {
    return this.ownerReviews?.list(principal, this.now()) ?? [];
  }

  ownerReviewHistory(principal: string) {
    return this.ownerReviews?.history(principal, this.now()) ?? [];
  }

  pendingOwnerReviewCount(principal: string): number {
    return this.ownerReviews?.pendingCount(principal, this.now()) ?? 0;
  }

  ownerReviewPage(): string | undefined {
    return this.ownerPage;
  }

  notificationAllowed(serial: string, name: string, inventory: unknown): boolean {
    if (!record(inventory) || !Array.isArray(inventory.devices)) return false;
    const devices = inventory.devices.filter(record);
    if (devices.filter((device) => device.serialNumber === serial).length !== 1) return false;
    const entry = this.catalog?.().get(serial);
    if (entry?.disabled) return false;
    const override = entry?.personalNotifications;
    if (override !== undefined) return override;
    return this.notificationTargets.includes(serial)
      || (this.notificationTargets.some((target) => target.toLowerCase() === name.toLowerCase())
        && devices.filter((device) => typeof device.accountName === 'string' && device.accountName.toLowerCase() === name.toLowerCase()).length === 1);
  }

  decideOwnerReview(principal: string, id: string, approved: boolean): boolean {
    return this.ownerReviews?.decide(principal, id, approved, this.now()) ?? false;
  }

  ownerReviewStatus(context: OperationContext): string {
    if (!context.operationKey || context.operationKey.length < 8 || context.operationKey.length > 128) return 'unavailable';
    const operationKey = createHmac('sha256', this.key).update('personal-operation-key\0').update(context.operationKey).digest('hex');
    return this.ownerReviews?.status({ ...context, operationKey }, this.now()) ?? 'unavailable';
  }

  private async notificationInventory(): Promise<NotificationDevice[]> {
    if (this.notificationTargets.length === 0
      && ![...(this.catalog?.().values() ?? [])].some((entry) => entry.personalNotifications === true)) return [];
    const body = await this.adapter.personalEchoDevices();
    if (!record(body) || !Array.isArray(body.devices) || body.devices.length > 500) throw new Error('Inventory unavailable');
    const devices = body.devices.filter(record);
    return devices.flatMap((device) => {
      const { serialNumber: serial, deviceType, accountName: name } = device;
      if (typeof serial !== 'string' || !validId(serial) || typeof deviceType !== 'string' || !validId(deviceType)
        || typeof name !== 'string' || !validText(name, 100) || device.online !== true) return [];
      if (!this.notificationAllowed(serial, name, body)) return [];
      const id = personalDeviceId(this.key, serial, deviceType);
      const customerId = typeof device.deviceOwnerCustomerId === 'string' && validId(device.deviceOwnerCustomerId)
        ? device.deviceOwnerCustomerId : undefined;
      return [{ id, name, serial, deviceType, ...(customerId ? { customerId } : {}) }];
    });
  }

  async notificationDevices(): Promise<Array<{ id: string; name: string }>> {
    return (await this.notificationInventory()).map(({ id, name }) => ({ id, name }));
  }

  async notificationPolicyInventory() {
    const body = await this.adapter.personalEchoDevices();
    if (!record(body) || !Array.isArray(body.devices) || body.devices.length > 500) throw new Error('Inventory unavailable');
    const devices = body.devices.filter(record);
    const serials = devices.flatMap((device) => typeof device.serialNumber === 'string' ? [device.serialNumber] : []);
    if (new Set(serials).size !== serials.length) throw new Error('Ambiguous notification inventory');
    return devices.flatMap((device) => {
      const { serialNumber: serial, deviceType, accountName: name } = device;
      if (typeof serial !== 'string' || !validId(serial) || typeof deviceType !== 'string' || !validId(deviceType)
        || typeof name !== 'string' || !validText(name, 100)) return [];
      return [{
        id: personalDeviceId(this.key, serial, deviceType), serial, name, online: device.online === true,
        ownerAllowed: this.notificationAllowed(serial, name, body),
        timerAvailable: typeof device.deviceOwnerCustomerId === 'string' && validId(device.deviceOwnerCustomerId),
        writesEnabled: this.options.writesEnabled !== false,
      }];
    });
  }

  async grantTargets(operation: GrantOperation) {
    if (this.options.writesEnabled === false) return { targets: [], complete: true };
    if (operation === 'add-item') {
      const lists = await this.listInventory();
      if (lists.some((item) => typeof item.listName !== 'string' || !validText(item.listName, 200))) {
        throw new Error('Lists unavailable');
      }
      return { targets: lists.filter((item) => typeof item.listId === 'string' && validId(item.listId)).map((item) => managedList(item)!),
        complete: lists.length < 5000 };
    }
    const devices = await this.notificationInventory();
    return { targets: devices.filter((device) => operation !== 'create-timer' || device.customerId !== undefined)
      .map(({ id, name }) => ({ id, name })), complete: true };
  }

  private async notifications(deviceId: string, type: 'Timer' | 'Reminder', inspectVersion = false): Promise<ManagedNotification[]> {
    const device = (await this.notificationInventory()).find((candidate) => candidate.id === deviceId);
    if (!device) throw new Error('Target unavailable');
    const body = await this.adapter.reminders();
    if (!record(body) || !Array.isArray(body.notifications) || body.notifications.length > 5000) throw new Error('Timers unavailable');
    const seconds = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value / 1000 : undefined;
    const matching = body.notifications.filter(record)
      .filter((item) => item.type === type && item.deviceSerialNumber === device.serial && item.deviceType === device.deviceType);
    const ids = matching.map((item) => item.id);
    if (new Set(ids).size !== ids.length) throw new Error('Ambiguous notifications');
    return matching.map((item) => {
        if (!safeReference(item.id)
          || typeof item.status !== 'string' || !validText(item.status, 32)) throw new Error('Notifications unavailable');
        const timeZone = validTimeZone(item.timeZoneId) ? item.timeZoneId : undefined;
        const repeat = type === 'Reminder' ? normalizeNativeReminderRepeat(item) : undefined;
        const durationSeconds = seconds(item.originalDurationInMillis);
        const remainingSeconds = seconds(item.remainingTime);
        const when = timestamp(type === 'Timer' ? item.triggerTime
          : repeat?.state === 'none' ? item.alarmTime : undefined);
        const label = type === 'Timer' ? item.timerLabel : item.reminderLabel;
        const localTime = typeof item.originalDate === 'string' && typeof item.originalTime === 'string'
          ? `${item.originalDate}T${item.originalTime}` : undefined;
        const recurrenceSource = type === 'Reminder' ? reminderRecurrenceSource(item) : undefined;
        return {
          id: item.id, status: item.status,
          ...(typeof label === 'string' && validText(label, 200) ? { label } : {}),
          ...(version(item.version) ? { version: item.version } : {}),
          ...(inspectVersion && type === 'Reminder' ? { versionShape: reminderVersionShape(item) } : {}),
          ...(type !== 'Timer' || durationSeconds === undefined ? {} : { durationSeconds }),
          ...(type !== 'Timer' || remainingSeconds === undefined ? {} : { remainingSeconds }),
          ...(when === undefined ? {} : { when }),
          ...(type === 'Reminder' && repeat?.state === 'none' && localTime && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?$/.test(localTime)
            && timestamp(Date.parse(`${localTime}Z`))?.startsWith(localTime.replace(/\.\d{3}$/, ''))
            ? { localTime } : {}),
          ...(type === 'Reminder' && timeZone ? { timeZone } : {}),
          ...(repeat ? { repeat } : {}),
          ...(recurrenceSource ? { recurrenceSource } : {}),
          ...(repeat && repeat.state !== 'none' ? { nextOccurrence: unknownNextOccurrence } : {}),
        };
      });
  }

  async timers(deviceId: string) {
    const timers = await this.notifications(deviceId, 'Timer');
    return { ...metadata(this.now(), 50, timers.length > 50), timers: timers.slice(0, 50) };
  }

  async deviceReminders(deviceId: string) {
    const reminders = await this.notifications(deviceId, 'Reminder');
    return { ...metadata(this.now(), 50, reminders.length > 50), reminders: reminders.slice(0, 50) };
  }

  async notification(deviceId: string, id: string, type: 'Timer' | 'Reminder') {
    if (!safeReference(id)) throw new Error('Invalid reference');
    const items = await this.notifications(deviceId, type);
    const found = items.filter((item) => item.id === id);
    if (found.length !== 1) throw new Error('Notification unavailable');
    return { fetchedAt: this.now().toISOString(), cached: false, notification: found[0] };
  }

  async reminderVersionDiagnostic(deviceId: string, id: string) {
    if (!safeReference(id)) throw new Error('Invalid reference');
    const items = await this.notifications(deviceId, 'Reminder', true);
    const found = items.filter((item) => item.id === id);
    if (found.length !== 1 || found[0]?.versionShape === undefined) throw new Error('Notification unavailable');
    return { fetchedAt: this.now().toISOString(), cached: false as const, versionShape: found[0].versionShape };
  }

  async listInventoryDiagnostic() {
    let body: unknown;
    try { body = await this.adapter.lists(); }
    catch { return { fetchedAt: this.now().toISOString(), cached: false as const, source: 'unavailable' as const }; }
    const metadata = { fetchedAt: this.now().toISOString(), cached: false as const };
    if (!Array.isArray(body)) return { ...metadata, source: 'not_array' as const };
    if (body.length > 5000) return { ...metadata, source: 'too_large' as const };
    const counts = { total: body.length, nonObject: 0, invalidListId: 0, invalidListName: 0, invalidResolvedName: 0,
      alternateId: 0, alternateName: 0, duplicateListId: 0 };
    const ids = new Set<string>();
    for (const item of body) {
      if (!record(item)) { counts.nonObject++; continue; }
      if (!safeReference(item.listId)) {
        counts.invalidListId++;
        if (safeReference(item.id)) counts.alternateId++;
      } else {
        if (ids.has(item.listId)) counts.duplicateListId++;
        ids.add(item.listId);
      }
      if (typeof item.listName !== 'string' || !validText(item.listName, 200)) {
        counts.invalidListName++;
        if ((typeof item.name === 'string' && validText(item.name, 200))
          || (typeof item.listType === 'string' && validText(item.listType, 200))) counts.alternateName++;
      }
      if (managedListName(item) === undefined) counts.invalidResolvedName++;
    }
    const validation = counts.nonObject || counts.invalidListId || counts.invalidResolvedName
      ? 'invalid_entries' : counts.duplicateListId ? 'duplicate_ids' : 'valid';
    return { ...metadata, source: 'array' as const, validation, counts };
  }

  private async listInventory(): Promise<Record<string, unknown>[]> {
    const body = await this.adapter.lists();
    if (!Array.isArray(body) || body.length > 5000 || body.some((item) => !record(item) || !managedList(item))) {
      throw new Error('Lists unavailable');
    }
    const lists = body as Record<string, unknown>[];
    if (new Set(lists.map((item) => item.listId)).size !== lists.length) throw new Error('Ambiguous lists');
    return lists;
  }

  private async selectedList(listId: string) {
    if (!validId(listId)) throw new Error('Invalid reference');
    const list = (await this.listInventory()).find((item) => item.listId === listId);
    if (!list) throw new Error('List unavailable');
    return list;
  }

  async managementLists(limit = 50) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid limit');
    const lists = await this.listInventory();
    return { ...metadata(this.now(), limit, lists.length > limit), lists: lists.slice(0, limit).map((item) => managedList(item)!) };
  }

  async managementList(listId: string) {
    const list = await this.selectedList(listId);
    return { fetchedAt: this.now().toISOString(), cached: false, list: managedList(list)! };
  }

  private async itemsOf(listId: string) {
    await this.selectedList(listId);
    const body = await this.adapter.listItems(listId, 100);
    if (!Array.isArray(body) || body.length > 100 || body.some((item) => !record(item) || !managedItem(item))) {
      throw new Error('Items unavailable');
    }
    const items = body as Record<string, unknown>[];
    if (new Set(items.map((item) => item.itemId)).size !== items.length) throw new Error('Ambiguous items');
    return items;
  }

  async managementItems(listId: string, limit = 50) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Invalid limit');
    const items = await this.itemsOf(listId);
    return { ...metadata(this.now(), limit, items.length > limit || items.length === 100),
      lookupLimit: 100, items: items.slice(0, limit).map((item) => managedItem(item)!) };
  }

  async managementItem(listId: string, itemId: string) {
    if (!validId(itemId)) throw new Error('Invalid reference');
    const item = (await this.itemsOf(listId)).find((candidate) => candidate.itemId === itemId);
    if (!item) throw new Error('Item unavailable within lookup bound');
    return { fetchedAt: this.now().toISOString(), cached: false, lookupLimit: 100, item: managedItem(item)! };
  }

  private async managedItemPage(listId: string, limit: number, token: string | undefined, itemIds: Set<string>, tokens: Set<string>) {
    let page: { items: unknown[]; nextToken?: string };
    try { page = await this.adapter.listItemsPage(listId, limit, token); }
    catch { throw new Error('Items unavailable'); }
    if (!record(page) || !Array.isArray(page.items) || page.items.length > limit
      || (page.nextToken !== undefined && (typeof page.nextToken !== 'string' || page.nextToken.length === 0 || page.nextToken.length > 2048))
      || page.items.some((item) => !record(item) || !managedItem(item))) throw new Error('Items unavailable');
    const items = page.items as Record<string, unknown>[];
    for (const item of items) {
      const id = item.itemId as string;
      if (itemIds.has(id)) throw new Error('Ambiguous items');
      itemIds.add(id);
    }
    if (page.nextToken !== undefined) {
      if (tokens.has(page.nextToken)) throw new Error('Items unavailable');
      tokens.add(page.nextToken);
    }
    return { items, nextToken: page.nextToken };
  }

  private scheduleItemCursorExpiry(): void {
    if (this.itemCursorExpiry || this.itemCursors.size === 0) return;
    const expiresAt = Math.min(...[...this.itemCursors.values()].map((state) => state.expiresAt));
    this.itemCursorExpiry = setTimeout(() => {
      this.itemCursorExpiry = undefined;
      const time = this.now().getTime();
      for (const [id, state] of this.itemCursors) if (state.expiresAt <= time) this.itemCursors.delete(id);
      this.scheduleItemCursorExpiry();
    }, Math.max(1, expiresAt - this.now().getTime()));
    this.itemCursorExpiry.unref();
  }

  async managementItemsPage(context: { principal: string; client: string }, listId: string, limit = 50, cursor?: string) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !context.principal || !context.client) throw new Error('Items unavailable');
    let previous: ItemCursor | undefined;
    if (cursor !== undefined) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(cursor)) throw new Error('Items unavailable');
      previous = this.itemCursors.get(cursor);
      if (!previous || previous.expiresAt <= this.now().getTime() || previous.principal !== context.principal
        || previous.client !== context.client || previous.listId !== listId) throw new Error('Items unavailable');
    }
    await this.selectedList(listId);
    const itemIds = new Set(previous?.itemIds);
    const tokens = new Set(previous?.tokens);
    const page = await this.managedItemPage(listId, limit, previous?.token, itemIds, tokens);
    const pages = (previous?.pages ?? 0) + 1;
    let nextCursor: string | undefined;
    if (page.nextToken && pages < itemPageLimit && itemIds.size < itemLookupLimit) {
      const time = this.now().getTime();
      for (const [id, state] of this.itemCursors) if (state.expiresAt <= time) this.itemCursors.delete(id);
      while (this.itemCursors.size >= maxItemCursors) this.itemCursors.delete(this.itemCursors.keys().next().value!);
      nextCursor = randomBytes(32).toString('base64url');
      const state = { principal: context.principal, client: context.client, listId, token: page.nextToken,
        expiresAt: previous?.expiresAt ?? time + itemCursorLifetimeMs, pages, itemIds, tokens };
      this.itemCursors.set(nextCursor, state);
      this.scheduleItemCursorExpiry();
    }
    return { ...metadata(this.now(), limit, page.nextToken !== undefined), lookupLimit: itemLookupLimit,
      items: page.items.map((item) => managedItem(item)!), ...(nextCursor ? { nextCursor } : {}),
      ...(page.nextToken && !nextCursor ? { incomplete: true as const } : {}) };
  }

  async managementItemPaginated(listId: string, itemId: string) {
    if (!validId(itemId)) throw new Error('Invalid reference');
    await this.selectedList(listId);
    const itemIds = new Set<string>();
    const tokens = new Set<string>();
    let token: string | undefined;
    for (let pages = 0; pages < itemPageLimit; pages++) {
      const page = await this.managedItemPage(listId, 100, token, itemIds, tokens);
      const item = page.items.find((candidate) => candidate.itemId === itemId);
      if (item) return { fetchedAt: this.now().toISOString(), cached: false as const, lookupLimit: itemLookupLimit, item: managedItem(item)! };
      if (!page.nextToken) break;
      token = page.nextToken;
    }
    throw new Error('Item unavailable within lookup bound; lookup incomplete');
  }

  private async prepare(command: PersonalCommand): Promise<Prepared | undefined> {
    if (command.kind === 'create-list') {
      if (!validText(command.name, 100)) return undefined;
      return { write: command, target: 'list-create', review: command, summary: `create the Alexa list ${JSON.stringify(command.name)}` };
    }
    if (command.kind === 'create-reminder' || command.kind === 'create-timer') {
      if (!/^[a-f0-9]{64}$/.test(command.deviceId)
        || (command.label !== '' && !validText(command.label, 200))) return undefined;
      const durationMs = command.kind === 'create-timer' ? command.durationSeconds * 1000 : undefined;
      if (command.kind === 'create-timer' && (!Number.isInteger(command.durationSeconds)
        || command.durationSeconds < 1 || command.durationSeconds > 86_400)) return undefined;
      const alarmTime = command.kind === 'create-reminder' ? reminderInstant(command.when, command.timeZone) : undefined;
      if (command.kind === 'create-reminder' && (!alarmTime || alarmTime <= this.now().getTime() || !validText(command.label, 200))) return undefined;
      const devices = await this.notificationInventory();
      const device = devices.find((candidate) => candidate.id === command.deviceId);
      if (!device) return undefined;
      const review = { device: device.serial, deviceType: device.deviceType, name: device.name,
        ...(command.kind === 'create-timer' ? { customerId: device.customerId, transport: 'timer-text-command-v2',
          locale: command.locale ?? 'en-US', text: timerText(command.durationSeconds, command.label, command.locale) } : {}) };
      const target = JSON.stringify([device.serial, device.deviceType]);
      const display = `${JSON.stringify(device.name)} (${device.id.slice(0, 8)})`;
      if (command.kind === 'create-reminder' && alarmTime) {
        return {
          write: { kind: 'create-reminder', deviceSerial: device.serial, deviceType: device.deviceType, alarmTime, timeZone: command.timeZone, label: command.label },
          target, review, summary: `set reminder ${JSON.stringify(command.label)} on ${display} for ${command.when} in ${command.timeZone}`,
        };
      }
      if (command.kind === 'create-timer' && durationMs && device.customerId) {
        return {
          write: { kind: 'create-timer', deviceSerial: device.serial, deviceType: device.deviceType, customerId: device.customerId,
            durationMs, label: command.label, locale: command.locale ?? 'en-US' },
          target, review, summary: `start a ${command.durationSeconds}-second timer${command.label ? ` named ${JSON.stringify(command.label)}` : ''} on ${display} using an English Alexa timer command (may announce confirmation)`,
        };
      }
      return undefined;
    }
    if (!validId(command.listId)) return undefined;
    if ('itemId' in command && !validId(command.itemId)) return undefined;
    if (command.kind === 'add-item' && !validText(command.text, 200)) return undefined;
    if (command.kind === 'update-item' && (command.text === undefined && command.completed === undefined
      || (command.text !== undefined && !validText(command.text, 200)))) return undefined;
    const lists = await this.adapter.lists();
    if (!Array.isArray(lists) || lists.length > 5000) return undefined;
    const matches = lists.filter((list) => record(list) && list.listId === command.listId);
    if (matches.length !== 1 || !record(matches[0])) return undefined;
    const list = matches[0];
    if (typeof list.listName !== 'string' || !validText(list.listName, 200)) return undefined;
    const listName = JSON.stringify(list.listName);
    if (command.kind === 'delete-list') {
      if (list.listType !== 'CUSTOM' || !version(list.version)) return undefined;
      return {
        write: { kind: 'delete-list', listId: command.listId, version: list.version },
        target: command.listId, review: { name: list.listName, version: list.version },
        summary: `delete the custom Alexa list ${listName} and its contents`,
      };
    }
    if (command.kind === 'add-item') {
      return {
        write: command, target: command.listId, review: { name: list.listName },
        summary: `add ${JSON.stringify(command.text)} to the Alexa list ${listName}`,
      };
    }
    const items = await this.adapter.listItems(command.listId, 100);
    if (!Array.isArray(items) || items.length > 100) return undefined;
    const matchesItem = items.filter((item) => record(item) && item.itemId === command.itemId);
    if (matchesItem.length !== 1 || !record(matchesItem[0])) return undefined;
    const item = matchesItem[0];
    if (!version(item.version) || typeof item.itemName !== 'string' || !validText(item.itemName, 200)
      || (item.itemStatus !== 'ACTIVE' && item.itemStatus !== 'COMPLETE')) return undefined;
    const review = { listName: list.listName, name: item.itemName, status: item.itemStatus, version: item.version };
    const target = JSON.stringify([command.listId, command.itemId]);
    if (command.kind === 'delete-item') {
      return {
        write: { kind: 'delete-item', listId: command.listId, itemId: command.itemId, version: item.version },
        target, review, summary: `delete ${JSON.stringify(item.itemName)} from the Alexa list ${listName}`,
      };
    }
    const text = command.text ?? item.itemName;
    const completed = command.completed ?? (item.itemStatus === 'COMPLETE');
    return {
      write: { kind: 'update-item', listId: command.listId, itemId: command.itemId, version: item.version, text, completed },
      target, review,
      summary: `change ${JSON.stringify(item.itemName)} in the Alexa list ${listName} to ${JSON.stringify(text)} (${completed ? 'complete' : 'active'})`,
    };
  }

  async execute(context: OperationContext, command: PersonalCommand, approval: PersonalApprovalInput = { canElicit: false }): Promise<PersonalReply> {
    const reply = await this.executeCommand(context, command, approval);
    return command.kind === 'create-reminder' && command.intent === 'proactive-copy'
      ? { ...reply, context: { intent: 'client-declared', presence: 'client-delegated' } }
      : reply;
  }

  private async executeCommand(context: OperationContext, command: PersonalCommand, approval: PersonalApprovalInput): Promise<PersonalReply> {
    if (this.options.writesEnabled === false) return { status: 'rejected', reason: 'writes_disabled' };
    if (command.kind === 'create-reminder' && command.intent !== undefined
      && command.intent !== 'direct' && command.intent !== 'proactive-copy') {
      return { status: 'rejected', reason: 'invalid_arguments' };
    }
    const intent = command.kind === 'create-reminder' ? command.intent ?? 'direct' : undefined;
    if (command.kind === 'create-reminder' && intent === 'proactive-copy') {
      const instant = reminderInstant(command.when, command.timeZone);
      const local = instant === undefined ? undefined : reminderLocalParts(instant, command.timeZone);
      if (command.timeZone !== 'Asia/Jerusalem' || !local || Number(local.time.slice(0, 2)) < 9) {
        return { status: 'skipped', reason: 'outside_proactive_time_window' };
      }
    }
    if (command.kind === 'create-reminder' && command.repeat !== undefined) {
      const instant = reminderInstant(command.when, command.timeZone);
      const local = instant === undefined ? undefined : reminderLocalParts(instant, command.timeZone);
      const repeat = local ? normalizeReminderRepeat(command.repeat, local.weekday) : undefined;
      if (!repeat) return { status: intent === 'proactive-copy' ? 'skipped' : 'rejected', reason: 'invalid_reminder_schedule' };
      return { status: intent === 'proactive-copy' ? 'skipped' : 'rejected', reason: 'recurring_reminders_unavailable' };
    }
    if (!context.operationKey || context.operationKey.length < 8 || context.operationKey.length > 128) {
      return { status: 'rejected', reason: 'invalid_arguments' };
    }
    const operation = `personal-${command.kind}`;
    const digestCommand = command.kind === 'create-reminder' && intent === 'direct'
      ? { ...command, intent: undefined } : command;
    const digest = createHmac('sha256', this.key).update('personal-command\0').update(JSON.stringify(digestCommand)).digest('hex');
    const operationKey = createHmac('sha256', this.key).update('personal-operation-key\0').update(context.operationKey).digest('hex');
    const privateContext = { ...context, operationKey };
    try {
      const existing = await this.journal.getByOperationKey(context.principal, operationKey);
      if (existing) {
        if (existing.client !== context.client) return { status: 'key_conflict' };
        return existing.argumentsHash === hashArguments({ digest }) ? replay(existing) : { status: 'key_conflict' };
      }
    } catch {
      return { status: 'not_dispatched' };
    }
    if ((command.kind === 'delete-list' || command.kind === 'delete-item') && !this.options.destructiveWrites) {
      return { status: 'rejected', reason: 'destructive_writes_disabled' };
    }
    if (command.kind === 'create-timer') {
      if (command.locale !== undefined && command.locale !== 'en-US') return { status: 'rejected', reason: 'unsupported_timer_locale' };
      if (!timerText(command.durationSeconds, command.label, command.locale)) return { status: 'rejected', reason: 'invalid_timer_name_or_duration' };
    }
    let prepared: Prepared | undefined;
    try { prepared = await this.prepare(command); }
    catch {
      return intent === 'proactive-copy'
        ? { status: 'skipped', reason: 'target_unavailable' }
        : { status: 'not_dispatched' };
    }
    if (!prepared) {
      return intent === 'proactive-copy'
        ? { status: 'skipped', reason: 'target_unavailable' }
        : { status: 'rejected', reason: 'invalid_or_unavailable_target' };
    }
    const target = createHmac('sha256', this.key).update('personal-target\0').update(prepared.target).digest('hex');
    const review = createHmac('sha256', this.key).update('personal-review\0').update(JSON.stringify(prepared.review)).digest('hex');
    const reviews = this.ownerReviews;
    const grantOperation: GrantOperation | undefined = command.kind === 'create-reminder' || command.kind === 'create-timer'
      ? command.kind : command.kind === 'add-item' ? 'add-item' : undefined;
    const grantTarget = command.kind === 'create-reminder' || command.kind === 'create-timer'
      ? command.deviceId : command.kind === 'add-item' ? command.listId : undefined;
    let authority: ReturnType<StandingGrantStore['decide']> | undefined;
    if (grantOperation && grantTarget && this.options.grants) {
      try {
        authority = this.options.grants.decide(context.principal, context.client, grantOperation, grantTarget,
          command.kind === 'create-reminder' && command.repeat !== undefined);
      } catch {
        return { status: 'not_dispatched' };
      }
    }
    if (intent === 'proactive-copy' && authority !== 'grant') {
      const reason = authority === 'disabled' ? 'master_disabled'
        : authority === 'denied' ? 'task_denied' : 'no_matching_grant';
      if (grantOperation && grantTarget && this.options.grants) {
        try {
          this.options.grants.audit(context.principal, context.client, grantOperation, grantTarget, undefined,
            `proactive_skipped:${reason}`, this.now());
        } catch {
          return { status: 'not_dispatched' };
        }
      }
      return { status: 'skipped', reason };
    }
    if (authority === 'disabled' || authority === 'denied') {
      if (grantOperation && grantTarget && this.options.grants) {
        try {
          this.options.grants.audit(context.principal, context.client, grantOperation, grantTarget, undefined, authority, this.now());
        } catch {
          return { status: 'not_dispatched' };
        }
      }
      return { status: 'rejected', reason: authority === 'disabled' ? 'master_disabled' : 'task_denied' };
    }
    let approvalNonce: string | undefined;
    let approvalSatisfied = false;
    try {
      const requestHash = createHmac('sha256', this.key).update('personal-review-request\0')
        .update(JSON.stringify({ operation, target, digest, operationKey, flow: 'personal-mcp-v1' })).digest('hex');
      const hasClientAnswer = approval.requestState !== undefined || approval.confirmation?.approvalId !== undefined;
      const useGrant = authority === 'grant' && approval.channel !== 'web' && !hasClientAnswer;
      if (!reviews && !useGrant) return { status: 'rejected', reason: 'approval_unsupported' };
      let pending: ReviewResult | undefined;
      let pendingCreated = false;
      if (reviews) {
        if (useGrant) pending = reviews.inspect(privateContext, requestHash, review, this.now());
        else {
          const requested = reviews.request(privateContext, requestHash, review, prepared.summary, this.now(), !!this.ownerPage);
          pending = requested.result;
          pendingCreated = requested.created;
        }
      }
      if (pending === 'key_conflict') return { status: 'key_conflict' };
      if (pending === 'conflict') return { status: 'rejected', reason: 'conflict' };
      if (pending === 'declined') return { status: 'rejected', reason: 'owner_declined' };
      if (pending === 'expired') return { status: 'rejected', reason: 'approval_expired' };
      if (pending === 'consumed') return { status: 'rejected', reason: 'approval_invalid' };
      const useMcp = pending !== undefined && approval.channel !== 'web' && this.options.approvals
        && (approval.canElicit || this.options.chatConfirmation === true || hasClientAnswer)
        && !(pending === 'approved' && !hasClientAnswer);
      if (useMcp) {
        const gate = await gateApproval({
          signer: this.options.approvals, journal: this.journal, now: this.now, precondition: review,
          onApprovalRequested: () => { this.onApprovalRequested?.(); },
        }, privateContext, target, operation, { digest, operationKey, client: context.client, flow: 'personal-mcp-v1' },
        prepared.summary, approval, this.options.chatConfirmation === true);
        if ('status' in gate) {
          if (gate.status === 'rejected' && gate.reason === 'owner_declined') {
            reviews?.clientDecision(privateContext, requestHash, review, 'declined', this.now());
          }
          return gate;
        }
        if (!reviews?.clientDecision(privateContext, requestHash, review, 'consumed', this.now())) {
          return { status: 'rejected', reason: 'approval_invalid' };
        }
        approvalNonce = gate.nonce;
        approvalSatisfied = true;
      } else if (pending === 'pending') {
        if (!this.ownerPage) return { status: 'rejected', reason: 'approval_unsupported' };
        if (pendingCreated) {
          try { this.onApprovalRequested?.(); } catch { /* delivery is best effort */ }
        }
        return {
          status: 'owner_approval_required', ownerPage: this.ownerPage,
          instructions: 'The owner must review this request on the owner page. Nothing has been sent to Alexa. Repeat this exact call with the same operationKey after approval.',
        };
      } else if (pending === 'approved') {
        if (!reviews?.consume(privateContext, requestHash, review, this.now())) {
          return { status: 'rejected', reason: 'approval_invalid' };
        }
        approvalSatisfied = true;
      }
    } catch {
      return { status: 'not_dispatched' };
    }

    let opened;
    try {
      opened = await this.journal.open(privateContext, operation, { digest }, [target], this.now());
    } catch {
      return { status: 'not_dispatched' };
    }
    if (opened.kind === 'key_conflict') return { status: 'key_conflict' };
    if (opened.kind === 'replayed') return replay(opened.record);
    if (approvalNonce) {
      try { this.journal.linkApproval(approvalNonce, opened.record.operationId); }
      catch {
        try { await this.journal.end(opened.record.operationId, { status: 'not_dispatched' }, this.now()); } catch { /* recover without replay */ }
        return { status: 'not_dispatched', operationId: opened.record.operationId };
      }
    }
    if (command.kind === 'create-reminder' || command.kind === 'create-timer') {
      let eligible: NotificationDevice[];
      try { eligible = await this.notificationInventory(); }
      catch {
        try {
          if (grantOperation && grantTarget) {
            this.options.grants?.audit(context.principal, context.client, grantOperation, grantTarget,
              undefined, 'eligibility_unavailable', this.now(), opened.record.operationId);
          }
        } catch {
          try { await this.journal.end(opened.record.operationId, { status: 'not_dispatched' }, this.now()); } catch { /* recover without replay */ }
          return { status: 'not_dispatched', operationId: opened.record.operationId };
        }
        try { await this.journal.end(opened.record.operationId, { status: 'not_dispatched' }, this.now()); } catch { /* recover without replay */ }
        return { status: 'not_dispatched', operationId: opened.record.operationId };
      }
      if (!eligible.some((device) => device.id === command.deviceId)) {
        try {
          if (grantOperation && grantTarget) {
            this.options.grants?.audit(context.principal, context.client, grantOperation, grantTarget,
              undefined, 'target_ineligible', this.now(), opened.record.operationId);
          }
        } catch {
          try { await this.journal.end(opened.record.operationId, { status: 'not_dispatched' }, this.now()); } catch { /* recover without replay */ }
          return { status: 'not_dispatched', operationId: opened.record.operationId };
        }
        try { await this.journal.end(opened.record.operationId, { status: 'not_dispatched' }, this.now()); } catch { /* recover without replay */ }
        return intent === 'proactive-copy'
          ? { status: 'skipped', reason: 'target_unavailable' }
          : { status: 'rejected', reason: 'invalid_or_unavailable_target' };
      }
    }
    let dispatchAudit: { operation: GrantOperation; target: string; grantId?: string; revision?: number } | undefined;
    if (grantOperation && grantTarget && this.options.grants) {
      try {
        const reservation = this.options.grants.authorizeDispatch(
          context.principal, context.client, grantOperation, grantTarget, approvalSatisfied,
          opened.record.operationId, this.now(), command.kind === 'create-reminder' && command.repeat !== undefined,
        );
        if (!reservation.allowed) {
          await this.journal.end(opened.record.operationId, { status: 'not_dispatched' }, this.now());
          return { status: 'not_dispatched', operationId: opened.record.operationId, reason: reservation.decision };
        }
        dispatchAudit = {
          operation: grantOperation,
          target: grantTarget,
          ...(reservation.grantId === undefined ? {} : { grantId: reservation.grantId }),
          ...(reservation.revision === undefined ? {} : { revision: reservation.revision }),
        };
      } catch {
        try { await this.journal.end(opened.record.operationId, { status: 'not_dispatched' }, this.now()); } catch { /* recovery reports unknown */ }
        return { status: 'not_dispatched', operationId: opened.record.operationId };
      }
    }
    let status: 'accepted' | 'unknown' | 'not_dispatched';
    try {
      const result = await this.adapter.personalWrite(prepared.write);
      status = result.status === 'response_received' ? 'accepted' : result.status === 'not_dispatched' ? 'not_dispatched' : 'unknown';
    } catch {
      status = 'unknown';
    }
    if (dispatchAudit && this.options.grants) {
      try {
        this.options.grants.audit(context.principal, context.client, dispatchAudit.operation, dispatchAudit.target,
          dispatchAudit.grantId && dispatchAudit.revision !== undefined
            ? { id: dispatchAudit.grantId, revision: dispatchAudit.revision } : undefined,
          status, this.now(), opened.record.operationId);
      } catch {
        status = 'unknown';
      }
    }
    try {
      await this.journal.end(opened.record.operationId, { status }, this.now());
    } catch {
      status = 'unknown';
    }
    return { status, operationId: opened.record.operationId };
  }
}
