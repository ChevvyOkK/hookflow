export type CheckName = 'postgres' | 'redis' | 'rabbitmq';
export type Check = () => Promise<void>;
export type Checks = Record<CheckName, Check>;

export interface CheckResult {
  status: 'up' | 'down';
  error?: string;
}

export interface HealthReport {
  status: 'ok' | 'degraded';
  checks: Record<CheckName, CheckResult>;
}

async function withTimeout(check: Check, ms: number): Promise<CheckResult> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  try {
    await Promise.race([check(), timeout]);
    return { status: 'up' };
  } catch (err) {
    return { status: 'down', error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/** Runs every dependency check in parallel, each with its own timeout. */
export async function runHealthChecks(checks: Checks, timeoutMs: number): Promise<HealthReport> {
  const names = Object.keys(checks) as CheckName[];
  const results = await Promise.all(names.map((n) => withTimeout(checks[n], timeoutMs)));
  const report = {} as Record<CheckName, CheckResult>;
  names.forEach((n, i) => {
    report[n] = results[i] as CheckResult;
  });
  const allUp = results.every((r) => r.status === 'up');
  return { status: allUp ? 'ok' : 'degraded', checks: report };
}
