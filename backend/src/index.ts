import bcrypt from "bcryptjs";
import crypto from "crypto";
import { config } from "./config";
import { testConnection, closePool, query, withTransaction, runWithOrgContext } from "./db/pool";
import { runMigrations } from "./db/migrate";
import { statsCache, performanceCache } from "./cache";
import { createUser } from "./services/userService";
import { initSecretBox, encryptSecret, decryptSecret, needsReencrypt } from "./services/secretBox";
import { startSnmpReceiver, stopSnmpReceiver } from "./snmp/trapReceiver";
import { triggerWebhooks } from "./services/webhookService";
import { cullCompletedEvents, retentionFromEnv } from "./services/eventRetention";
import { sendGroupTimedOutAlert } from "./services/smtpService";
import { logger } from "./logger";
import app from "./app";

// ─── Completed-event retention ───────────────────────────────────────────────
// OFF unless EVENT_RETENTION_ENABLED=true (owner decides). Runs across every
// org, like the partition job, so it uses the same bypass context.
export async function runEventRetentionJob(): Promise<void> {
  const opts = retentionFromEnv();
  if (!opts.enabled) return;
  await runWithOrgContext({ orgId: null, bypass: true }, async () => {
    try {
      const r = await cullCompletedEvents(query, opts);
      logger.info({ ...r }, "🧹  Event retention job: done");
    } catch (err) {
      logger.error({ err }, "🧹  Event retention job error");
    }
  });
}

// ─── Auto-partition management ────────────────────────────────────────────────
// Ensures completed_events partitions exist for the current + next 3 quarters.
// Runs on startup and every 24h. Safe to run repeatedly (IF NOT EXISTS).
export async function runPartitionJob(): Promise<void> {
  // Runs outside any HTTP request -no middleware to establish org context,
  // and this job legitimately operates across every org (it's org-agnostic
  // partition maintenance today, but wiring the bypass now means it's
  // already correct if RLS ever extends to org-scoped tables this job touches).
  await runWithOrgContext({ orgId: null, bypass: true }, async () => {
  try {
    const now = new Date();
    const year = now.getFullYear();
    const quarter = Math.floor(now.getMonth() / 3); // 0-based

    // Create partitions for current quarter + next 3
    const toCreate: Array<{ year: number; q: number }> = [];
    for (let i = 0; i < 4; i++) {
      const totalQ = quarter + i;
      toCreate.push({ year: year + Math.floor(totalQ / 4), q: totalQ % 4 });
    }

    const quarterMonths = [[1,4],[4,7],[7,10],[10,1]]; // [start, end] month (1-based)
    for (const { year: y, q } of toCreate) {
      const [startM, endM] = quarterMonths[q];
      const endY = endM === 1 ? y + 1 : y;
      const tableName = `completed_events_${y}_q${q + 1}`;
      const startDate = `${y}-${String(startM).padStart(2, "0")}-01`;
      const endDate   = `${endY}-${String(endM).padStart(2, "0")}-01`;

      // PostgreSQL rejects bind parameters inside FOR VALUES FROM/TO -partition
      // bounds must be literal constants over the extended query protocol
      // ("bind message supplies N parameters, but prepared statement requires 0").
      // startDate/endDate are built from numeric year/month above, never from
      // user input, so inlining them here is safe.
      await query(
        `CREATE TABLE IF NOT EXISTS ${tableName}
         PARTITION OF completed_events
         FOR VALUES FROM ('${startDate}') TO ('${endDate}')`
      );
    }
    logger.info({ partitions: toCreate.map(t => `${t.year} Q${t.q+1}`) }, "📅  Partition job: ensured partitions");
  } catch (err) {
    logger.error({ err }, "📅  Partition job error");
  }
  });
}

