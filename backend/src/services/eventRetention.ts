// Completed-event retention. Ships OFF by default (owner decides): set
// EVENT_RETENTION_ENABLED=true to turn it on.
//
// Two limits, whichever is hit first applies:
//   - age:  completed_events older than EVENT_RETENTION_DAYS (default 365)
//   - size: EVENT_RETENTION_MAX_GB (default 10); oldest rows go first
// The newest completed event is never removed by the size cap. Raw events
// that belong to a removed completed event (raw_events.completed_id) go with
// it. There is no foreign key, so this is done explicitly. The audit log is
// not touched here.

export interface EventRetentionOptions {
  enabled: boolean;
  maxDays: number;
  maxBytes: number;
}

type QueryFn = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

export interface EventRetentionResult {
  deletedByAge: number;
  deletedBySize: number;
  rawEventsDeleted: number;
}

const GIB = 1024 * 1024 * 1024;

function positiveNumber(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function retentionFromEnv(env: NodeJS.ProcessEnv = process.env): EventRetentionOptions {
  return {
    enabled: env.EVENT_RETENTION_ENABLED === "true",
    maxDays: Math.floor(positiveNumber(env.EVENT_RETENTION_DAYS, 365)),
    maxBytes: Math.floor(positiveNumber(env.EVENT_RETENTION_MAX_GB, 10) * GIB),
  };
}

async function removeCompleted(
  q: QueryFn,
  ids: string[],
): Promise<{ completed: number; raw: number }> {
  if (ids.length === 0) return { completed: 0, raw: 0 };
  const raw = await q<{ id: string }>(
    `DELETE FROM raw_events WHERE completed_id = ANY($1::uuid[]) RETURNING id`,
    [ids],
  );
  const completed = await q<{ id: string }>(
    `DELETE FROM completed_events WHERE id = ANY($1::uuid[]) RETURNING id`,
    [ids],
  );
  return { completed: completed.length, raw: raw.length };
}

export async function cullCompletedEvents(
  q: QueryFn,
  opts: EventRetentionOptions,
): Promise<EventRetentionResult> {
  const result: EventRetentionResult = { deletedByAge: 0, deletedBySize: 0, rawEventsDeleted: 0 };
  if (!opts.enabled) return result;

  // 1. Age limit.
  if (opts.maxDays > 0) {
    const old = await q<{ id: string }>(
      `SELECT id FROM completed_events WHERE ended_at < now() - make_interval(days => $1::int)`,
      [opts.maxDays],
    );
    const r = await removeCompleted(q, old.map((x) => x.id));
    result.deletedByAge = r.completed;
    result.rawEventsDeleted += r.raw;
  }

  // 2. Size limit. Row size is pg_column_size(row). Walk oldest first and
  //    take rows while the bytes removed so far are still below the excess.
  //    The newest row is never a candidate.
  if (opts.maxBytes > 0) {
    const [sizes] = await q<{ total: string }>(
      `SELECT COALESCE(SUM(pg_column_size(c.*)), 0)::text AS total FROM completed_events c`,
    );
    const total = Number(sizes?.total ?? 0);
    const excess = total - opts.maxBytes;
    if (excess > 0) {
      const victims = await q<{ id: string }>(
        `WITH ranked AS (
           SELECT id,
                  pg_column_size(c.*) AS bytes,
                  SUM(pg_column_size(c.*)) OVER (ORDER BY ended_at, id) AS running,
                  ROW_NUMBER() OVER (ORDER BY ended_at DESC, id DESC) AS newest_rank
           FROM completed_events c
         )
         SELECT id FROM ranked
         WHERE newest_rank > 1 AND (running - bytes) < $1::bigint
         ORDER BY running`,
        [excess],
      );
      const r = await removeCompleted(q, victims.map((x) => x.id));
      result.deletedBySize = r.completed;
      result.rawEventsDeleted += r.raw;
    }
  }

  return result;
}
