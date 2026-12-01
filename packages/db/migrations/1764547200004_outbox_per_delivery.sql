-- Up Migration
-- One outbox row per delivery (not per message): the relay publishes exactly the delivery it claimed, and a manual
-- retry is just one more outbox row for that delivery. Fan-out to endpoints happens in the same transaction that
-- accepts the message, so the set of recipients is fixed at accept time.
ALTER TABLE outbox ADD COLUMN delivery_id uuid NOT NULL REFERENCES deliveries (id) ON DELETE CASCADE;
CREATE INDEX outbox_delivery_id_idx ON outbox (delivery_id);

-- Down Migration
ALTER TABLE outbox DROP COLUMN delivery_id;
