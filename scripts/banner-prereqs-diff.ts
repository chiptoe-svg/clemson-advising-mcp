// Compare a captured term of Banner prerequisites with the catalog's
// (2026-12-02). Reads only; writes the per-course report to
// state/registrar/banner-prereqs-diff-<term>.json and prints the counts.
//
//   npx tsx scripts/banner-prereqs-diff.ts 202701
import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import { compareCourse, type Verdict } from "../src/banner-prereq-diff.js";
import type { BannerPrereqRow } from "../src/banner-prereqs.js";
import { CATALOG_DB, STATE_DIR } from "../src/config-mcp.js";
import { reviewedRules } from "../src/reviewed-prereq.js";

const term = process.argv[2];
if (!/^\d{6}$/.test(term ?? "")) {
  console.error("Give a term code, e.g. 202701.");
  process.exit(2);
}

const cat = new Database(CATALOG_DB, { readonly: true });
const courses = cat
  .prepare(
    "SELECT code, prereq_text, prereq_parsed FROM course WHERE status = 'active' ORDER BY code",
  )
  .all() as {
  code: string;
  prereq_text: string | null;
  prereq_parsed: string | null;
}[];
const reviewed = reviewedRules(cat);
cat.close();
const known = new Set(courses.map((c) => c.code));

const bdb = new Database(
  path.join(STATE_DIR, "registrar", "banner-prereqs.db"),
  { readonly: true },
);
const banner = new Map(
  (
    bdb
      .prepare("SELECT code, rows_json FROM banner_prereq WHERE term = ?")
      .all(term) as { code: string; rows_json: string }[]
  ).map((r) => [r.code, JSON.parse(r.rows_json) as BannerPrereqRow[]]),
);
bdb.close();

const parsedList = (s: string | null): string[] => {
  try {
    const v: unknown = JSON.parse(s ?? "[]");
    return Array.isArray(v)
      ? v.filter((c): c is string => typeof c === "string")
      : [];
  } catch {
    return [];
  }
};

const report = courses.map((c) => ({
  code: c.code,
  catalog_text: c.prereq_text,
  reviewed_rule: reviewed.get(c.code)?.expr ?? null,
  ...compareCourse({
    banner: banner.get(c.code),
    text: c.prereq_text,
    parsed: parsedList(c.prereq_parsed),
    reviewed: reviewed.get(c.code)?.expr ?? null,
    known,
  }),
}));

const out = path.join(
  STATE_DIR,
  "registrar",
  `banner-prereqs-diff-${term}.json`,
);
fs.writeFileSync(out, JSON.stringify(report, null, 1));

const counts = new Map<Verdict, number>();
for (const r of report) counts.set(r.verdict, (counts.get(r.verdict) ?? 0) + 1);
console.log(`term ${term}: ${report.length} catalog courses`);
for (const [v, n] of [...counts].sort((a, b) => b[1] - a[1]))
  console.log(`  ${v.padEnd(22)} ${n}`);
const rev = report.filter((r) => r.reviewed);
console.log(
  `  reviewed rules: ${rev.filter((r) => r.reviewed === "agrees").length} agree, ` +
    `${rev.filter((r) => r.reviewed === "differs").length} differ ` +
    `(${rev.filter((r) => r.reviewed_detail === "courses").length} in courses, ` +
    `${rev.filter((r) => r.reviewed_detail === "conditions or same-term only").length} only in conditions or same-term)`,
);
console.log(
  `  with old alternate codes: ${report.filter((r) => r.old_codes.length).length}; ` +
    `Banner And/Or unclear: ${report.filter((r) => r.banner_note).length}`,
);
console.log(`report: ${out}`);
