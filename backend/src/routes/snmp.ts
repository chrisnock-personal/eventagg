import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { query, queryOne } from "../db/pool";
import { orgContextMiddleware } from "../middleware/orgContext";
import { requireAuth, requireRole } from "../middleware/session";
import { createError } from "../middleware/errorHandler";
import { audit } from "../services/auditService";
import { getSnmpStats, invalidateRoutingCache } from "../snmp/trapReceiver";

const router = Router();

// All SNMP routes require auth; most require editor+
router.use(requireAuth);

// Superadmin has no org to scope SNMP config to.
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

// ── GET /api/v1/snmp/status ───────────────────────────────────────────────────
router.get("/status", async (req, res, next) => {
  try {
    const stats = getSnmpStats();
    // The caller's own org's community (what its devices must send), not an
    // env default. It's a credential, so org admins only.
    const orgId = req.user?.orgId;
    const row = orgId && req.user?.role === "admin"
      ? await queryOne<{ snmp_community: string }>(`SELECT snmp_community FROM organisations WHERE id = $1`, [orgId])
      : null;
    res.json({
      enabled:   process.env.SNMP_ENABLED === "true",
      port:      parseInt(process.env.SNMP_PORT ?? "1162"),
      community: row?.snmp_community ?? null,
      ...stats,
    });
  } catch (err) { next(err); }
});

// ── GET /api/v1/snmp/sources ──────────────────────────────────────────────────
router.get("/sources", async (req, res, next) => {
  try {
    const orgId = req.user!.orgId as string;
    const sources = await query(
      `SELECT * FROM snmp_trap_sources WHERE org_id = $1 ORDER BY last_seen DESC NULLS LAST`,
      [orgId]
    );
    res.json(sources);
  } catch (err) { next(err); }
});

// ── POST /api/v1/snmp/sources ─────────────────────────────────────────────────
router.post("/sources", requireRole("editor", "admin"), async (req, res, next) => {
  try {
    const orgId = req.user!.orgId as string;
    const body = z.object({
      name:        z.string().min(1),
      agentAddr:   z.string().min(1),
      community:   z.string().default("public"),
      description: z.string().optional(),
    }).parse(req.body);

    const row = await queryOne(
      `INSERT INTO snmp_trap_sources (org_id, name, agent_addr, community, description)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [orgId, body.name, body.agentAddr, body.community, body.description ?? null]
    );
    // Community strings are credentials: log the source's name, not its value.
    if (row) {
      audit({
        orgId, entityType: "snmp_source", entityId: row.id as string,
        action: "snmp.source_created", actor: req.user!.username, sourceIp: req.ip,
        afterState: { name: body.name },
      });
    }
    res.status(201).json(row);
  } catch (err) { next(err); }
});

// ── PUT /api/v1/snmp/sources/:id ──────────────────────────────────────────────
router.put("/sources/:id", requireRole("editor", "admin"), async (req, res, next) => {
  try {
    const orgId = req.user!.orgId as string;
    const body = z.object({
      name:        z.string().optional(),
      community:   z.string().optional(),
      description: z.string().optional(),
      isActive:    z.boolean().optional(),
    }).parse(req.body);

    const row = await queryOne(
      `UPDATE snmp_trap_sources SET
         name        = COALESCE($1, name),
         community   = COALESCE($2, community),
         description = COALESCE($3, description),
         is_active   = COALESCE($4, is_active),
         updated_at  = NOW()
       WHERE id = $5 AND org_id = $6 RETURNING *`,
      [body.name ?? null, body.community ?? null, body.description ?? null, body.isActive ?? null, req.params.id, orgId]
    );
    if (!row) return next(createError("Source not found", 404));
    audit({
      orgId, entityType: "snmp_source", entityId: req.params.id,
      action: "snmp.source_updated", actor: req.user!.username, sourceIp: req.ip,
      afterState: { name: row.name, isActive: row.is_active },
    });
    res.json(row);
  } catch (err) { next(err); }
});

// ── DELETE /api/v1/snmp/sources/:id ──────────────────────────────────────────
router.delete("/sources/:id", requireRole("admin"), async (req, res, next) => {
  try {
    const orgId = req.user!.orgId as string;
    await query(`DELETE FROM snmp_trap_sources WHERE id = $1 AND org_id = $2`, [req.params.id, orgId]);
    audit({
      orgId, entityType: "snmp_source", entityId: req.params.id,
      action: "snmp.source_deleted", actor: req.user!.username, sourceIp: req.ip,
    });
    res.status(204).send();
  } catch (err) { next(err); }
});

// ── GET /api/v1/snmp/rules ────────────────────────────────────────────────────
router.get("/rules", async (req, res, next) => {
  try {
    const orgId = req.user!.orgId as string;
    const rules = await query(
      `SELECT r.*, p.name AS policy_name
       FROM snmp_routing_rules r
       JOIN policies p ON p.id = r.policy_id
       WHERE r.org_id = $1
       ORDER BY r.priority ASC`,
      [orgId]
    );
    res.json(rules);
  } catch (err) { next(err); }
});

// ── POST /api/v1/snmp/rules ───────────────────────────────────────────────────
router.post("/rules", requireRole("editor", "admin"), async (req, res, next) => {
  try {
    const orgId = req.user!.orgId as string;
    const body = z.object({
      priority:       z.number().int().default(100),
      matchCommunity: z.string().optional(),
      matchAgent:     z.string().optional(),
      matchTrapOid:   z.string().optional(),
      policyId:       z.string().uuid(),
      keyField:       z.string().default("sourceIp"),
    }).parse(req.body);

    // The referenced policy must belong to this org -otherwise an editor
    // could route SNMP traps into another org's policy by guessing its UUID.
    const policy = await queryOne(`SELECT id FROM policies WHERE id = $1 AND org_id = $2`, [body.policyId, orgId]);
    if (!policy) return next(createError("Policy not found", 404));

    const row = await queryOne(
      `INSERT INTO snmp_routing_rules
         (org_id, priority, match_community, match_agent, match_trap_oid, policy_id, key_field)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [orgId, body.priority, body.matchCommunity ?? null, body.matchAgent ?? null, body.matchTrapOid ?? null, body.policyId, body.keyField]
    );
    invalidateRoutingCache();
    if (row) {
      audit({
        orgId, entityType: "snmp_rule", entityId: row.id as string,
        action: "snmp.rule_created", actor: req.user!.username, sourceIp: req.ip,
        policyId: body.policyId,
        afterState: { priority: body.priority, policyId: body.policyId },
      });
    }
    res.status(201).json(row);
  } catch (err) { next(err); }
});

