import { interpretState, type StateItem } from './read-probes.js';
import type { AlexaPort } from './ports.js';

export type TemperatureScale = 'CELSIUS' | 'FAHRENHEIT';
export type ThermostatMode = 'HEAT' | 'COOL' | 'AUTO' | 'OFF' | 'ECO';
export type ThermostatCommand =
  | { kind: 'temperature'; scale: TemperatureScale; temperature: number }
  | { kind: 'temperature'; scale: TemperatureScale; lower: number; upper: number }
  | { kind: 'thermostat_mode'; mode: ThermostatMode };

const CONTROLLER = 'Alexa.ThermostatController';
const CONFIGURATION = 'Alexa.ThermostatController.Configuration';
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const scalar = (value: unknown): unknown => isRecord(value) ? value.value : value;
const validScale = (value: unknown): value is TemperatureScale => value === 'CELSIUS' || value === 'FAHRENHEIT';
const celsius = (value: number, scale: TemperatureScale): number => scale === 'CELSIUS' ? value : (value - 32) * 5 / 9;

function one(items: StateItem[], namespace: string, property: string): StateItem | undefined {
  const found = items.filter((item) => item.namespace === namespace && item.property === property);
  return found.length === 1 ? found[0] : undefined;
}

function fresh(item: StateItem | undefined, now: Date): boolean {
  if (!item || item.timeOfSample === 'unknown') return false;
  const age = now.getTime() - Date.parse(item.timeOfSample);
  return age >= -30_000 && age <= 600_000;
}

type StateStage = 'preflight' | 'dispatch' | 'verification';
type StateResult = 'ok' | 'timeout' | 'read_failed' | 'malformed_response' | 'upstream_error'
  | 'endpoint_unreachable' | 'device_error' | 'entity_mismatch' | 'invalid_state' | 'no_state';

// State queries use appliance IDs, while Phoenix control requests use entity IDs.
export async function readThermostatState(adapter: Pick<AlexaPort, 'deviceState'>, id: string, now: Date, stage: StateStage): Promise<StateItem[] | undefined> {
  const started = Date.now();
  let result: StateResult = 'read_failed';
  try {
    const body = await adapter.deviceState(id);
    if (!isRecord(body) || !Array.isArray(body.deviceStates)
      || (body.errors !== undefined && !Array.isArray(body.errors))) {
      result = 'malformed_response';
      return undefined;
    }
    if (Array.isArray(body.errors) && body.errors.length > 0) {
      result = body.errors.some((error: unknown) => isRecord(error) && error.code === 'ENDPOINT_UNREACHABLE')
        ? 'endpoint_unreachable' : 'upstream_error';
      return undefined;
    }
    if (body.deviceStates.length !== 1) {
      result = body.deviceStates.length === 0 ? 'no_state' : 'malformed_response';
      return undefined;
    }
    const device = body.deviceStates[0];
    if (!isRecord(device) || !isRecord(device.entity)) {
      result = 'malformed_response';
      return undefined;
    }
    if (device.error) {
      result = isRecord(device.error) && device.error.code === 'ENDPOINT_UNREACHABLE' ? 'endpoint_unreachable' : 'device_error';
      return undefined;
    }
    if (device.entity.entityId !== id) {
      result = 'entity_mismatch';
      return undefined;
    }
    const parsed = interpretState(body, now);
    if (parsed.status !== 'ok' || parsed.errors.length !== 0) {
      result = parsed.status === 'no_state' ? 'no_state' : 'invalid_state';
      return undefined;
    }
    result = 'ok';
    return parsed.items;
  } catch (error) {
    result = error instanceof Error && error.name === 'AlexaReadTimeout' ? 'timeout' : 'read_failed';
    return undefined;
  } finally {
    console.log(`thermostat-state stage=${stage} ms=${Date.now() - started} result=${result}`);
  }
}

function bound(value: unknown, defaultScale: unknown): number | undefined {
  const number = isRecord(value) ? value.value : value;
  const scale = isRecord(value) ? value.scale : defaultScale;
  if (typeof number !== 'number' || !Number.isFinite(number) || !validScale(scale)) return undefined;
  const result = celsius(number, scale);
  return Number.isFinite(result) ? result : undefined;
}

function limits(items: StateItem[], key: 'heating' | 'cooling', now: Date): [number, number] | undefined {
  const ranges = items.filter((item) => item.namespace === CONFIGURATION && item.property === 'allowedTemperatureRange');
  if (ranges.length > 1) return undefined;
  if (ranges.length === 0) return [10, 30];
  if (!fresh(ranges[0], now)) return undefined;
  const value = ranges[0]?.value;
  if (!isRecord(value) || (!('heating' in value) && !('cooling' in value))) return undefined;
  if (!(key in value)) return [10, 30];
  const range = value[key];
  if (!isRecord(range)) return undefined;
  const scaleItems = items.filter((item) => item.namespace === CONFIGURATION && item.property === 'temperatureScale');
  if (scaleItems.length > 1) return undefined;
  if ((!isRecord(range.minimum) || !isRecord(range.maximum)) && !fresh(scaleItems[0], now)) return undefined;
  const scale = scalar(scaleItems[0]?.value);
  const min = bound(range.minimum, scale);
  const max = bound(range.maximum, scale);
  return min !== undefined && max !== undefined && min <= max ? [min, max] : undefined;
}

