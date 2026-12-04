// File Chip's course profiles (2026-12-02) into state/course-profiles/, where
// get-course-details reads them per request. Only files named by course code
// ("MKT-3010-representative-syllabus.md") are taken; a file written in the
// last minute waits for the next run; a replaced profile is archived first.
//
//   npm run course-profiles:ingest -- <folder>
//
// With no folder, COURSE_PROFILES_SOURCE (.env) is used: the launchd job
// edu.clemson.advising-mcp.course-profiles runs it that way every 10 minutes
// while the folder fills.
import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import { CATALOG_DB } from "../src/config-mcp.js";
import { refreshEmbeddings } from "../src/course-semantic.js";
import { checkProfiles } from "../src/course-profile-check.js";
import {
  COURSE_PROFILES_DIR,
  ingestCourseProfiles,
} from "../src/course-profiles.js";

const srcDir = process.argv[2] || process.env.COURSE_PROFILES_SOURCE;
if (!srcDir) {
  console.error(
    "Give the folder the profiles are saved in, or set COURSE_PROFILES_SOURCE.",
  );
  process.exit(2);
}
if (!fs.existsSync(srcDir)) {
  console.error(`No such folder: ${srcDir}`);
  process.exit(1);
}
const cat = new Database(CATALOG_DB, { readonly: true });
const rows = cat.prepare("SELECT code, title FROM course").all() as {
  code: string;
  title: string | null;
}[];
const known = new Set(rows.map((r) => r.code));
// Catalog titles mark topics courses, whose topics are filed one by one.
const titles = new Map(rows.map((r) => [r.code, r.title ?? ""]));
cat.close();

// A syllabus whose profile is on file moves to <folder>/ingested/, so the
// folder holds only what is still to be absorbed (Chip, 2026-12-04).
const r = ingestCourseProfiles({
  srcDir,
  destDir: COURSE_PROFILES_DIR,
  doneDir: path.join(srcDir, "ingested"),
  known,
  titles,
});
console.log(
  `filed ${r.filed.length}, unchanged ${r.unchanged.length}, ` +
    `waiting ${r.waiting.length}, rejected ${r.rejected.length}, ` +
    `ignored ${r.ignored.length}`,
);
if (r.filed.length) console.log(`filed: ${r.filed.join(", ")}`);
if (r.moved.length) console.log(`moved to ingested/: ${r.moved.length}`);
for (const x of r.notMoved) console.log(`not moved: ${x}`);
if (r.waiting.length)
  console.log(`still being written: ${r.waiting.join(", ")}`);
for (const x of r.rejected) console.log(`rejected: ${x}`);
for (const x of r.redacted) console.log(`contacts removed: ${x}`);
console.log(`into ${COURSE_PROFILES_DIR} (${new Date().toISOString()})`);

// Course vectors for search-courses kind vector / both: only new or changed
// text is embedded. A failure here never undoes the ingest above.
try {
  const e = await refreshEmbeddings({});
  if (e.embedded || e.removed)
    console.log(`course vectors: embedded ${e.embedded}, removed ${e.removed}`);
} catch (err) {
  console.log(
    `course vectors not refreshed: ${err instanceof Error ? err.message : err}`,
  );
}

// The quality report for what was just filed (warnings only; nothing is
// held back). state/course-profile-quality.json keeps every report.
if (r.filed.length) {
  try {
    const files = fs
      .readdirSync(COURSE_PROFILES_DIR)
      .filter((f) => f.endsWith(".md"))
      .filter((f) =>
        r.filed.some((label) => {
          const [code, topic] = label.split(/: (.*)/s);
          const base = code.replace(" ", "-");
          return topic ? f.startsWith(`${base}--`) : f === `${base}.md`;
        }),
      );
    const reports = await checkProfiles({ files });
    for (const [file, q] of Object.entries(reports))
      if (q.warnings.length)
        console.log(`quality ${file}: ${q.warnings.join("; ")}`);
  } catch (err) {
    console.log(
      `quality report not made: ${err instanceof Error ? err.message : err}`,
    );
  }
}
