import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../open.js";
import { dataLayout } from "../paths.js";
import { createDayPlansRepo } from "./day-plans.js";

function tmpDataDir(): string {
  return mkdtempSync(join(tmpdir(), "emos-day-plans-"));
}

describe("createDayPlansRepo", () => {
  it("returns null for an unknown date and stores/retrieves ids", () => {
    const dir = tmpDataDir();
    const db = openDb(dataLayout(dir).dbFile);
    try {
      const repo = createDayPlansRepo(db);
      expect(repo.get("2026-10-25")).toBeNull();

      repo.set("2026-10-25", ["a", "b", "c"]);
      expect(repo.get("2026-10-25")).toEqual({ ids: ["a", "b", "c"], needsRepair: false });
      expect(repo.get("2026-10-26")).toBeNull();

      repo.set("2026-10-25", ["x"]);
      expect(repo.get("2026-10-25")).toEqual({ ids: ["x"], needsRepair: false });
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { json: "[", expected: null },
    { json: '{"ids":[]}', expected: null },
    {
      json: '["b",42,null,"missing","a"]',
      expected: { ids: ["b", "missing", "a"], needsRepair: true },
    },
    { json: '["b","a","b"]', expected: { ids: ["b", "a"], needsRepair: true } },
  ])("reads and replaces a damaged plan: $json", ({ json, expected }) => {
    const dir = tmpDataDir();
    const db = openDb(dataLayout(dir).dbFile);
    const date = "2026-10-25";
    try {
      db.exec("PRAGMA ignore_check_constraints = ON");
      db.prepare("INSERT INTO day_plans VALUES (?, ?, ?)").run(
        date,
        json,
        "2026-10-25T12:00:00.000Z",
      );
      db.exec("PRAGMA ignore_check_constraints = OFF");

      const repo = createDayPlansRepo(db);
      expect(repo.get(date)).toEqual(expected);
      const repaired = expected?.ids ?? ["new"];
      repo.set(date, repaired);
      expect(repo.get(date)).toEqual({ ids: repaired, needsRepair: false });
      expect(db.prepare("SELECT local_date, commitment_ids FROM day_plans").all()).toEqual([
        { local_date: date, commitment_ids: JSON.stringify(repaired) },
      ]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
