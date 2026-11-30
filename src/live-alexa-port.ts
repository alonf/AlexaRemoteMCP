import type { AlexaPort } from './ports.js';

export function createLiveAlexaPort(current: () => AlexaPort, readInventory: () => Promise<unknown>): AlexaPort {
  return {
    echoDevices: () => current().echoDevices(),
    personalEchoDevices: () => current().personalEchoDevices(),
    mediaVolume: (device) => current().mediaVolume(device),
    smartHomeDevices: () => readInventory(),
    smartHomeGroups: () => current().smartHomeGroups(),
    routines: (limit) => current().routines(limit),
    deviceState: (id, entityType, diagnostic, options) => current().deviceState(id, entityType, diagnostic, options),
    dnd: () => current().dnd(),
    discover: () => current().discover(),
    controlDevice: (id, parameters, diagnostic) => current().controlDevice(id, parameters, diagnostic),
    runRoutine: (device, routine) => current().runRoutine(device, routine),
    setDnd: (device, enabled) => current().setDnd(device, enabled),
    speak: (serials, mode, text) => current().speak(serials, mode, text),
    setVolume: (serial, level) => current().setVolume(serial, level),
    lists: () => current().lists(),
    listItems: (listId, limit) => current().listItems(listId, limit),
    listItemsPage: (listId, limit, nextToken) => current().listItemsPage(listId, limit, nextToken),
    reminders: () => current().reminders(),
    personalWrite: (command) => current().personalWrite(command),
  };
}
