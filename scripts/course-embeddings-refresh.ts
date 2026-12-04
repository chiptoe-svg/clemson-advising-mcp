// Embed every course document whose text is new or changed, for
// search-courses kind vector / both (Chip, 2026-12-04). Only what changed is
// sent to the campus embedding service; the course-profiles job also runs
// this after each ingest.
//
//   npm run course-embeddings:refresh
import {
  COURSE_VECTORS_DB,
  refreshEmbeddings,
} from "../src/course-semantic.js";

const t = Date.now();
const r = await refreshEmbeddings({});
console.log(
  `embedded ${r.embedded}, kept ${r.kept}, removed ${r.removed} ` +
    `in ${((Date.now() - t) / 1000).toFixed(1)} s → ${COURSE_VECTORS_DB}`,
);