// ─── Timeout background job ───────────────────────────────────────────────────
// Runs every 60s. Finds in-progress groups where last_raw_event_at + policy.timeout_ms
// is in the past, and promotes them to completed_events with status='timed_out'.
export async function runTimeoutJob(): Promise<void> {
  // Runs outside any HTTP request, and legitimately scans across every org's
  // in_progress_events by design -bypass context, matching runPartitionJob.
  await runWithOrgContext({ orgId: null, bypass: true }, async () => {
  try {
    // Find all in-progress groups where the policy has a timeout and it has elapsed
    const timedOut = await query<{
      id: string;
      org_id: string;
      policy_id: string;
      policy_name: string;
      timeout_ms: number;
      aggregation_key: string;
      key_field: string;
      raw_event_count: number;
      cradle_raw_event_id: string | null;
      started_at: string;
      last_raw_event_at: string;
      deleted_at: string | null;
    }>(
      `SELECT e.id, e.org_id, e.policy_id, p.name AS policy_name, p.timeout_ms, e.aggregation_key, e.key_field,
              e.raw_event_count, e.cradle_raw_event_id, e.started_at, e.last_raw_event_at, e.deleted_at
       FROM   in_progress_events e
       JOIN   policies p ON p.id = e.policy_id AND p.org_id = e.org_id
       WHERE  p.timeout_ms IS NOT NULL
         AND  e.last_raw_event_at + (p.timeout_ms || ' milliseconds')::INTERVAL < NOW()`
    );

    if (timedOut.length === 0) return;

    logger.info({ count: timedOut.length }, "⏱  Timeout job: group(s) to close");

    for (const group of timedOut) {
      try {
        await withTransaction(async (client) => {
          // Promote to completed_events with timed_out status
          const [completed] = await client.query<{ id: string }>(
            `INSERT INTO completed_events
               (org_id, policy_id, aggregation_key, key_field, raw_event_count,
                cradle_raw_event_id, grave_raw_event_id, started_at, ended_at,
                status, close_reason, deleted_at)
             VALUES ($1, $2, $3, $4, $5, $6, $6, $7, NOW(), 'timed_out', 'policy_timeout', $8)
             RETURNING id`,
            [
              group.org_id,
              group.policy_id,
              group.aggregation_key,
              group.key_field,
              group.raw_event_count,
              group.cradle_raw_event_id ?? '00000000-0000-0000-0000-000000000000',
              group.started_at,
              group.deleted_at,
            ]
          ).then(r => r.rows);

          // Re-point raw events to the completed record
          await client.query(
            `UPDATE raw_events
             SET    in_progress_id = NULL, completed_id = $1
             WHERE  in_progress_id = $2`,
            [completed.id, group.id]
          );

          // Remove from in_progress
          await client.query(
            `DELETE FROM in_progress_events WHERE id = $1`,
            [group.id]
          );

          logger.info({ aggregationKey: group.aggregation_key, groupId: group.id }, "✓ Timed out");

          // Hidden groups stay silent: no webhooks and no SMTP alert.
          if (group.deleted_at) return;

          // Fire webhooks + SMTP alert after transaction commits
          const endedAt = new Date();
          setImmediate(() => {
            triggerWebhooks(group.org_id, "group_timed_out", {
              id: completed.id,
              policyId: group.policy_id,
              policyName: group.policy_name,
              aggregationKey: group.aggregation_key,
              status: "timed_out",
              rawEventCount: group.raw_event_count,
              startTime: group.started_at,
              endTime: endedAt.toISOString(),
              durationMs: endedAt.getTime() - new Date(group.started_at).getTime(),
            }).catch(() => {});
            sendGroupTimedOutAlert({
              orgId:          group.org_id,
              policyName:     group.policy_name,
              aggregationKey: group.aggregation_key,
              timeoutMs:      group.timeout_ms,
              openedAt:       new Date(group.started_at),
            }).catch(() => {});
          });
        });
      } catch (err) {
        logger.error({ err, groupId: group.id }, "✗ Failed to time out group");
      }
    }
  } catch (err) {
    logger.error({ err }, "⏱  Timeout job error");
  }
  });
}

