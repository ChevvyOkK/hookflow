export interface ClientOptions {
  apiUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
}

export interface SendEventInput {
  application: string;
  eventType: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface AcceptedEvent {
  messageId: string;
  deliveries: number;
  replayed: boolean;
  requestId: string | null;
}

export class HookFlowApiError extends Error {
  constructor(
    readonly status: number,
    readonly requestId: string | null,
    readonly retryAfter: string | null,
  ) {
    super(`HookFlow API returned HTTP ${status}`);
    this.name = 'HookFlowApiError';
  }
}

/** Server-side client. A caller can retry with the same idempotency key after an uncertain result. */
export function createHookFlowClient({ apiUrl, apiKey, fetchImpl = fetch }: ClientOptions) {
  const origin = new URL(apiUrl);
  if (
    !['http:', 'https:'].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash
  ) {
    throw new TypeError('apiUrl must be an HTTP(S) origin without credentials');
  }
  return {
    async sendEvent({
      application,
      eventType,
      payload,
      idempotencyKey,
      signal,
    }: SendEventInput): Promise<AcceptedEvent> {
      if (!application || application === '.' || application === '..') {
        throw new TypeError('application must be an app ID or UID');
      }
      const url = new URL(`/v1/apps/${encodeURIComponent(application)}/messages`, origin);
      const headers = new Headers({
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      });
      if (idempotencyKey !== undefined) headers.set('idempotency-key', idempotencyKey);
      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ event_type: eventType, payload }),
        redirect: 'error',
        signal,
      });
      const requestId = res.headers.get('x-request-id');
      if (res.status !== 200 && res.status !== 201) {
        await res.body?.cancel().catch(() => undefined);
        throw new HookFlowApiError(res.status, requestId, res.headers.get('retry-after'));
      }
      const body = (await res.json().catch(() => undefined)) as
        { id?: unknown; deliveries?: unknown } | undefined;
      if (
        typeof body?.id !== 'string' ||
        typeof body.deliveries !== 'number' ||
        !Number.isSafeInteger(body.deliveries) ||
        body.deliveries < 0
      ) {
        throw new Error('HookFlow returned an invalid event acknowledgment');
      }
      return {
        messageId: body.id,
        deliveries: body.deliveries,
        replayed: res.status === 200,
        requestId,
      };
    },
  };
}
