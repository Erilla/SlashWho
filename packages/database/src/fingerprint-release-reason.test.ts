import { readFileSync, readdirSync } from "node:fs";
import { fingerprintReleaseReasons } from "@slashwho/contracts";
import { describe, expect, it } from "vitest";

// #882: every reservation release records why. The handler's releases go
// through `release()`, whose reason is typed; the database's own releases are
// SQL literals the type system never sees. This pins them, so an eighth
// release path fails here rather than writing a null reason, or a code the
// column's CHECK refuses at runtime.
const source = new URL("./", import.meta.url);
const statements = readdirSync(source, { recursive: true, encoding: "utf8" })
  .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
  .flatMap((name) =>
    (readFileSync(new URL(name, source), "utf8").match(/`[^`]*`/g) ?? [])
      .filter(
        (sql) =>
          /UPDATE\s+(?:"?public"?\.)?"?fingerprint_sweep_reservations\b/.test(
            sql
          ) && /SET[\s\S]*"?released_at"?\s*=/.test(sql)
      )
      .map((sql) => ({ name, sql }))
  );

describe("fingerprint reservation release reasons", () => {
  it("finds the release statements it guards", () => {
    // The fenced delivery, orphan retirement, release(), the held-reservation
    // release in requeueContinuation, and finish.
    expect(statements.length).toBeGreaterThanOrEqual(5);
  });

  it("writes a reason on every release that does not finish the sweep", () => {
    for (const { name, sql } of statements) {
      if (/finished_at\s*=/.test(sql)) continue;
      expect({ name, sets: /release_reason\s*=/.test(sql) }).toEqual({
        name,
        sets: true
      });
    }
  });

  it("writes only reasons the contract and the column accept", () => {
    const allowed = new Set<string>(fingerprintReleaseReasons);
    for (const { name, sql } of statements) {
      // Only the assignment itself: up to the clause that follows it.
      const segment = sql
        .slice(sql.search(/release_reason\s*=/))
        .split(/\b(?:FROM|WHERE|RETURNING)\b/)[0]!;
      for (const [, literal] of segment.matchAll(/'([a-z_]+)'/g)) {
        expect({ name, literal, allowed: allowed.has(literal!) }).toEqual({
          name,
          literal,
          allowed: true
        });
      }
    }
  });
});
