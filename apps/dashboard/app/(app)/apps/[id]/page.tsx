'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { EndpointsPanel } from '../../../../components/EndpointsPanel';
import { MessagesPanel } from '../../../../components/MessagesPanel';
import { StatsPanel } from '../../../../components/StatsPanel';
import { ErrorBox, messageOf } from '../../../../components/ui';
import { api, type AppItem } from '../../../../lib/api';

type Tab = 'endpoints' | 'messages' | 'stats';
const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'endpoints', label: 'Endpoints' },
  { id: 'messages', label: 'Messages' },
  { id: 'stats', label: 'Stats' },
];

export default function AppPage() {
  const { id } = useParams<{ id: string }>();
  const [app, setApp] = useState<AppItem | null>(null);
  const [tab, setTab] = useState<Tab>('endpoints');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<AppItem>(`/v1/apps/${id}`).then(setApp, (e: unknown) => setError(messageOf(e)));
  }, [id]);

  return (
    <>
      <p className="small">
        <Link href="/apps">Applications</Link> / {app?.name ?? '...'}
      </p>
      <div className="page-head">
        <div>
          <h1>{app?.name ?? 'Application'}</h1>
          {app && <p className="muted mono">{app.uid}</p>}
        </div>
      </div>
      <ErrorBox error={error} />
      <div className="tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}>
            {t.label}
          </button>
        ))}
      </div>
      {tab === 'endpoints' && <EndpointsPanel appId={id} />}
      {tab === 'messages' && <MessagesPanel appId={id} />}
      {tab === 'stats' && <StatsPanel appId={id} />}
    </>
  );
}
