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
import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import { compareCourse, type Verdict } from "./banner-prereq-diff.js";
import { bannerRowsToExpr, type BannerPrereqRow } from "./banner-prereqs.js";
import { CATALOG_DB, STATE_DIR } from "./config-mcp.js";
import {
  courseCodes,
  parsePrereq,
  renderPrereq,
  requiredCodes,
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
  names: ReadonlySet<string>;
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
  /** Banner only, with a reviewer's note: the courses the reviewed rule
   *  requires that Banner's does not. buildRules drops the note when an
   *  earlier prerequisite already requires every one of them. */
  reviewedExtra?: string[];
}

const CODE = /\b[A-Z]{2,5} \d{4}[A-Z]?\b/;
const LABEL =
  /^(?:preq(?:uisites?)?|coreq(?:uisites?)?)(?: or concurrent enrollment)?:\s*/i;
const STANDING = /^(freshman|sophomore|junior|senior) standing$/i;
const CONSENT = /^consent of (?:the )?(.+)$/i;
// Conditions on the STUDENT.
const CONDITION =
  /\b(?:standing|consent|majors?|minors?|admission|admitted|membership|honors|permission|approval|grade-point|GPA|semester credits|credit hours|status|learning community|declared)\b/i;
// How much coursework ("18 hours of English coursework", "completion of three
// graphic communications courses", "One 3000-level German course", a General
// Education requirement): Banner's table holds course codes, not amounts, so
// GC 4510 would read as junior standing alone (Chip, 2026-12-03). Wording
// that names a course code is still Banner's.
const COURSEWORK =
  /\b(?:(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:semester\s+)?(?:credits?|hours)\s+(?:of|in)\b|completion of\b|general education\b|\d{4}-level\b[^.;]*\bcourse\b)/i;
// Coursework that is one course ("One 3000-level German course", "three
// credits of 3000-level SPAN coursework"): where Banner's rule is a list to
// choose from, that list is it (GER 4050, SPAN 3040).
const ONE_COURSE = /\bcourse\b|\b(?:three|3)\s+credits\b/i;

/** The catalog's sentences: split at a period or semicolon that ends one
 *  ("2.75" and "; or Forestry" do not). */
