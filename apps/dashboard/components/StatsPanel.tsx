'use client';

import { useEffect, useState } from 'react';
import { api, type StatsBucket } from '../lib/api';
import { LineChart } from './LineChart';
import { ErrorBox, messageOf } from './ui';

const RANGES = [
  { hours: 24, label: 'Last 24 hours' },
  { hours: 168, label: 'Last 7 days' },
];

const hourLabel = (iso: string): string =>
  new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit' });

export function StatsPanel({ appId }: { appId: string }) {
  const [hours, setHours] = useState(24);
  const [buckets, setBuckets] = useState<StatsBucket[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ buckets: StatsBucket[] }>(`/v1/apps/${appId}/stats?hours=${hours}`).then(
      (r) => setBuckets(r.buckets),
      (e: unknown) => setError(messageOf(e)),
    );
  }, [appId, hours]);

  if (!buckets) return <ErrorBox error={error} />;

  const ok = buckets.reduce((n, b) => n + b.ok, 0);
  const failed = buckets.reduce((n, b) => n + b.failed, 0);
  const total = ok + failed;
  const rate = total === 0 ? null : (ok / total) * 100;
  const labels = buckets.map((b) => hourLabel(b.hour));

  return (
    <>
      <ErrorBox error={error} />
      <div className="chips" role="group" aria-label="Time range">
        {RANGES.map((r) => (
          <button
            key={r.hours}
            className="chip"
            aria-pressed={hours === r.hours}
            onClick={() => setHours(r.hours)}
          >
            {r.label}
          </button>
        ))}
      </div>
      <div className="tiles">
        <div className="tile">
          <div className="muted small">Attempts</div>
          <div className="value">{total}</div>
        </div>
        <div className="tile">
          <div className="muted small">Success rate</div>
          <div className="value" data-testid="success-rate">
            {rate === null ? 'n/a' : `${rate.toFixed(1)}%`}
          </div>
        </div>
        <div className="tile">
          <div className="muted small">Failed attempts</div>
          <div className="value">{failed}</div>
        </div>
      </div>
      {total === 0 ? (
        <div className="card empty">No delivery attempts in this period.</div>
      ) : (
        <div className="charts">
          <LineChart
            title="Success rate per hour"
            unit="%"
            yMax={100}
            labels={labels}
            series={[
              {
                label: 'Successful attempts',
                color: 'var(--ok)',
                values: buckets.map((b) =>
                  b.ok + b.failed === 0 ? null : (b.ok / (b.ok + b.failed)) * 100,
                ),
              },
            ]}
          />
          <LineChart
            title="Attempt latency per hour"
            unit=" ms"
            labels={labels}
            series={[
              { label: 'p50', color: 'var(--accent)', values: buckets.map((b) => b.p50_ms) },
              { label: 'p95', color: 'var(--warn)', values: buckets.map((b) => b.p95_ms) },
            ]}
          />
        </div>
      )}
      <p className="muted small">
        Latency is the duration of the HTTP request to the receiver, from the attempt log.
      </p>
    </>
  );
}
