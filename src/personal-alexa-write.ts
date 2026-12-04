import AlexaRemote from 'alexa-remote2';
import type { WriteResponse } from './write-outcome.js';
import { timerText } from './personal-timer.js';
import { reminderLocalParts, type ReminderRepeat } from './personal-time.js';

type Callback = (error: Error | null, body?: unknown) => void;

export interface PersonalWriteClient {
  httpsGet(path: string, callback: Callback, flags: {
    method: 'POST' | 'PUT' | 'DELETE';
    data?: string;
    proofSafeWrite: true;
    proofPrivate: true;
    proofEmptyBodyOk?: true;
    proofDiagnostic?: (event: unknown) => void;
    proofPrivateError?: (body: unknown, errorType: unknown) => void;
    isRetry: true;
  }): void;
}

export type PersonalWrite =
  | { kind: 'create-list'; name: string }
  | { kind: 'delete-list'; listId: string; version: number }
  | { kind: 'add-item'; listId: string; text: string }
  | { kind: 'update-item'; listId: string; itemId: string; version: number; text: string; completed?: boolean }
  | { kind: 'delete-item'; listId: string; itemId: string; version: number }
  | { kind: 'create-reminder'; deviceSerial: string; deviceType: string; alarmTime: number; timeZone: string; label: string; repeat?: ReminderRepeat }
  | { kind: 'create-timer'; deviceSerial: string; deviceType: string; customerId: string; durationMs: number; label: string; locale?: string }
  | { kind: 'delete-timer'; notificationId: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const noControls = (value: string): boolean => [...value].every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127);
const validId = (id: string): boolean => id.length > 0 && id.length <= 256 && id !== '.' && id !== '..' && noControls(id);
const validText = (text: string, max: number): boolean =>
  text.trim().length > 0 && text.length <= max && noControls(text);
const validVersion = (version: number): boolean => Number.isSafeInteger(version) && version > 0;

function reminderTime(timestamp: number, timeZone: string): { date: string; time: string } | undefined {
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || !validId(timeZone)) return undefined;
  const local = reminderLocalParts(timestamp, timeZone);
  return local ? { date: local.date, time: local.time } : undefined;
}

function requestFor(page: string, command: PersonalWrite): {
  path: string;
  method: 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
  emptyOk?: true;
} | undefined {
  if (!/^amazon\.[a-z.]+$/.test(page)) return undefined;
  const lists = `https://www.${page}/alexashoppinglists/api/v2/lists`;
  switch (command.kind) {
    case 'create-list':
      return validText(command.name, 100)
        ? { path: lists, method: 'POST', body: { listName: command.name, listType: 'CUSTOM' } } : undefined;
    case 'delete-list':
      return validId(command.listId) && validVersion(command.version)
        ? { path: `${lists}/${encodeURIComponent(command.listId)}?version=${command.version}`, method: 'DELETE', emptyOk: true } : undefined;
    case 'add-item':
      return validId(command.listId) && validText(command.text, 200)
        ? { path: `${lists}/${encodeURIComponent(command.listId)}/items`, method: 'POST', body: { items: [{ itemType: 'KEYWORD', itemName: command.text }] } } : undefined;
    case 'update-item': {
      if (!validId(command.listId) || !validId(command.itemId) || !validVersion(command.version) || !validText(command.text, 200)) return undefined;
      const updates = [{ type: 'itemName', value: command.text }];
      if (command.completed !== undefined) updates.push({ type: 'itemStatus', value: command.completed ? 'COMPLETE' : 'ACTIVE' });
      return {
        path: `${lists}/${encodeURIComponent(command.listId)}/items/${encodeURIComponent(command.itemId)}?version=${command.version}`,
        method: 'PUT',
        body: { itemAttributesToUpdate: updates, itemAttributesToRemove: [] },
      };
    }
    case 'delete-item':
      return validId(command.listId) && validId(command.itemId) && validVersion(command.version)
        ? { path: `${lists}/${encodeURIComponent(command.listId)}/items/${encodeURIComponent(command.itemId)}?version=${command.version}`, method: 'DELETE', emptyOk: true } : undefined;
    case 'create-reminder': {
      if (command.repeat !== undefined) return undefined;
      const time = reminderTime(command.alarmTime, command.timeZone);
      return validId(command.deviceSerial) && validId(command.deviceType) && validText(command.label, 200) && time
        ? {
          path: '/api/notifications/createReminder', method: 'PUT',
          body: {
            type: 'Reminder', status: 'ON', deviceSerialNumber: command.deviceSerial, deviceType: command.deviceType,
            alarmTime: command.alarmTime, originalDate: time.date, originalTime: time.time, timeZoneId: command.timeZone, reminderLabel: command.label,
          },
        } : undefined;
    }
    case 'create-timer': {
      const text = timerText(command.durationMs / 1000, command.label, command.locale);
      return validId(command.deviceSerial) && validId(command.deviceType) && validId(command.customerId)
        && Number.isSafeInteger(command.durationMs) && command.durationMs >= 1000 && command.durationMs <= 86_400_000
        && command.durationMs % 1000 === 0 && text !== undefined
        ? {
          path: '/api/behaviors/preview', method: 'POST', emptyOk: true,
          body: {
            behaviorId: 'PREVIEW', status: 'ENABLED',
            sequenceJson: JSON.stringify({
              '@type': 'com.amazon.alexa.behaviors.model.Sequence',
              startNode: {
                '@type': 'com.amazon.alexa.behaviors.model.OpaquePayloadOperationNode',
                type: 'Alexa.TextCommand', skillId: 'amzn1.ask.1p.tellalexa',
                operationPayload: {
                  deviceSerialNumber: command.deviceSerial, deviceType: command.deviceType,
                  customerId: command.customerId, locale: command.locale ?? 'en-US', text,
                },
              },
            }),
          },
        } : undefined;
    }
    case 'delete-timer':
      return validId(command.notificationId)
        ? { path: `/api/notifications/${encodeURIComponent(command.notificationId)}`, method: 'DELETE', emptyOk: true } : undefined;
  }
}

