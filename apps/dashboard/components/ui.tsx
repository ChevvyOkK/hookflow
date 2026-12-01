import type { ReactNode } from 'react';

export function Badge({ status }: { status: string }) {
  return <span className={`badge ${status}`}>{status}</span>;
}

export function ErrorBox({ error }: { error: string | null }) {
  return error ? (
    <div className="error" role="alert">
      {error}
    </div>
  ) : null;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function Time({ iso }: { iso: string }) {
  const d = new Date(iso);
  return <time dateTime={iso}>{d.toLocaleString()}</time>;
}

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
