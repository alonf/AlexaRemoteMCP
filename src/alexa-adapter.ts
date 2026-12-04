import AlexaRemote from 'alexa-remote2';
import type { AlexaPort, AlexaTransportDiagnostic, StateReadOptions } from './ports.js';
import { parseMediaVolume, type MediaVolume } from './media-volume.js';
import { awaitWriteResponse } from './write-outcome.js';
import { dispatchPersonalWrite, type PersonalWrite, type PersonalWriteClient } from './personal-alexa-write.js';

type Callback = (error: Error | null, body?: unknown) => void;

export interface AlexaProbeClient extends PersonalWriteClient {
  _options: { amazonPage?: string };
  getDevices(callback: Callback): void;
  getPlayerInfo(device: string, callback: Callback): void;
  getMedia(device: string, callback: Callback): void;
  getSmarthomeDevicesV2(callback: Callback): void;
  getSmarthomeGroups(callback: Callback): void;
  getAutomationRoutines(limit: number, callback: Callback): void;
  querySmarthomeDevices(ids: string[], type: string, timeout: number, callback: Callback, diagnostic?: (event: AlexaTransportDiagnostic) => void, skipThrottleRetry?: boolean): void;
  getDoNotDisturb(callback: Callback): void;
  discoverSmarthomeDevice(callback: Callback): void;
  executeSmarthomeDeviceAction(ids: string[], parameters: unknown, type: string, callback: Callback, diagnostic?: (event: AlexaTransportDiagnostic) => void): void;
  executeAutomationRoutine(device: string, routine: object, callback: Callback): void;
  setDoNotDisturb(device: string, enabled: boolean, callback: Callback): void;
  sendSequenceCommand(serialOrName: string | string[], command: string, value: unknown, callback: Callback): void;
  sendMultiSequenceCommand(device: string, commands: Array<{ command: string; value: unknown }>, sequenceType: string, overrideCustomerId: null, callback: Callback): void;
  getListsV2(callback: Callback): void;
  getListItemsV2(listId: string, options: { limit: number }, callback: Callback): void;
  getNotifications(cached: boolean, callback: Callback): void;
}

function read(invoke: (callback: Callback) => void, classifyTimeout = false): Promise<unknown> {
  return new Promise((resolve, reject) => {
    try {
      invoke((error, body) => {
        if (!error) return resolve(body);
        const failure = new Error('Alexa read failed');
        if (classifyTimeout && error.message === 'Timeout') failure.name = 'AlexaReadTimeout';
        reject(failure);
      });
    } catch {
      reject(new Error('Alexa read failed'));
    }
  });
}

function personalRead(invoke: (callback: Callback) => void): Promise<unknown> {
  const patched = AlexaRemote as unknown as { personalProofPatchVersion?: number };
  if (patched.personalProofPatchVersion !== 2) return Promise.reject(new Error('Alexa read failed'));
  return read(invoke);
}

export class AlexaAdapter implements AlexaPort {
  constructor(private readonly client: AlexaProbeClient) {}

  echoDevices(): Promise<unknown> {
    return read((callback) => this.client.getDevices(callback));
  }

  personalEchoDevices(): Promise<unknown> {
    return personalRead((callback) => this.client.getDevices(callback));
  }

  playerInfo(device: string): Promise<unknown> {
    return read((callback) => this.client.getPlayerInfo(device, callback));
  }

  mediaInfo(device: string): Promise<unknown> {
    return read((callback) => this.client.getMedia(device, callback));
  }

  async mediaVolume(device: string): Promise<MediaVolume> {
    return parseMediaVolume(await this.mediaInfo(device));
  }

  smartHomeDevices(): Promise<unknown> {
    return read((callback) => this.client.getSmarthomeDevicesV2(callback));
  }

  smartHomeGroups(): Promise<unknown> {
    return read((callback) => this.client.getSmarthomeGroups(callback));
  }

  routines(limit: number): Promise<unknown> {
    return read((callback) => this.client.getAutomationRoutines(limit, callback));
  }

  deviceState(id: string, entityType = 'APPLIANCE', diagnostic?: (event: AlexaTransportDiagnostic) => void, options?: StateReadOptions): Promise<unknown> {
    return read((callback) => this.client.querySmarthomeDevices([id], entityType, 15000, callback, diagnostic, options?.skipThrottleRetry), true);
  }