// ─── Seed default admin ───────────────────────────────────────────────────────
async function seedDefaultAdmin(): Promise<void> {
  try {
    // Runs at boot with no request/session -bypass so the users RLS policy
    // (024) doesn't fail this closed before any admin user exists to log in as.
    await runWithOrgContext({ orgId: null, bypass: true }, async () => {
      const defaultOrg = await query<{ id: string }>(
        "SELECT id FROM organisations WHERE slug = 'default' LIMIT 1"
      );
      if (defaultOrg.length === 0) {
        logger.error("⚠️  Default Organisation not found -cannot seed admin user");
        return;
      }
      const orgId = defaultOrg[0].id;

      const existing = await query<{ id: string }>(
        "SELECT id FROM users WHERE username = 'admin' LIMIT 1"
      );
      // No fixed default: ADMIN_PASSWORD if set, otherwise a random bootstrap
      // password printed once (only when generated, never an operator-chosen
      // one). Either way password_changed = FALSE, and requireAuth refuses
      // everything but change-password until it's changed.
      const fromEnv = process.env.ADMIN_PASSWORD || "";
      const password = fromEnv || crypto.randomBytes(12).toString("base64url");
      const announce = (msg: string) => {
        if (fromEnv) logger.info({ username: "admin" }, `${msg} (password from ADMIN_PASSWORD)`);
        else logger.warn({ username: "admin", password }, `${msg} with a generated one-time password -it must be changed at first login`);
      };

      if (existing.length === 0) {
        const user = await createUser({ username: "admin", email: "admin@localhost", password, role: "admin", orgId });
        // createUser leaves password_changed at its column default (TRUE).
        await query(`UPDATE users SET password_changed = FALSE WHERE id = $1`, [user.id]);
        announce("👤  Default admin created");
      } else if (process.env.ADMIN_PASSWORD_RESET === "true") {
        // Lockout recovery only. The password used to be reset on every boot,
        // which silently undid any password set in the UI on each restart.
        // Direct update by id -not the org-scoped updateUser(), which would
        // match zero rows if the admin has been promoted to superadmin
        // (org_id NULL).
        const hash = await bcrypt.hash(password, 10);
        await query(
          `UPDATE users SET password_hash = $1, password_changed = FALSE, updated_at = NOW() WHERE id = $2`,
          [hash, existing[0].id]
        );
        announce("👤  Admin password reset by ADMIN_PASSWORD_RESET=true -remove that setting now");
      }
    });
  } catch (err) {
    logger.error({ err }, "⚠️  Failed to seed admin user");
  }
}

// ─── Encrypt stored credentials ───────────────────────────────────────────────
// Rewrites webhook secrets and the SMTP password that are still plaintext
// (written before encryption at rest) or encrypted under a previous data
// key (after a DATA_ENCRYPTION_KEY rotation), so a rotation finishes on the
// first boot with the new key first. Idempotent.
async function reencryptStoredSecrets(): Promise<void> {
  initSecretBox();
  await runWithOrgContext({ orgId: null, bypass: true }, async () => {
    let rewritten = 0;
    const hooks = await query<{ id: string; secret: string }>(`SELECT id, secret FROM webhooks WHERE secret <> ''`);
    for (const h of hooks) {
      if (!needsReencrypt(h.secret)) continue;
      await query(`UPDATE webhooks SET secret = $1 WHERE id = $2`, [encryptSecret(decryptSecret(h.secret)), h.id]);
      rewritten++;
    }
    const smtp = await query<{ value: { password?: string } }>(`SELECT value FROM system_config WHERE key = 'smtp'`);
    const pw = smtp[0]?.value.password ?? "";
    if (needsReencrypt(pw)) {
      await query(
        `UPDATE system_config SET value = jsonb_set(value, '{password}', to_jsonb($1::text)) WHERE key = 'smtp'`,
        [encryptSecret(decryptSecret(pw))]
      );
      rewritten++;
    }
    if (rewritten) logger.info({ rewritten }, "🔐  Stored credentials encrypted with the current data key");
  });
}