function responseIsPlausible(command: PersonalWrite, body: unknown): boolean {
  if (!isRecord(body) || body.success === false || (Array.isArray(body.errors) && body.errors.length > 0)
    || (Array.isArray(body.failures) && body.failures.length > 0)) return false;
  switch (command.kind) {
    case 'create-list': return isRecord(body.listInfo) && typeof body.listInfo.listId === 'string' && body.listInfo.listId.length > 0;
    case 'add-item': return Array.isArray(body.itemInfoList) && body.itemInfoList.length === 1
      && isRecord(body.itemInfoList[0]) && typeof body.itemInfoList[0].itemId === 'string' && body.itemInfoList[0].itemId.length > 0;
    case 'update-item': return isRecord(body.itemInfo) && body.itemInfo.itemId === command.itemId
      && body.itemInfo.itemName === command.text
      && (command.completed === undefined || body.itemInfo.itemStatus === (command.completed ? 'COMPLETE' : 'ACTIVE'));
    case 'create-timer': return body.success === true;
    case 'create-reminder': return typeof body.id === 'string' && body.id.length > 0 && body.type === 'Reminder';
    case 'delete-list':
    case 'delete-item':
    case 'delete-timer': return body.success === true;
  }
}

type ErrorCategory = 'internal' | 'invalid_request' | 'unauthorized' | 'forbidden' | 'not_found' | 'throttled' | 'unavailable' | 'unrecognized' | 'absent';
type ErrorFormat = 'empty' | 'json_object' | 'json_other' | 'non_json' | 'too_large';

const errorCategories = new Map<string, ErrorCategory>([
  ['internalservererror', 'internal'], ['internal server error', 'internal'], ['internalfailure', 'internal'],
  ['invalidrequest', 'invalid_request'], ['invalidrequestexception', 'invalid_request'], ['validationexception', 'invalid_request'],
  ['unauthorized', 'unauthorized'], ['unauthorizedexception', 'unauthorized'],
  ['accessdenied', 'forbidden'], ['accessdeniedexception', 'forbidden'], ['forbidden', 'forbidden'],
  ['notfound', 'not_found'], ['notfoundexception', 'not_found'], ['resourcenotfoundexception', 'not_found'],
  ['throttling', 'throttled'], ['throttlingexception', 'throttled'], ['toomanyrequestsexception', 'throttled'],
  ['serviceunavailable', 'unavailable'], ['serviceunavailableexception', 'unavailable'],
]);

