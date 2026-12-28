import { describe, it, expect, vi, beforeEach } from "vitest";
import { randomUUID } from "crypto";

// Notifications are mocked so the tests can assert that hidden groups stay silent.
vi.mock("./webhookService", () => ({ triggerWebhooks: vi.fn(async () => {}) }));
vi.mock("./smtpService", () => ({ sendGroupTimedOutAlert: vi.fn(async () => {}) }));

import { triggerWebhooks } from "./webhookService";
import { sendGroupTimedOutAlert } from "./smtpService";
import { ingestRawEvent } from "./ingestService";
import { createPolicy, applyPolicyTimeout } from "./policyService";
import { restoreEventGroup } from "./eventService";
import { runTimeoutJob } from "../index";
import { queryOne, runWithOrgContext } from "../db/pool";
import { createTestOrg } from "../test/helpers";

// Runs a DB call as the given org, the same way an HTTP request would.
const asOrg = <T>(orgId: string, fn: () => Promise<T>) =>
  runWithOrgContext({ orgId, bypass: false }, fn);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A 1 ms timeout means any group is overdue once we wait briefly. The timeout
// sweep rebuilds last_raw_event_at from raw event times, so editing timestamps
// directly would not work.
async function setup() {
  const org = await createTestOrg();
  const policy = await asOrg(org.id, () =>
    createPolicy(org.id, {
      name: `Hidden timeout ${randomUUID().slice(0, 8)}`,
      domain: "test.*",
      keyField: "orderId",
      cradleField: "eventType",
      cradleValue: "order.created",
      graveField: "eventType",
      graveValue: "order.delivered",
      timeoutMs: 1,
    })
  );
  const key = randomUUID();
  const body = { eventType: "order.created", orderId: key };
  const ingest = () => asOrg(org.id, () => ingestRawEvent(org.id, { policyId: policy.id, body }));
  return { org, policy, key, ingest };
}

async function hide(orgId: string, groupId: string) {
  await asOrg(orgId, () =>
    queryOne(`UPDATE in_progress_events SET deleted_at = NOW() WHERE id = $1`, [groupId])
  );
}

async function completedFor(orgId: string, key: string) {
  return asOrg(orgId, () =>
    queryOne<{ id: string; deleted_at: string | null; status: string }>(
      `SELECT id, deleted_at, status FROM completed_events WHERE org_id = $1 AND aggregation_key = $2
       ORDER BY ended_at DESC LIMIT 1`,
      [orgId, key]
    )
  );
}

beforeEach(() => {
  vi.mocked(triggerWebhooks).mockClear();
  vi.mocked(sendGroupTimedOutAlert).mockClear();
});

describe("timeouts and hidden groups", () => {
  it("runTimeoutJob keeps a hidden group hidden and sends no notifications", async () => {
    const { org, policy, key, ingest } = await setup();
    const first = await ingest();
    await hide(org.id, first.groupId);
    await sleep(50);

    await runTimeoutJob();
    await sleep(25);

    const done = await completedFor(org.id, key);
    expect(done?.status).toBe("timed_out");
    expect(done?.deleted_at).toBeTruthy();
    expect(vi.mocked(sendGroupTimedOutAlert).mock.calls.filter((c) => c[0].aggregationKey === key)).toHaveLength(0);
    expect(vi.mocked(triggerWebhooks).mock.calls.filter((c) => (c[2] as any).aggregationKey === key)).toHaveLength(0);
    expect(policy.id).toBeTruthy();
  });

  it("runTimeoutJob still notifies for a visible group (control)", async () => {
    const { org, key, ingest } = await setup();
    await ingest();
    await sleep(50);

    await runTimeoutJob();
    await sleep(25);

    const done = await completedFor(org.id, key);
    expect(done?.deleted_at).toBeNull();
    expect(vi.mocked(sendGroupTimedOutAlert).mock.calls.filter((c) => c[0].aggregationKey === key)).toHaveLength(1);
  });

  it("applyPolicyTimeout keeps a hidden group hidden", async () => {
    const { org, policy, key, ingest } = await setup();
    const first = await ingest();
    await hide(org.id, first.groupId);
    await sleep(50);

    const count = await asOrg(org.id, () => applyPolicyTimeout(org.id, policy.id));
    expect(count).toBe(1);

    const done = await completedFor(org.id, key);
    expect(done?.status).toBe("timed_out");
    expect(done?.deleted_at).toBeTruthy();
  });

  it("restoring a timed-out hidden group succeeds while a newer visible open group has the same key", async () => {
    const { org, key, ingest } = await setup();
    const first = await ingest();
    await hide(org.id, first.groupId);
    await sleep(50);
    await runTimeoutJob();

    const done = await completedFor(org.id, key);
    expect(done?.deleted_at).toBeTruthy();

    // A new event with the same key opens a visible open group.
    const newer = await ingest();
    expect(newer.groupId).not.toBe(first.groupId);

    const restored = await asOrg(org.id, () => restoreEventGroup(org.id, done!.id));
    expect(restored).toBe(true);
    const after = await completedFor(org.id, key);
    expect(after?.deleted_at).toBeNull();
  });

  it("restoring a hidden open group returns 409 while a visible open group has the same key", async () => {
    const { org, key, ingest } = await setup();
    const first = await ingest();
    await hide(org.id, first.groupId);

    await ingest(); // visible open group with the same key

    await expect(
      asOrg(org.id, () => restoreEventGroup(org.id, first.groupId))
    ).rejects.toMatchObject({ statusCode: 409 });

    const row = await asOrg(org.id, () =>
      queryOne<{ deleted_at: string | null }>(`SELECT deleted_at FROM in_progress_events WHERE id = $1`, [first.groupId])
    );
    expect(row?.deleted_at).toBeTruthy();
    expect(key).toBeTruthy();
  });

  it("restoring a hidden open group works when no visible group has the key", async () => {
    const { org, ingest } = await setup();
    const first = await ingest();
    await hide(org.id, first.groupId);

    const restored = await asOrg(org.id, () => restoreEventGroup(org.id, first.groupId));
    expect(restored).toBe(true);
  });
});
