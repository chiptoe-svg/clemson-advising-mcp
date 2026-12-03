// src/prereq-rule.ts
// The one prerequisite rule every tool serves and checks (Chip, 2026-12-03):
// "banner in the current semester is the right rule to follow as that is what
// degreeworks goes off of". Built from Banner's latest captured term
// (state/registrar/banner-prereqs.db, scripts/banner-prereqs.ts), with two
// things Banner's table cannot show taken from the catalog:
//   - the same-term allowance ("Preq or concurrent enrollment: CH 2010"),
//     which Banner lists as a plain prerequisite (127 of 134 courses);
//   - standing, consent and major conditions, which Banner keeps as separate
//     registration restrictions ("Keep them", Chip 2026-12-03).
// Where the catalog says otherwise, the rule carries a note quoting it —
// "if a student pushes back, we will honor the rule from their catalog".
// A course Banner has no readable rule for keeps its reviewed rule (or, with
// none, the catalog wording each caller already falls back to).
import path from "node:path";

import Database from "better-sqlite3";

import { compareCourse, type Verdict } from "./banner-prereq-diff.js";
import { bannerRowsToExpr, type BannerPrereqRow } from "./banner-prereqs.js";
import { CATALOG_DB, STATE_DIR } from "./config-mcp.js";
import {
  courseCodes,
  parsePrereq,
  renderPrereq,
  type Expr,
} from "./prereq-expr.js";
import { reviewedRules } from "./reviewed-prereq.js";

/** Where the Banner capture is read from, at call time: BANNER_PREREQS_DB
 *  when set ("off" reads none: the test script sets that, so no test leans
 *  on whatever state/ holds), else STATE_DIR/registrar/banner-prereqs.db. */
export function bannerPrereqDb(): string | null {
  const env = process.env.BANNER_PREREQS_DB;
  if (env === "off") return null;
  return env || path.join(STATE_DIR, "registrar", "banner-prereqs.db");
}

export interface PrereqRule {
  code: string;
  /** The rule in src/prereq-expr.ts notation; null = no prerequisite. */
  expr: string | null;
  /** Course codes the rule names. */
  names: Set<string>;
  /** banner: Banner's term, with the catalog's same-term marks and
   *  conditions. reviewed: a hand-reviewed reading of the catalog. */
  source: "banner" | "reviewed";
  /** Banner's term code, for source "banner". */
  term?: string;
  /** The catalog says something else; `note` says what. */
  differs?: true;
  /** For a reader: the catalog's differing wording, or a reviewer's
   *  correction or judgment call. */
  note?: string;
}

const CODE = /\b[A-Z]{2,5} \d{4}[A-Z]?\b/;
const LABEL =
  /^(?:preq(?:uisites?)?|coreq(?:uisites?)?)(?: or concurrent enrollment)?:\s*/i;
// A new condition starts after "and" or a comma only where one of these does;
// "Food Science and Human Nutrition major" stays whole.
const SPLIT =
  /,?\s+and\s+(?=[A-Z]{2,5} \d{4}|(?:second[- ]semester\s+)?(?:freshman|sophomore|junior|senior)\s+standing|consent|admission|membership|permission|approval|completion)|,\s+(?=(?:freshman|sophomore|junior|senior)\s+standing|consent|admission|membership)/i;
const STANDING = /^(freshman|sophomore|junior|senior) standing$/i;
const CONSENT = /^consent of (?:the )?(.+)$/i;
const CONDITION =
  /\b(?:standing|consent|majors?|minors?|admission|admitted|membership|honors|permission|approval|grade-point|semester credits|credit hours|learning community|declared)\b/i;

/** Standing, consent, major and other conditions in the catalog's wording.
 *  Wording about courses is left out: Banner names the courses. A condition
 *  offered as an alternative to a course ("MGT 2010 or junior standing") is
 *  not required, so it is left out too. */
