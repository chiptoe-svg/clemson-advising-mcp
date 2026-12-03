// Banner's prerequisites against the catalog's, one course at a time
// (2026-12-02). A report for Chip to read before any tool serves Banner's
// rule; both are kept either way.
import { bannerRowsToExpr, type BannerPrereqRow } from "./banner-prereqs.js";
import { parsePrereq, renderPrereq, type Expr } from "./prereq-expr.js";

export type Verdict =
  | "not fetched"
  | "both none"
  | "catalog only"
  | "catalog conditions only"
  | "banner only"
  | "catalog text unparsed"
  | "courses differ"
  | "grade differs"
  | "same";

export interface CourseComparison {
  verdict: Verdict;
  /** Banner codes the current catalog no longer has (MTHS for MATH): old
   *  alternates, left out of the comparison. */
  old_codes: string[];
  banner_only: string[];
  catalog_only: string[];
  banner_rule: string | null;
  /** Set when And and Or were mixed without parentheses, or unreadable. */
  banner_note?: string;
  /** The hand-reviewed rule against Banner's reading, when there is one. */
  reviewed?: "agrees" | "differs";
  /** Where it differs: only in what Banner's table cannot show (standing,
   *  major, consent, tests, same-term courses), or in the courses. */
  reviewed_detail?: "conditions or same-term only" | "courses";
}

// "a C or better", "C or higher", "minimum grade of C", "grade of C"
const GRADE_IN_TEXT =
  /\b([A-D][+-]?)\s+or\s+(?:better|higher)\b|\bgrade of\s+(?:a\s+)?([A-D][+-]?)\b/gi;

/** D is Banner's grade when the catalog states none. */
const stated = (g: string | null) => (g && g !== "D" ? g : null);

/** The rule with D grades dropped, Or branches through an old code dropped,
 *  and children sorted, so equal rules render equally. */
function normalize(e: Expr, old: Set<string>): Expr {
  const has = (x: Expr): boolean =>
    x.t === "course"
      ? old.has(x.code)
      : x.t === "and" || x.t === "or"
        ? x.of.some(has)
        : false;
  switch (e.t) {
    case "course":
      return {
        t: "course",
        code: e.code,
        concurrent: e.concurrent,
        ...(stated(e.minGrade ?? null) ? { minGrade: e.minGrade } : {}),
      };
    case "and":
    case "or": {
      let of = e.of;
      if (e.t === "or") {
        const kept = of.filter((b) => !has(b));
        if (kept.length) of = kept;
      }
      const seen = new Map<string, Expr>();
      for (const c of of.map((c) => normalize(c, old)))
        seen.set(renderPrereq(c), c);
      const sorted = [...seen.keys()].sort().map((k) => seen.get(k)!);
      return sorted.length === 1 ? sorted[0] : { t: e.t, of: sorted };
    }
    default:
      return e;
  }
}

/** The rule with conditions (standing, major, consent, tests) dropped and
 *  same-term marks cleared: what Banner's table can express. */
function coursesOnly(e: Expr): Expr | null {
  switch (e.t) {
    case "course":
      return { ...e, concurrent: false };
    case "and":
    case "or": {
      const of = e.of.map(coursesOnly).filter((x): x is Expr => !!x);
      return of.length === 0 ? null : of.length === 1 ? of[0] : { t: e.t, of };
    }
    default:
      return null;
  }
}

export function compareCourse(input: {
  /** Banner's rows; undefined when the course was not fetched. */
  banner: BannerPrereqRow[] | undefined;
  text: string | null;
  /** The catalog's parsed course list (course.prereq_parsed). */
  parsed: string[];
  /** The hand-reviewed rule (prereq_expression.expr), if any. */
  reviewed: string | null;
  /** Every course code in the current catalog. */
  known: Set<string>;
}): CourseComparison {
  const { banner, known } = input;
  const text = input.text?.trim() || null;
  const base = {
    old_codes: [] as string[],
    banner_only: [] as string[],
    catalog_only: [] as string[],
    banner_rule: null as string | null,
  };
  if (!banner) return { verdict: "not fetched", ...base };

  const codes = banner
    .filter((r) => r.subject && r.number)
    .map((r) => `${r.subject} ${r.number}`);
  const catalogCodes = new Set(input.parsed);
  // An old alternate is a code neither the catalog nor its course list has
  // (MTHS for MATH); one the catalog's own list names is compared.
  const old = new Set(
    codes.filter((c) => !known.has(c) && !catalogCodes.has(c)),
  );
  const bannerCodes = new Set(codes.filter((c) => !old.has(c)));
  const read = bannerRowsToExpr(banner);
  const out: CourseComparison = {
    ...base,
    verdict: "same",
    old_codes: [...old].sort(),
    banner_only: [...bannerCodes].filter((c) => !catalogCodes.has(c)).sort(),
    catalog_only: [...catalogCodes].filter((c) => !bannerCodes.has(c)).sort(),
    banner_rule: read.expr ? renderPrereq(read.expr) : null,
    ...(read.error
      ? { banner_note: read.error }
      : read.ambiguous
        ? {
            banner_note: "And and Or mixed without parentheses; read And first",
          }
        : {}),
  };

  if (input.reviewed && read.expr) {
    let same = false;
    try {
      same =
        renderPrereq(normalize(parsePrereq(input.reviewed), old)) ===
        renderPrereq(normalize(read.expr, old));
    } catch {
      // an unreadable reviewed rule cannot agree
    }
    out.reviewed = same ? "agrees" : "differs";
    if (!same) {
      let coursesSame = false;
      try {
        const a = coursesOnly(parsePrereq(input.reviewed));
        const b = coursesOnly(read.expr);
        const shown = (e: Expr | null) =>
          e ? renderPrereq(normalize(e, old)) : "";
        coursesSame = shown(a) === shown(b);
      } catch {
        // unreadable: counted as differing in courses
      }
      out.reviewed_detail = coursesSame
        ? "conditions or same-term only"
        : "courses";
    }
  }

  if (banner.length === 0)
    return {
      ...out,
      // Standing, consent, major: Banner keeps those as restrictions.
      verdict: !text
        ? "both none"
        : catalogCodes.size
          ? "catalog only"
          : "catalog conditions only",
    };
  if (!text) return { ...out, verdict: "banner only" };
  if (catalogCodes.size === 0 && bannerCodes.size > 0)
    return { ...out, verdict: "catalog text unparsed" };
  if (out.banner_only.length || out.catalog_only.length)
    return { ...out, verdict: "courses differ" };

  const bannerGrades = new Set(
    banner.map((r) => stated(r.grade)).filter((g): g is string => !!g),
  );
  const textGrades = new Set(
    [...text.matchAll(GRADE_IN_TEXT)].map((m) => (m[1] ?? m[2]).toUpperCase()),
  );
  const differ =
    [...bannerGrades].some((g) => !textGrades.has(g)) ||
    [...textGrades].some((g) => !bannerGrades.has(g) && g !== "D");
  return { ...out, verdict: differ ? "grade differs" : "same" };
}
