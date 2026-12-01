'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, type EndpointItem, type Page } from '../lib/api';
import { canWrite, useSession } from './session';
import { Badge, Empty, ErrorBox, Time, messageOf } from './ui';

export function EndpointsPanel({ appId }: { appId: string }) {
  const me = useSession();
  const [items, setItems] = useState<EndpointItem[] | null>(null);
  const [url, setUrl] = useState('');
  const [filter, setFilter] = useState('');
  const [secret, setSecret] = useState<{ endpoint: string; value: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setItems((await api<Page<EndpointItem>>(`/v1/apps/${appId}/endpoints?limit=100`)).data);
    } catch (e) {
      setError(messageOf(e));
    }
  }, [appId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: () => Promise<void>): Promise<void> {
    setError(null);
    try {
      await action();
      await load();
    } catch (e) {
      setError(messageOf(e));
    }
  }

  const create = (e: FormEvent): Promise<void> => {
    e.preventDefault();
    return run(async () => {
      const event_filter = filter
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const created = await api<EndpointItem & { secret: string }>(`/v1/apps/${appId}/endpoints`, {
        method: 'POST',
        body: { url, event_filter },
      });
      setSecret({ endpoint: created.url, value: created.secret });
      setUrl('');
      setFilter('');
    });
  };

  const toggle = (ep: EndpointItem): Promise<void> =>
    run(async () => {
      await api(`/v1/apps/${appId}/endpoints/${ep.id}`, {
        method: 'PATCH',
        body: { disabled: ep.disabled_at === null },
      });
    });

  const rotate = (ep: EndpointItem): Promise<void> =>
    run(async () => {
      if (!window.confirm('Rotate the signing secret? The old secret stops working immediately.')) {
        return;
      }
      const res = await api<{ secret: string }>(
        `/v1/apps/${appId}/endpoints/${ep.id}/rotate-secret`,
        { method: 'POST' },
      );
      setSecret({ endpoint: ep.url, value: res.secret });
    });

  return (
    <>
      <ErrorBox error={error} />
      {secret && (
        <div className="notice" role="status">
          <strong>Signing secret for {secret.endpoint}</strong>
          <p className="mono" data-testid="secret">
            {secret.value}
          </p>
          <span className="small">This is the only time it is shown. Store it now.</span>{' '}
          <button className="btn small" onClick={() => setSecret(null)}>
            Dismiss
          </button>
        </div>
      )}
      {canWrite(me) && (
        <form className="card" onSubmit={(e) => void create(e)}>
          <div className="form-row">
            <div style={{ flex: 2 }}>
              <label htmlFor="ep-url">Endpoint URL</label>
              <input
                id="ep-url"
                type="url"
                placeholder="https://example.com/webhooks"
                required
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor="ep-filter">Event types (comma separated, empty = all)</label>
              <input
                id="ep-filter"
                placeholder="invoice.paid, invoice.failed"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
            <button className="btn primary" type="submit">
              Add endpoint
            </button>
          </div>
        </form>
      )}
      <div className="card">
        {items === null ? (
          <p className="muted">Loading...</p>
        ) : items.length === 0 ? (
          <Empty>No endpoints yet. Add one to start receiving messages.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>URL</th>
                <th>Events</th>
                <th>Status</th>
                <th>Created</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {items.map((ep) => (
                <tr key={ep.id}>
                  <td className="mono">{ep.url}</td>
                  <td>{ep.event_filter.length ? ep.event_filter.join(', ') : 'all'}</td>
                  <td>
                    <Badge status={ep.disabled_at ? 'disabled' : 'active'} />
                  </td>
                  <td>
                    <Time iso={ep.created_at} />
                  </td>
                  <td>
                    {canWrite(me) && (
                      <div className="actions">
                        <button className="btn small" onClick={() => void toggle(ep)}>
                          {ep.disabled_at ? 'Enable' : 'Disable'}
                        </button>
                        <button className="btn small" onClick={() => void rotate(ep)}>
                          Rotate secret
                        </button>
                      </div>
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
