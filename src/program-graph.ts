// src/program-graph.ts
// One major x catalog year as a graph: requirement nodes (Degree Works when
// imported, else the catalog plan's slots and choices), course nodes, and the
// prerequisite edges between courses, read from the reviewed expressions in
// prereq_expression (src/prereq-expr.ts notation).
//
// The prerequisite layer is stored ONCE for the whole university (one
// snapshot; Banner enforces the current rule regardless of catalog year); a
// major's graph is a view assembled per request. Nothing here decides whether
// a requirement is satisfied — that is a degree audit, which belongs to the
// advisor and to Degree Works.
//
// Design and rules: docs/superpowers/plans/2026-09-25-program-graph-phase1.md

import crypto from "node:crypto";

import {
  getProgramPlan,
  getRegistrarRequirements,
  type ProgramPlan,
} from "./catalog-read.js";
import {
  describeDwOption,
  loadDwRules,
  type DwOption,
  type DwRule,
} from "./dw-rules.js";
import {
  courseCodes,
  evaluate,
  isComplete,
  minPriorTerms,
  parsePrereq,
  renderPrereq,
  requiredCodes,
  unresolved,
  type EvalCtx,
  type Expr,
  type Tri,
} from "./prereq-expr.js";
import { prereqRules, type PrereqRule } from "./prereq-rule.js";

type Db = Parameters<typeof getProgramPlan>[0];

export interface CourseFacts {
  code: string;
  title: string | null;
  prereqText: string | null;
  expr: string | null;
  exprHash: string | null;
  /** course.prereq_parsed — the old flat list; witness "flat" mode only. */
  flatPrereq: string[];
  /** course.coreq_parsed — taken TOGETHER (lecture/lab). */
  coreqs: string[];
  /** prereq_expression.note — the reviewer's note (judgment call or a
   *  correction to the catalog wording); shown to the reader. */
  note: string | null;
  /** expr is Banner's current-term rule (prereqRules): used as it is, with
   *  no catalog-text staleness check; note is then the catalog's differing
   *  wording. */
  banner?: true;
  missing?: true;
}

export type Standing = "freshman" | "sophomore" | "junior" | "senior";

export interface StudentState {
  /** normalized code -> letter grade if known ("C"), else null */
  completed: Map<string, string | null>;
  /** Completed courses the caller said were taken in a summer. */
  completedInSummer?: Set<string>;
  standing?: Standing;
}

export interface GraphInputs {
  program: string;
  catalogYear: string;
  plan: ProgramPlan;
  registrar: {
    audit_date: string | null;
    requirements: Record<string, unknown>[];
  };
  /** Plan courses plus their prerequisite closure. */
  courses: Map<string, CourseFacts>;
  /** Degree Works' own rules from the What-If export, when held: they win
   *  over the older parsed import (full labels, exact ranges). */
  dwRules?: DwRule[] | null;
}

export type ParseState = "complete" | "partial" | "unparsed" | "stale" | "none";
export type CourseStatus =
  "eligible" | "conditional" | "not_eligible" | "undetermined";

export interface GraphCourse {
  code: string;
  title: string | null;
  planned: string | null;
  choice?: true;
  requirements: string[];
  prereq: string | null;
  parse: ParseState;
  prereq_text?: string;
  coreqs?: string[];
  /** Lower bound from the prerequisite CHAIN only. */
  min_prior_terms: number;
  /** First term label in THIS plan that meets the course's standing rule —
   *  plan-relative, not a credit rule (standing is credit-based). */
  standing_floor?: string;
  /** The reviewer's note on this rule; prereq_text is shown alongside. */
  review_note?: string;
  /** Banner's rule only: what the catalog says instead, where it differs. */
  prereq_note?: string;
  required_by: number;
  one_way_into: number;
  status?: CourseStatus;
  take_with?: string[];
  unresolved?: string[];
  assumes?: string[];
}

export interface GraphRequirement {
  name: string;
  source: "degree_works" | "catalog_plan";
  need: number | null;
  unit: string | null;
  courses: string[];
  other_ways?: string[];
}

export interface ProgramGraph {
  program: string;
  catalog_year: string;
  requirement_source: "degree_works" | "catalog_plan";
  requirements: GraphRequirement[];
  courses: GraphCourse[];
  critical_path: string[];
  /** Every course on a chain of the maximum length: plan order, then courses
   *  the plan never names. Tied chains are all required, so all are critical. */
  critical_courses: string[];
  /** The tied longest chains, first to last course (at most 20). */
  critical_paths: string[][];
  /** How many tied chains there are in all; above 20, the list is cut. */
  critical_paths_total: number;
  choices: {
    term: string;
    options: { code: string; min_prior_terms: number }[];
    /** Set when the plan also accepts any course meeting this slot
     *  ("ACCT 3990 or Business Requirement"): the options are one way, not the only way. */
    or_slot?: string;
  }[];
  notes: string[];
}

