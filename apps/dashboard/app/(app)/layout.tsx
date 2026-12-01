'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { SessionContext } from '../../components/session';
import { ErrorBox, messageOf } from '../../components/ui';
import { api, ApiError, type Me, type Org } from '../../lib/api';

const NAV = [
  { href: '/apps', label: 'Applications' },
  { href: '/event-types', label: 'Event types' },
];

export default function Shell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [me, setMe] = useState<Me | null>(null);
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [m, o] = await Promise.all([
        api<Me>('/v1/auth/me'),
        api<{ data: Org[] }>('/v1/auth/orgs'),
      ]);
      setMe(m);
      setOrgs(o.data);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) router.replace('/login');
      else setError(messageOf(e));
    }
  }, [router]);

  useEffect(() => {
    void load();
  }, [load]);

  async function switchOrg(orgId: string): Promise<void> {
    try {
      await api('/v1/auth/switch-org', { method: 'POST', body: { orgId } });
      // A full reload drops every piece of client state that belonged to the previous organization.
      window.location.href = '/apps';
    } catch (e) {
      setError(messageOf(e));
    }
  }

  async function createOrg(): Promise<void> {
    const name = window.prompt('Name of the new organization');
    if (!name?.trim()) return;
    try {
      await api('/v1/auth/orgs', { method: 'POST', body: { name: name.trim() } });
      window.location.href = '/apps';
    } catch (e) {
      setError(messageOf(e));
    }
  }

  async function logout(): Promise<void> {
    await api('/v1/auth/logout', { method: 'POST' }).catch(() => undefined);
    router.replace('/login');
  }

  if (!me) {
    return (
      <div className="container">
        <ErrorBox error={error} />
        {error ? null : <p className="muted">Loading...</p>}
      </div>
    );
  }

  return (
    <SessionContext.Provider value={me}>
      <header className="topbar">
        <Link href="/apps" className="brand">
          HookFlow
        </Link>
        <nav className="nav" aria-label="Main">
          {NAV.map((n) => (
            <Link
              key={n.href}
              href={n.href}
              className={pathname.startsWith(n.href) ? 'active' : undefined}
            >
              {n.label}
            </Link>
          ))}
        </nav>
        <div className="who">
          <select
            aria-label="Organization"
            value={me.org.id}
            onChange={(e) => void switchOrg(e.target.value)}
          >
            {orgs.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name} ({o.role})
              </option>
            ))}
          </select>
          <button className="btn small" onClick={() => void createOrg()}>
            New org
          </button>
          <span className="muted small">{me.user?.email}</span>
          <button className="btn small" onClick={() => void logout()}>
            Sign out
          </button>
        </div>
      </header>
      <main className="container">
        <ErrorBox error={error} />
        {children}
      </main>
    </SessionContext.Provider>
  );
}
