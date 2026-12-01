/** Largest part of a receiver's response we keep (spec: first 4 KB). */
export const MAX_RESPONSE_BYTES = 4096;

export interface HttpOutcome {
  status: number | null;
  body: string | null;
  error: string | null;
  durationMs: number;
  success: boolean;
}

/**
 * Reads at most `max` bytes of the body and cancels the rest, so a receiver streaming gigabytes cannot
 * exhaust memory or hold the worker beyond the request timeout.
 */
export async function readCapped(response: Response, max = MAX_RESPONSE_BYTES): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = Buffer.concat(chunks).subarray(0, max);
  // PostgreSQL text cannot hold NUL; invalid UTF-8 becomes U+FFFD, and chars <= bytes keeps the 4096 CHECK.
  return bytes.toString('utf8').replaceAll('\u0000', '');
}

export interface PostOptions {
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

/**
 * POSTs one webhook. 2xx is success. Redirects are NOT followed (a 3xx is a failure; SSRF reasoning in the
 * spec), and a timeout or network error is reported as `error` with no status.
 */
export async function postWebhook(options: PostOptions): Promise<HttpOutcome> {
  const started = performance.now();
  const doFetch = options.fetchImpl ?? fetch;
  try {
    const response = await doFetch(options.url, {
      method: 'POST',
      headers: options.headers,
      body: options.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    const body = await readCapped(response);
    const durationMs = Math.round(performance.now() - started);
    const success = response.status >= 200 && response.status < 300;
    return { status: response.status, body, error: null, durationMs, success };
  } catch (err) {
    const durationMs = Math.round(performance.now() - started);
    const timedOut =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    const cause =
      err instanceof Error && err.cause instanceof Error ? `: ${err.cause.message}` : '';
    const message = timedOut
      ? `timeout after ${options.timeoutMs} ms`
      : `${err instanceof Error ? err.message : String(err)}${cause}`;
    return { status: null, body: null, error: message.slice(0, 1000), durationMs, success: false };
  }
}