export function catalogConditions(text: string): Expr[] {
  const out: Expr[] = [];
  const seen = new Set<string>();
  const add = (e: Expr) => {
    const k = JSON.stringify(e);
    if (!seen.has(k)) (seen.add(k), out.push(e));
  };
  // Not split at parentheses: "(Visual Arts majors)" labels the course list
  // beside it (ART 2070 gives one per major), so it stays with its codes.
  for (const piece of text.split(/[.;]/)) {
    for (let part of piece.split(SPLIT)) {
      part = part
        .trim()
        .replace(/^and\s+/i, "")
        .replace(LABEL, "")
        .trim();
      if (!part || CODE.test(part) || !CONDITION.test(part)) continue;
      // An exception ("Consent is not required for honors students", ECE
      // 4300) relaxes a condition; it is not one.
      if (/\b(?:not required|waived?|exempt)\b/i.test(part)) continue;
      const s = STANDING.exec(part);
      const c = CONSENT.exec(part);
      if (s) add({ t: "cond", kind: "standing", value: s[1].toLowerCase() });
      else if (c && !/[[\]"]/.test(c[1]))
        add({ t: "cond", kind: "consent", value: c[1].trim() });
      else add({ t: "unknown", text: part.replace(/["[\]]/g, "") });
    }
  }
  return out;
}

/** Courses the catalog lets a student take in the same term. */
function concurrentCodes(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(
    /concurrent enrollment(?::|\s+in)\s*([^.;]*)/gi,
  ))
    for (const c of m[1].matchAll(new RegExp(CODE, "g"))) out.add(c[0]);
  return out;
}

const DIFFERS: ReadonlySet<Verdict> = new Set<Verdict>([
  "catalog only",
  "banner only",
  "catalog text unparsed",
  "courses differ",
  "grade differs",
]);

/** Banner's rule shaped for serving: D, P and F minimums dropped, an Or
 *  branch through an old subject code dropped, same-term marks added. */
function shape(e: Expr, old: Set<string>, conc: Set<string>): Expr {
  const viaOld = (x: Expr): boolean =>
    x.t === "course"
      ? old.has(x.code)
      : x.t === "and" || x.t === "or"
        ? x.of.some(viaOld)
        : false;
  switch (e.t) {
    case "course":
      return {
        t: "course",
        code: e.code,
        concurrent: conc.has(e.code),
        // D is Banner's default; P (pass) and F (any attempt, ENT 4090) ask
        // only for a completion. Only A-C is a minimum worth stating.
        ...(e.minGrade && /^[A-C][+-]?$/.test(e.minGrade)
          ? { minGrade: e.minGrade }
          : {}),
      };
    case "and":
    case "or": {
      let of = e.of;
      if (e.t === "or" && of.some((b) => !viaOld(b)))
        of = of.filter((b) => !viaOld(b));
      const kids = of.map((c) => shape(c, old, conc));
      return kids.length === 1 ? kids[0] : { t: e.t, of: kids };
    }
    default:
      return e;
  }
}

function hasUnknown(e: Expr): boolean {
  return (
    e.t === "unknown" ||
    ((e.t === "and" || e.t === "or") && e.of.some(hasUnknown))
  );
}

function concurrentLeaves(e: Expr, out = new Set<string>()): Set<string> {
  if (e.t === "course" && e.concurrent) out.add(e.code);
  if (e.t === "and" || e.t === "or")
    e.of.forEach((c) => concurrentLeaves(c, out));
  return out;
}

/** Conditions a reviewed rule requires outright (not inside an Or). */
function requiredConditions(e: Expr): Expr[] {
  if (e.t === "cond" && e.kind !== "test") return [e];
  if (e.t === "and") return e.of.flatMap(requiredConditions);
  return [];
}

function bannerRule(input: {
  code: string;
  term: string;
  rows: BannerPrereqRow[];
  text: string | null;
  parsed: string[];
  /** The catalog's corequisites (course.coreq_parsed): taken together. */
  coreqs: string[];
  reviewed: string | null;
  known: Set<string>;
  year: string;
}): PrereqRule | null {
  const read = bannerRowsToExpr(input.rows);
  if (read.error || read.ambiguous || (read.expr && hasUnknown(read.expr)))
    return null;
  const text = input.text?.trim() || null;
  let reviewed: Expr | null = null;
  try {
    reviewed = input.reviewed ? parsePrereq(input.reviewed) : null;
  } catch {
    reviewed = null;
  }
  const cmp = compareCourse({
    banner: input.rows,
    text,
    parsed: input.parsed,
    reviewed: reviewed ? input.reviewed : null,
    known: input.known,
  });
  // A catalog corequisite Banner lists as a prerequisite (BIOL 1050's
  // BIOL 1030) is taken the same term too.
  const conc = new Set([
    ...(reviewed ? concurrentLeaves(reviewed) : concurrentCodes(text ?? "")),
    ...input.coreqs,
  ]);
  const conds = reviewed
    ? requiredConditions(reviewed)
    : catalogConditions(text ?? "");
  const base = read.expr
    ? shape(read.expr, new Set(cmp.old_codes), conc)
    : null;
  const parts = [
    ...(base ? (base.t === "and" ? base.of : [base]) : []),
    ...conds,
  ];
  const expr: Expr | null =
    parts.length === 0
      ? null
      : parts.length === 1
        ? parts[0]
        : { t: "and", of: parts };

  // BIOL 1050: Banner's prerequisite is the catalog's corequisite, which the
  // rule already allows in the same term — the same rule, nothing to note.
  const coreqOnly =
    cmp.verdict === "banner only" &&
    input.rows.every(
      (r) =>
        r.subject &&
        input.coreqs.includes(`${r.subject} ${r.number}`) &&
        (!r.grade || r.grade === "D"),
    );
  const notes: string[] = [];
  if (DIFFERS.has(cmp.verdict) && !coreqOnly)
    notes.push(
      cmp.verdict === "banner only"
        ? `The ${input.year} catalog lists no prerequisite; Banner enforces this one.`
        : `${input.year} catalog: "${text}"`,
    );
  // A reviewer's reading only where the catalog's own words are not quoted.
  if (cmp.reviewed_detail === "courses" && reviewed && !notes.length)
    notes.push(
      `A reviewer read the ${input.year} catalog as: ${describePrereq(reviewed)}.`,
    );
  // Served only if it reads back: every surface parses it, unguarded.
  const rendered = expr ? renderPrereq(expr) : null;
  try {
    if (rendered) parsePrereq(rendered);
  } catch {
    return null;
  }
  return {
    code: input.code,
    expr: rendered,
    names: new Set(expr ? courseCodes(expr) : []),
    source: "banner",
    term: input.term,
    ...(notes.length ? { differs: true as const, note: notes.join(" ") } : {}),
  };
}

function loadBanner(
  file: string,
): { term: string; rows: Map<string, BannerPrereqRow[]> } | null {
  let b: Database.Database;
  try {
    b = new Database(file, { readonly: true, fileMustExist: true });
  } catch {
    return null;
  }
  try {
    const t = b.prepare("SELECT MAX(term) AS term FROM banner_prereq").get() as
      { term: string | null } | undefined;
    if (!t?.term) return null;
    const rows = new Map<string, BannerPrereqRow[]>();
    for (const r of b
      .prepare("SELECT code, rows_json FROM banner_prereq WHERE term = ?")
      .all(t.term) as { code: string; rows_json: string }[])
      rows.set(r.code, JSON.parse(r.rows_json) as BannerPrereqRow[]);
    return { term: t.term, rows };
  } catch {
    return null;
  } finally {
    b.close();
  }
}

function codeList(json: string | null): string[] {
  try {
    const v: unknown = JSON.parse(json ?? "[]");
    return Array.isArray(v)
      ? v.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

function catalogYear(db: Database.Database): string {
  try {
    const r = db
      .prepare("SELECT MAX(label) AS label FROM catalog_year")
      .get() as { label: string | null } | undefined;
    const m = /^(\d{4})-\d{2}(\d{2})$/.exec(r?.label ?? "");
    return m ? `${m[1]}-${m[2]}` : "current";
  } catch {
    return "current";
  }
}

/** The rule for every course that has one, by course code. A course absent
 *  here has neither a Banner nor a reviewed rule: callers read the catalog
 *  wording, as they always have. */
export function prereqRules(
  db: Database.Database,
  opts: { bannerDb?: string } = {},
): Map<string, PrereqRule> {
  const reviewed = reviewedRules(db);
  const out = new Map<string, PrereqRule>();
  for (const r of reviewed.values())
    out.set(r.code, {
      code: r.code,
      expr: r.expr,
      names: r.names,
      source: "reviewed",
      ...(r.note ? { note: r.note } : {}),
    });
  const file = opts.bannerDb ?? bannerPrereqDb();
  const banner = file ? loadBanner(file) : null;
  if (!banner) return out;
  const courses = db
    .prepare(
      "SELECT code, prereq_text, prereq_parsed, coreq_parsed FROM course",
    )
    .all() as {
    code: string;
    prereq_text: string | null;
    prereq_parsed: string | null;
    coreq_parsed: string | null;
  }[];
  const known = new Set(courses.map((c) => c.code));
  const year = catalogYear(db);
  for (const c of courses) {
    const rows = banner.rows.get(c.code);
    if (!rows) continue;
    const rule = bannerRule({
      code: c.code,
      term: banner.term,
      rows,
      text: c.prereq_text,
      parsed: codeList(c.prereq_parsed),
      coreqs: codeList(c.coreq_parsed),
      reviewed: reviewed.get(c.code)?.expr ?? null,
      known,
      year,
    });
    if (rule) out.set(c.code, rule);
  }
  return out;
}

const GROUP = (e: Expr) =>
  e.t === "and" || e.t === "or" ? `(${describePrereq(e)})` : describePrereq(e);

/** The rule as a reader would say it. */
export function describePrereq(e: Expr | null): string {
  if (!e) return "None";
  switch (e.t) {
    case "course":
      return (
        e.code +
        (e.minGrade ? ` with ${e.minGrade} or better` : "") +
        (e.concurrent ? " (may be taken the same term)" : "")
      );
    case "cond":
      return e.kind === "standing"
        ? `${e.value} standing`
        : e.kind === "consent"
          ? `consent of ${e.value}`
          : e.kind === "test"
            ? `test: ${e.value}`
            : `${e.value} ${e.kind}`;
    case "unknown":
      return e.text;
    case "and":
    case "or":
      return e.of.map(GROUP).join(e.t === "and" ? " and " : " or ");
  }
}

const TERM_SEASON: Record<string, string> = {
  "01": "Spring",
  "05": "Summer",
  "08": "Fall",
};
const termName = (t: string) =>
  `${TERM_SEASON[t.slice(4, 6)] ?? t.slice(4, 6)} ${t.slice(0, 4)}`;

export type RuleFieldSet = {
  prereq_rule?: string;
  prereq_source?: string;
  prereq_differs?: true;
  prereq_note?: string;
  prereq_expr?: string;
  review_note?: string;
  reviewed_prereq?: string;
  /** Set to undefined (so dropped from JSON) where Banner's rule is served:
   *  one rule is shown, the catalog's differing wording only in prereq_note. */
  prereq_text?: undefined;
};

/** Fields to spread into a course answer AFTER its catalog fields. `expr`
 *  adds prereq_expr for structured readers (get-course-facts). */
export function ruleFields(
  rules: Map<string, PrereqRule>,
  code: string,
  opts: { expr?: boolean } = {},
): RuleFieldSet {
  const r = rules.get(code);
  if (!r) return {};
  if (r.source === "reviewed")
    return {
      ...(opts.expr && r.expr ? { prereq_expr: r.expr } : {}),
      ...(r.note && r.expr
        ? { review_note: r.note, reviewed_prereq: r.expr }
        : {}),
    };
  return {
    prereq_text: undefined,
    prereq_rule: describePrereq(r.expr ? parsePrereq(r.expr) : null),
    prereq_source: `Banner, ${termName(r.term ?? "")}`,
    ...(opts.expr && r.expr ? { prereq_expr: r.expr } : {}),
    ...(r.differs
      ? { prereq_differs: true as const, prereq_note: r.note }
      : {}),
  };
}

/** ruleFields for callers without a catalog handle (the schedule server's
 *  course tools). An unreadable catalog adds nothing — never an error. */
export function ruleFieldsFor(
  codes: string[],
  opts: { expr?: boolean } = {},
): Map<string, RuleFieldSet> {
  const out = new Map<string, RuleFieldSet>();
  let db: Database.Database;
  try {
    db = new Database(CATALOG_DB, { readonly: true, fileMustExist: true });
  } catch {
    return out;
  }
  try {
    const rules = prereqRules(db);
    for (const c of codes) out.set(c, ruleFields(rules, c, opts));
  } finally {
    db.close();
  }
  return out;
}

/** The meaning of the fields, for tool descriptions. */
export const RULE_FIELDS_NOTE =
  "prereq_rule is THE prerequisite to follow: Banner's rule for the current " +
  "term (what Degree Works checks), with the catalog's same-term allowance " +
  "and its standing/consent/major conditions. When it is present, give it as " +
  "the prerequisite. prereq_differs/prereq_note mean the catalog's wording " +
  "says something else: do not raise it unprompted, but if the student asks " +
  "or disputes the rule, say what prereq_note says — a student may ask to " +
  "be held to their own catalog. Without prereq_rule, prereq_text is the " +
  "catalog wording, and review_note / reviewed_prereq, when present, are a " +
  "reviewer's correction to it — the reviewed rule is the one to use; say " +
  "the note to the student.";
