'use client';

import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { ErrorBox, messageOf } from '../../components/ui';
import { api } from '../../lib/api';

export default function LoginPage() {
  const router = useRouter();
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [orgName, setOrgName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === 'login') {
        await api('/v1/auth/login', { method: 'POST', body: { email, password } });
      } else {
        await api('/v1/auth/signup', { method: 'POST', body: { email, password, orgName } });
      }
      router.replace('/apps');
    } catch (err) {
      setError(messageOf(err));
      setBusy(false);
    }
  }

  return (
    <div className="auth-box">
      <div className="card">
        <h1>HookFlow</h1>
        <p className="muted">
          {mode === 'login' ? 'Sign in to your dashboard' : 'Create an account'}
        </p>
        <ErrorBox error={error} />
        <form onSubmit={(e) => void submit(e)}>
          <label htmlFor="email">Email</label>
          <input
            id="email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <label htmlFor="password">Password</label>
          <input
            id="password"
            type="password"
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            required
            minLength={mode === 'signup' ? 10 : 1}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {mode === 'signup' && (
            <>
              <label htmlFor="org">Organization name</label>
              <input
                id="org"
                required
                value={orgName}
                onChange={(e) => setOrgName(e.target.value)}
              />
              <p className="muted small">Password: at least 10 characters.</p>
            </>
          )}
          <p>
            <button className="btn primary" type="submit" disabled={busy}>
              {mode === 'login' ? 'Sign in' : 'Create account'}
            </button>
          </p>
        </form>
        <button
          className="btn small"
          type="button"
          onClick={() => {
            setMode(mode === 'login' ? 'signup' : 'login');
            setError(null);
          }}
        >
          {mode === 'login' ? 'Need an account? Sign up' : 'I already have an account'}
        </button>
      </div>
    </div>
  );
}
