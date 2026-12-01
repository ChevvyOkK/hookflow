import { z } from 'zod';
import { badRequest } from './errors.js';

export const pageQuery = {
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(1000).optional(),
};

export interface Page<T> {
  data: T[];
  next_cursor: string | null;
}

export function encodeCursor(values: Array<string | number>): string {
  return Buffer.from(JSON.stringify(values)).toString('base64url');
}

/** Cursors are opaque to clients; a malformed one is a client error, never a 500. */
export function decodeCursor(
  cursor: string | undefined,
  arity: number,
): Array<string | number> | undefined {
  if (cursor === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(parsed) &&
      parsed.length === arity &&
      parsed.every((v) => typeof v === 'string' || typeof v === 'number')
    ) {
      return parsed as Array<string | number>;
    }
  } catch {
    // falls through to the error below
  }
  throw badRequest('Invalid cursor');
}

/** Repositories fetch `limit + 1` rows; the extra row only tells whether another page exists. */
export function toPage<R, T>(
  rows: R[],
  limit: number,
  map: (row: R) => T,
  cursorOf: (last: R) => string,
): Page<T> {
  const hasMore = rows.length > limit;
  const slice = hasMore ? rows.slice(0, limit) : rows;
  const last = slice[slice.length - 1];
  return { data: slice.map(map), next_cursor: hasMore && last ? cursorOf(last) : null };
}
