import AlexaRemote from 'alexa-remote2';

type WriteCallback = (error: Error | null, body?: unknown) => void;

export type WriteResponse =
  | { status: 'not_dispatched' }
  | { status: 'unknown' }
  | { status: 'rate_limited'; retryAfterMs?: number }
  | { status: 'response_received'; body: unknown };

function retryAfterMs(message: string, now: number): number | undefined {
  const raw = /^Uncertain write response status=429 err=\S+ retry-after=(.*?) reqid=/.exec(message)?.[1];
  if (!raw) return undefined;
  const until = /^\d+$/.test(raw) ? now + Number(raw) * 1000 : Date.parse(raw);
  const delay = Math.max(0, until - now);
  return Number.isSafeInteger(until) && Number.isSafeInteger(delay) ? delay : undefined;
}

export function awaitWriteResponse(
  dispatch: (callback: WriteCallback) => void,
): Promise<WriteResponse> {
  const patched = AlexaRemote as unknown as { connectivityProofPatchVersion?: number };
  if (patched.connectivityProofPatchVersion !== 1) {
    return Promise.resolve({ status: 'not_dispatched' });
  }
  return new Promise((resolve) => {
    try {
      dispatch((error, body) => {
        if (process.env.ALEXA_DIAG === '1') {
          const raw = error ? `error: ${error.message}` : `body: ${JSON.stringify(body)}`;
          console.log(`Alexa write result: ${raw.replace(/[A-Za-z0-9_\-.]{24,}/g, '<id>').slice(0, 500)}`);
        }
        if (error) {
          if (/^Uncertain write response status=429(?:\s|$)/.test(error.message)) {
            const delay = retryAfterMs(error.message, Date.now());
            resolve({ status: 'rate_limited', ...(delay === undefined ? {} : { retryAfterMs: delay }) });
          } else resolve({ status: 'unknown' });
        }
        else resolve({ status: 'response_received', body });
      });
    } catch {
      resolve({ status: 'unknown' });
    }
  });
}
