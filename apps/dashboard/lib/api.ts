export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Problem {
  title?: string;
  detail?: string;
}

/** Calls the HookFlow API through the dashboard's proxy. Errors carry the problem+json detail. */
export async function api<T>(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method: init.method ?? 'GET',
    headers: {
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...init.headers,
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    cache: 'no-store',
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const json: unknown = text ? JSON.parse(text) : undefined;
  if (!res.ok) {
    const p = (json ?? {}) as Problem;
    throw new ApiError(res.status, p.detail ?? p.title ?? `Request failed (${res.status})`);
  }
  return json as T;
}

export interface Page<T> {
  data: T[];
  next_cursor: string | null;
}

export interface Org {
  id: string;
  name: string;
  role: 'owner' | 'admin' | 'viewer';
  current: boolean;
}
export interface Me {
  kind: 'session' | 'api_key';
  org: { id: string; name: string };
  role: 'owner' | 'admin' | 'viewer';
  user: { id: string; email: string } | null;
}
export interface AppItem {
  id: string;
  name: string;
  uid: string;
  created_at: string;
}
export interface EndpointItem {
  id: string;
  app_id: string;
  url: string;
  event_filter: string[];
  disabled_at: string | null;
  rate_limit: number | null;
  created_at: string;
}
export type DeliveryStatus = 'pending' | 'succeeded' | 'failed';
export interface MessageItem {
  id: string;
  event_type: string;
  created_at: string;
  delivery_status: DeliveryStatus | 'none';
}
export interface DeliveryItem {
  id: string;
  endpoint_id: string;
  status: DeliveryStatus;
  attempt_count: number;
  next_attempt_at: string | null;
}
export interface MessageDetail extends MessageItem {
  app_id: string;
  payload: unknown;
  idempotency_key: string | null;
  deliveries: DeliveryItem[];
}
export interface AttemptItem {
  id: string;
  delivery_id: string;
  endpoint_id: string;
  started_at: string;
  duration_ms: number | null;
  response_status: number | null;
  response_body: string | null;
  error: string | null;
}
export interface StatsBucket {
  hour: string;
  ok: number;
  failed: number;
  p50_ms: number | null;
  p95_ms: number | null;
}
