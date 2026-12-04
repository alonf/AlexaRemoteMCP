import type { JournalBegin, JournalRecord } from './journal.js';
import type { Outcome } from './outcomes.js';
import type { WriteResponse } from './write-outcome.js';
import type { MediaVolume } from './media-volume.js';
import type { PersonalWrite } from './personal-alexa-write.js';

export type { SessionStore as CredentialStore } from './session-manager.js';

export type AlexaTransportDiagnostic =
  | { kind: 'response'; status: number; elapsedMs: number }
  | { kind: 'retry'; reason: 'throttled' | 'unavailable'; delayMs: number }
  | { kind: 'error'; reason: 'timeout' | 'network' | 'closed' };

export interface StateReadOptions {
  skipThrottleRetry?: boolean;
}

export interface AlexaPort {
  echoDevices(): Promise<unknown>;
  personalEchoDevices(): Promise<unknown>;
  mediaVolume(device: string): Promise<MediaVolume>;
  smartHomeDevices(): Promise<unknown>;
  smartHomeGroups(): Promise<unknown>;
  routines(limit: number): Promise<unknown>;
  deviceState(id: string, entityType?: string, diagnostic?: (event: AlexaTransportDiagnostic) => void, options?: StateReadOptions): Promise<unknown>;
  dnd(): Promise<unknown>;
  discover(): Promise<unknown>;
  controlDevice(id: string, parameters: unknown, diagnostic?: (event: AlexaTransportDiagnostic) => void): Promise<WriteResponse>;
  runRoutine(device: string, routine: object): Promise<WriteResponse>;
  setDnd(device: string, enabled: boolean): Promise<WriteResponse>;
  speak(serials: string[], mode: 'speak' | 'announce', text: string): Promise<WriteResponse>;
  setVolume(serial: string, level: number): Promise<WriteResponse>;
  lists(): Promise<unknown>;
  listItems(listId: string, limit: number): Promise<unknown>;
  listItemsPage(listId: string, limit: number, nextToken?: string): Promise<{ items: unknown[]; nextToken?: string }>;
  reminders(): Promise<unknown>;
  personalWrite(command: PersonalWrite): Promise<WriteResponse>;
}

export interface OperationStore {
  begin(operation: string, args: unknown, targets: string[], now?: Date): Promise<JournalBegin>;
  end(operationId: string, outcome: Outcome, now?: Date): Promise<void>;
  read(): Promise<JournalRecord[]>;
  recover(): Promise<JournalRecord[]>;
}
