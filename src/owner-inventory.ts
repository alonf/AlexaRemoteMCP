import type { CatalogService } from './catalog-service.js';
import { listDevices } from './inventory.js';
import type { AlexaPort } from './ports.js';
import type { PersonalService } from './personal-service.js';
import type { SessionHealth } from './session-manager.js';
import { echoesOf } from './speech-service.js';
import { volumeTargetDigest } from './urgent-volume.js';

export async function ownerInventory(options: {
  catalog: CatalogService;
  adapter: AlexaPort;
  sessionHealth: () => SessionHealth;
  personal?: PersonalService;
}) {
  const { catalog, revision } = options.catalog.snapshot();
  const result = await listDevices(options.adapter, options.sessionHealth(), new Date(), catalog, true);
  const seen = new Set(result.status === 'ok' ? result.devices.map((d) => d.id) : []);
  let echoes: Array<{ id: string; name: string; online: boolean; isGroup: boolean }> = [];
  let echoInventory: unknown;
  try {
    echoInventory = await options.adapter.echoDevices();
    const raw = echoInventory !== null && typeof echoInventory === 'object' && 'devices' in echoInventory
      && Array.isArray(echoInventory.devices) ? echoInventory.devices : [];
    echoes = echoesOf(echoInventory).map((e) => {
      const item = raw.find((value: unknown) => value !== null && typeof value === 'object'
        && 'serialNumber' in value && value.serialNumber === e.serial) as Record<string, unknown> | undefined;
      return {
        id: e.serial, name: e.name, online: e.online,
        isGroup: item?.isMultiroomDevice === true || item?.deviceFamily === 'WHA'
          || (Array.isArray(item?.clusterMembers) && item.clusterMembers.length > 0),
      };
    });
  } catch { /* the speaker section is simply empty */ }
  const echoIds = new Set(echoes.map((echo) => echo.id));
  const catalogOnly = [...catalog].filter(([id, entry]) => !seen.has(id) && !echoIds.has(id)
    && !entry.speaker).map(([id, entry]) => ({ id, catalog: entry }));
  const speakers = echoes.map((e) => ({ ...e, recoveryRef: volumeTargetDigest(e.id), flags: catalog.get(e.id)?.speaker ?? {}, catalog: catalog.get(e.id), personalNotifications: options.personal?.notificationAllowed(e.id, e.name, echoInventory) ?? false }));
  for (const [id, entry] of catalog) {
    if (entry.speaker && !echoIds.has(id) && !seen.has(id)) {
      speakers.push({ id, name: 'Unavailable Echo', online: false, isGroup: false, recoveryRef: volumeTargetDigest(id),
        flags: entry.speaker, catalog: entry, personalNotifications: entry.personalNotifications === true });
    }
  }
  return result.status === 'ok' ? { ...result, catalogOnly, speakers, catalogRevision: revision }
    : { ...result, devices: [], catalogOnly, speakers, catalogRevision: revision };
}
