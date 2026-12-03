// Capture Banner's prerequisites for every catalog course, for one term
// (2026-12-02). Browse Course Catalog answers per course, offered that term
// or not. Stored beside the catalog's wording, never in place of it, in
// state/registrar/banner-prereqs.db.
//
//   npx tsx scripts/banner-prereqs.ts 202701 [--delay-ms 4000] [--skip "WCIN 4720"]
//
// --skip (repeatable) leaves out a course Banner fails on by itself (WCIN
// 4720 answers HTTP 500 while others answer 200, 2026-12-02), so a resume
// can get past it.
//
// SLOW BY DESIGN: Banner shuts out clients that send too many requests
// (Chip, 2026-10-30). One request at a time, --delay-ms apart (default 4 s,
// the backfill's pace), and the run stops at the first failure of any kind.
// Rerun the same command to resume: stored courses are skipped.
import path from "node:path";

import Database from "better-sqlite3";

import {
  captureBannerPrereqs,
  openBannerPrereqDb,
} from "../src/banner-prereqs.js";
import { openCourseCatalog } from "../src/clemson-classes.js";
import { CATALOG_DB, STATE_DIR } from "../src/config-mcp.js";

const term = process.argv[2];
if (!/^\d{6}$/.test(term ?? "")) {
  console.error("Give a term code, e.g. 202701.");
  process.exit(2);
}
const di = process.argv.indexOf("--delay-ms");
const delayMs = di > 0 ? Number(process.argv[di + 1]) : 4000;
if (!(delayMs >= 1000)) {
  console.error("--delay-ms must be at least 1000.");
  process.exit(2);
}

const skip = new Set(
  process.argv.flatMap((a, i) =>
    process.argv[i - 1] === "--skip" ? [a.toUpperCase()] : [],
  ),
);

const cat = new Database(CATALOG_DB, { readonly: true });
const courses = (
  cat
    .prepare("SELECT code FROM course WHERE status = 'active' ORDER BY code")
    .all() as { code: string }[]
)
  .map((r) => r.code)
  .filter((c) => !skip.has(c));
cat.close();

const fetchOne = await openCourseCatalog(term);
if (!fetchOne) {
  console.error("Could not open a Banner course-catalog session. Stopped.");
  process.exit(1);
}
const db = openBannerPrereqDb(
  path.join(STATE_DIR, "registrar", "banner-prereqs.db"),
);
const started = Date.now();
const r = await captureBannerPrereqs({
  db,
  term,
  courses,
  fetchOne,
  delayMs,
  sleep: (ms) => new Promise((res) => setTimeout(res, ms)),
  onProgress: (done, total) => {
    if (done % 100 === 0 || done === total)
      console.log(
        `${done}/${total} (${Math.round((Date.now() - started) / 60000)} min)`,
      );
  },
});
db.close();
console.log(JSON.stringify({ term, delayMs, ...r }));
if (r.failed) {
  console.error(`STOPPED at the first failure: ${r.failed}`);
  process.exit(1);
}
