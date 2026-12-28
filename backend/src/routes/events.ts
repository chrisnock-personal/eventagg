import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { listEvents, getEventById, getRawEventsForEvent, getEventStats, getEventPerformance, softDeleteEventGroup, restoreEventGroup } from "../services/eventService";
import { audit } from "../services/auditService";
import { createError } from "../middleware/errorHandler";
import { statsCache, performanceCache, cacheKey } from "../cache";
import { TIMEOUTS } from "../middleware/timeout";
import { withStatementTimeout } from "../db/pool";
import { orgContextMiddleware } from "../middleware/orgContext";
import { requireAuth, requireRole } from "../middleware/session";

const router = Router();

router.use(requireAuth);

// Superadmin has no org to scope events to -reject rather than silently
// returning empty/all-org data.
router.use((req: Request, res: Response, next: NextFunction) => {
  const user = req.user!;
  if (!user.orgId) {
    return next(createError("Superadmin has no organisation context", 403));
  }
  next();
});

// Sets app.current_org_id for this request, so the queries that touch the
// row-level-secured policies table (migration 023) see this org's rows.
router.use(orgContextMiddleware);

const listQuerySchema = z.object({
  status:         z.enum(["in_progress", "completed", "timed_out", "all"]).default("all"),
  policyId:       z.string().uuid().optional(),
  aggregationKey: z.string().optional(),
  from:           z.string().datetime({ offset: true }).optional(),
  to:             z.string().datetime({ offset: true }).optional(),
  bodySearch:     z.string().max(500).optional(),
  page:           z.coerce.number().int().min(1).default(1),
  limit:          z.coerce.number().int().min(1).max(200).default(50),
});

const statsQuerySchema = z.object({
  status:         z.enum(["in_progress", "completed", "timed_out", "all"]).default("all"),
  policyId:       z.string().uuid().optional(),
  aggregationKey: z.string().optional(),
  from:           z.string().datetime({ offset: true }).optional(),
  to:             z.string().datetime({ offset: true }).optional(),
});

// GET /api/v1/events/stats
router.get("/stats", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.orgId as string;
    const filters = statsQuerySchema.parse(req.query);
    const key = cacheKey("stats", { orgId, ...filters } as Record<string, unknown>);
    const cached = statsCache.get(key);
    if (cached) {
      res.setHeader("X-Cache", "HIT");
      return res.json(cached);
    }
    // Apply 15s statement timeout -aggregate queries can be slow on large datasets
    const result = await withStatementTimeout(TIMEOUTS.stats, () => getEventStats(orgId, filters));
    statsCache.set(key, result);
    res.setHeader("X-Cache", "MISS");
    res.json(result);
  } catch (err) {
    next(err);
  }
});

const performanceQuerySchema = z.object({
  policyId:       z.string().uuid().optional(),
  aggregationKey: z.string().optional(),
  from:           z.string().datetime({ offset: true }).optional(),
  to:             z.string().datetime({ offset: true }).optional(),
});

// GET /api/v1/events/performance
router.get("/performance", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.orgId as string;
    const filters = performanceQuerySchema.parse(req.query);
    const key = cacheKey("perf", { orgId, ...filters } as Record<string, unknown>);
    const cached = performanceCache.get(key);
    if (cached) {
      res.setHeader("X-Cache", "HIT");
      return res.json(cached);
    }
    // Apply 15s statement timeout
    const result = await withStatementTimeout(TIMEOUTS.stats, () => getEventPerformance(orgId, filters));
    performanceCache.set(key, result);
    res.setHeader("X-Cache", "MISS");
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/events -paginated list
router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.orgId as string;
    const filters = listQuerySchema.parse(req.query);
    const result = await listEvents(orgId, filters);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/events/:id
router.get("/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.orgId as string;
    const group = await getEventById(orgId, req.params.id);
    if (!group) return next(createError("Event group not found", 404));
    res.json(group);
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/events/:id/raw-events
router.get("/:id/raw-events", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.orgId as string;
    const rawEvents = await getRawEventsForEvent(orgId, req.params.id);
    if (!rawEvents) return next(createError("Event group not found", 404));
    res.json(rawEvents);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/v1/events/:id  (hides the group; it can be restored)
router.delete("/:id", requireRole("editor", "admin"), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.orgId as string;
    const group = await getEventById(orgId, req.params.id);
    if (!group) return next(createError("Event group not found", 404));
    const hidden = await softDeleteEventGroup(orgId, group.id);
    if (!hidden) return next(createError("Event group not found", 404));
    audit({
      orgId, entityType: "event_group", entityId: group.id, action: "event.group_deleted",
      policyId: group.policyId, aggregationKey: group.aggregationKey,
      actor: req.user!.username, sourceIp: req.ip,
    });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/events/:id/restore  (shows a hidden group again)
router.post("/:id/restore", requireRole("editor", "admin"), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.orgId as string;
    let restored: boolean;
    try {
      restored = await restoreEventGroup(orgId, req.params.id);
    } catch (err) {
      // A newer visible group with the same key is already open
      if ((err as { code?: string }).code === "23505") {
        return next(createError("A newer open event group exists for this key", 409));
      }
      throw err;
    }
    if (!restored) return next(createError("Hidden event group not found", 404));
    audit({
      orgId, entityType: "event_group", entityId: req.params.id, action: "event.group_restored",
      actor: req.user!.username, sourceIp: req.ip,
    });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

export default router;
