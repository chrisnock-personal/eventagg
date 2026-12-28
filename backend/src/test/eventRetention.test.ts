import { describe, it, expect, beforeEach } from "vitest";
import { randomUUID, randomBytes } from "crypto";
import { query, runWithOrgContext } from "../db/pool";
import { cullCompletedEvents, EventRetentionOptions } from "../services/eventRetention";
import { createTestOrg } from "./helpers";

const OFF: EventRetentionOptions = { enabled: false, maxDays: 365, maxBytes: 0 };

async function insertPolicy(orgId: string): Promise<string> {
  const id = randomUUID();
  await query(
    `INSERT INTO policies
       (id, org_id, name, domain, key_field, cradle_field, cradle_value, grave_field, grave_value)
     VALUES ($1, $2, $3, 'retention.*', 'orderId', 'eventType', 'order.created', 'eventType', 'order.delivered')`,
    [id, orgId, `Retention test ${randomUUID().slice(0, 8)}`],
  );
  return id;
}

// Inserts one completed event and one raw event that points at it. completed_at
// is "now" because the table is partitioned on it and only current quarters
// have partitions; the age limit is measured on ended_at, as in the purge route.
// key_field carries the payload: it is an unindexed TEXT column, so large
// random values fit (aggregation_key is btree-indexed and is size-limited).
async function insertCompleted(
  orgId: string,
  policyId: string,
  endedAgo: string,
  payloadBytes = 16,
): Promise<{ id: string; rawId: string }> {
  const id = randomUUID();
  const rawId = randomUUID();
  // Random hex does not compress much in TOAST, so the size cap sees real bytes.
  const payload = randomBytes(payloadBytes).toString("hex");
  await query(
    `INSERT INTO completed_events
       (id, org_id, policy_id, aggregation_key, key_field, raw_event_count,
        cradle_raw_event_id, grave_raw_event_id, started_at, ended_at, completed_at)
     VALUES ($1, $2, $3, $4, $5, 1, $6, $6,
             now() - interval '${endedAgo}' - interval '1 hour',
             now() - interval '${endedAgo}', now())`,
    [id, orgId, policyId, randomUUID().slice(0, 8), payload, rawId],
  );
  await query(
    `INSERT INTO raw_events (id, org_id, policy_id, completed_id, aggregation_key, sequence, body, received_at)
     VALUES ($1, $2, $3, $4, 'k', 1, '{}'::jsonb, now() - interval '${endedAgo}')`,
    [rawId, orgId, policyId, id],
  );
  return { id, rawId };
}

async function exists(table: "completed_events" | "raw_events", id: string): Promise<boolean> {
  const rows = await query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ${table} WHERE id = $1`, [id]);
  return Number(rows[0].n) > 0;
}

describe("completed-event retention", () => {
  let orgId: string;
  let policyId: string;

  beforeEach(async () => {
    await runWithOrgContext({ orgId: null, bypass: true }, async () => {
      orgId = (await createTestOrg()).id;
      policyId = await insertPolicy(orgId);
    });
  });

  it("does nothing while switched off (the default)", async () => {
    await runWithOrgContext({ orgId: null, bypass: true }, async () => {
      const old = await insertCompleted(orgId, policyId, "400 days");
      const res = await cullCompletedEvents(query, OFF);
      expect(res).toEqual({ deletedByAge: 0, deletedBySize: 0, rawEventsDeleted: 0 });
      expect(await exists("completed_events", old.id)).toBe(true);
    });
  });

  it("removes completed events past the age limit and their raw events", async () => {
    await runWithOrgContext({ orgId: null, bypass: true }, async () => {
      const old = await insertCompleted(orgId, policyId, "400 days");
      const recent = await insertCompleted(orgId, policyId, "2 days");
      const res = await cullCompletedEvents(query, { enabled: true, maxDays: 365, maxBytes: 0 });
      expect(res.deletedByAge).toBeGreaterThanOrEqual(1);
      expect(res.rawEventsDeleted).toBeGreaterThanOrEqual(1);
      expect(await exists("completed_events", old.id)).toBe(false);
      expect(await exists("raw_events", old.rawId)).toBe(false);
      expect(await exists("completed_events", recent.id)).toBe(true);
    });
  });

  it("size cap removes oldest first and never the newest completed event", async () => {
    await runWithOrgContext({ orgId: null, bypass: true }, async () => {
      const a = await insertCompleted(orgId, policyId, "3 days", 8000);
      const b = await insertCompleted(orgId, policyId, "2 days", 8000);
      // "-1 day" ends in the future so this is the newest row even when other
      // test files have left completed events behind in the shared test DB.
      const newest = await insertCompleted(orgId, policyId, "-1 day", 8000);
      // Cap of 1 byte: every older row goes, the newest stays.
      const res = await cullCompletedEvents(query, { enabled: true, maxDays: 0, maxBytes: 1 });
      expect(res.deletedBySize).toBeGreaterThanOrEqual(3);
      expect(await exists("completed_events", a.id)).toBe(false);
      expect(await exists("completed_events", b.id)).toBe(false);
      expect(await exists("completed_events", newest.id)).toBe(true);
      expect(await exists("raw_events", newest.rawId)).toBe(true);
    });
  });

  it("size cap stops once the table is back under the limit", async () => {
    await runWithOrgContext({ orgId: null, bypass: true }, async () => {
      await insertCompleted(orgId, policyId, "3 days", 8000);
      await insertCompleted(orgId, policyId, "2 days", 8000);
      // "-1 day" ends in the future so this is the newest row (see test above).
      const newest = await insertCompleted(orgId, policyId, "-1 day", 8000);
      const [{ total }] = await query<{ total: string }>(
        `SELECT COALESCE(SUM(pg_column_size(c.*)), 0)::text AS total FROM completed_events c`,
      );
      // Allow only the newest row's worth of bytes: older rows must go.
      const [{ newestBytes }] = await query<{ newestBytes: string }>(
        `SELECT pg_column_size(c.*)::text AS "newestBytes" FROM completed_events c WHERE id = $1`,
        [newest.id],
      );
      const cap = Number(newestBytes) + 1;
      expect(Number(total)).toBeGreaterThan(cap);
      await cullCompletedEvents(query, { enabled: true, maxDays: 0, maxBytes: cap });
      const [{ total: after }] = await query<{ total: string }>(
        `SELECT COALESCE(SUM(pg_column_size(c.*)), 0)::text AS total FROM completed_events c`,
      );
      expect(Number(after)).toBeLessThanOrEqual(cap);
      expect(await exists("completed_events", newest.id)).toBe(true);
    });
  });
});
