'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { canWrite, useSession } from '../../../components/session';
import { Empty, ErrorBox, Time, messageOf } from '../../../components/ui';
import { api, type AppItem, type Page } from '../../../lib/api';

export default function AppsPage() {
  const me = useSession();
  const [apps, setApps] = useState<AppItem[] | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setApps((await api<Page<AppItem>>('/v1/apps?limit=100')).data);
    } catch (e) {
      setError(messageOf(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function create(e: FormEvent): Promise<void> {
    e.preventDefault();
    setError(null);
    try {
      await api('/v1/apps', { method: 'POST', body: { name } });
      setName('');
      await load();
    } catch (err) {
      setError(messageOf(err));
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Applications</h1>
          <p className="muted">Customers of {me.org.name} that receive webhooks.</p>
        </div>
      </div>
      <ErrorBox error={error} />
      {canWrite(me) && (
        <form className="card form-row" onSubmit={(e) => void create(e)}>
          <div>
            <label htmlFor="app-name">New application</label>
            <input
              id="app-name"
              placeholder="Acme Corp"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <button className="btn primary" type="submit">
            Create application
          </button>
        </form>
      )}
      <div className="card">
        {apps === null ? (
          <p className="muted">Loading...</p>
        ) : apps.length === 0 ? (
          <Empty>No applications yet. Create the first one above.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>uid</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {apps.map((a) => (
                <tr key={a.id}>
                  <td>
                    <Link href={`/apps/${a.id}`}>{a.name}</Link>
                  </td>
                  <td className="mono">{a.uid}</td>
                  <td>
                    <Time iso={a.created_at} />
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