/** critical_paths lists at most this many chains (Financial Management
 *  2026-27 has 13); critical_paths_total gives the full count. */
const CRITICAL_PATHS_CAP = 20;

const STANDINGS: readonly Standing[] = [
  "freshman",
  "sophomore",
  "junior",
  "senior",
];
const GRADE_RANK: Record<string, number> = { A: 4, B: 3, C: 2, D: 1, F: 0 };

const sha256 = (s: string) =>
  crypto.createHash("sha256").update(s, "utf8").digest("hex");

/** Banner's rule in place of the reviewed one, where Banner has one. */
function bannerFacts(rule: PrereqRule | undefined): Partial<CourseFacts> {
  return rule?.source === "banner"
    ? {
        expr: rule.expr,
        exprHash: null,
        note: rule.differs ? (rule.note ?? null) : null,
        banner: true,
      }
    : {};
}

/** The usable expression for a course, or its parse state when there is none. */
function usable(f: CourseFacts | undefined): {
  expr: Expr | null;
  parse: ParseState;
} {
  if (!f) return { expr: null, parse: "none" };
  // A course with no catalog row: its rule cannot be read (review finding 4).
  if (f.missing) return { expr: null, parse: "unparsed" };
  if (f.banner) {
    if (!f.expr) return { expr: null, parse: "none" };
    const e = parsePrereq(f.expr);
    return { expr: e, parse: isComplete(e) ? "complete" : "partial" };
  }
  // Blank catalog text: "no prerequisite" ONLY if nothing was ever reviewed.
  // A reviewed rule whose text went blank (a scrape failure) is stale
  // (review finding 5).
  if (!f.prereqText || !f.prereqText.trim())
    return { expr: null, parse: f.expr ? "stale" : "none" };
  if (!f.expr || !f.exprHash) return { expr: null, parse: "unparsed" };
  if (f.exprHash !== sha256(f.prereqText))
    return { expr: null, parse: "stale" };
  try {
    const e = parsePrereq(f.expr);
    return { expr: e, parse: isComplete(e) ? "complete" : "partial" };
  } catch {
    return { expr: null, parse: "unparsed" };
  }
}

function standingWord(value: string): Standing | null {
  const lower = value.toLowerCase();
  return STANDINGS.find((s) => lower.split(/\s+/).includes(s)) ?? null;
}

/** [standing:V] leaves that every satisfying path must meet (not inside an OR). */
function requiredStandings(e: Expr): string[] {
  if (e.t === "cond" && e.kind === "standing") return [e.value];
  if (e.t === "and") return e.of.flatMap(requiredStandings);
  return [];
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

export function loadGraphInputs(
  db: Db,
  year: string,
  program: string,
): GraphInputs {
  const plan = getProgramPlan(db, year, program);
  const registrar = getRegistrarRequirements(db, year, program);
  const courses = new Map<string, CourseFacts>();
  const rules = prereqRules(db);
  const get = db.prepare(
    `SELECT c.code, c.title, c.prereq_text, c.prereq_parsed, c.coreq_parsed,
            p.expr, p.source_text_hash, p.note
       FROM course c LEFT JOIN prereq_expression p ON p.code = c.code
      WHERE c.code = ?`,
  );
  let frontier = plan.groups.flatMap((g) =>
    g.items.flatMap((it) => (it.course_code ? [it.course_code] : it.one_of)),
  );
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const code of frontier) {
      if (courses.has(code)) continue;
      const r = get.get(code) as
        | {
            code: string;
            title: string | null;
            prereq_text: string | null;
            prereq_parsed: string | null;
            coreq_parsed: string | null;
            expr: string | null;
            source_text_hash: string | null;
            note: string | null;
          }
        | undefined;
      const facts: CourseFacts = r
        ? {
            code,
            title: r.title,
            prereqText: r.prereq_text,
            expr: r.expr,
            exprHash: r.source_text_hash,
            flatPrereq: r.prereq_parsed
              ? (JSON.parse(r.prereq_parsed) as string[])
              : [],
            coreqs: r.coreq_parsed
              ? (JSON.parse(r.coreq_parsed) as string[])
              : [],
            note: r.note,
            ...bannerFacts(rules.get(code)),
          }
        : {
            code,
            title: null,
            prereqText: null,
            expr: null,
            exprHash: null,
            flatPrereq: [],
            coreqs: [],
            note: null,
            missing: true,
          };
      courses.set(code, facts);
      // The closure follows only USABLE expressions — never a stale one.
      const u = usable(facts);
      if (u.expr) next.push(...courseCodes(u.expr));
    }
    frontier = next;
  }
  return {
    program,
    catalogYear: year,
    plan,
    registrar,
    courses,
    dwRules: loadDwRules(program, year),
  };
}

