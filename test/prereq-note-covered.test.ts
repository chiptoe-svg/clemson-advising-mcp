// A reviewer's note that adds only a course an earlier prerequisite already
// requires says nothing a student needs (Chip, 2026-12-04): GC 2070's reviewed
// rule adds GC 1050, and GC 1040 — itself required — requires GC 1050. The
// note stays when the earlier course does not cover it.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import Database from "better-sqlite3";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prereq-note-covered-"));
process.env.STATE_DIR = dir;

const { openBannerPrereqDb } = await import("../src/banner-prereqs.ts");
const { CATALOG_DB } = await import("../src/config-mcp.ts");
const { prereqRules } = await import("../src/prereq-rule.ts");

const row = (andOr: string | null, subject: string, number: string) => ({
  andOr,
  open: 0,
  test: null,
  score: null,
  subject,
  number,
  level: "Undergraduate",
  grade: "D",
  close: 0,
});

function capture(name: string, gc1040: [string, string][]): string {
  const file = path.join(dir, name);
  const b = openBannerPrereqDb(file);
  const put = b.prepare(
    "INSERT INTO banner_prereq VALUES ('202701', ?, 'x', ?)",
  );
  put.run(
    "GC 2070",
    JSON.stringify([
      row(null, "GC", "1010"),
      row("And", "GC", "1020"),
      row("And", "GC", "1040"),
    ]),
  );
  put.run(
    "GC 1040",
    JSON.stringify(gc1040.map(([s, n], i) => row(i ? "And" : null, s, n))),
  );
  b.close();
  return file;
}

test("GC 2070: no note when GC 1040 already requires GC 1050", () => {
  const db = new Database(CATALOG_DB, { readonly: true });
  const file = capture("covered.db", [
    ["GC", "1020"],
    ["GC", "1050"],
  ]);
  const r = prereqRules(db, { bannerDb: file }).get("GC 2070");
  db.close();
  assert.equal(r?.source, "banner");
  assert.equal(r?.differs, undefined);
  assert.equal(r?.note, undefined);
});

test("GC 2070: the note stays when GC 1040 does not require GC 1050", () => {
  const db = new Database(CATALOG_DB, { readonly: true });
  const file = capture("uncovered.db", [["GC", "1020"]]);
  const r = prereqRules(db, { bannerDb: file }).get("GC 2070");
  db.close();
  assert.equal(r?.differs, true);
  assert.match(r?.note ?? "", /GC 1050/);
});
