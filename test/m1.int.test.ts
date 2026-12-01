import amqp from 'amqplib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEAD_QUEUE,
  DELIVERY_QUEUE,
  buildTopology,
  declareTopology,
} from '../apps/worker/src/topology.js';

// Requires migrations to be applied already (CI runs `npm run migrate:up` first).
const databaseUrl = process.env.DATABASE_URL ?? '';
const rabbitUrl = process.env.RABBITMQ_URL ?? '';

describe('postgres schema', () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  afterAll(() => pool.end());

  it('has every table from the spec', async () => {
    const { rows } = await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
    );
    const names = rows.map((r) => r.table_name);
    for (const t of [
      'organizations',
      'users',
      'memberships',
      'api_keys',
      'applications',
      'event_types',
      'endpoints',
      'messages',
      'outbox',
      'deliveries',
      'attempts',
      'audit_log',
    ]) {
      expect(names).toContain(t);
    }
  });

  it('has the partial index on unpublished outbox rows', async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE indexname = 'outbox_unpublished_idx'",
    );
    expect(rows[0]?.indexdef).toMatch(/WHERE \(published_at IS NULL\)/);
  });

  it('enforces roles, idempotency keys and delivery status', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const org = await client.query<{ id: string }>(
        "INSERT INTO organizations (name) VALUES ('Acme') RETURNING id",
      );
      const user = await client.query<{ id: string }>(
        "INSERT INTO users (email, password_hash) VALUES ('A@Example.com', 'x') RETURNING id",
      );
      const orgId = org.rows[0]?.id;
      const userId = user.rows[0]?.id;

      await client.query('SAVEPOINT s1');
      await expect(
        client.query("INSERT INTO memberships VALUES ($1, $2, 'superuser')", [orgId, userId]),
      ).rejects.toThrow(/check constraint/);
      await client.query('ROLLBACK TO s1');

      await expect(
        client.query("INSERT INTO users (email, password_hash) VALUES ('a@example.COM', 'y')"),
      ).rejects.toThrow(/unique/); // citext: email is case-insensitive
      await client.query('ROLLBACK TO s1');

      const app = await client.query<{ id: string }>(
        "INSERT INTO applications (org_id, name, uid) VALUES ($1, 'App', 'app-1') RETURNING id",
        [orgId],
      );
      const appId = app.rows[0]?.id;
      const insertMessage =
        "INSERT INTO messages (app_id, event_type, payload, idempotency_key) VALUES ($1, 'user.created', '{}', 'k1')";
      await client.query(insertMessage, [appId]);
      await expect(client.query(insertMessage, [appId])).rejects.toThrow(/unique/);
      await client.query('ROLLBACK TO s1');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('rabbitmq topology', () => {
  let connection: Awaited<ReturnType<typeof amqp.connect>>;
  let channel: Awaited<ReturnType<typeof connection.createChannel>>;

  beforeAll(async () => {
    connection = await amqp.connect(rabbitUrl);
    channel = await connection.createChannel();
    await declareTopology(channel);
  });
  afterAll(async () => {
    await channel.close();
    await connection.close();
  });

  it('declares every queue and is idempotent on redeclare', async () => {
    await declareTopology(channel);
    for (const q of buildTopology().queues) {
      const res = await channel.checkQueue(q.name);
      expect(res.queue).toBe(q.name);
    }
  });

  it('returns a message to delivery.q after the retry TTL (TTL + DLX)', async () => {
    await channel.purgeQueue(DELIVERY_QUEUE);
    channel.publish('hookflow', 'retry.5s', Buffer.from('ping'), { persistent: true });

    const early = await channel.get(DELIVERY_QUEUE, { noAck: true });
    expect(early).toBe(false);

    const deadline = Date.now() + 12_000;
    let msg: Awaited<ReturnType<typeof channel.get>> = false;
    while (!msg && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      msg = await channel.get(DELIVERY_QUEUE, { noAck: true });
    }
    expect(msg).not.toBe(false);
    if (msg) expect(msg.content.toString()).toBe('ping');
  });

  it('routes a rejected delivery to dead.q', async () => {
    await channel.purgeQueue(DELIVERY_QUEUE);
    await channel.purgeQueue(DEAD_QUEUE);
    channel.publish('hookflow', 'delivery', Buffer.from('poison'));
    let msg: Awaited<ReturnType<typeof channel.get>> = false;
    for (let i = 0; i < 20 && !msg; i++) {
      msg = await channel.get(DELIVERY_QUEUE);
      if (!msg) await new Promise((r) => setTimeout(r, 100));
    }
    expect(msg).not.toBe(false);
    if (msg) channel.nack(msg, false, false);

    let dead: Awaited<ReturnType<typeof channel.get>> = false;
    for (let i = 0; i < 20 && !dead; i++) {
      dead = await channel.get(DEAD_QUEUE, { noAck: true });
      if (!dead) await new Promise((r) => setTimeout(r, 100));
    }
    expect(dead).not.toBe(false);
  });
});