// ---------------------------------------------------------------------------
// Plan positions
// ---------------------------------------------------------------------------

interface PlanPositions {
  /** First term index where the course is a FIXED plan item. */
  fixedAt: Map<string, number>;
  /** First term index where the course appears at all (fixed or choice). */
  plannedAt: Map<string, { index: number; label: string; choice: boolean }>;
  order: string[];
}

function planPositions(plan: ProgramPlan): PlanPositions {
  const fixedAt = new Map<string, number>();
  const plannedAt = new Map<
    string,
    { index: number; label: string; choice: boolean }
  >();
  const order: string[] = [];
  plan.groups.forEach((g, i) => {
    for (const it of g.items) {
      if (it.course_code) {
        if (!fixedAt.has(it.course_code)) fixedAt.set(it.course_code, i);
        if (
          !plannedAt.has(it.course_code) ||
          plannedAt.get(it.course_code)!.choice
        )
          plannedAt.set(it.course_code, {
            index: i,
            label: g.label,
            choice: false,
          });
        if (!order.includes(it.course_code)) order.push(it.course_code);
      }
      for (const c of it.one_of ?? []) {
        if (!plannedAt.has(c))
          plannedAt.set(c, { index: i, label: g.label, choice: true });
        if (!order.includes(c)) order.push(c);
      }
    }
  });
  return { fixedAt, plannedAt, order };
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

export function buildProgramGraph(
  inp: GraphInputs,
  student?: StudentState,
): ProgramGraph {
  const notes: string[] = [];
  const pos = planPositions(inp.plan);

  // Every code named anywhere becomes a node; a code with no catalog row is
  // reported, never dropped.
  const facts = new Map(inp.courses);
  const parsed = new Map<string, { expr: Expr | null; parse: ParseState }>();
  const ensure = (code: string) => {
    if (!facts.has(code)) {
      facts.set(code, {
        code,
        title: null,
        prereqText: null,
        expr: null,
        exprHash: null,
        flatPrereq: [],
        coreqs: [],
        note: null,
        missing: true,
      });
    }
  };
  for (const code of pos.order) ensure(code);
  for (let changed = true; changed;) {
    changed = false;
    for (const [code, f] of [...facts]) {
      if (parsed.has(code)) continue;
      const u = usable(f);
      parsed.set(code, u);
      changed = true;
      if (u.expr) for (const c of courseCodes(u.expr)) ensure(c);
    }
  }
  for (const [code, f] of facts) {
    if (f.missing) notes.push(`${code} is not in the course catalog`);
  }
  const staleCodes = [...parsed]
    .filter(([, u]) => u.parse === "stale")
    .map(([c]) => c)
    .sort();
  if (staleCodes.length)
    notes.push(
      `prerequisite rules are stale (catalog wording changed since review) and NOT used — chains through them are shorter than real: ${staleCodes.join(", ")}`,
    );

  // Standing floors, from the plan's own term labels. Plan-relative (this
  // plan's term order, summers included), so reported as a term LABEL beside
  // the chain bound, never folded into it (review finding 10).
  const floorOf = (code: string): string | undefined => {
    const e = parsed.get(code)?.expr;
    if (!e) return undefined;
    let floor = -1;
    for (const v of requiredStandings(e)) {
      const word = standingWord(v);
      const idx = word
        ? inp.plan.groups.findIndex((g) =>
            g.label.toLowerCase().startsWith(word),
          )
        : -1;
      if (idx < 0) {
        const note = `standing '${v}' has no matching term label in this plan`;
        if (!notes.includes(note)) notes.push(note);
      } else floor = Math.max(floor, idx);
    }
    return floor >= 0 ? inp.plan.groups[floor]!.label : undefined;
  };

  // Chain bounds: memoized DFS with cycle breaking.
  const chain = new Map<string, number>();
  const onStack = new Set<string>();
  const chainOf = (code: string): number => {
    const known = chain.get(code);
    if (known !== undefined) return known;
    if (onStack.has(code)) {
      const note = `prerequisite cycle broken at ${code}`;
      if (!notes.includes(note)) notes.push(note);
      return 0;
    }
    onStack.add(code);
    const e = parsed.get(code)?.expr;
    const bound = e ? minPriorTerms(e, chainOf) : 0;
    onStack.delete(code);
    chain.set(code, bound);
    return bound;
  };
  for (const code of facts.keys()) chainOf(code);

  // Direct edge counts.
  const requiredBy = new Map<string, number>();
  const oneWayInto = new Map<string, number>();
  for (const { expr } of parsed.values()) {
    if (!expr) continue;
    const req = new Set(requiredCodes(expr));
    for (const c of courseCodes(expr)) {
      const m = req.has(c) ? requiredBy : oneWayInto;
      m.set(c, (m.get(c) ?? 0) + 1);
    }
  }

  // Requirements.
  const requirements: GraphRequirement[] = [];
  const reqNamesOf = new Map<string, string[]>();
  const requirementSource: ProgramGraph["requirement_source"] =
    inp.dwRules?.length || inp.registrar.requirements.length > 0
      ? "degree_works"
      : "catalog_plan";
  if (inp.dwRules?.length) {
    // Logic review 2026-12-02: the export's labels are the ones
    // check-course-requirements and find-requirement-sections use.
    for (const r of inp.dwRules) {
      const single = (o: DwOption) =>
        o.subject !== "@" &&
        o.number !== "@" &&
        !o.numberEnd &&
        o.attributes.length === 0;
      const courses = r.options
        .filter(single)
        .map((o) => `${o.subject} ${o.number}`);
      const other = [
        ...r.options.filter((o) => !single(o)).map(describeDwOption),
        ...(r.except.length
          ? [
              `except ${r.except
                .map(
                  (e) =>
                    `${e.subject} ${e.number}${e.numberEnd ? `–${e.numberEnd}` : ""}`,
                )
                .join(", ")}`,
            ]
          : []),
      ];
      requirements.push({
        name: r.label,
        source: "degree_works",
        need: r.need,
        unit: r.unit,
        courses,
        ...(other.length ? { other_ways: other } : {}),
      });
      for (const c of courses)
        reqNamesOf.set(c, [...(reqNamesOf.get(c) ?? []), r.label]);
    }
  } else if (requirementSource === "degree_works") {
    for (const r of inp.registrar.requirements) {
      const name = String(r.display_name ?? "Requirement");
      const courses = Array.isArray(r.courses) ? (r.courses as string[]) : [];
      const other = otherWays(r);
      requirements.push({
        name,
        source: "degree_works",
        need: typeof r.need === "number" ? r.need : null,
        unit: typeof r.unit === "string" ? r.unit : null,
        courses,
        ...(other.length ? { other_ways: other } : {}),
      });
      for (const c of courses)
        reqNamesOf.set(c, [...(reqNamesOf.get(c) ?? []), name]);
    }
  } else {
    notes.push(
      "No Degree Works import for this program-year; requirements shown are the catalog plan's slots and choices.",
    );
    for (const g of inp.plan.groups) {
      for (const it of g.items) {
        if (it.slot_type) {
          // A slot choice ("ACCT 3990 or Business Requirement") is the slot,
          // with its courses as one way to meet it.
          const courses = [...(it.one_of ?? [])];
          requirements.push({
            name: it.slot_type,
            source: "catalog_plan",
            need: it.credits,
            unit: "credits",
            courses,
          });
          for (const c of courses)
            reqNamesOf.set(c, [...(reqNamesOf.get(c) ?? []), it.slot_type]);
        } else if (it.one_of?.length) {
          const name = `Choice: ${it.one_of.join(" / ")}`;
          requirements.push({
            name,
            source: "catalog_plan",
            need: 1,
            unit: "classes",
            courses: [...it.one_of],
          });
          for (const c of it.one_of)
            reqNamesOf.set(c, [...(reqNamesOf.get(c) ?? []), name]);
        }
      }
    }
  }

  // Per-course status, memoized. A same-term ("~") partner counts as met only
  // if the student could take IT this term — its own status — never just
  // because the rule allows concurrency (review finding 1). A cycle reads as
  // unknown.
  type StatusOut = ReturnType<typeof statusFor>;
  const statusMemo = new Map<string, StatusOut>();
  const inProgress = new Set<string>();
  const statusOf = (code: string): StatusOut => {
    const known = statusMemo.get(code);
    if (known) return known;
    if (!student) return { status: "undetermined" };
    const { expr, parse } = parsed.get(code) ?? {
      expr: null,
      parse: "unparsed" as ParseState,
    };
    inProgress.add(code);
    const out = statusFor(expr, parse, inp.program, student, (partner) => {
      if (student.completed.has(partner)) return "T";
      if (inProgress.has(partner)) return "U";
      const st = statusOf(partner).status;
      return st === "eligible" || st === "conditional"
        ? "T"
        : st === "not_eligible"
          ? "F"
          : "U";
    });
    if (facts.get(code)?.missing && out.status === "undetermined")
      out.unresolved = ["course not in the catalog"];
    inProgress.delete(code);
    statusMemo.set(code, out);
    return out;
  };

  // Course nodes: plan order first, then prerequisite-only courses by code.
  const rest = [...facts.keys()].filter((c) => !pos.order.includes(c)).sort();
  const courses: GraphCourse[] = [...pos.order, ...rest].map((code) => {
    const f = facts.get(code)!;
    const { expr, parse } = parsed.get(code)!;
    const planned = pos.plannedAt.get(code);
    // Student-facing reviewer notes: corrections to the catalog wording and
    // "confirm" flags (review finding 9). Notes that only record how the rule
    // was read stay internal — they repeated on every same-term rule.
    const shownNote =
      !f.banner && f.note && /correction|confirm/i.test(f.note)
        ? f.note
        : undefined;
    const node: GraphCourse = {
      code,
      title: f.title,
      planned: planned?.label ?? null,
      ...(planned?.choice ? { choice: true as const } : {}),
      requirements: reqNamesOf.get(code) ?? [],
      prereq: expr ? renderPrereq(expr) : null,
      parse,
      // Banner's rule is shown alone; the catalog wording only as its note.
      ...(!f.banner &&
      (parse === "partial" ||
        parse === "unparsed" ||
        parse === "stale" ||
        shownNote)
        ? { prereq_text: f.prereqText ?? "" }
        : {}),
      ...(shownNote ? { review_note: shownNote } : {}),
      ...(f.banner && f.note ? { prereq_note: f.note } : {}),
      ...(f.coreqs.length ? { coreqs: f.coreqs } : {}),
      min_prior_terms: chain.get(code) ?? 0,
      ...(floorOf(code) ? { standing_floor: floorOf(code) } : {}),
      required_by: requiredBy.get(code) ?? 0,
      one_way_into: oneWayInto.get(code) ?? 0,
    };
    if (student && !student.completed.has(code)) {
      Object.assign(node, statusOf(code));
    }
    return node;
  });

  // Critical path: the longest prerequisite CHAIN, followed leaf by leaf. It
  // uses a chain-only bound (no standing floors): a floor is a timing bound,
  // not a chain of courses, and GC 4800's senior-standing floor otherwise
  // made the "path" just ["GC 4800"] (real GC 2026-27 output).
  const pure = new Map<string, number>();
  const pureStack = new Set<string>();
  const pureOf = (code: string): number => {
    const known = pure.get(code);
    if (known !== undefined) return known;
    if (pureStack.has(code)) return 0; // cycle already reported in notes
    pureStack.add(code);
    const e = parsed.get(code)?.expr;
    const bound = e ? minPriorTerms(e, pureOf) : 0;
    pureStack.delete(code);
    pure.set(code, bound);
    return bound;
  };
  for (const code of facts.keys()) pureOf(code);
  // Start from what the plan forces: every fixed course, and from each choice
  // only its shortest option — "MATH 3020 or STAT 3090" must not put
  // MATH 3020's calculus chain on the path (Economics 2026-27).
  const forced = new Set(
    pos.order.filter((c) => !pos.plannedAt.get(c)?.choice),
  );
  for (const g of inp.plan.groups)
    for (const it of g.items) {
      const opts = it.one_of ?? [];
      // A slot alternative ("ACCT 3990 or Business Requirement") means no
      // option is forced: any course meeting the slot will do.
      if (opts.length === 0 || it.slot_type) continue;
      const best = [...opts].sort(
        (a, b) => (pure.get(a) ?? 0) - (pure.get(b) ?? 0),
      )[0];
      forced.add(best);
    }
  const critical_path: string[] = [];
  const start = pos.order
    .map((code, i) => ({ code, i, b: pure.get(code) ?? 0 }))
    .filter((x) => forced.has(x.code))
    .sort((a, b) => b.b - a.b || a.i - b.i)[0];
  const inPlan = (c: string) => pos.plannedAt.has(c);
  for (let cur = start?.b ? start.code : undefined; cur;) {
    critical_path.unshift(cur);
    if (critical_path.length > facts.size) break;
    const e = parsed.get(cur)?.expr;
    cur = e ? bindingLeaf(e, pure.get(cur) ?? 0, pureOf, inPlan) : undefined;
  }

  // Every chain tied at the maximum: start from each forced course at the
  // bound and branch where an AND has more than one prerequisite at it (or
  // an OR has more than one the plan requires anyway). The course set and
  // the count are complete; the listed chains stop at CRITICAL_PATHS_CAP.
  const prevMemo = new Map<string, string[]>();
  const prevOf = (code: string): string[] => {
    let prev = prevMemo.get(code);
    if (!prev) {
      const e = parsed.get(code)?.expr;
      // A tied OR alternative counts only if the plan has it by this
      // course's term: Packaging Science's CH 1010 (Freshman fall) takes
      // ~MATH 1060 | ... | ~STAT 2300, and STAT 2300 comes years later.
      const at = pos.plannedAt.get(code)?.index;
      prev = e
        ? bindingLeaves(
            e,
            pure.get(code) ?? 0,
            pureOf,
            inPlan,
            (c) =>
              forced.has(c) &&
              (at === undefined ||
                (pos.plannedAt.get(c)?.index ?? Infinity) <= at),
          )
        : [];
      prevMemo.set(code, prev);
    }
    return prev;
  };
  const starts = start?.b
    ? pos.order.filter((c) => forced.has(c) && pure.get(c) === start.b)
    : [];
  // The chains as a DAG: an edge back into the current walk is dropped, so
  // same-term prerequisites naming each other (A = ~B, B = ~A) cannot loop.
  const dag = new Map<string, string[]>();
  const inWalk = new Set<string>();
  const visit = (code: string) => {
    if (dag.has(code)) return;
    inWalk.add(code);
    const prev = prevOf(code).filter((p) => !inWalk.has(p));
    dag.set(code, prev);
    prev.forEach(visit);
    inWalk.delete(code);
  };
  starts.forEach(visit);
  const onChain = new Set(dag.keys());
  const countMemo = new Map<string, number>();
  const countOf = (code: string): number => {
    let n = countMemo.get(code);
    if (n === undefined) {
      const prev = dag.get(code)!;
      n = prev.length ? prev.reduce((t, p) => t + countOf(p), 0) : 1;
      countMemo.set(code, n);
    }
    return n;
  };
  const critical_paths_total = starts.reduce((t, c) => t + countOf(c), 0);
  const critical_paths: string[][] = [];
  const walk = (code: string, after: string[]) => {
    if (critical_paths.length >= CRITICAL_PATHS_CAP) return;
    const path = [code, ...after];
    const prev = dag.get(code)!;
    if (prev.length === 0) critical_paths.push(path);
    for (const p of prev) walk(p, path);
  };
  starts.forEach((c) => walk(c, []));
  // Plan order, then any course the plan never names: the chain still runs
  // through it (Marketing 2026-27: STAT 3090 > MKT 3310).
  const critical_courses = [
    ...pos.order.filter((c) => onChain.has(c)),
    ...[...onChain].filter((c) => !pos.plannedAt.has(c)).sort(),
  ];

  const choices = inp.plan.groups.flatMap((g) =>
    g.items
      .filter((it) => (it.one_of?.length ?? 0) > 0)
      .map((it) => ({
        term: g.label,
        options: it.one_of.map((c) => ({
          code: c,
          min_prior_terms: chain.get(c) ?? 0,
        })),
        ...(it.slot_type ? { or_slot: it.slot_type } : {}),
      })),
  );

  return {
    program: inp.program,
    catalog_year: inp.catalogYear,
    requirement_source: requirementSource,
    requirements,
    courses,
    critical_path,
    critical_courses,
    critical_paths,
    critical_paths_total,
    choices,
    notes,
  };
}

/** The course leaf whose own chain produces `bound` (AND: max; OR: min).
 *  Among OR alternatives tied on the bound, one the plan names wins, so
 *  "AGRB 2020 | ECON 2110" follows ECON 2110 in Economics (2026-11-09). */
function bindingLeaf(
  e: Expr,
  bound: number,
  chainOf: (c: string) => number,
  inPlan: (c: string) => boolean,
): string | undefined {
  const leafBound = (x: Expr): number => minPriorTerms(x, chainOf);
  const planned = (x: Expr) => (x.t === "course" && inPlan(x.code) ? 0 : 1);
  switch (e.t) {
    case "course":
      return leafBound(e) === bound ? e.code : undefined;
    case "and":
      for (const c of e.of) {
        if (leafBound(c) === bound) {
          const hit = bindingLeaf(c, bound, chainOf, inPlan);
          if (hit) return hit;
        }
      }
      return undefined;
    case "or": {
      const best = [...e.of].sort(
        (a, b) => leafBound(a) - leafBound(b) || planned(a) - planned(b),
      )[0];
      return best && leafBound(best) === bound
        ? bindingLeaf(best, bound, chainOf, inPlan)
        : undefined;
    }
    default:
      return undefined;
  }
}

/** Every course leaf whose own chain reaches `bound`: all tied prerequisites
 *  of an AND; from an OR, every tied course the plan requires anyway (GC
 *  2026-27: GC 4060 | GC 4400, both required), else bindingLeaf's one pick. */
function bindingLeaves(
  e: Expr,
  bound: number,
  chainOf: (c: string) => number,
  inPlan: (c: string) => boolean,
  required: (c: string) => boolean,
): string[] {
  if (e.t === "or") {
    const tied = e.of.flatMap((x) =>
      x.t === "course" &&
      required(x.code) &&
      minPriorTerms(x, chainOf) === bound
        ? [x.code]
        : [],
    );
    if (tied.length > 1) return tied;
  }
  if (e.t !== "and") {
    const one = bindingLeaf(e, bound, chainOf, inPlan);
    return one ? [one] : [];
  }
  const out: string[] = [];
  for (const c of e.of)
    if (minPriorTerms(c, chainOf) === bound)
      for (const x of bindingLeaves(c, bound, chainOf, inPlan, required))
        if (!out.includes(x)) out.push(x);
  return out;
}

function otherWays(r: Record<string, unknown>): string[] {
  const out: string[] = [];
  // An attribute qualifies the level wildcards: "#1 - Any Global Challenges
  // course" is a GLCH course at 1000-level or above, not either one
  // (logic review 2026-12-02).
  const tag = r.attribute ? `${String(r.attribute)} ` : "";
  const wild = (r.wildcards as Record<string, unknown>[] | undefined) ?? [];
  for (const w of wild) {
    if (w.type === "dept_level_min")
      out.push(`any ${tag}${w.dept} course at ${w.min}-level or above`);
    else if (w.type === "level_min")
      out.push(`any ${tag}course at ${w.min}-level or above`);
    else out.push(`wildcard: ${JSON.stringify(w)}`);
  }
  if (r.attribute && wild.length === 0)
    out.push(`any course with attribute ${r.attribute}`);
  for (const a of (r.alternatives as Record<string, unknown>[] | undefined) ??
    []) {
    const cs = Array.isArray(a.courses) ? (a.courses as string[]) : [];
    const rest = otherWays(a);
    out.push(
      `alternative route: ${[cs.join(" or "), ...rest].filter(Boolean).join("; ")}`,
    );
  }
  return out;
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

function statusFor(
  expr: Expr | null,
  parse: ParseState,
  program: string,
  student: StudentState,
  partner: (code: string) => Tri,
): Pick<GraphCourse, "status" | "take_with" | "unresolved" | "assumes"> {
  if (parse === "none") return { status: "eligible" };
  if (!expr)
    return {
      status: "undetermined",
      unresolved: ["prerequisite text not structured"],
    };

  const assumes: string[] = [];
  const ctx = (opts: {
    conditions: "full" | "coursework";
    concurrentOk: boolean;
  }): EvalCtx => ({
    course: (l) => {
      if (student.completed.has(l.code)) {
        if (!l.minGrade) return "T";
        const g = student.completed.get(l.code);
        if (g === null || g === undefined) {
          const a = `${l.minGrade.replace(/[+-]/, "")} or better in ${l.code}`;
          if (!assumes.includes(a)) assumes.push(a);
          return "T";
        }
        const have = GRADE_RANK[g.toUpperCase().replace(/[+-]/, "")];
        const need = GRADE_RANK[l.minGrade.toUpperCase().replace(/[+-]/, "")];
        return have !== undefined && need !== undefined && have >= need
          ? "T"
          : "F";
      }
      return l.concurrent && opts.concurrentOk ? partner(l.code) : "F";
    },
    cond: (c) => {
      if (c.kind === "major")
        return program.toLowerCase().startsWith(c.value.toLowerCase())
          ? "T"
          : "F";
      if (c.kind === "standing" && student.standing) {
        const want = standingWord(c.value);
        // "second semester senior": words beyond the class word are a
        // condition to confirm, even when the class itself matches
        // (review finding 6).
        const qualified = c.value
          .toLowerCase()
          .split(/\s+/)
          .some((w) => w && w !== want && w !== "standing");
        if (want && qualified) {
          if (STANDINGS.indexOf(student.standing) < STANDINGS.indexOf(want))
            return "F";
          return opts.conditions === "coursework" ? "T" : "U";
        }
        if (want)
          return STANDINGS.indexOf(student.standing) >= STANDINGS.indexOf(want)
            ? "T"
            : "F";
      }
      return opts.conditions === "coursework" ? "T" : "U";
    },
    unknown: () => "U",
  });

  const fullCtx = ctx({ conditions: "full", concurrentOk: true });
  const full: Tri = evaluate(expr, fullCtx);
  const coursework: Tri = evaluate(
    expr,
    ctx({ conditions: "coursework", concurrentOk: true }),
  );

  let status: CourseStatus;
  let unres: string[] | undefined;
  if (full === "T") status = "eligible";
  else if (full === "F") status = "not_eligible";
  else if (coursework === "T") {
    status = "conditional";
    unres = unresolved(expr, fullCtx);
  } else {
    status = "undetermined";
    unres = unresolved(expr, fullCtx);
  }

  const out: ReturnType<typeof statusFor> = { status };
  if (unres?.length) out.unresolved = unres;
  if (status === "eligible" || status === "conditional") {
    const strict = evaluate(
      expr,
      ctx({
        conditions: status === "eligible" ? "full" : "coursework",
        concurrentOk: false,
      }),
    );
    if (strict !== "T") {
      const decideCtx = ctx({
        conditions: status === "eligible" ? "full" : "coursework",
        concurrentOk: true,
      });
      const strictCtx = ctx({
        conditions: status === "eligible" ? "full" : "coursework",
        concurrentOk: false,
      });
      const tw = sameTermNeeds(expr, decideCtx, strictCtx, student);
      if (tw.length) out.take_with = tw;
    }
    if (assumes.length) out.assumes = assumes;
  }
  return out;
}

/**
 * The same-term courses still NEEDED (review finding 2): an OR already met
 * without same-term help needs nothing; an OR with several viable same-term
 * routes is ONE choice ("one of: A | B"), never a list of all of them.
 */
function sameTermNeeds(
  e: Expr,
  decide: EvalCtx,
  strict: EvalCtx,
  student: StudentState,
): string[] {
  switch (e.t) {
    case "course":
      return e.concurrent && !student.completed.has(e.code) ? [e.code] : [];
    case "and":
      return [
        ...new Set(
          e.of.flatMap((c) => sameTermNeeds(c, decide, strict, student)),
        ),
      ];
    case "or": {
      if (e.of.some((c) => evaluate(c, strict) === "T")) return [];
      const viable = e.of.filter((c) => evaluate(c, decide) === "T");
      if (viable.length === 0) return [];
      if (viable.length === 1)
        return sameTermNeeds(viable[0]!, decide, strict, student);
      const routes = viable.map((c) => {
        const needs = sameTermNeeds(c, decide, strict, student);
        return needs.length ? needs.join(" + ") : renderPrereq(c);
      });
      return [`one of: ${routes.join(" | ")}`];
    }
    default:
      return [];
  }
}

// ---------------------------------------------------------------------------
// Witness
// ---------------------------------------------------------------------------

/**
 * Published-plan witness: Clemson's own semester sequence must never place a
 * course before a prerequisite it cannot be taken alongside. A fixed plan
 * course earlier -> T; same term -> T only for a concurrent leaf; later -> F;
 * a course that is only a choice option, or not in the plan -> U;
 * conditions -> T; unknown text -> U. F is a violation.
 */
export function planOrderViolations(
  inp: GraphInputs,
  mode: "parsed" | "flat",
): string[] {
  const pos = planPositions(inp.plan);
  const out: string[] = [];
  for (const [code, at] of pos.plannedAt) {
    let e: Expr | null = null;
    const f = inp.courses.get(code);
    if (mode === "parsed") e = usable(f).expr;
    else if (f && f.flatPrereq.length > 0)
      e = {
        t: "and",
        of: f.flatPrereq.map((c) => ({
          t: "course" as const,
          code: c,
          concurrent: false,
        })),
      };
    if (!e) continue;
    const v = evaluate(e, {
      course: (l) => {
        const j = pos.fixedAt.get(l.code);
        if (j === undefined) return "U";
        if (j < at.index) return "T";
        if (j === at.index) return l.concurrent ? "T" : "F";
        return "F";
      },
      cond: () => "T",
      unknown: () => "U",
    });
    if (v === "F")
      out.push(
        `${inp.catalogYear} ${inp.program}: ${code} (term ${at.index}) needs ${renderPrereq(e)}`,
      );
  }
  return out;
}