function sentences(text: string, keepLabel = false): string[] {
  return text
    .split(/[.;](?=\s+[A-Z(]|\s*$)/)
    .map((s) => (keepLabel ? s.trim() : s.trim().replace(LABEL, "").trim()))
    .filter(Boolean);
}

// Where a new piece of a sentence starts: a standing, consent or other
// condition phrase. "Food Science and Human Nutrition major" has none, so it
// stays whole.
const STARTER =
  /^(?:(?:second[- ]semester\s+)?(?:freshman|sophomore|junior|senior)\b|consent\b|admission\b|membership\b|permission\b|approval\b|completion\b|at least\b|general education\b|(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:credits?|hours)\b|(?:a\s+)?(?:[\d.]+\s+)?minimum\b)/i;
// Wording attached to a course ("each with a grade of C or higher").
const WITH_COURSE = /^(?:each\s+)?with\b/i;
// Sentences that relax or advise rather than require: "Consent is not
// required for honors students" (ECE 4300), "Non-Microbiology majors are
// eligible to enroll…" (MICR 4150), "Students are expected to…" (BCHM 4920),
// "…may request an override" (CH 4710), "…has a 6000-level counterpart".
const NOT_A_REQUIREMENT =
  /\b(?:not required|waived?|exempt|(?:is|are) eligible|expected to|recommended|encouraged|override|counterpart)\b/i;

/** Standing, consent, major and other conditions in the catalog's wording,
 *  which Banner's prerequisite table does not carry. Banner owns the courses,
 *  so a piece of a sentence that names a course is left out — with any
 *  condition offered as its alternative ("HIST 2140 or sophomore standing")
 *  and any major label on it ("ART 3060 (Visual Arts majors)"). Plain
 *  standing and consent phrases are structured; any other condition is kept
 *  in the catalog's words, all of them as one passage (review, 2026-12-03). */
export function catalogConditions(
  text: string,
  /** Banner's rule offers a list of courses to choose from. */
  bannerList = false,
): Expr[] {
  const out: Expr[] = [];
  const words: string[] = [];
  const seen = new Set<string>();
  const add = (e: Expr) => {
    const k = JSON.stringify(e);
    if (!seen.has(k)) (seen.add(k), out.push(e));
  };
  for (const s of sentences(text)) {
    if (!(CONDITION.test(s) || COURSEWORK.test(s)) || NOT_A_REQUIREMENT.test(s))
      continue;
    // Pieces, split at "and", "," and ";", then rejoined wherever neither
    // side names a course and the next does not start a new condition.
    const bits = s.split(/(,?\s+and\s+|;\s*(?:and\s+)?|,\s+)/);
    const pieces: { text: string; course: boolean }[] = [];
    for (let i = 0; i < bits.length; i += 2) {
      const bit = bits[i].trim();
      if (!bit) continue;
      const course = CODE.test(bit) || WITH_COURSE.test(bit);
      const last = pieces[pieces.length - 1];
      if (last && !last.course && !course && !STARTER.test(bit))
        last.text += bits[i - 1] + bit;
      else pieces.push({ text: bit, course });
    }
    for (const p of pieces) {
      if (p.course) continue;
      if (!CONDITION.test(p.text)) {
        if (!COURSEWORK.test(p.text)) continue;
        if (bannerList && ONE_COURSE.test(p.text)) continue;
      }
      const st = STANDING.exec(p.text);
      const c = CONSENT.exec(p.text);
      if (st) add({ t: "cond", kind: "standing", value: st[1].toLowerCase() });
      else if (c && !/["[\]]/.test(c[1]))
        add({ t: "cond", kind: "consent", value: c[1].trim() });
      else words.push(p.text.replace(/["[\]]/g, ""));
    }
  }
  // One passage: alternatives ("…major; or Computer Engineering major") stay
  // alternatives, not stacked requirements.
  if (words.length) add({ t: "unknown", text: words.join("; ") });
  return out;
}

/** Courses the catalog lets a student take in the same term: those after
 *  "concurrent enrollment:" / "concurrent enrollment in", to the sentence
 *  end, and those after "(concurrent enrollment is allowed)" (ENGR 1020). */
function concurrentCodes(text: string): Set<string> {
  const out = new Set<string>();
  for (const s of sentences(text, true))
    for (const m of s.matchAll(
      /concurrent enrollment(?::|\s+in\b|\s+is allowed\)\s*:?)(.*)$/gi,
    ))
      for (const c of m[1].matchAll(new RegExp(CODE, "g"))) out.add(c[0]);
  return out;
}

/** Courses a "Preq or concurrent enrollment:" passage requires outright,
 *  as same-term leaves with any grade minimum it states. An OR anywhere in
 *  the passage adds nothing: BIOL 1010's "BIOL 1030 and BIOL 1050; or BIOL
 *  1100" is one choice, not a requirement and an alternative. */
function concurrentRequired(text: string): Expr[] {
  const out: Expr[] = [];
  for (const s of sentences(text, true))
    for (const m of s.matchAll(
      /concurrent enrollment(?::|\s+in\b|\s+is allowed\)\s*:?)(.*)$/gi,
    )) {
      const grade = /\b([A-D][+-]?)\s+or\s+(?:better|higher)\b/i.exec(m[1]);
      const rest = m[1].replace(
        /\b(?:each\s+)?(?:with\s+)?(?:an?\s+)?(?:minimum\s+)?(?:grade\s+of\s+)?(?:an?\s+)?[A-D][+-]?\s+or\s+(?:better|higher)\b/gi,
        " ",
      );
      if (/\bor\b|\beither\b|\bone of\b/i.test(rest)) continue;
      const g = grade?.[1].toUpperCase();
      for (const c of rest.matchAll(new RegExp(CODE, "g")))
        out.push({
          t: "course",
          code: c[0],
          ...(g && g !== "D" ? { minGrade: g } : {}),
          concurrent: true,
        });
    }
  return out;
}

/** The reviewed rule's same-term courses that it requires outright. */
function reviewedConcurrent(e: Expr): Expr[] {
  if (e.t === "course") return e.concurrent ? [e] : [];
  if (e.t === "and") return e.of.flatMap(reviewedConcurrent);
  return [];
}

/** The catalog's prerequisite wording: the prerequisite field, else the
 *  "Preq…" / "Coreq…" sentences at the end of the description, where 120
 *  courses keep it (GC 1050: "Preq or concurrent enrollment: GC 1020."). */
export function catalogWording(
  prereqText: string | null,
  description: string | null,
): string | null {
  const t = prereqText?.trim();
  if (t) return t;
  const m =
    /\b(?:Preq|Coreq)(?:uisites?)?(?: or concurrent enrollment)?:[\s\S]*$/.exec(
      description ?? "",
    );
  return m ? m[0].trim().replace(/\.$/, "") : null;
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
      // An option Banner lists twice is listed once (CE 3510: MATH 3020).
      const kids = [
        ...new Map(
          of.map((c) => shape(c, old, conc)).map((k) => [renderPrereq(k), k]),
        ).values(),
      ];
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

/** Conditions a reviewed rule requires outright: not inside an Or with a
 *  course, but an Or of conditions only is kept whole (PKSC 2010:
 *  "Packaging Science major or minor"). */
function requiredConditions(e: Expr): Expr[] {
  const isCond = (x: Expr) => x.t === "cond" && x.kind !== "test";
  if (isCond(e)) return [e];
  if (e.t === "or" && e.of.every(isCond)) return [e];
  if (e.t === "and") return e.of.flatMap(requiredConditions);
  return [];
}

function bannerRule(input: {
  code: string;
  term: string;
  rows: BannerPrereqRow[];
  text: string | null;
  description: string | null;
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
  const text = catalogWording(input.text, input.description);
  // Wording found in the description has no parsed list: its codes are it.
  const parsed =
    input.parsed.length || !text
      ? input.parsed
      : [...new Set(text.match(new RegExp(CODE, "g")) ?? [])];
  let reviewed: Expr | null = null;
  try {
    reviewed = input.reviewed ? parsePrereq(input.reviewed) : null;
  } catch {
    reviewed = null;
  }
  const cmp = compareCourse({
    banner: input.rows,
    text,
    parsed,
    reviewed: reviewed ? input.reviewed : null,
    known: input.known,
  });
  // A catalog corequisite Banner lists as a prerequisite (BIOL 1050's
  // BIOL 1030) is taken the same term too.
  const conc = new Set([
    ...(reviewed ? concurrentLeaves(reviewed) : concurrentCodes(text ?? "")),
    ...input.coreqs,
  ]);
  const base = read.expr
    ? shape(read.expr, new Set(cmp.old_codes), conc)
    : null;
  const conds = reviewed
    ? requiredConditions(reviewed)
    : catalogConditions(
        text ?? "",
        !!base &&
          (base.t === "or" ||
            (base.t === "and" && base.of.some((x) => x.t === "or"))),
      );
  // A same-term course the catalog requires that Banner's table leaves out
  // entirely (ECE 3120's ECE 3210, Chip 2026-12-04).
  const named = new Set(base ? courseCodes(base) : []);
  const added = (
    reviewed ? reviewedConcurrent(reviewed) : concurrentRequired(text ?? "")
  ).filter(
    (x) => x.t === "course" && !named.has(x.code) && input.known.has(x.code),
  );
  const parts = [
    ...(base ? (base.t === "and" ? base.of : [base]) : []),
    ...added,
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
  // Banner short only of the same-term courses just added: the same rule.
  const addedCodes = new Set(
    added.flatMap((x) => (x.t === "course" ? [x.code] : [])),
  );
  const filled =
    cmp.verdict === "courses differ" &&
    cmp.banner_only.length === 0 &&
    cmp.catalog_only.length > 0 &&
    cmp.catalog_only.every((c) => addedCodes.has(c));
  const notes: string[] = [];
  if (DIFFERS.has(cmp.verdict) && !coreqOnly && !filled)
    notes.push(
      cmp.verdict === "banner only"
        ? `The ${input.year} catalog lists no prerequisite; Banner enforces this one.`
        : `${input.year} catalog: "${text}"`,
    );
  // A reviewer's reading only where the catalog's own words are not quoted.
  let reviewedExtra: string[] | undefined;
  if (cmp.reviewed_detail === "courses" && reviewed && !notes.length) {
    notes.push(
      `A reviewer read the ${input.year} catalog as: ${describePrereq(reviewed)}.`,
    );
    const has = new Set(expr ? courseCodes(expr) : []);
    reviewedExtra = requiredCodes(reviewed).filter((c) => !has.has(c));
  }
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
    ...(reviewedExtra?.length ? { reviewedExtra } : {}),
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
    // The latest COMPLETE term: one still being captured (fewer than 90% of
    // the courses of the fullest term) is passed over, so a half-finished
    // run never sends most courses back to the catalog wording.
    const counts = b
      .prepare(
        "SELECT term, COUNT(*) AS n FROM banner_prereq GROUP BY term ORDER BY term DESC",
      )
      .all() as { term: string; n: number }[];
    const most = Math.max(0, ...counts.map((c) => c.n));
    const t = counts.find((c) => c.n >= 0.9 * most);
    if (!t) return null;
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

// One build per catalog file and capture file, as long as neither changes:
// a request reads the rules two or three times (details, then dependents),
// and a build is ~30 ms. Keyed on the files' change times, so a sync or a new
// capture is picked up on the next call. An in-memory catalog (tests) is
// never reused.
let built: { key: string; rules: ReadonlyMap<string, PrereqRule> } | null =
  null;
const stamp = (f: string) => {
  try {
    return `${f}@${fs.statSync(f).mtimeMs}`;
  } catch {
    return `${f}@none`;
  }
};

/** The rule for every course that has one, by course code. A course absent
 *  here has neither a Banner nor a reviewed rule: callers read the catalog
 *  wording, as they always have. */
export function prereqRules(
  db: Database.Database,
  opts: { bannerDb?: string } = {},
): ReadonlyMap<string, PrereqRule> {
  const file = opts.bannerDb ?? bannerPrereqDb();
  const key =
    db.name && db.name !== ":memory:"
      ? `${stamp(db.name)}|${file ? stamp(file) : "off"}`
      : null;
  if (key && built?.key === key) return built.rules;
  const out = buildRules(db, file);
  if (key) built = { key, rules: out };
  return out;
}

function buildRules(
  db: Database.Database,
  file: string | null,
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
  const banner = file ? loadBanner(file) : null;
  if (!banner) return out;
  const courses = db
    .prepare(
      "SELECT code, prereq_text, prereq_parsed, coreq_parsed, description FROM course",
    )
    .all() as {
    code: string;
    prereq_text: string | null;
    prereq_parsed: string | null;
    coreq_parsed: string | null;
    description: string | null;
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
      description: c.description,
      parsed: codeList(c.prereq_parsed),
      coreqs: codeList(c.coreq_parsed),
      reviewed: reviewed.get(c.code)?.expr ?? null,
      known,
      year,
    });
    if (rule) out.set(c.code, rule);
  }
  dropCoveredNotes(out, courses);
  return out;
}

/** GC 2070's reviewer adds GC 1050, which GC 1040 — required by Banner too —
 *  already requires (Chip, 2026-12-04): a note that says nothing a student
 *  needs is dropped. A course's own requirements come from its rule, else
 *  its catalog list when the wording has no OR. */
function dropCoveredNotes(
  rules: Map<string, PrereqRule>,
  courses: {
    code: string;
    prereq_text: string | null;
    prereq_parsed: string | null;
  }[],
): void {
  const catalog = new Map(courses.map((c) => [c.code, c]));
  const memo = new Map<string, Set<string>>();
  const direct = (code: string): string[] => {
    const r = rules.get(code);
    if (r) return r.expr ? requiredCodes(parsePrereq(r.expr)) : [];
    const c = catalog.get(code);
    return c && !/\bor\b/i.test(c.prereq_text ?? "")
      ? codeList(c.prereq_parsed)
      : [];
  };
  const below = (code: string, seen: Set<string>): Set<string> => {
    const done = memo.get(code);
    if (done) return done;
    const out = new Set<string>();
    if (seen.has(code)) return out;
    seen.add(code);
    for (const d of direct(code)) {
      out.add(d);
      for (const x of below(d, seen)) out.add(x);
    }
    memo.set(code, out);
    return out;
  };
  for (const r of rules.values()) {
    if (!r.reviewedExtra) continue;
    const covered = new Set<string>();
    for (const c of r.expr ? requiredCodes(parsePrereq(r.expr)) : [])
      for (const x of below(c, new Set([r.code]))) covered.add(x);
    if (r.reviewedExtra.every((c) => covered.has(c))) {
      delete r.differs;
      delete r.note;
    }
    delete r.reviewedExtra;
  }
}

const GROUP = (e: Expr): string =>
  e.t === "and" || e.t === "or" ? `(${describeRule(e)})` : describeRule(e);

/** The rule as a reader would say it. */
export function describePrereq(e: Expr | null): string {
  if (!e) return "None";
  // The catalog's own words, kept whole (catalogConditions), are set apart
  // from the rule rather than read as one more "and".
  if (e.t === "unknown") return `Per the catalog: "${e.text}"`;
  if (e.t === "and" && e.of.some((c) => c.t === "unknown")) {
    const rest = e.of.filter((c) => c.t !== "unknown");
    const words = e.of.flatMap((c) => (c.t === "unknown" ? [c.text] : []));
    const said = `"${words.join("; ")}"`;
    return rest.length
      ? `${describeRule(rest.length === 1 ? rest[0] : { t: "and", of: rest })} — also, per the catalog: ${said}`
      : `Per the catalog: ${said}`;
  }
  return describeRule(e);
}

function describeRule(e: Expr): string {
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
   *  one rule is shown, the catalog's differing wording only in prereq_note.
   *  prereq_parsed too: the catalog's list beside "None" contradicted it. */
  prereq_text?: undefined;
  prereq_parsed?: undefined;
};

/** Fields to spread into a course answer AFTER its catalog fields. `expr`
 *  adds prereq_expr for structured readers (get-course-facts). */
export function ruleFields(
  rules: ReadonlyMap<string, PrereqRule>,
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
    prereq_parsed: undefined,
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
  "prereq_rule is THE prerequisite: state it plainly, without naming its " +
  'source or term; "None" means none. Where it is present prereq_text and ' +
  'prereq_parsed are left out — that is NOT "no prerequisites". ' +
  "prereq_differs/prereq_note: the catalog words it differently; say so " +
  "only if the student asks or disputes the rule. Without prereq_rule, " +
  "prereq_text is the catalog wording; review_note / reviewed_prereq, when " +
  "present, are a reviewer's correction — use that rule and say the note.";