// ── PUT /api/v1/snmp/rules/:id ────────────────────────────────────────────────
router.put("/rules/:id", requireRole("editor", "admin"), async (req, res, next) => {
  try {
    const orgId = req.user!.orgId as string;
    const body = z.object({
      priority:       z.number().int().optional(),
      matchCommunity: z.string().nullable().optional(),
      matchAgent:     z.string().nullable().optional(),
      matchTrapOid:   z.string().nullable().optional(),
      policyId:       z.string().uuid().optional(),
      keyField:       z.string().optional(),
      isActive:       z.boolean().optional(),
    }).parse(req.body);
    // null clears these three match fields; a field left out of the body is kept.
    const sent = (k: string) => Object.prototype.hasOwnProperty.call(req.body ?? {}, k);

    if (body.policyId) {
      const policy = await queryOne(`SELECT id FROM policies WHERE id = $1 AND org_id = $2`, [body.policyId, orgId]);
      if (!policy) return next(createError("Policy not found", 404));
    }

    const row = await queryOne(
      `UPDATE snmp_routing_rules SET
         priority        = COALESCE($1, priority),
         match_community = CASE WHEN $10::boolean THEN $2::text ELSE match_community END,
         match_agent     = CASE WHEN $11::boolean THEN $3::text ELSE match_agent END,
         match_trap_oid  = CASE WHEN $12::boolean THEN $4::text ELSE match_trap_oid END,
         policy_id       = COALESCE($5, policy_id),
         key_field       = COALESCE($6, key_field),
         is_active       = COALESCE($7, is_active)
       WHERE id = $8 AND org_id = $9 RETURNING *`,
      [body.priority ?? null, body.matchCommunity ?? null, body.matchAgent ?? null,
       body.matchTrapOid ?? null, body.policyId ?? null, body.keyField ?? null,
       body.isActive ?? null, req.params.id, orgId,
       sent("matchCommunity"), sent("matchAgent"), sent("matchTrapOid")]
    );
    if (!row) return next(createError("Rule not found", 404));
    invalidateRoutingCache();
    audit({
      orgId, entityType: "snmp_rule", entityId: req.params.id,
      action: "snmp.rule_updated", actor: req.user!.username, sourceIp: req.ip,
      afterState: { priority: row.priority, policyId: row.policy_id, isActive: row.is_active },
    });
    res.json(row);
  } catch (err) { next(err); }
});

// ── DELETE /api/v1/snmp/rules/:id ─────────────────────────────────────────────
router.delete("/rules/:id", requireRole("admin"), async (req, res, next) => {
  try {
    const orgId = req.user!.orgId as string;
    await query(`DELETE FROM snmp_routing_rules WHERE id = $1 AND org_id = $2`, [req.params.id, orgId]);
    invalidateRoutingCache();
    audit({
      orgId, entityType: "snmp_rule", entityId: req.params.id,
      action: "snmp.rule_deleted", actor: req.user!.username, sourceIp: req.ip,
    });
    res.status(204).send();
  } catch (err) { next(err); }
});

// ── GET /api/v1/snmp/log ──────────────────────────────────────────────────────
router.get("/log", async (req, res, next) => {
  try {
    const orgId = req.user!.orgId as string;
    const limit = Math.min(parseInt(String(req.query.limit ?? "100")), 500);
    const rows = await query(
      `SELECT * FROM snmp_trap_log WHERE org_id = $1 ORDER BY received_at DESC LIMIT $2`,
      [orgId, limit]
    );
    res.json(rows);
  } catch (err) { next(err); }
});

export default router;
