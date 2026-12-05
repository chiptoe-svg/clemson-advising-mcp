// src/mcp-tools/gc-coreqs.ts
//
// GC lecture/lab corequisite pairing — SIDE-EFFECT-FREE helper module.
// Lives apart from catalog.ts deliberately: catalog.ts calls registerTools()
// at module load, so importing it for this helper registered every catalog
// tool onto whichever server imported it (2026-08-14: get-course-details on
// the PUBLIC barrel pulled all 8767 catalog tools onto 8766, tripping the
// advisor bridge's name-collision guard). Same defect class as the
// presentedCrnsFromHolder/run.ts entrypoint incident: never import a
// registration/entrypoint module for a helper.
import Database from "better-sqlite3";

import { CATALOG_DB } from "../config-mcp.js";
import { sectionMatch, type SectionMatch } from "../lab-section-match.js";

// GC core courses come in lecture/lab pairs: a graded lecture (e.g. GC 4060)
// and a non-credit lab COREQ (GC 4061) taken together — advisors say "4060"
// meaning "4060/4061". gc_advisor now carries this structurally in
// course.coreq_parsed (a JSON array of codes, both directions), so we read that
// and just enrich each code with its title/credits (which the column lacks).
// The description-parse remains only as a transitional fallback for a catalog
// snapshot old enough to predate the coreq backfill.

export interface CoreqCourse {
  code: string;
  title: string | null;
  credits: string | null;
  relationship: string;
  /**
   * Always "catalog_coreq" now: the structured coreq_parsed column is complete
   * (1013/1013 on 2026-08-26), and the old prose fallback (a substring scan of
   * description text) paired the wrong courses in every case it fired —
   * `LIKE '%CE 2070%'` matched "ECE 2070". Deleted per the 2026-08-26 review
   * (D11). The field stays so consumers keep a stable shape.
   */
  source: CoreqSource;
  /** Lecture and lab must (required) or should (preferred) share a section
   *  number; absent when there is no such rule (src/lab-section-match.ts). */
  section_match?: SectionMatch;
  section_match_source?: string;
}

export type CoreqSource = "catalog_coreq";

interface CourseRow {
  code: string;
  title: string | null;
  credits: string | null;
}

/** Normalize "gc4060"/"GC 4060" -> "GC 4060" (uppercase subject + space + number). */
function normCourseCode(raw: string): string | null {
  const m = /^\s*([A-Za-z]{2,4})\s*(\d{3,4}[A-Za-z]?)\s*$/.exec(raw);
  return m ? `${m[1].toUpperCase()} ${m[2].toUpperCase()}` : null;
}

function isLabLike(title: string | null, credits: string | null): boolean {
  return credits === "0" || (title ?? "").toLowerCase().includes("laborator");
}

/** Describe the pair direction from which side is the non-credit lab. */
function relationshipFor(queried: CourseRow, paired: CourseRow): string {
  if (isLabLike(paired.title, paired.credits))
    return "required non-credit lab (coreq)";
  if (isLabLike(queried.title, queried.credits))
    return "lecture this lab accompanies";
  return "corequisite";
}

/**
 * Return the corequisite course(s) paired with `code`, enriched with title and
 * credits. Reads the structured coreq_parsed column (authoritative, both
 * directions); falls back to parsing the lab-description prose only when that
 * column is empty. Empty array when there is no coreq or the DB is unavailable.
 */
/**
 * KNOWN SHAPE, currently harmless (2026-08-28): this returns `[]` for four
 * distinct reasons — malformed input, an unopenable DB, a course not in the
 * catalog, and genuinely no corequisites — and the caller omits the field
 * entirely when it is empty, so all four read to a model as "no corequisites".
 * That is the silence-read-as-absence defect documented in
 * docs/mcp-architecture.md, which has bitten this project four other times.
 *
 * Left as-is deliberately rather than fixed blind: the DB-open branch is nearly
 * unreachable (the caller's getCourse opens the same file first and errors),
 * the not-found branch is now pre-empted by an explicit not-found error, and
 * ZERO courses currently have coreq_text without a parse — against 820 for
 * prereqs, which is why that one was worth a three-state answer and this is not
 * yet. If that count ever moves off zero, this needs the same treatment.
 */
