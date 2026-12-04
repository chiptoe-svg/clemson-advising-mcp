// src/course-profile-quality.ts
// Checks on a course profile as it is absorbed (Chip, 2026-12-04). Emails and
// phone numbers are removed before it is filed. Then a report — warnings,
// never a rejection: sections missing, the newest term it cites, its title
// against the catalog's, and whether it reads like the catalog's course at
// all (the campus embedding model's similarity between the catalog's title
// and description and the profile's own title and summary).

import { parseCourseProfile } from "./course-profiles.js";

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
// North American numbers written as phone numbers: area code, then 3 and 4
// digits, with separators — never a bare run of digits, a date or a room.
const PHONE =
  /(?:\+?1[\s.-]?)?(?:\(\d{3}\)\s?|\b\d{3}[\s.-])\d{3}[\s.-]\d{4}\b/g;

export function redactContacts(md: string): {
  text: string;
  removed: { emails: number; phones: number };
} {
  let emails = 0;
  let phones = 0;
  const text = md
    .replace(EMAIL, () => (emails++, "[email removed]"))
    .replace(PHONE, () => (phones++, "[phone removed]"));
  return { text, removed: { emails, phones } };
}

/** The parts every profile should have for the advisor to use it. */
const REQUIRED = ["summary", "outcomes", "grading", "topics"] as const;
/** Below this, a profile reads unlike its catalog course (calibrated
 *  2026-12-04 on the 95 filed: matched pairs median 0.74, a profile against
 *  another course median 0.49). */
export const SIMILARITY_FLOOR = 0.5;
/** A newest cited term older than this many years is flagged. */
const STALE_YEARS = 3;

const SEASONS: Record<string, number> = { spring: 1, summer: 2, fall: 3 };

const words = (t: string) =>
  new Set(
    t
      .toLowerCase()
      .replace(/&/g, " and ")
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2 && w !== "and" && w !== "the"),
  );

export interface QualityReport {
  missing: string[];
  newest_term: string | null;
  similarity: number | null;
  warnings: string[];
}

export function qualityReport(
  md: string,
  catalog: {
    title: string | null;
    similarity: number | null;
    /** A special-project topic: the catalog's title and text are generic. */
    topic?: boolean;
    now?: Date;
  },
): QualityReport {
  const p = parseCourseProfile(md);
  const warnings: string[] = [];
  const missing = REQUIRED.filter(
    (k) => !(p.parts as Record<string, string | undefined>)[k],
  );
  for (const m of missing) warnings.push(`missing section: ${m}`);

  let newest: { t: string; k: number } | null = null;
  for (const m of md.matchAll(/\b(Spring|Summer|Fall)\s+(20\d\d)\b/gi)) {
    const k = Number(m[2]) * 10 + SEASONS[m[1].toLowerCase()];
    if (!newest || k > newest.k)
      newest = {
        t: `${m[1][0].toUpperCase()}${m[1].slice(1).toLowerCase()} ${m[2]}`,
        k,
      };
  }
  const year = (catalog.now ?? new Date()).getFullYear();
  if (!newest) warnings.push("cites no term (Spring/Summer/Fall YYYY)");
  else if (Math.floor(newest.k / 10) < year - STALE_YEARS)
    warnings.push(`newest term cited is ${newest.t}: may be out of date`);

  // "Course profile" is the synthesizer's placeholder, not a course title.
  const titled = p.title && !/^(course )?profile$/i.test(p.title.trim());
  if (!catalog.topic && titled && catalog.title) {
    const a = words(p.title);
    const b = words(catalog.title);
    const shared = [...a].filter((w) => b.has(w)).length;
    if (shared / Math.max(1, Math.min(a.size, b.size)) < 0.5)
      warnings.push(
        `title "${p.title}" differs from the catalog's "${catalog.title}"`,
      );
  }

  if (catalog.similarity === null)
    warnings.push("similarity not checked (embedding service unavailable)");
  else if (!catalog.topic && catalog.similarity < SIMILARITY_FLOOR)
    warnings.push(
      `reads unlike the catalog's course (similarity ${catalog.similarity.toFixed(2)}): check it is the right course`,
    );

  return {
    missing: [...missing],
    newest_term: newest?.t ?? null,
    similarity:
      catalog.similarity === null
        ? null
        : Number(catalog.similarity.toFixed(3)),
    warnings,
  };
}
