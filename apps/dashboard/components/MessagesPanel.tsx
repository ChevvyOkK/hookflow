'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type MessageItem, type Page } from '../lib/api';
import { canWrite, useSession } from './session';
import { Badge, Empty, ErrorBox, Time, messageOf } from './ui';

const FILTERS = ['all', 'pending', 'succeeded', 'failed'] as const;
type Filter = (typeof FILTERS)[number];
const PAGE_SIZE = 20;
const POLL_MS = 2000;

export function MessagesPanel({ appId }: { appId: string }) {
  const me = useSession();
  const [filter, setFilter] = useState<Filter>('all');
  const [items, setItems] = useState<MessageItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [eventType, setEventType] = useState('');
  const [payload, setPayload] = useState('{\n  "hello": "world"\n}');
  const [error, setError] = useState<string | null>(null);
  // Polling refreshes only the first page; once the user paged further, auto-refresh would shuffle the list.
  const pagedFurther = useRef(false);

  const query = useCallback(
    (after?: string | null): string => {
      const q = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (filter !== 'all') q.set('status', filter);
      if (after) q.set('cursor', after);
      return `/v1/apps/${appId}/messages?${q}`;
    },
    [appId, filter],
  );

  const loadFirst = useCallback(async () => {
    try {
      const page = await api<Page<MessageItem>>(query());
      setItems(page.data);
      setCursor(page.next_cursor);
      pagedFurther.current = false;
    } catch (e) {
      setError(messageOf(e));
    }
  }, [query]);

  useEffect(() => {
    setItems(null);
    void loadFirst();
    const timer = setInterval(() => {
      if (!pagedFurther.current && !document.hidden) void loadFirst();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [loadFirst]);

  async function loadMore(): Promise<void> {
    if (!cursor) return;
    try {
      const page = await api<Page<MessageItem>>(query(cursor));
      setItems((prev) => [...(prev ?? []), ...page.data]);
      setCursor(page.next_cursor);
      pagedFurther.current = true;
    } catch (e) {
      setError(messageOf(e));
    }
  }

  async function send(e: FormEvent): Promise<void> {
    e.preventDefault();
    setError(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      setError('The payload is not valid JSON');
      return;
    }
    try {
      await api(`/v1/apps/${appId}/messages`, {
        method: 'POST',
        body: { event_type: eventType, payload: parsed },
      });
      await loadFirst();
    } catch (err) {
      setError(messageOf(err));
    }
  }

  return (
    <>
      <ErrorBox error={error} />
      {canWrite(me) && (
        <form className="card" onSubmit={(e) => void send(e)}>
          <h2>Send a test message</h2>
          <label htmlFor="msg-type">Event type (must be registered)</label>
          <input
            id="msg-type"
            placeholder="invoice.paid"
            required
            value={eventType}
            onChange={(e) => setEventType(e.target.value)}
          />
          <label htmlFor="msg-payload">Payload (JSON object)</label>
          <textarea id="msg-payload" value={payload} onChange={(e) => setPayload(e.target.value)} />
          <p>
            <button className="btn primary" type="submit">
              Send message
            </button>
          </p>
        </form>
      )}
      <div className="chips" role="group" aria-label="Status filter">
        {FILTERS.map((f) => (
          <button key={f} className="chip" aria-pressed={filter === f} onClick={() => setFilter(f)}>
            {f}
          </button>
        ))}
      </div>
      <div className="card">
        {items === null ? (
          <p className="muted">Loading...</p>
        ) : items.length === 0 ? (
          <Empty>No messages{filter === 'all' ? ' yet' : ` with a ${filter} delivery`}.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Received</th>
                <th>Event type</th>
                <th>Status</th>
                <th>Message</th>
              </tr>
            </thead>
            <tbody>
              {items.map((m) => (
                <tr key={m.id}>
                  <td>
                    <Time iso={m.created_at} />
                  </td>
                  <td className="mono">{m.event_type}</td>
                  <td>
                    <Badge status={m.delivery_status} />
                  </td>
                  <td>
                    <Link href={`/messages/${m.id}`} className="mono">
                      {m.id.slice(0, 8)}
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {cursor && (
          <p>
            <button className="btn" onClick={() => void loadMore()}>
              Load more
            </button>
          </p>
        )}
      </div>
    </>
  );
}
