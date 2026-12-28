import { describe, it, expect } from "vitest";
import { generateIngestKey, hashIngestKey } from "./ingestKey";

describe("ingest key helpers", () => {
  it("generates 48 hex characters", () => {
    expect(generateIngestKey()).toMatch(/^[0-9a-f]{48}$/);
  });

  it("hashes to a 64-character SHA-256 hex digest that is not the key", () => {
    const key = generateIngestKey();
    const hash = hashIngestKey(key);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(key);
    expect(hashIngestKey(key)).toBe(hash);
  });

  it("matches the SQL digest used by migration 029 for existing keys", () => {
    // encode(sha256(convert_to('abc','UTF8')),'hex') in PostgreSQL
    expect(hashIngestKey("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});
