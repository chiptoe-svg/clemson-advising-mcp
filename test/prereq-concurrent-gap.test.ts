// A course the catalog allows "prerequisite or concurrent" that Banner's table
// leaves out entirely is part of the rule to follow (Chip, 2026-12-04): ECE
// 3120's catalog adds ECE 3210 (C or better, may be taken the same term), and
// Banner lists only ECE 3110 and ECE 3200.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import Database from "better-sqlite3";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prereq-concurrent-gap-"));
process.env.STATE_DIR = dir;

const { openBannerPrereqDb } = await import("../src/banner-prereqs.ts");
const { CATALOG_DB } = await import("../src/config-mcp.ts");
const { prereqRules, describePrereq } = await import("../src/prereq-rule.ts");
const { parsePrereq } = await import("../src/prereq-expr.ts");

const row = (
  andOr: string | null,
  subject: string,
  number: string,
  grade = "D",
) => ({
  andOr,
  open: 0,
  test: null,
  score: null,
  subject,
  number,
  level: "Undergraduate",
  grade,
  close: 0,
});

const file = path.join(dir, "banner-prereqs.db");
{
  const b = openBannerPrereqDb(file);
  const put = b.prepare(
    "INSERT INTO banner_prereq VALUES ('202701', ?, 'x', ?)",
  );
  put.run(
    "ECE 3120",
    JSON.stringify([
      row(null, "ECE", "3110", "C"),
      row("And", "ECE", "3200", "C"),
    ]),
  );
  // CHE 1300's concurrent passage has an OR ("MATH 1060 or MATH 1070; and
  // PHYS 1220"), as has BIOL 1010's ("BIOL 1030 and BIOL 1050; or BIOL
  // 1100"): an OR anywhere in the passage adds nothing.
  put.run(
    "CHE 1300",
    JSON.stringify([
      row(null, "ENGR", "1020", "C"),
      row("Or", "ENGR", "1060", "C"),
    ]),
  );
  put.run("BIOL 1010", JSON.stringify([]));
  b.close();
}

const rules = () => {
  const db = new Database(CATALOG_DB, { readonly: true });
  try {
    return prereqRules(db, { bannerDb: file });
  } finally {
    db.close();
  }
};
const said = (code: string) => {
  const r = rules().get(code);
  return r?.expr ? describePrereq(parsePrereq(r.expr)) : "None";
};

test("ECE 3120: the catalog's concurrent ECE 3210 joins Banner's rule, with no note", () => {
  assert.equal(
    said("ECE 3120"),
    "ECE 3110 with C or better and ECE 3200 with C or better and ECE 3210 with C or better (may be taken the same term)",
  );
  assert.equal(rules().get("ECE 3120")?.differs, undefined);
});

test("an OR anywhere in the concurrent passage adds nothing", () => {
  assert.doesNotMatch(said("CHE 1300"), /MATH|PHYS/);
  assert.equal(said("BIOL 1010"), "None");
});
