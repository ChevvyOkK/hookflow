'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { canWrite, useSession } from '../../../../components/session';
import { Badge, Empty, ErrorBox, Time, messageOf } from '../../../../components/ui';
import {
  api,
  type AttemptItem,
  type EndpointItem,
  type MessageDetail,
  type Page,
} from '../../../../lib/api';

const POLL_MS = 2000;

export default function MessagePage() {
  const { id } = useParams<{ id: string }>();
  const me = useSession();
  const [message, setMessage] = useState<MessageDetail | null>(null);
  const [attempts, setAttempts] = useState<AttemptItem[]>([]);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const urlsLoaded = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [m, a] = await Promise.all([
        api<MessageDetail>(`/v1/messages/${id}`),
        api<Page<AttemptItem>>(`/v1/messages/${id}/attempts?limit=100`),
      ]);
      setMessage(m);
      setAttempts(a.data);
      if (!urlsLoaded.current) {
        urlsLoaded.current = true;
        const eps = await api<Page<EndpointItem>>(`/v1/apps/${m.app_id}/endpoints?limit=100`);
        setUrls(Object.fromEntries(eps.data.map((e) => [e.id, e.url])));
      }
    } catch (e) {
      setError(messageOf(e));
    }
  }, [id]);

  const active = message?.deliveries.some((d) => d.status === 'pending') ?? true;
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [active, load]);

  async function retry(deliveryId: string): Promise<void> {
    setError(null);
    try {
      await api(`/v1/deliveries/${deliveryId}/retry`, { method: 'POST' });
      await load();
    } catch (e) {
      setError(messageOf(e));
    }
  }

  if (!message) return <ErrorBox error={error} />;
  const label = (endpointId: string): string => urls[endpointId] ?? endpointId.slice(0, 8);

  return (
    <>
      <p className="small">
        <Link href={`/apps/${message.app_id}`}>Back to application</Link>
      </p>
      <div className="page-head">
        <div>
          <h1>Message</h1>
          <p className="muted mono">{message.id}</p>
        </div>
        <Badge status={message.delivery_status} />
      </div>
      <ErrorBox error={error} />

      <div className="card">
        <h2>Event</h2>
        <p>
          <span className="mono">{message.event_type}</span>{' '}
          <span className="muted">
            received <Time iso={message.created_at} />
          </span>
        </p>
        <pre>{JSON.stringify(message.payload, null, 2)}</pre>
      </div>

      <div className="card">
        <h2>Deliveries</h2>
        {message.deliveries.length === 0 ? (
          <Empty>No endpoint was subscribed to this event.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Endpoint</th>
                <th>Status</th>
                <th>Attempts</th>
                <th>Next attempt</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {message.deliveries.map((d) => (
                <tr key={d.id}>
                  <td className="mono">{label(d.endpoint_id)}</td>
                  <td>
                    <Badge status={d.status} />
                  </td>
                  <td>{d.attempt_count}</td>
                  <td>{d.next_attempt_at ? <Time iso={d.next_attempt_at} /> : '-'}</td>
                  <td>
                    {d.status === 'failed' && canWrite(me) && (
                      <button className="btn small" onClick={() => void retry(d.id)}>
                        Retry
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <h2>Attempts</h2>
        {attempts.length === 0 ? (
          <Empty>No attempts yet.</Empty>
        ) : (
          <table aria-label="Attempts">
            <thead>
              <tr>
                <th>#</th>
                <th>Started</th>
                <th>Endpoint</th>
                <th>Result</th>
                <th>Duration</th>
                <th>Response</th>
              </tr>
            </thead>
            <tbody>
              {attempts.map((a, i) => (
                <tr key={a.id}>
                  <td>{i + 1}</td>
                  <td>
                    <Time iso={a.started_at} />
                  </td>
                  <td className="mono">{label(a.endpoint_id)}</td>
                  <td>
                    {a.response_status !== null ? (
                      <Badge
                        status={
                          a.response_status >= 200 && a.response_status < 300
                            ? 'succeeded'
                            : 'failed'
                        }
                      />
                    ) : (
                      <Badge status="failed" />
                    )}{' '}
                    <span data-testid="attempt-result">
                      {a.response_status !== null ? a.response_status : (a.error ?? 'error')}
                    </span>
                  </td>
                  <td>{a.duration_ms === null ? '-' : `${a.duration_ms} ms`}</td>
                  <td>
                    {a.response_body ? (
                      <details>
                        <summary>Body</summary>
                        <pre>{a.response_body}</pre>
                      </details>
                    ) : (
                      '-'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
