// Rendered per request: the page must reflect the API's health right now, not at build time.
export const dynamic = 'force-dynamic';

interface Health {
  status: string;
  checks: Record<string, { status: string; error?: string }>;
}

async function fetchHealth(): Promise<Health | { error: string }> {
  const base = process.env.API_URL ?? 'http://localhost:3000';
  try {
    const res = await fetch(`${base}/healthz`, { cache: 'no-store' });
    return (await res.json()) as Health;
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'API unreachable' };
  }
}

export default async function Home() {
  const health = await fetchHealth();
  return (
    <main>
      <h1>HookFlow</h1>
      <p>Dashboard skeleton (M1). API status:</p>
      {'error' in health ? (
        <p>
          <strong>API unreachable:</strong> {health.error}
        </p>
      ) : (
        <>
          <p>
            <strong>{health.status}</strong>
          </p>
          <ul>
            {Object.entries(health.checks).map(([name, c]) => (
              <li key={name}>
                {name}: {c.status}
                {c.error ? ` (${c.error})` : ''}
              </li>
            ))}
          </ul>
        </>
      )}
    </main>
  );
}
