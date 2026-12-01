import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = join(__dirname, 'migrations');
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.sql'))
  .sort();

describe('sql migrations', () => {
  it('exist and are named with unique numeric prefixes', () => {
    expect(files.length).toBeGreaterThan(0);
    const prefixes = files.map((f) => Number(f.split('_')[0]));
    expect(prefixes.every(Number.isFinite)).toBe(true);
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });

  it.each(files)('%s has both Up and Down sections, Up first', (file) => {
    const sql = readFileSync(join(dir, file), 'utf8');
    const up = sql.indexOf('-- Up Migration');
    const down = sql.indexOf('-- Down Migration');
    expect(up).toBeGreaterThanOrEqual(0);
    expect(down).toBeGreaterThan(up);
  });

  it('keeps the partial outbox index for the relay', () => {
    const all = files.map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    expect(all).toMatch(/ON outbox \(id\) WHERE published_at IS NULL/);
  });
});