  dnd(): Promise<unknown> {
    return read((callback) => this.client.getDoNotDisturb(callback));
  }

  discover(): Promise<unknown> {
    return read((callback) => this.client.discoverSmarthomeDevice(callback));
  }

  lists(): Promise<unknown> {
    return personalRead((callback) => this.client.getListsV2(callback));
  }

  listItems(listId: string, limit: number): Promise<unknown> {
    return personalRead((callback) => this.client.getListItemsV2(listId, { limit }, callback));
  }

  async listItemsPage(listId: string, limit: number, nextToken?: string): Promise<{ items: unknown[]; nextToken?: string }> {
    const page = this.client._options?.amazonPage ?? '';
    const patch = AlexaRemote as unknown as { connectivityProofPatchVersion?: number; personalProofPatchVersion?: number };
    if (patch.connectivityProofPatchVersion !== 1 || patch.personalProofPatchVersion !== 2
      || !/^amazon\.[a-z.]+$/.test(page) || !listId || listId.length > 256 || listId === '.' || listId === '..'
      || [...listId].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
      || !Number.isInteger(limit) || limit < 1 || limit > 100
      || (nextToken !== undefined && (nextToken.length === 0 || nextToken.length > 2048))) {
      throw new Error('Alexa read failed');
    }
    const body = await read((callback) => this.client.httpsGet(
      `https://www.${page}/alexashoppinglists/api/v2/lists/${encodeURIComponent(listId)}/items/fetch?limit=${limit}`,
      callback,
      { method: 'POST', data: JSON.stringify(nextToken === undefined ? {} : { nextToken }), proofPrivate: true, proofSafeWrite: true, isRetry: true },
    ));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Alexa read failed');
    const result = body as Record<string, unknown>;
    if (!Array.isArray(result.itemInfoList) || result.itemInfoList.length > limit
      || (result.nextToken !== undefined && result.nextToken !== null
        && (typeof result.nextToken !== 'string' || result.nextToken.length === 0 || result.nextToken.length > 2048))) {
      throw new Error('Alexa read failed');
    }
    return {
      items: result.itemInfoList,
      ...(typeof result.nextToken === 'string' ? { nextToken: result.nextToken } : {}),
    };
  }

  reminders(): Promise<unknown> {
    return personalRead((callback) => this.client.getNotifications(false, callback));
  }

  personalWrite(command: PersonalWrite) {
    return dispatchPersonalWrite(this.client, this.client._options?.amazonPage ?? '', command);
  }

  controlDevice(id: string, parameters: unknown, diagnostic?: (event: AlexaTransportDiagnostic) => void) {
    return awaitWriteResponse((callback) => this.client.executeSmarthomeDeviceAction(
      [id], parameters, 'APPLIANCE', callback, diagnostic,
    ));
  }

  runRoutine(device: string, routine: object) {
    return awaitWriteResponse((callback) => this.client.executeAutomationRoutine(device, routine, callback));
  }

  setDnd(device: string, enabled: boolean) {
    return awaitWriteResponse((callback) => this.client.setDoNotDisturb(device, enabled, callback));
  }

  // `speak` says the text on one device; `announce` plays it on every listed device, with Alexa's announcement chime.
  speak(serials: string[], mode: 'speak' | 'announce', text: string) {
    return awaitWriteResponse((callback) => this.client.sendSequenceCommand(
      mode === 'speak' ? (serials[0] as string) : serials, mode === 'speak' ? 'speak' : 'announcement', text, callback,
    ));
  }

  setVolume(serial: string, level: number) {
    return awaitWriteResponse((callback) => this.client.sendSequenceCommand(serial, 'volume', level, callback));
  }

  testVolumeSequence(device: string) {
    return awaitWriteResponse((callback) => this.client.sendMultiSequenceCommand(device, [
      { command: 'volume', value: 70 },
      { command: 'wait', value: 2 },
      { command: 'announcement', value: 'This is an announcement volume test.' },
      { command: 'wait', value: 10 },
      { command: 'volume', value: 10 },
    ], 'SerialNode', null, callback));
  }
}
