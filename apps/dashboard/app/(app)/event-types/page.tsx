'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { canWrite, useSession } from '../../../components/session';
import { Empty, ErrorBox, messageOf } from '../../../components/ui';
import { api, type Page } from '../../../lib/api';

interface EventType {
  name: string;
  schema: Record<string, unknown>;
}

export default function EventTypesPage() {
  const me = useSession();
  const [items, setItems] = useState<EventType[] | null>(null);
  const [name, setName] = useState('');
  const [schema, setSchema] = useState('{\n  "type": "object"\n}');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setItems((await api<Page<EventType>>('/v1/event-types?limit=100')).data);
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
    let parsed: unknown;
    try {
      parsed = JSON.parse(schema);
    } catch {
      setError('The schema is not valid JSON');
      return;
    }
    try {
      await api('/v1/event-types', { method: 'POST', body: { name, schema: parsed } });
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
          <h1>Event types</h1>
          <p className="muted">
            A message can only be sent with a registered type; its payload is validated against the
            JSON Schema.
          </p>
        </div>
      </div>
      <ErrorBox error={error} />
      {canWrite(me) && (
        <form className="card" onSubmit={(e) => void create(e)}>
          <label htmlFor="et-name">Name</label>
          <input
            id="et-name"
            placeholder="invoice.paid"
            pattern="[a-z0-9_.\-]{1,128}"
            title="Lowercase letters, digits, dot, dash and underscore"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <label htmlFor="et-schema">JSON Schema (2020-12)</label>
          <textarea id="et-schema" value={schema} onChange={(e) => setSchema(e.target.value)} />
          <p>
            <button className="btn primary" type="submit">
              Register event type
            </button>
          </p>
        </form>
      )}
      <div className="card">
        {items === null ? (
          <p className="muted">Loading...</p>
        ) : items.length === 0 ? (
          <Empty>No event types registered.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Schema</th>
              </tr>
            </thead>
            <tbody>
              {items.map((t) => (
                <tr key={t.name}>
                  <td className="mono">{t.name}</td>
                  <td className="mono">{JSON.stringify(t.schema)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
