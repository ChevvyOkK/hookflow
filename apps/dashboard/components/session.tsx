'use client';

import { createContext, useContext } from 'react';
import type { Me } from '../lib/api';

export const SessionContext = createContext<Me | null>(null);

export function useSession(): Me {
  const me = useContext(SessionContext);
  if (!me) throw new Error('useSession outside of the authenticated shell');
  return me;
}

/** viewer is read-only; owner and admin can change things. The API enforces it, the UI only hides buttons. */
export const canWrite = (me: Me): boolean => me.role !== 'viewer';
