import { Router, Request, Response, NextFunction } from "express";
import { requireAuth, requireRole } from "../middleware/session";
import { createError } from "../middleware/errorHandler";
import { orgContextMiddleware } from "../middleware/orgContext";
import { audit } from "../services/auditService";
import * as webhookService from "../services/webhookService";
import { z } from "zod";

// A webhook must have a name, an http(s) URL and at least one event it can
// receive, or it is shown as active and never delivers (#35).
const EVENT_NAMES = ["group_completed", "group_timed_out"] as const;
const nameField = z.string().trim().min(1, "The name cannot be empty.");
const urlField = z.string().trim().refine((v) => {
  try { const u = new URL(v); return u.protocol === "http:" || u.protocol === "https:"; } catch { return false; }
}, "The URL must start with http:// or https://.");
const eventsField = z.array(z.enum(EVENT_NAMES), {
  error: "Events must be group_completed or group_timed_out.",
}).min(1, "Pick at least one event: group_completed or group_timed_out.");

const createWebhookSchema = z.object({
  name: nameField,
  url: urlField,
  events: eventsField.optional(),
});
const updateWebhookSchema = z.object({
  name: nameField.optional(),
  url: urlField.optional(),
  events: eventsField.optional(),
});
const firstIssue = (e: z.ZodError): string => e.issues[0]?.message ?? "Invalid webhook.";

const router = Router();

router.use(requireAuth);

// Superadmin has no org to scope webhooks to.
router.use((req: Request, res: Response, next: NextFunction) => {
  const user = req.user!;
  if (!user.orgId) {
    return next(createError("Superadmin has no organisation context", 403));
  }
  next();
});

// audit_log is RLS-protected; writes need the caller's org context.
router.use(orgContextMiddleware);

// GET /api/v1/webhooks
router.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.orgId as string;
    res.json(await webhookService.listWebhooks(orgId));
  } catch (err) { next(err); }
});

// POST /api/v1/webhooks
router.post("/", requireRole("editor", "admin"), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.orgId as string;
    const parsed = createWebhookSchema.safeParse(req.body ?? {});
    if (!parsed.success) return void res.status(400).json({ error: firstIssue(parsed.error) });
    const { secret } = req.body;
    if (secret !== undefined && typeof secret !== "string") return void res.status(400).json({ error: "secret must be a string" });
    const { name, url, events } = parsed.data;
    const webhook = await webhookService.createWebhook(orgId, { name, url, secret, events });
    // The signing secret is write-only; never copy it into the audit log.
    audit({
      orgId, entityType: "webhook", entityId: webhook.id, action: "webhook.created",
      actor: req.user!.username, sourceIp: req.ip,
      afterState: { name: webhook.name, url: webhook.url, events: webhook.events },
    });
    res.status(201).json(webhook);
  } catch (err) { next(err); }
});

// GET /api/v1/webhooks/deliveries  (must come before /:id)
router.get("/deliveries", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.orgId as string;
    const { webhookId, limit } = req.query;
    res.json(await webhookService.listDeliveries(orgId, {
      webhookId: webhookId as string | undefined,
      limit: limit ? Number(limit) : 100,
    }));
  } catch (err) { next(err); }
});

// PUT /api/v1/webhooks/:id
router.put("/:id", requireRole("editor", "admin"), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.orgId as string;
    if (req.body?.secret !== undefined && typeof req.body.secret !== "string") {
      return void res.status(400).json({ error: "secret must be a string" });
    }
    const parsed = updateWebhookSchema.safeParse(req.body ?? {});
    if (!parsed.success) return void res.status(400).json({ error: firstIssue(parsed.error) });
    const result = await webhookService.updateWebhook(orgId, req.params.id, { ...req.body, ...parsed.data });
    if (!result) return void res.status(404).json({ error: "Webhook not found" });
    audit({
      orgId, entityType: "webhook", entityId: result.id, action: "webhook.updated",
      actor: req.user!.username, sourceIp: req.ip,
      afterState: { name: result.name, url: result.url, isActive: result.isActive },
    });
    res.json(result);
  } catch (err) { next(err); }
});

// DELETE /api/v1/webhooks/:id
router.delete("/:id", requireRole("editor", "admin"), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.user!.orgId as string;
    const deleted = await webhookService.deleteWebhook(orgId, req.params.id);
    if (deleted) {
      audit({
        orgId, entityType: "webhook", entityId: req.params.id, action: "webhook.deleted",
        actor: req.user!.username, sourceIp: req.ip,
      });
    }
    res.status(204).send();
  } catch (err) { next(err); }
});

export default router;