export function thermostatParameters(command: ThermostatCommand): Record<string, unknown> {
  if (command.kind === 'thermostat_mode') return { action: 'setThermostatMode', 'thermostatMode.value': command.mode };
  const scale = command.scale.toLowerCase();
  return 'temperature' in command
    ? { action: 'setTargetTemperature', 'targetTemperature.value': command.temperature, 'targetTemperature.scale': scale }
    : { action: 'setTargetTemperature', 'lowerSetTemperature.value': command.lower, 'lowerSetTemperature.scale': scale, 'upperSetTemperature.value': command.upper, 'upperSetTemperature.scale': scale };
}

export function supportsThermostatMode(capability: Record<string, unknown>, mode: ThermostatMode): boolean {
  if (!['HEAT', 'COOL', 'AUTO', 'OFF', 'ECO'].includes(mode)) return false;
  const configuration = capability.configuration;
  if (!isRecord(configuration) || !Array.isArray(configuration.supportedModes)) return false;
  return configuration.supportedModes.some((item) => scalar(item) === mode);
}

export function supportsSetpoints(capability: Record<string, unknown>, command: Extract<ThermostatCommand, { kind: 'temperature' }>): boolean {
  const properties = capability.properties;
  if (!isRecord(properties) || !Array.isArray(properties.supported)) return false;
  const names = properties.supported.flatMap((item) => isRecord(item) && typeof item.name === 'string' ? [item.name] : []);
  return ('temperature' in command ? ['targetSetpoint'] : ['lowerSetpoint', 'upperSetpoint']).every((name) => names.includes(name));
}

export function validateTemperature(command: Extract<ThermostatCommand, { kind: 'temperature' }>, items: StateItem[], now: Date): boolean {
  if (!validScale(command.scale)) return false;
  for (const property of ['thermostatMode', 'targetSetpoint', 'lowerSetpoint', 'upperSetpoint']) {
    if (items.filter((item) => item.namespace === CONTROLLER && item.property === property).length > 1) return false;
  }
  const currentMode = one(items, CONTROLLER, 'thermostatMode');
  if (!fresh(currentMode, now)) return false;
  const mode = scalar(currentMode?.value);
  if (mode !== 'HEAT' && mode !== 'COOL' && mode !== 'AUTO' && mode !== 'ECO') return false;
  const validSetpoint = (name: string) => {
    const item = one(items, CONTROLLER, name);
    return fresh(item, now) && isRecord(item?.value) && typeof item.value.value === 'number'
      && Number.isFinite(item.value.value) && validScale(item.value.scale);
  };
  const inRange = (value: number, key: 'heating' | 'cooling') => {
    const range = limits(items, key, now);
    const temp = celsius(value, command.scale);
    return Number.isFinite(value) && range !== undefined && temp >= range[0] - 1e-9 && temp <= range[1] + 1e-9;
  };
  if ('temperature' in command) {
    if (!validSetpoint('targetSetpoint')
      || one(items, CONTROLLER, 'lowerSetpoint') || one(items, CONTROLLER, 'upperSetpoint')) return false;
    return mode === 'HEAT' ? inRange(command.temperature, 'heating')
      : mode === 'COOL' ? inRange(command.temperature, 'cooling')
        : inRange(command.temperature, 'heating') && inRange(command.temperature, 'cooling');
  }
  if ((mode !== 'AUTO' && mode !== 'ECO') || !validSetpoint('lowerSetpoint')
    || !validSetpoint('upperSetpoint') || one(items, CONTROLLER, 'targetSetpoint')) return false;
  return command.lower < command.upper && inRange(command.lower, 'heating') && inRange(command.upper, 'cooling');
}

export function thermostatMatches(command: ThermostatCommand, items: StateItem[], now: Date): boolean {
  if (command.kind === 'thermostat_mode') {
    const item = one(items, CONTROLLER, 'thermostatMode');
    return fresh(item, now) && scalar(item?.value) === command.mode;
  }
  const matches = (property: string, expected: number) => {
    const item = one(items, CONTROLLER, property);
    if (!fresh(item, now) || !isRecord(item?.value) || typeof item.value.value !== 'number' || !validScale(item.value.scale)) return false;
    return Math.abs(celsius(item.value.value, item.value.scale) - celsius(expected, command.scale)) < 1e-6;
  };
  return 'temperature' in command ? matches('targetSetpoint', command.temperature)
    : matches('lowerSetpoint', command.lower) && matches('upperSetpoint', command.upper);
}
