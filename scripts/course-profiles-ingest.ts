// File Chip's course profiles (2026-12-02) into state/course-profiles/, where
// get-course-details reads them per request. Only files named by course code
// ("MKT-3010-representative-syllabus.md") are taken; a file written in the
// last minute waits for the next run; a replaced profile is archived first.
//
//   npx tsx scripts/course-profiles-ingest.ts <folder>
import Database from "better-sqlite3";

import { CATALOG_DB } from "../src/config-mcp.js";
import {
  COURSE_PROFILES_DIR,
  ingestCourseProfiles,
} from "../src/course-profiles.js";

const srcDir = process.argv[2];
if (!srcDir) {
  console.error("Give the folder the profiles are saved in.");
  process.exit(2);
}
const cat = new Database(CATALOG_DB, { readonly: true });
const known = new Set(
  (cat.prepare("SELECT code FROM course").all() as { code: string }[]).map(
    (r) => r.code,
  ),
);
cat.close();

const r = ingestCourseProfiles({ srcDir, destDir: COURSE_PROFILES_DIR, known });
console.log(
  `filed ${r.filed.length}, unchanged ${r.unchanged.length}, ` +
    `waiting ${r.waiting.length}, rejected ${r.rejected.length}, ` +
    `ignored ${r.ignored.length}`,
);
if (r.filed.length) console.log(`filed: ${r.filed.join(", ")}`);
if (r.waiting.length)
  console.log(`still being written: ${r.waiting.join(", ")}`);
for (const x of r.rejected) console.log(`rejected: ${x}`);
console.log(`into ${COURSE_PROFILES_DIR}`);