function classifyPrivateError(body: unknown, errorType: unknown): { format: ErrorFormat; category: ErrorCategory } {
  let format: ErrorFormat = 'empty';
  let parsed: unknown;
  if (typeof body === 'string' && body.length > 0) {
    if (body.length > 65_536) {
      format = 'too_large';
    } else {
      try {
        parsed = JSON.parse(body);
        format = isRecord(parsed) ? 'json_object' : 'json_other';
      } catch {
        format = 'non_json';
      }
    }
  }
  const candidates: unknown[] = [errorType];
  if (isRecord(parsed)) {
    const records = [parsed, ...(isRecord(parsed.error) ? [parsed.error] : [])];
    for (const record of records) {
      candidates.push(record.__type, record.code, record.errorCode, record.error, record.type, record.message);
    }
  }
  let category: ErrorCategory = 'absent';
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 256) continue;
    category = 'unrecognized';
    const token = candidate.split('#').at(-1)?.split(':')[0]?.trim().toLowerCase();
    const known = token ? errorCategories.get(token) : undefined;
    if (known) return { format, category: known };
  }
  return { format, category };
}

// This internal transport exposes only typed operations, never arbitrary client-selected URLs.
export async function dispatchPersonalWrite(client: PersonalWriteClient, page: string, command: PersonalWrite): Promise<WriteResponse> {
  const patch = AlexaRemote as unknown as { connectivityProofPatchVersion?: number; personalProofPatchVersion?: number };
  const request = requestFor(page, command);
  if (!request || patch.connectivityProofPatchVersion !== 1 || patch.personalProofPatchVersion !== 2) return { status: 'not_dispatched' };
  return new Promise((resolve) => {
    let httpStatus: number | undefined;
    let transportFailure: 'timeout' | 'network' | 'closed' | undefined;
    let upstreamError: { format: ErrorFormat; category: ErrorCategory } | undefined;
    const diagnostic = (event: unknown): void => {
      if (!isRecord(event)) return;
      if (event.kind === 'response' && typeof event.status === 'number' && Number.isInteger(event.status)
        && event.status >= 100 && event.status <= 599) httpStatus = event.status;
      if (event.kind === 'error' && (event.reason === 'timeout' || event.reason === 'network' || event.reason === 'closed')) transportFailure = event.reason;
    };
    const logTimer = (error: Error | null, body?: unknown): void => {
      if (command.kind !== 'create-timer') return;
      try {
        const shape = !error && isRecord(body) ? {
          hasId: typeof body.id === 'string' && body.id.length > 0,
          typeIsTimer: body.type === 'Timer',
          rejected: body.success === false || (Array.isArray(body.errors) && body.errors.length > 0)
            || (Array.isArray(body.failures) && body.failures.length > 0),
        } : undefined;
        console.log(`timer-write-diagnostic ${JSON.stringify({
          ...(httpStatus === undefined ? {} : { httpStatus }),
          ...(transportFailure === undefined ? {} : { transportFailure }),
          ...(upstreamError === undefined ? {} : { upstreamError }),
          result: error ? error.message === 'no JSON' ? 'invalid_json' : 'callback_error'
            : shape ? 'object_response' : 'non_object_response',
          ...(shape ? { shape } : {}),
        })}`);
      } catch { /* Diagnostics must not affect writes. */ }
    };
    try {
      client.httpsGet(request.path, (error, body) => {
        logTimer(error, body);
        resolve(error || !responseIsPlausible(command, body) ? { status: 'unknown' } : { status: 'response_received', body });
      }, {
        method: request.method,
        ...(request.body === undefined ? {} : { data: JSON.stringify(request.body) }),
        proofSafeWrite: true,
        proofPrivate: true,
        ...(request.emptyOk ? { proofEmptyBodyOk: true } : {}),
        ...(command.kind === 'create-timer' ? {
          proofDiagnostic: diagnostic,
          proofPrivateError: (body: unknown, errorType: unknown) => { upstreamError = classifyPrivateError(body, errorType); },
        } : {}),
        isRetry: true,
      });
    } catch {
      logTimer(new Error('dispatch error'));
      resolve({ status: 'unknown' });
    }
  });
}
