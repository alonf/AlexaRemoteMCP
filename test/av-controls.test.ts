import assert from 'node:assert/strict';
import { test } from 'node:test';
import './support/no-network.js';
import { parseActionPolicy } from '../src/action-policy.js';
import { listDevices } from '../src/inventory.js';
import { MutationService, type DeviceCommand } from '../src/mutation-service.js';
import { SqliteJournal } from '../src/sqlite-journal.js';
import { FakeAlexa } from './support/fake-alexa.js';

const device = (id: string, type: string, caps: string[]) => ({
  applianceId: id, friendlyName: id, applianceTypes: [type], capabilities: caps.map((interfaceName) => ({ interfaceName })),
});
const devices = {
  smarthomeDevices: [
    device('tv', 'TV', ['Alexa.PowerController', 'Alexa.Speaker', 'Alexa.StepSpeaker']),
    device('activity', 'ACTIVITY_TRIGGER', ['Alexa.PowerController', 'Alexa.StepSpeaker']),
    device('hub', 'HUB', ['Alexa.PowerController', 'Alexa.StepSpeaker']),
    device('cam', 'CAMERA', ['Alexa.PowerController']),
  ],
};

const run = async (id: string, command: DeviceCommand) => {
  const adapter = new FakeAlexa({ devices });
  const service = new MutationService(adapter, new SqliteJournal(':memory:'), { allowedTargets: new Set(['*']), modes: parseActionPolicy('other=allow') }, undefined, []);
  const reply = await service.execute({ principal: 'p', client: 'c' }, id, command);
  return { reply, writes: adapter.writes.map((w) => w.args) };
};

test('TVs, AV activities and hubs are listed as writable', async () => {
  const listed = await listDevices(new FakeAlexa({ devices }), 'usable');
  const flags = listed.status === 'ok' ? listed.devices.map((d) => [d.id, d.writable]) : [];
  assert.deepEqual(flags, [['tv', undefined], ['activity', undefined], ['hub', undefined]]);
});

test('power, absolute volume, volume steps and mute dispatch the matching Alexa actions', async () => {
  assert.deepEqual((await run('activity', { kind: 'power', on: true })).writes, [['activity', { action: 'turnOn' }]]);
  assert.deepEqual((await run('tv', { kind: 'volume', level: 30 })).writes, [['tv', { action: 'setVolume', volume: 30 }]]);
  assert.deepEqual((await run('hub', { kind: 'volume_step', steps: -3 })).writes, [['hub', { action: 'adjustVolume', volumeSteps: -3 }]]);
  assert.deepEqual((await run('activity', { kind: 'mute', muted: true })).writes, [['activity', { action: 'setMute', mute: true }]]);
});

test('absolute volume needs Alexa.Speaker, and cameras stay blocked', async () => {
  const stepOnly = await run('activity', { kind: 'volume', level: 30 });
  assert.deepEqual([stepOnly.reply.reason, stepOnly.writes.length], ['unsupported_capability', 0]);
  const cam = await run('cam', { kind: 'power', on: false });
  assert.deepEqual([cam.reply.reason, cam.writes.length], ['safety_class', 0]);
});
