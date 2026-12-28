import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

// Every log stream that supervisord writes must have a size cap and a backup
// count, and the worst case total must stay within the 200 MB log budget.
const confPath = path.resolve(__dirname, "../../../supervisord.conf");

function parseSections(text: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  let current = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith(";")) continue;
    const head = line.match(/^\[(.+)\]$/);
    if (head) { current = head[1]; out[current] = {}; continue; }
    const kv = line.match(/^([^=]+)=(.*)$/);
    if (kv && current) out[current][kv[1].trim()] = kv[2].trim();
  }
  return out;
}

function toBytes(v: string): number {
  const m = v.match(/^(\d+)\s*(MB|KB)?$/i);
  if (!m) throw new Error(`bad size ${v}`);
  return Number(m[1]) * (m[2]?.toUpperCase() === "KB" ? 1024 : 1024 * 1024);
}

describe("supervisord log caps", () => {
  const sections = parseSections(fs.readFileSync(confPath, "utf8"));
  const streams: Array<{ name: string; file: string; max: number; backups: number }> = [];

  for (const [sec, keys] of Object.entries(sections)) {
    if (sec !== "supervisord" && !sec.startsWith("program:")) continue;
    for (const stream of ["stdout", "stderr", ""]) {
      const prefix = stream ? `${stream}_logfile` : "logfile";
      const file = keys[prefix];
      if (!file || file === "NONE" || file === "AUTO") continue;
      if (keys.redirect_stderr === "true" && stream === "stderr") continue;
      streams.push({
        name: `${sec} ${prefix}`,
        file,
        max: keys[`${prefix}_maxbytes`] ? toBytes(keys[`${prefix}_maxbytes`]) : Infinity,
        backups: keys[`${prefix}_backups`] ? Number(keys[`${prefix}_backups`]) : -1,
      });
    }
  }

  it("finds the managed log streams", () => {
    expect(streams.length).toBeGreaterThanOrEqual(8);
  });

  it("gives every stream a size cap and a backup count", () => {
    for (const s of streams) {
      expect(s.max, s.name).toBeLessThan(Infinity);
      expect(s.backups, s.name).toBeGreaterThanOrEqual(0);
    }
  });

  it("keeps the worst-case supervisord log total within 200 MB", () => {
    // Each stream keeps the active file plus `backups` rotated copies.
    const total = streams.reduce((sum, s) => sum + s.max * (s.backups + 1), 0);
    expect(total).toBeLessThanOrEqual(200 * 1024 * 1024);
  });

  it("caps the nginx access and error files", () => {
    const conf = fs.readFileSync(confPath, "utf8");
    expect(conf).toContain("[program:nginx-log-cap]");
    expect(conf).toContain("/var/log/nginx/access.log");
    expect(conf).toContain("/var/log/nginx/error.log");
    expect(conf).toContain("-mtime +30 -delete");
  });
});