// ─── Default org's SNMP community ─────────────────────────────────────────────
// SNMP_COMMUNITY, when set, is the Default Organisation's community string
// (it wins over an edit in the Organizations panel, on every boot). Unset,
// the org keeps its own: random since migration 026. A trap's community
// string is SNMPv2c's only credential, so this warns about weak values.
async function syncDefaultSnmpCommunity(): Promise<void> {
  const wanted = process.env.SNMP_COMMUNITY || "";
  if (!wanted) return;
  if (["public", "private"].includes(wanted.toLowerCase()) || wanted.length < 12) {
    logger.warn("⚠️  SNMP_COMMUNITY is a well-known or short value: anyone on the network can send traps as the Default Organisation");
  }
  try {
    await runWithOrgContext({ orgId: null, bypass: true }, () =>
      query(`UPDATE organisations SET snmp_community = $1 WHERE slug = 'default' AND snmp_community <> $1`, [wanted])
    );
  } catch (err) {
    // Most likely the UNIQUE constraint: another org already uses it.
    logger.error({ err }, "⚠️  Could not set the Default Organisation's SNMP community from SNMP_COMMUNITY");
  }
}

// ─── Startup ──────────────────────────────────────────────────────────────────
async function start(): Promise<void> {
  try {
    await testConnection();
    await runMigrations();

    // Seed default admin if no users exist yet
    await seedDefaultAdmin();
    await reencryptStoredSecrets();

    const server = app.listen(config.port, config.bindAddress, () => {
      logger.info(
        {
          port: config.port,
          bindAddress: config.bindAddress,
          env: config.nodeEnv,
          healthUrl: `http://localhost:${config.port}/health`,
          policiesUrl: `http://localhost:${config.port}/api/v1/policies`,
          eventsUrl: `http://localhost:${config.port}/api/v1/events`,
          ingestUrl: `POST http://localhost:${config.port}/api/v1/events/ingest`,
          docsUrl: `http://localhost:${config.port}/api/v1/docs`,
          snmpPort: process.env.SNMP_PORT ?? "1162",
          snmpEnabled: process.env.SNMP_ENABLED === "true",
        },
        "🚀  Aggre/Gator API running"
      );
    });

    // Start timeout job -run immediately then every 60 seconds
    runTimeoutJob();
    const timeoutJobInterval = setInterval(runTimeoutJob, 60_000);

    // Start partition job -run immediately then every 24 hours
    runPartitionJob();
    const partitionJobInterval = setInterval(runPartitionJob, 24 * 60 * 60_000);

    // Start completed-event retention (off unless EVENT_RETENTION_ENABLED=true)
    runEventRetentionJob();
    const retentionJobInterval = setInterval(runEventRetentionJob, 24 * 60 * 60_000);

    // Start SNMP trap receiver
    await syncDefaultSnmpCommunity();
    startSnmpReceiver({
      port:      parseInt(process.env.SNMP_PORT ?? "1162"),
      enabled:   process.env.SNMP_ENABLED === "true",
    });

    // Graceful shutdown
    const shutdown = async (signal: string) => {
      logger.info({ signal }, "Signal received -shutting down gracefully");
      clearInterval(timeoutJobInterval);
      clearInterval(partitionJobInterval);
      clearInterval(retentionJobInterval);
      stopSnmpReceiver();
      statsCache.destroy();
      performanceCache.destroy();
      server.close(async () => {
        await closePool();
        logger.info("✅  Shutdown complete");
        process.exit(0);
      });
    };

    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT",  () => shutdown("SIGINT"));
  } catch (err) {
    logger.error({ err }, "❌  Failed to start");
    process.exit(1);
  }
}

// Only boot the real server when this file is run directly (node dist/index.js,
// ts-node-dev src/index.ts) -not when imported by tests wanting the plain
// job functions or the Express app without side effects.
if (require.main === module) {
  start();
}
