const reserved = new Set([
  'alexa', 'amazon', 'and', 'or', 'then', 'if', 'while', 'set', 'start', 'stop', 'cancel', 'pause', 'resume',
  'add', 'remove', 'delete', 'turn', 'open', 'close', 'unlock', 'lock', 'switch', 'enable', 'disable',
  'call', 'announce', 'say', 'speak', 'play', 'buy', 'order', 'send', 'run', 'sleep', 'alarm',
  'timer', 'reminder', 'seconds', 'minutes', 'hours', 'for', 'on', 'off', 'light', 'lights', 'music', 'playback',
]);

export function timerText(durationSeconds: number, name: string, locale = 'en-US'): string | undefined {
  if (locale !== 'en-US' || !Number.isInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > 86_400) return undefined;
  if (name === '') return `set a timer for ${durationSeconds} seconds`;
  if (typeof name !== 'string' || name.length > 40 || !/^[A-Za-z]{1,20}(?: [A-Za-z]{1,20}){0,2}$/.test(name)
    || name.toLowerCase().split(' ').some((word) => reserved.has(word))) return undefined;
  return `set a ${name} timer for ${durationSeconds} seconds`;
}
