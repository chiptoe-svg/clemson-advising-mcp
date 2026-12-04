// The quality report for every filed course profile (Chip, 2026-12-04):
// missing sections, the newest term cited, title against the catalog's, and
// similarity to the catalog's course. Written to
// state/course-profile-quality.json; warnings printed.
//
//   npm run course-profiles:quality
import { checkProfiles, QUALITY_FILE } from "../src/course-profile-check.js";

const reports = await checkProfiles({});
let flagged = 0;
for (const [file, r] of Object.entries(reports)) {
  if (!r.warnings.length) continue;
  flagged++;
  console.log(`${file}: ${r.warnings.join("; ")}`);
}
console.log(
  `${Object.keys(reports).length} profiles checked, ${flagged} with warnings → ${QUALITY_FILE}`,
);
