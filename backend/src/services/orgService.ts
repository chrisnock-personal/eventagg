import { randomBytes } from "crypto";
import { query, queryOne } from "../db/pool";
import { generateIngestKey, hashIngestKey } from "./ingestKey";

export interface Org {
  id: string;
  name: string;
  slug: string;
  // Plaintext ingest key. Only set in the response that creates or
  // regenerates a key; the database keeps just a hash, so later reads return null.
  ingestApiKey: string | null;
  hasIngestKey: boolean;
  snmpCommunity: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

interface OrgRow {
  id: string;
  name: string;
  slug: string;
  ingest_api_key: string | null;
  ingest_api_key_hash: string | null;
  snmp_community: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

function toOrg(r: OrgRow, newKey: string | null = null): Org {
  return {
    id: r.id,
    name: r.name,
    slug: r.slug,
    ingestApiKey: newKey,
    hasIngestKey: Boolean(r.ingest_api_key_hash),
    snmpCommunity: r.snmp_community,
    isActive: r.is_active,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "org";
}

export async function listOrgs(): Promise<Org[]> {
  const rows = await query<OrgRow>(`SELECT * FROM organisations ORDER BY created_at ASC`);
  return rows.map((r) => toOrg(r));
}

export async function createOrg(input: { name: string; slug?: string }): Promise<Org> {
  const slug = input.slug?.trim() || slugify(input.name);
  const key = generateIngestKey();
  const row = await queryOne<OrgRow>(
    `INSERT INTO organisations (name, slug, snmp_community, ingest_api_key_hash)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [input.name, slug, randomBytes(16).toString("hex"), hashIngestKey(key)]
  );
  if (!row) throw new Error("Failed to create organisation");
  return toOrg(row, key);
}

export async function updateOrg(
  id: string,
  input: { name?: string; isActive?: boolean; regenerateKey?: boolean; snmpCommunity?: string }
): Promise<Org | null> {
  const regenerate = input.regenerateKey === true;
  const newKey = regenerate ? generateIngestKey() : null;
  const row = await queryOne<OrgRow>(
    `UPDATE organisations SET
       name                = COALESCE($1, name),
       is_active           = COALESCE($2, is_active),
       ingest_api_key_hash = CASE WHEN $3 THEN $6 ELSE ingest_api_key_hash END,
       snmp_community      = COALESCE($4, snmp_community),
       updated_at          = NOW()
     WHERE id = $5
     RETURNING *`,
    [input.name ?? null, input.isActive ?? null, regenerate, input.snmpCommunity ?? null, id,
     newKey ? hashIngestKey(newKey) : null]
  );
  return row ? toOrg(row, newKey) : null;
}

export async function deleteOrg(id: string): Promise<boolean> {
  try {
    const row = await queryOne<{ id: string }>(
      `DELETE FROM organisations WHERE id = $1 RETURNING id`,
      [id]
    );
    return Boolean(row);
  } catch (err: any) {
    if (err.code === "23503") { // foreign_key_violation
      const friendly = new Error("Organisation still has policies, users, or events -deactivate it instead of deleting");
      (friendly as any).statusCode = 409;
      throw friendly;
    }
    throw err;
  }
}
