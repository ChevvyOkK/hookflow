import type { Db } from '../db.js';

export interface StatsBucket {
  bucket: Date;
  ok: number;
  failed: number;
  p50_ms: number | null;
  p95_ms: number | null;
}

/**
 * Hourly delivery statistics of one application, computed from the attempt log. An attempt is "ok" when the
 * receiver answered 2xx; timeouts, network errors and other statuses are "failed". Latency is the duration of
 * the HTTP attempt (what the receiver took), not the time from accepting the message. Hours without attempts
 * are absent; the caller fills the gaps.
 */
export async function attemptStats(
  db: Db,
  orgId: string,
  appId: string,
  hours: number,
): Promise<StatsBucket[]> {
  const { rows } = await db.query<StatsBucket>(
    `SELECT to_timestamp(floor(extract(epoch FROM t.started_at) / 3600) * 3600) AS bucket,
            count(*) FILTER (WHERE t.response_status BETWEEN 200 AND 299)::int AS ok,
            count(*) FILTER (WHERE t.response_status IS NULL OR t.response_status NOT BETWEEN 200 AND 299)::int AS failed,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY t.duration_ms) AS p50_ms,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY t.duration_ms) AS p95_ms
       FROM attempts t
       JOIN deliveries d ON d.id = t.delivery_id
       JOIN messages m ON m.id = d.message_id
       JOIN applications a ON a.id = m.app_id
      WHERE a.org_id = $1 AND a.id = $2
        AND t.started_at >= to_timestamp(floor(extract(epoch FROM now()) / 3600) * 3600) - (($3::int - 1) * interval '1 hour')
      GROUP BY 1
      ORDER BY 1`,
    [orgId, appId, hours],
  );
  return rows;
}
