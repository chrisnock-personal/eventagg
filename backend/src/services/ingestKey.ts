import { createHash, randomBytes } from "crypto";

// A new ingest key: 24 random bytes, hex-encoded (48 characters).
export function generateIngestKey(): string {
  return randomBytes(24).toString("hex");
}

// Keys are high-entropy random values, so a plain SHA-256 digest is enough
// to stop a database read from revealing a usable key.
export function hashIngestKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}
