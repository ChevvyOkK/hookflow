import type { SsrfGuard } from '@hookflow/core';
import { Agent, fetch as undiciFetch } from 'undici';

/**
 * A fetch whose sockets resolve host names through the SSRF guard. The address that passed the check is the
 * address the socket connects to, so DNS cannot be re-pointed between "check" and "connect". IP-literal hosts
 * skip DNS entirely and are checked by guard.validateUrl before the request (delivery.ts).
 *
 * The agent keeps connections alive; a reused connection goes to an address that passed the check when it
 * was opened, and its lifetime is bounded by the keep-alive timeout.
 */
export function createGuardedFetch(guard: SsrfGuard): {
  fetch: typeof fetch;
  close(): Promise<void>;
} {
  const agent = new Agent({
    connect: { lookup: guard.lookup },
    keepAliveTimeout: 10_000,
    // Redirects are never followed by the worker (redirect: 'manual'); no interceptor is needed here.
  });
  return {
    fetch: ((input: string | URL | Request, init?: RequestInit) =>
      undiciFetch(input as string, {
        ...(init as object),
        dispatcher: agent,
      })) as unknown as typeof fetch,
    close: () => agent.close(),
  };
}