export function findCoreqs(rawCode: string): CoreqCourse[] {
  const code = normCourseCode(rawCode);
  if (!code) return [];

  let db: Database.Database;
  try {
    db = new Database(CATALOG_DB, { readonly: true, fileMustExist: true });
  } catch {
    return [];
  }
  try {
    const queried = db
      .prepare(
        "SELECT code, title, credits, coreq_parsed FROM course WHERE code = ? LIMIT 1",
      )
      .get(code) as (CourseRow & { coreq_parsed: string | null }) | undefined;
    if (!queried) return [];

    // Preferred path: the structured coreq_parsed JSON array.
    let codes: string[] = [];
    if (queried.coreq_parsed) {
      try {
        const arr = JSON.parse(queried.coreq_parsed);
        if (Array.isArray(arr))
          codes = arr.filter((x): x is string => typeof x === "string");
      } catch {
        /* malformed — treated as no structured coreqs */
      }
    }
    if (codes.length === 0) return [];

    const out: CoreqCourse[] = [];
    for (const raw of codes) {
      const norm = normCourseCode(raw);
      if (!norm) continue;
      const row = db
        .prepare(
          "SELECT code, title, credits FROM course WHERE code = ? LIMIT 1",
        )
        .get(norm) as CourseRow | undefined;
      const paired: CourseRow = row ?? {
        code: norm,
        title: null,
        credits: null,
      };
      out.push({
        ...paired,
        relationship: relationshipFor(queried, paired),
        source: "catalog_coreq",
        ...(sectionMatch(queried.code, paired.code) ?? {}),
      });
    }
    return out;
  } finally {
    db.close();
  }
}

export interface CoreqCatalogEntry {
  title: string | null;
  credits: string | null;
  /** True for a non-credit lab (credits 0, or "laboratory" in the title). */
  lab: boolean;
  coreqs: string[];
}

/**
 * Catalog title, credits and corequisites for `codes` and every course they
 * pair with (followed to the end, so a three-course group comes back whole).
 * A code the catalog lacks is absent from the map. Null when the catalog
 * cannot be opened — the caller must say coreqs went unchecked rather than
 * treat every course as having none.
 */
export function coreqCatalog(
  codes: string[],
): Map<string, CoreqCatalogEntry> | null {
  let db: Database.Database;
  try {
    db = new Database(CATALOG_DB, { readonly: true, fileMustExist: true });
  } catch {
    return null;
  }
  try {
    const one = db.prepare(
      "SELECT title, credits, coreq_parsed FROM course WHERE code = ? LIMIT 1",
    );
    const out = new Map<string, CoreqCatalogEntry>();
    const todo = [...codes];
    const seen = new Set<string>();
    while (todo.length) {
      const code = todo.pop()!;
      if (seen.has(code)) continue;
      seen.add(code);
      const row = one.get(code) as
        | {
            title: string | null;
            credits: string | null;
            coreq_parsed: string | null;
          }
        | undefined;
      if (!row) continue;
      let coreqs: string[] = [];
      try {
        const arr: unknown = JSON.parse(row.coreq_parsed ?? "[]");
        if (Array.isArray(arr))
          coreqs = arr
            .map((x) => (typeof x === "string" ? normCourseCode(x) : null))
            .filter((x): x is string => x !== null && x !== code);
      } catch {
        /* malformed — treated as no structured coreqs, as findCoreqs does */
      }
      out.set(code, {
        title: row.title,
        credits: row.credits,
        lab: isLabLike(row.title, row.credits),
        coreqs,
      });
      todo.push(...coreqs);
    }
    return out;
  } finally {
    db.close();
  }
}
