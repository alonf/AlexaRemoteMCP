import type { AlexaPort } from '../../src/ports.js';
import type { WriteResponse } from '../../src/write-outcome.js';
import { parseMediaVolume } from '../../src/media-volume.js';
import type { PersonalWrite } from '../../src/personal-alexa-write.js';

export interface FakeCall {
  method: string;
  args: unknown[];
}

export interface FakeAlexaOptions {
  devices?: unknown;
  state?: Record<string, unknown>;
  write?: (call: FakeCall) => Promise<WriteResponse> | WriteResponse;
  echo?: unknown;
  media?: Record<string, unknown>;
  lists?: unknown;
  listItems?: Record<string, unknown>;
  reminders?: unknown;
}

export class FakeAlexa implements AlexaPort {
  readonly calls: FakeCall[] = [];

  constructor(private readonly options: FakeAlexaOptions = {}) {}

  private record(method: string, args: unknown[]): FakeCall {
    const call = { method, args };
    this.calls.push(call);
    return call;
  }

  private async write(method: string, args: unknown[]): Promise<WriteResponse> {
    const call = this.record(method, args);
    if (this.options.write) return this.options.write(call);
    return {
      status: 'response_received',
      body: { controlResponses: [{ entityId: String(args[0]), code: 'SUCCESS' }] },
    };
  }

  async echoDevices() { this.record('echoDevices', []); return this.options.echo ?? { devices: [] }; }
  async personalEchoDevices() { this.record('personalEchoDevices', []); return this.options.echo ?? { devices: [] }; }
  async mediaVolume(device: string) { this.record('mediaVolume', [device]); return parseMediaVolume(this.options.media?.[device]); }
  async smartHomeDevices() { this.record('smartHomeDevices', []); return this.options.devices ?? {}; }
  async smartHomeGroups() { this.record('smartHomeGroups', []); return {}; }
  async routines(limit: number) { this.record('routines', [limit]); return []; }
  async deviceState(id: string) { this.record('deviceState', [id]); return this.options.state?.[id] ?? {}; }
  async dnd() { this.record('dnd', []); return {}; }
  async discover() { this.record('discover', []); return {}; }
  async lists() { this.record('lists', []); return this.options.lists ?? []; }
  async listItems(listId: string, limit: number) { this.record('listItems', [listId, limit]); return this.options.listItems?.[listId] ?? []; }
  async listItemsPage(listId: string, limit: number, nextToken?: string): Promise<{ items: unknown[]; nextToken?: string }> {
    this.record('listItemsPage', [listId, limit, nextToken]);
    const items = this.options.listItems?.[listId] ?? [];
    if (!Array.isArray(items)) throw new Error('Invalid items');
    const offset = nextToken === undefined ? 0 : Number(nextToken);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > items.length) throw new Error('Invalid token');
    return { items: items.slice(offset, offset + limit),
      ...(offset + limit < items.length ? { nextToken: String(offset + limit) } : {}) };
  }
  async reminders() { this.record('reminders', []); return this.options.reminders ?? { notifications: [] }; }
  controlDevice(id: string, parameters: unknown[]) { return this.write('controlDevice', [id, parameters]); }
  runRoutine(device: string, routine: object) { return this.write('runRoutine', [device, routine]); }
  setDnd(device: string, enabled: boolean) { return this.write('setDnd', [device, enabled]); }
  speak(serials: string[], mode: string, text: string) { return this.write('speak', [serials, mode, text]); }
  setVolume(serial: string, level: number) { return this.write('setVolume', [serial, level]); }
  personalWrite(command: PersonalWrite) { return this.write('personalWrite', [command]); }

  get writes(): FakeCall[] {
    return this.calls.filter((c) => ['controlDevice', 'runRoutine', 'setDnd', 'speak', 'setVolume', 'personalWrite'].includes(c.method));
  }
}
