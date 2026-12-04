// src/mcp-tools/clemson-advising.ts
// Catalog + schedule join tool for GC advising.
//
// find-requirement-sections opens the per-term schedule DB, ATTACHes
// catalog.db, resolves the named requirement slot to its explicit course
// list in SQL, then routes each course's section-side filtering (fits_around_
// crns/days/exclude_days/no_meeting_before/after/open_seats_only) through the
// shared querySectionsEngine (src/mcp-tools/section-query.ts) — one call per
// explicit course code (the engine's own discriminator is subject+course
// number, not a course-code list, so this tool enforces the requirement
// discriminator itself and merges the per-course results). Prereq eligibility
// is checked in TypeScript (parse prereq_parsed JSON, test subset of
// completed_courses). Reshaped from the former find-eligible-sections; see
// .superpowers/sdd/task-6-brief.md.
import Database from "better-sqlite3";

import { CATALOG_DB } from "../config-mcp.js";
import {
  attributesRecorded,
  openScheduleDb,
  getScheduleDbMeta,
} from "../clemson-schedule-db.js";
import { GEN_ED_AREAS, areaNamed } from "../gen-ed-areas.js";
import {
  areaForLabel,
  coverage,
  genEdAreas,
  type Coverage,
} from "../gen-ed-coverage.js";
import {
  matchProgram,
  programsWithRequirement,
  retryWithProgram,
  requirementIndex,
} from "../program-inference.js";
import { querySectionsEngine, type EngineSection } from "./section-query.js";
import { resolveTerm } from "../term-resolve.js";
import {
  excludedByWording,
  getGcRequirementRules as getGcRequirementRulesLive,
  doubleCountingPolicy,
  getGcGenEd,
  getGcProgramPlan,
  programUnlocksFor,
} from "../gc-curriculum.js";
import { normalizeCourseCode } from "../catalog-read.js";
import { UNTIMED_FILTER_NOTE } from "./section-query.js";
import { loadRuleFacts, prereqEligibility } from "../prereq-eligibility.js";
import { assertMcpOperation } from "./permissions.js";
import { registerTools } from "./server.js";
import { bySubject, pageOf, rankCourses } from "../requirement-ranking.js";
import {
  registrarRequirementCourses,
  rulesNamedExactly,
  type RegistrarLookup,
} from "../registrar-sections.js";
import { err, okJson, permissionErr, type McpToolDefinition } from "./types.js";
import { looseKey, matchSlot } from "../requirement-names.js";
import { loadDwRules } from "../dw-rules.js";
import { searchCourses } from "../course-search.js";
import { semanticSearch } from "../course-semantic.js";

/** Topic narrowing by meaning keeps this many of the closest courses. */
const QUERY_MEANING_TOP = 8;
import {
  CATALOG_YEAR_ARG_DESCRIPTION,
  NAME_ALIAS_DESCRIPTION,
  PROGRAM_ARG_DESCRIPTION,
  YEAR_ALIAS_DESCRIPTION,
  missingProgramMessage,
  resolveCatalogYearArg,
  resolveProgramArg,
} from "./program-args.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface RequirementRule {
  slot_type: string;
  total_credits: number | null;
  explicit_courses: string[];
  raw_text: string;
}

interface CourseRow {
  code: string;
  prereq_text: string | null;
  prereq_parsed: string | null; // JSON array of course codes
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// gc_advisor stores course codes with a space ("GC 3010"); Banner's schedule DB
// stores subject_course spaceless ("GC3010"). Normalize both sides to spaceless
// upper-case before any cross-source comparison, or every join silently misses.
/** An answer's source, truthfully: Degree Works' rules, or (no export
 *  held) the gen-ed area's Banner tag (final review I4). */
function registrarSource(
  from: "degree works" | "banner tags",
  fetchedAt: string,
): string {
  return from === "banner tags"
    ? `Banner section tags for the gen-ed area (no Degree Works export held) + Banner schedule ${fetchedAt}`
    : `Clemson Degree Works rules (What-If export) + Banner section attributes + Banner schedule ${fetchedAt}`;
}

/** The meanings of the tags the shown sections carry, or nothing. */
function shownTagNames(
  shown: { attributes?: string[] }[],
  names: Record<string, string>,
): { attribute_names?: Record<string, string> } {
  const codes = new Set(shown.flatMap((x) => x.attributes ?? []));
  const out = Object.fromEntries(
    Object.entries(names).filter(([c]) => codes.has(c)),
  );
  return Object.keys(out).length ? { attribute_names: out } : {};
}

function normCode(code: string): string {
  return code.replace(/\s+/g, "").toUpperCase();
}

function getLatestProgramId(
  db: Database.Database,
  programName: string,
): number | null {
  const row = db
    .prepare(
      `SELECT p.id FROM program p
       JOIN catalog_year cy ON p.catalog_year_id = cy.id
       WHERE p.name = ?
       ORDER BY cy.label DESC LIMIT 1`,
    )
    .get(programName) as { id: number } | undefined;
  return row?.id ?? null;
}

// Year-aware sibling of getLatestProgramId — picks the program row for a
// specific catalog_year.label (e.g. "2025-2026") instead of always the
// newest, so a student grandfathered into an older catalog gets that
// catalog's requirement rule (course lists/credit totals can differ by year).
function getProgramIdForCatalogYear(
  db: Database.Database,
  programName: string,
  catalogYear: string,
): number | null {
  const row = db
    .prepare(
      `SELECT p.id FROM program p
       JOIN catalog_year cy ON p.catalog_year_id = cy.id
       WHERE p.name = ? AND cy.label = ? LIMIT 1`,
    )
    .get(programName, catalogYear) as { id: number } | undefined;
  return row?.id ?? null;
}

// The catalog_year LABEL a given program row belongs to — needed to call
// getGcRequirementRules (which takes a year string, not an id) when a requirement lookup misses and the valid slot
// list must be fetched for the redirect.
function getCatalogYearLabelForProgram(
  db: Database.Database,
  programId: number,
): string | null {
  const row = db
    .prepare(
      `SELECT cy.label FROM program p
       JOIN catalog_year cy ON p.catalog_year_id = cy.id
       WHERE p.id = ? LIMIT 1`,
    )
    .get(programId) as { label: string } | undefined;
  return row?.label ?? null;
}

// Split a catalog course code ("GC 3010", "gc3010", "GC 3010H") into the
// subject + course-number pieces querySectionsEngine's exact-match filter
// wants ({subject, courseNumber}, both upper-cased to match Banner's
// subject_course convention). Returns null for anything that doesn't fit the
// pattern (e.g. a wildcard rule name rather than a real course code).
function splitCourseCode(
  code: string,
): { subject: string; courseNumber: string } | null {
  const m = /^\s*([A-Za-z]{2,6})\s*(\d{3,4}[A-Za-z]?)\s*$/.exec(code);
  return m
    ? { subject: m[1].toUpperCase(), courseNumber: m[2].toUpperCase() }
    : null;
}

function nonEmptyStrArr(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const arr = v.filter((x): x is string => typeof x === "string");
  return arr.length > 0 ? arr : undefined;
}

function getRequirementRule(
  db: Database.Database,
  programId: number,
  slotType: string,
): RequirementRule | null {
  const row = db
    .prepare(
      "SELECT slot_type, rule FROM requirement_rule_effective WHERE program_id = ? AND slot_type = ? LIMIT 1",
    )
    .get(programId, slotType) as
    { slot_type: string; rule: string } | undefined;
  if (!row) return null;
  let parsed: {
    total_credits?: number;
    explicit_courses?: string[];
    raw_text?: string;
  };
  try {
    parsed = JSON.parse(row.rule) as typeof parsed;
  } catch {
    return null;
  }
  // The advisor allow/deny sets and the rule's own exclusion wording, as
  // check-course-requirements applies them (Chip, 2026-12-02: STAT 2300 is
  // denied for business Social Science, yet this tool listed it).
  const denied = excludedByWording(parsed.raw_text);
  const allowed: string[] = [];
  try {
    const prog = db
      .prepare(
        `SELECT p.name AS name, cy.label AS year FROM program p
           JOIN catalog_year cy ON cy.id = p.catalog_year_id WHERE p.id = ?`,
      )
      .get(programId) as { name: string; year: string } | undefined;
    if (prog)
      for (const r of db
        .prepare(
          "SELECT code, action FROM advisor_course WHERE program = ? AND slot_type = ? " +
            "AND (catalog_year IS NULL OR catalog_year = ?)",
        )
        .all(prog.name, row.slot_type, prog.year) as {
        code: string;
        action: string;
      }[])
        r.action === "deny" ? denied.add(r.code) : allowed.push(r.code);
  } catch {
    // A catalog without advisor_course: the published list alone.
  }
  return {
    slot_type: row.slot_type,
    total_credits: parsed.total_credits ?? 0,
    explicit_courses: [
      ...new Set([...(parsed.explicit_courses ?? []), ...allowed]),
    ].filter((c) => !denied.has(c)),
    raw_text: parsed.raw_text ?? "",
  };
}

/**
 * Whether a student's completed courses satisfy a course's prerequisites.
 *
 * THREE STATES, NOT A BOOLEAN (2026-08-28). `prereq_parsed` is a FLAT LIST of
 * codes; the real rule lives in `prereq_text` and is frequently not a
 * conjunction. Treating the list as "all of these" produced confident FALSE
 * NEGATIVES on required coursework:
 *
 *   MKT 3010  prereq_text   "ECON 2000 or ECON 2110 or ECON 2120 or any
 *                            2000-level AGRB course; and sophomore standing"
 *             prereq_parsed ["ECON 2000","ECON 2110","ECON 2120"]
 *
 * A Marketing student holding ECON 2110 was told they were ineligible for the
 * gateway course of their own major. Measured across the catalog: 2,624 courses
 * carry prereq_text, 927 contain OR, 369 carry a grade minimum the flat list
 * drops, and 820 have prereq text that did not parse AT ALL — those last read as
 * prereq-FREE, which is the OPPOSITE error and admits students who cannot enrol.
 *
 * So the answer is "yes", "no", or "I cannot tell from this" — and the third is
 * a permanent state, not a placeholder. A future prereq expression in core
 * resolves the OR structure; it does not make a grade minimum, a standing gate,
 * a consent requirement, or an unparsed text determinate. Those live here
 * forever. (Endorsed as the end state by the core maintainer, 2026-08-28.)
 *
 * Callers already receive `prereqText` alongside this field, so an
 * "undetermined" answer costs them nothing: the real rule is in their hands.
 *
 * This is the same defect shape as the PCID miss (find-course-in-program):
 * a tool reading its own partial view and reporting a confident negative.
 */
export type PrereqEligibility = "eligible" | "not_eligible" | "undetermined";

export function checkPrereqEligible(
  prereqParsed: string | null,
  completedCourses: Set<string>,
  prereqText: string | null = null,
  inCatalog = true,
): PrereqEligibility {
  // One reader for every tool (find-alternatives too): a flat list fully met
  // is eligible only when the text names nothing else — no standing, consent,
  // major or admission gate (2026-11-25 review). completedCourses is
  // normalized (spaceless upper), so the parsed codes are too.
  let codes: string[] | null = null;
  try {
    const p = prereqParsed ? JSON.parse(prereqParsed) : null;
    codes = Array.isArray(p) ? p.map((c) => normCode(String(c))) : null;
  } catch {
    codes = null;
  }
  return prereqEligibility(
    inCatalog ? { prereqText, flat: codes, reviewed: null } : null,
    { completed: completedCourses, inProgress: new Set(), sameTerm: new Set() },
  ).prereq_eligibility;
}

// ---------------------------------------------------------------------------
// MCP tool
// ---------------------------------------------------------------------------

/** Injectable for tests — defaults to the real catalog reader. Mirrors
 *  core-search.ts's makeSearchClasses/makeGetCourseDetails DI idiom, so the
 *  unknown-requirement redirect (which fetches the valid slot list) is
 *  testable against a fixture. */
export interface FindRequirementSectionsDeps {
  getGcRequirementRules: typeof getGcRequirementRulesLive;
}

export function makeFindRequirementSections(
  deps: Partial<FindRequirementSectionsDeps> = {},
): McpToolDefinition {
  const getReqRules = deps.getGcRequirementRules ?? getGcRequirementRulesLive;
  return {
    operation: "clemson.find_requirement_sections",
    category: "core",
    tool: {
      name: "find-requirement-sections",
      description:
        "Use this FIRST for any question about which courses or sections " +
        "fill a requirement in a term — it looks up the requirement's courses " +
        "itself, so do not call get-requirement-rules, " +
        "get-degree-requirements or search-classes first. " +
        "Finds sections that fill a named degree requirement and that the " +
        "student is eligible to take (prerequisites checked against " +
        'completed_courses). `prereqEligible` is THREE-VALUED — "eligible", ' +
        '"not_eligible", or "undetermined" — never a boolean. ' +
        '"undetermined" means the stated rule cannot be decided from the ' +
        "structured data (an OR it cannot settle, a standing, consent, major " +
        "or admission gate, text that did not parse, or a course not in the " +
        "catalog); READ `prereqText` and say what the rule " +
        "actually is rather than reporting the student ineligible. " +
        "prereqText is the rule get-course-details states as prereq_rule; " +
        "prereqNote, when present, is the catalog's differing wording — say " +
        "it only if the student asks. " +
        "Requires requirement — a catalog slot name, or any Degree Works " +
        "requirement of the program by name or id (e.g. 'Arts and " +
        "Humanities (Literature)', 'Global Challenges'; loose names like " +
        "'specialty area' work): then the sections " +
        "listed are those whose course CAN count by the registrar's rule, " +
        "gen-ed tags from Banner, with maybe_count for courses the data " +
        "cannot decide; an unknown name returns both lists — and program, " +
        "which has no default (a loose name like 'Financial Management' or " +
        "'Econ BS' resolves, program_note says how); omit it only for a gen-ed area (answered " +
        "for any major, applies_to) or a requirement one program alone " +
        "has (program_inferred). Optional: catalog_year (defaults to the " +
        "program's latest), completed_courses, fits_around_crns, days, " +
        "no_meeting_before, no_meeting_after, exclude_days, open_seats_only, " +
        "subjects (narrow to subject codes), query (topic words). Answers list whole COURSES, " +
        "ranked — prerequisites met first, then those that unlock more of " +
        "the program's later planned courses (unlocks), then open seats; " +
        "also_counts_for only breaks ties (double_counting_policy quotes " +
        "and links the catalog year's rule behind it) — " +
        "the top `limit` (default 12) with their sections; `more` and " +
        "`offset` page on and by_subject says where the rest are, so ask " +
        "the student for a preference rather than listing everything. " +
        "courses_not_offered lists EVERY requirement course (after subjects " +
        "and query) with no section " +
        "this term; courses_not_fitting, those offered but with no section " +
        "that fits the constraints. When the program's required courses " +
        "already cover a gen-ed area, covered_by_major names them (coverage " +
        "full or partial, coverage_note) — say so before listing more. A " +
        "course with many sections shows its most open few. A requirement " +
        "that admits any course (open_rule) answers in one line: ask for " +
        "subjects. Term is optional — defaults to the current registration term.",
      inputSchema: {
        type: "object" as const,
        properties: {
          term: {
            type: "string",
            description:
              "Term code (202608) or text ('Spring 2027'). Defaults to the " +
              "current registration term.",
          },
          requirement: {
            type: "string",
            description:
              "Requirement to fill: a slot from get-requirement-rules " +
              "(e.g. 'Specialty Area Requirement') or a Degree Works " +
              "requirement name or id (e.g. 'Arts and Humanities " +
              "(Literature)'). An unknown value returns the valid names.",
          },
          extra_courses: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional additional course codes to treat as satisfying the " +
              "requirement, beyond the published catalog's list — e.g. a " +
              "department's recorded additions from get-department-rules. " +
              "The published rule stays untouched; this parameter is how a " +
              "departmental overlay reaches the section search without the " +
              "catalog server owning it.",
          },
          completed_courses: {
            type: "array",
            items: { type: "string" },
            description:
              'Course codes the student has completed, e.g. ["GC 1010"] ' +
              "— used only for prereq gating, no identity or grade data needed.",
          },
          fits_around_crns: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional CRNs already on the student's schedule. Excludes a " +
              "section if any of its meetings time-conflicts (same day, " +
              "overlapping interval) with any meeting of these CRNs.",
          },
          days: {
            type: "string",
            description:
              "Optional day pattern using M T W R F S U, e.g. 'MWF' — a " +
              "section qualifies only if EVERY one of its meeting days is " +
              "in this set." +
              UNTIMED_FILTER_NOTE,
          },
          no_meeting_before: {
            type: "string",
            description:
              "Optional HHMM string, e.g. '0900'. Excludes a section if ANY " +
              "of its meetings starts before this time." +
              UNTIMED_FILTER_NOTE,
          },
          no_meeting_after: {
            type: "string",
            description:
              "Optional HHMM string, e.g. '1700'. Excludes a section if ANY " +
              "of its meetings ends after this time." +
              UNTIMED_FILTER_NOTE,
          },
          exclude_days: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional day codes to avoid, e.g. ['F'] (M T W R F S U). " +
              "Excludes a section if ANY of its meetings falls on one of " +
              "these days." +
              UNTIMED_FILTER_NOTE,
          },
          open_seats_only: {
            type: "boolean",
            description:
              "Optional. If true, excludes sections with seats_available <= 0.",
          },
          limit: {
            type: "integer",
            description:
              "Optional: how many courses to list (default 12, max 30). The rest page with offset.",
          },
          offset: {
            type: "integer",
            description: "Optional: skip this many ranked courses (paging).",
          },
          subjects: {
            type: "array",
            items: { type: "string" },
            description:
              'Optional subject codes to narrow the requirement to, e.g. ["ENGL", "SPAN"].',
          },
          query: {
            type: "string",
            description:
              "Optional topic words ('packaging', 'a design element'): only " +
              "the requirement's courses about it — by their words, else the " +
              "closest few by meaning.",
          },
          concentration: {
            type: "string",
            description:
              "Optional: the student's concentration or emphasis area (e.g. " +
              '"Real Estate" or its code "E140"), needed to find one of its ' +
              "requirements by name; an unknown requirement name lists the " +
              "program's concentrations held.",
          },
          program: { type: "string", description: PROGRAM_ARG_DESCRIPTION },
          catalog_year: {
            type: "string",
            description:
              CATALOG_YEAR_ARG_DESCRIPTION +
              " Optional here: omit it to use the latest catalog year for the " +
              "program, or pass an older one for a grandfathered student. The " +
              "year actually used is echoed back as catalog_year.",
          },
        },
        // `program` is deliberately NOT in `required`, even though it has no
        // default: the advisor fills an omitted program from the session's
        // selection inside execute (advisor-agent.ts's withSessionDefaults),
        // which runs AFTER the harness validates the model's own arguments —
        // a schema-required program would reject the call before that fill can
        // happen. The handler is the enforcement point; the description says so.
        required: ["requirement"],
        additionalProperties: false,
      },
    },
    async handler(args) {
      try {
        assertMcpOperation("clemson.find_requirement_sections");
      } catch (e) {
        return permissionErr(e);
      }

      const resolved = resolveTerm(
        typeof args.term === "string" ? args.term : undefined,
      );
      if ("error" in resolved) return err(resolved.error);
      const term = resolved.term;

      let requirement =
        typeof args.requirement === "string" ? args.requirement.trim() : "";
      if (!requirement) {
        return err(
          "requirement is required — the requirement slot name (from " +
            "get-requirement-rules), e.g. 'Specialty Area Requirement'.",
        );
      }

      let programName = resolveProgramArg(args);
      // No program (Chip, 2026-12-04): a gen-ed area is answered for any
      // major from Banner's tags; any other name is looked for among the
      // programs, inferred when only one has it.
      const anyMajorArea = programName ? null : areaNamed(requirement);

      const catalogYear = resolveCatalogYearArg(args) ?? undefined;

      const extraCourses = Array.isArray(args.extra_courses)
        ? (args.extra_courses as unknown[]).filter(
            (c): c is string => typeof c === "string",
          )
        : [];

      const completedCoursesArr = Array.isArray(args.completed_courses)
        ? (args.completed_courses as unknown[]).filter(
            (c): c is string => typeof c === "string",
          )
        : [];

      const fitsAroundCrns = nonEmptyStrArr(args.fits_around_crns);
      const days =
        typeof args.days === "string" && args.days ? args.days : undefined;
      const excludeDays = nonEmptyStrArr(args.exclude_days);
      const noMeetingBefore =
        typeof args.no_meeting_before === "string" && args.no_meeting_before
          ? args.no_meeting_before
          : undefined;
      const noMeetingAfter =
        typeof args.no_meeting_after === "string" && args.no_meeting_after
          ? args.no_meeting_after
          : undefined;
      const openSeatsOnly = args.open_seats_only === true;
      const limit = Math.min(
        Math.max(Number.isInteger(args.limit) ? (args.limit as number) : 12, 1),
        30,
      );
      const offset = Math.max(
        Number.isInteger(args.offset) ? (args.offset as number) : 0,
        0,
      );
      const subjects = Array.isArray(args.subjects)
        ? (args.subjects as unknown[])
            .filter(
              (x): x is string => typeof x === "string" && x.trim() !== "",
            )
            .map((x) => x.trim().toUpperCase())
        : [];

      const query =
        typeof args.query === "string" && args.query.trim()
          ? args.query.trim()
          : undefined;
      const appliedConstraints: Record<string, unknown> = {};
      if (catalogYear) appliedConstraints.catalog_year = catalogYear;
      if (fitsAroundCrns) appliedConstraints.fits_around_crns = fitsAroundCrns;
      if (days) appliedConstraints.days = days.toUpperCase();
      if (excludeDays)
        appliedConstraints.exclude_days = excludeDays.map((d) =>
          d.toUpperCase(),
        );
      if (noMeetingBefore)
        appliedConstraints.no_meeting_before = noMeetingBefore;
      if (noMeetingAfter) appliedConstraints.no_meeting_after = noMeetingAfter;
      if (openSeatsOnly) appliedConstraints.open_seats_only = true;
      if (extraCourses.length > 0)
        appliedConstraints.extra_courses = extraCourses;

      const schedDb = openScheduleDb(term);
      if (!schedDb)
        return err(
          `No Banner snapshot available for term ${term}. Try again after the 05:00 daily refresh.`,
        );

      try {
        // ATTACH the catalog DB so we can query it alongside the schedule.
        schedDb.prepare("ATTACH DATABASE ? AS catalog").run(CATALOG_DB);

        if (subjects.length > 0) appliedConstraints.subjects = subjects;
        if (query) appliedConstraints.query = query;
        let programInferred = false;
        if (!programName && !anyMajorArea) {
          const index = requirementIndex(schedDb);
          const progs = programsWithRequirement(
            requirement,
            index.slots,
            index.dw,
          );
          if (progs.length === 0) return err(missingProgramMessage());
          if (progs.length > 1)
            return err(
              `Which program? "${requirement}" is a requirement of ` +
                `${progs.length} programs: ${progs.slice(0, 12).join("; ")}` +
                `${progs.length > 12 ? "; …" : ""}. Pass program.` +
                retryWithProgram(args, progs),
            );
          programName = progs[0];
          programInferred = true;
        }
        // Said on every answer, so the model neither guesses nor re-asks.
        // A loose program name ("Financial Management", "Econ BS", "FM")
        // resolves when it means one program (Cob's rerun, 2026-12-04).
        let programReadAs: string | null = null;
        if (
          programName &&
          (catalogYear
            ? getProgramIdForCatalogYear(schedDb, programName, catalogYear)
            : getLatestProgramId(schedDb, programName)) === null
        ) {
          const names = (
            schedDb.prepare("SELECT DISTINCT name FROM program").all() as {
              name: string;
            }[]
          ).map((r) => r.name);
          const m = matchProgram(programName, names);
          if (m && "ambiguous" in m)
            return err(
              `Which program: ${m.ambiguous.join(" or ")}? "${programName}" ` +
                "could be any of them." +
                retryWithProgram(args, m.ambiguous),
            );
          if (m) {
            programReadAs = programName;
            programName = m.program;
          }
        }
        const frontDoor = {
          ...(programReadAs
            ? {
                program_note: `"${programReadAs}" was read as ${programName}.`,
              }
            : {}),
          ...(programInferred
            ? {
                program_inferred: true,
                program_note:
                  `${programName} is the only program in this catalog data ` +
                  "with this requirement, so it was assumed — confirm it is " +
                  "the student's.",
              }
            : {}),
          ...(anyMajorArea
            ? {
                applies_to:
                  `Any major: these courses carry Banner's ${GEN_ED_AREAS[anyMajorArea]} ` +
                  "tag this term. Only a program that names its own courses " +
                  "for this area (e.g. GC's Global Challenges) narrows it — " +
                  "pass program for that.",
              }
            : {}),
        };

        let resolvedYear: string | null = null;
        let rule: RequirementRule | null = null;
        let registrar:
          Extract<RegistrarLookup, { kind: "found" }>["info"] | null = null;
        let alsoCounts = new Map<string, string[]>();
        if (!programName) {
          const area = anyMajorArea as string;
          if (!attributesRecorded(schedDb))
            return err(
              `Section tags are not recorded for term ${term}, so a gen-ed ` +
                "area cannot be answered without a program. Pass program.",
            );
          const tagged = (
            schedDb
              .prepare(
                "SELECT DISTINCT s.subject_course AS c FROM sections s " +
                  "WHERE EXISTS (SELECT 1 FROM section_attributes a WHERE " +
                  "a.crn = s.crn AND a.term = s.term AND UPPER(a.code) = ?) " +
                  "ORDER BY 1",
              )
              .all(area) as { c: string }[]
          ).map((r) => r.c.replace(/^([A-Z]+)\s*(\d)/, "$1 $2"));
          requirement = GEN_ED_AREAS[area];
          rule = {
            slot_type: requirement,
            total_credits: null,
            explicit_courses: tagged,
            raw_text: "",
          };
        } else {
          const programId = catalogYear
            ? getProgramIdForCatalogYear(schedDb, programName, catalogYear)
            : getLatestProgramId(schedDb, programName);
          if (programId === null) {
            return err(
              catalogYear
                ? `Program "${programName}" not found for catalog year "${catalogYear}" in catalog.db. ` +
                    "Check the year and name with get-program-plan, or omit catalog_year for the latest."
                : `Program "${programName}" not found in catalog.db. ` +
                    "Check the name with get-program-plan.",
            );
          }

          // The year the answer is actually built from, echoed on every response
          // so the caller never has to guess which catalog it got.
          resolvedYear =
            catalogYear ?? getCatalogYearLabelForProgram(schedDb, programId);

          rule = getRequirementRule(schedDb, programId, requirement);
          // A loose slot name ("specialty area", "the specialty-area box")
          // that fits exactly one of the program's slots (2026-12-04).
          if (!rule) {
            const slots = (
              schedDb
                .prepare(
                  "SELECT DISTINCT slot_type FROM requirement_rule_effective WHERE program_id = ?",
                )
                .all(programId) as { slot_type: string }[]
            ).map((r) => r.slot_type);
            const m = matchSlot(slots, requirement);
            // A slot found only by its words gives way to a Degree Works
            // requirement the name states outright (review 2026-12-04).
            const dwSays =
              m &&
              "slot" in m &&
              looseKey(m.slot) !== looseKey(requirement) &&
              resolvedYear &&
              rulesNamedExactly(
                loadDwRules(programName, resolvedYear) ?? [],
                requirement,
              ).length > 0;
            if (m && "slot" in m && !dwSays) {
              rule = getRequirementRule(schedDb, programId, m.slot);
              if (rule) requirement = m.slot;
            }
          }
          // Not a catalog slot: try the program's Degree Works requirements
          // (2026-12-02) — "Arts and Humanities (Literature)", an id, a group.
          let registrarLabels: string[] = [];
          let registrarHeld = true;
          let concentrationsHeld: string[] = [];
          if (!rule && resolvedYear) {
            const found = registrarRequirementCourses(
              schedDb,
              term,
              programName,
              resolvedYear,
              requirement,
              subjects,
              typeof args.concentration === "string" &&
                args.concentration.trim()
                ? args.concentration.trim()
                : undefined,
            );
            if (found.kind === "error") return err(found.message);
            if (found.kind === "open")
              return okJson({
                term,
                program: programName,
                ...frontDoor,
                catalog_year: resolvedYear,
                requirement: found.label,
                open_rule: true,
                accepts: found.accepts,
                next:
                  (found.hasExcept
                    ? "A course in that range counts unless it is one of the exceptions named. "
                    : "Any such course counts. ") +
                  'Name subjects (e.g. subjects: ["ENGL"]) to see sections; days ' +
                  "or times alone are not enough to list them.",
                _source: "Clemson Degree Works rules (What-If export)",
              });
            if (found.kind === "found") {
              registrar = found.info;
              alsoCounts = found.alsoCountsFor;
              rule = {
                slot_type: found.info.label,
                // A class-count rule has no credit total: null, never 0
                // (review minor; need + unit carry it).
                total_credits:
                  found.info.unit === "credits"
                    ? (found.info.need ?? null)
                    : null,
                explicit_courses: found.courses,
                raw_text: "",
              };
            } else {
              registrarLabels = found.labels;
              registrarHeld = found.held;
              concentrationsHeld = found.concentrations;
            }
          }
          if (!rule) {
            // Unknown slot — the discriminator redirect: list the valid slot
            // names inline (from gc_advisor's req-rules bridge) rather than
            // making the caller round-trip to get-requirement-rules itself.
            const yearLabel = resolvedYear;
            let validSlots: string[] = [];
            try {
              const rows = (await getReqRules(
                yearLabel ?? "",
                programName,
              )) as unknown;
              if (Array.isArray(rows)) {
                validSlots = rows
                  .map((r) =>
                    r &&
                    typeof r === "object" &&
                    typeof (r as { slot_type?: unknown }).slot_type === "string"
                      ? (r as { slot_type: string }).slot_type
                      : null,
                  )
                  .filter((s): s is string => s !== null);
              }
            } catch {
              // gc_advisor unreachable — fall through with an empty valid-slot
              // list rather than failing the whole call with a subprocess error.
            }
            return err(
              `Unknown requirement "${requirement}" for program "${programName}"` +
                `${yearLabel ? ` (${yearLabel})` : ""}. ` +
                (validSlots.length > 0
                  ? `Valid requirement slots: ${validSlots.join(", ")}.`
                  : "No requirement slots could be found for this program/catalog year.") +
                (registrarLabels.length > 0
                  ? ` Degree Works requirements: ${registrarLabels.join("; ")}.`
                  : "") +
                (concentrationsHeld.length > 0
                  ? " A concentration's requirements need concentration: " +
                    `${concentrationsHeld.join("; ")}.`
                  : "") +
                (registrarHeld
                  ? ""
                  : ` No Degree Works rules are held for ${programName}` +
                    `${yearLabel ? ` ${yearLabel}` : ""}, so only the catalog's ` +
                    "named requirement slots and the plan's gen-ed slots work."),
            );
          }
        }
        const meta = getScheduleDbMeta(schedDb);

        // A gen-ed area the program's required courses already cover says
        // so, and by how much (Chip, 2026-12-04).
        let genEdCover: Partial<Coverage> = {};
        if (programName && resolvedYear && rule) {
          const tagged = attributesRecorded(schedDb)
            ? (code: string) =>
                (
                  schedDb
                    .prepare(
                      "SELECT DISTINCT s.subject_course AS c FROM sections s " +
                        "WHERE EXISTS (SELECT 1 FROM section_attributes a WHERE " +
                        "a.crn = s.crn AND a.term = s.term AND UPPER(a.code) = ?)",
                    )
                    .all(code) as { c: string }[]
                ).map((r) => r.c.replace(/^([A-Z]+)\s*(\d)/, "$1 $2"))
            : () => [];
          try {
            const areas = genEdAreas(
              resolvedYear,
              (await getGcGenEd(resolvedYear)) as Parameters<
                typeof genEdAreas
              >[1],
              tagged,
            );
            const area =
              areaForLabel(rule.slot_type, areas) ??
              areaForLabel(requirement, areas);
            if (area) {
              const plan = (await getGcProgramPlan(
                resolvedYear,
                programName,
              )) as {
                groups?: {
                  items: {
                    kind: string;
                    course_code: string | null;
                    credits: number | null;
                  }[];
                }[];
              };
              const required = (plan.groups ?? []).flatMap((g) =>
                g.items
                  .filter((i) => i.kind === "fixed_course" && i.course_code)
                  .map((i) => ({
                    code: i.course_code as string,
                    credits: i.credits,
                  })),
              );
              genEdCover = coverage(area, required) ?? {};
            }
          } catch {
            /* no gen-ed list or plan for this year: nothing to add */
          }
        }

        // The caller may widen the candidate set (a departmental overlay);
        // the published rule itself is never modified.
        if (extraCourses.length > 0) {
          const seen = new Set(rule.explicit_courses);
          for (const c of extraCourses)
            if (!seen.has(c)) rule.explicit_courses.push(c);
        }

        if (rule.explicit_courses.length === 0) {
          return okJson({
            term,
            term_description: meta.termDescription,
            program: programName,
            ...frontDoor,
            ...genEdCover,
            catalog_year: resolvedYear,
            requirement,
            total_credits_required: rule.total_credits,
            courses: [],
            sections: [],
            applied_constraints: appliedConstraints,
            data_as_of: meta.fetchedAt,
            _source: registrar
              ? registrarSource(registrar.rules_from, meta.fetchedAt)
              : `Clemson University Online Catalog (gc_advisor) + Banner schedule ${meta.fetchedAt}`,
            ...(registrar ? { registrar_requirement: registrar } : {}),
            note:
              subjects.length > 0
                ? `No course of this requirement is in ${subjects.join(", ")}.`
                : "This requirement rule has no explicit course list — it may be " +
                  "satisfied by a declared minor or a broad course category. " +
                  "Use get-requirement-rules for the full raw_text.",
          });
        }

        // Discriminator enforcement: querySectionsEngine's own bounding filter
        // is subject+courseNumber (a single course), not a course-code list —
        // it has no guard for "any of these N explicit courses" — so THIS tool
        // enforces the requirement's course list itself: one engine call per
        // explicit course (exact subject_course match), merging the results.
        // Every scheduling-side filter (fits_around_crns/days/exclude_days/
        // no_meeting_before/after/open_seats_only) is applied identically on
        // every call, reusing the engine's SQL + day/time/fit logic verbatim
        // instead of re-deriving it here.
        const bySubjects =
          subjects.length > 0
            ? rule.explicit_courses.filter((c) =>
                subjects.includes(
                  c.trim().split(/\s+/)[0]?.toUpperCase() ?? "",
                ),
              )
            : rule.explicit_courses;
        let candidates = bySubjects;
        // A topic narrows the requirement's courses (Chip, 2026-12-04):
        // those whose text uses the words, else the closest few by meaning.
        const queryNotes: string[] = [];
        if (query && candidates.length > 0) {
          const pool = candidates.map((c) =>
            c.trim().replace(/\s+/, " ").toUpperCase(),
          );
          let about = searchCourses({ query, pool, limit: pool.length })
            .results.filter((r) => r.match)
            .map((r) => r.code);
          // No course uses the words: the closest few by meaning when the
          // list is longer than that; otherwise, or when meaning search is
          // down, the whole list — never "no course is about it" (review
          // 2026-12-04: a mismatch of words is not a mismatch of topic).
          if (about.length === 0 && pool.length > QUERY_MEANING_TOP) {
            try {
              const r = await semanticSearch({
                query,
                kind: "both",
                pool,
                limit: QUERY_MEANING_TOP,
              });
              if (!r.degraded)
                about = r.results
                  .slice(0, QUERY_MEANING_TOP)
                  .map((h) => h.code);
            } catch {
              /* meaning search unavailable: the whole list below */
            }
            if (about.length)
              queryNotes.push(
                `No course of this requirement uses the words "${query}"; ` +
                  `these are the ${about.length} closest by meaning — read them.`,
              );
          }
          if (about.length === 0) {
            queryNotes.push(
              `No course of this requirement uses the words "${query}"; ` +
                (pool.length > QUERY_MEANING_TOP
                  ? `meaning search was unavailable, so all ${pool.length} are ` +
                    "listed — narrow with subjects."
                  : `all ${pool.length} are listed — read them for the topic.`),
            );
            about = pool;
          }
          candidates = about;
        }
        const merged: EngineSection[] = [];
        const tagNames: Record<string, string> = {};
        const unparseableCourses: string[] = [];
        // Every course of the list is accounted for (Cob/Chip, 2026-12-04): no
        // section this term at all, or offered but none fits the constraints.
        const notOffered: string[] = [];
        const notFitting: string[] = [];
        const constrained = !!(
          days ||
          excludeDays ||
          noMeetingBefore ||
          noMeetingAfter ||
          openSeatsOnly ||
          fitsAroundCrns
        );
        // One entry per course with at least one fitting section (Chip,
        // 2026-12-02: never drop a course without saying so). A course with
        // more than BUSY_COURSE_SECTIONS shows its most open few and is
        // summarised instead of omitted.
        const courseEntries: {
          course: string;
          sections_total: number;
          open_sections: number;
          open_seats: number;
        }[] = [];
        for (const code of candidates) {
          const split = splitCourseCode(code);
          if (!split) {
            unparseableCourses.push(code);
            continue;
          }
          const engineResult = querySectionsEngine({
            term,
            subject: split.subject,
            courseNumber: split.courseNumber,
            days,
            excludeDays,
            noMeetingBefore,
            noMeetingAfter,
            openSeatsOnly,
            fitsAroundCrns,
            // An explicit page: every fitting section, never the engine's
            // narrowing envelope.
            offset: 0,
            max: 500,
          });
          if ("error" in engineResult) return err(engineResult.error);
          Object.assign(tagNames, engineResult.attribute_names ?? {});
          const fitting = [...engineResult.sections].sort(
            (a, b) => b.seatsAvailable - a.seatsAvailable,
          );
          if (fitting.length === 0) {
            const shown = code.trim().replace(/\s+/, " ").toUpperCase();
            let offered = false;
            if (constrained) {
              const any = querySectionsEngine({
                term,
                subject: split.subject,
                courseNumber: split.courseNumber,
                offset: 0,
                max: 1,
              });
              // An unreadable answer is an error, never "not offered".
              if ("error" in any) return err(any.error);
              offered = any.sections.length > 0;
            }
            (offered ? notFitting : notOffered).push(shown);
            continue;
          }
          courseEntries.push({
            course: code.trim().replace(/\s+/, " ").toUpperCase(),
            sections_total: fitting.length,
            open_sections: fitting.filter((x) => x.seatsAvailable > 0).length,
            open_seats: fitting.reduce(
              (n, x) => n + Math.max(0, x.seatsAvailable),
              0,
            ),
          });
          merged.push(
            ...(fitting.length > BUSY_COURSE_SECTIONS
              ? fitting.slice(0, BUSY_COURSE_SHOWN)
              : fitting),
          );
        }
        merged.sort((a, b) => b.seatsAvailable - a.seatsAvailable);

        const noteParts: string[] = [...queryNotes];
        if (unparseableCourses.length > 0) {
          noteParts.push(
            `${unparseableCourses.length} course code(s) in this requirement's list ` +
              `could not be parsed and were skipped: ${unparseableCourses.join(", ")}.`,
          );
        }
        if (subjects.length > 0 && bySubjects.length === 0)
          noteParts.push(
            `No course of this requirement is in ${subjects.join(", ")}.`,
          );
        const busy = courseEntries.filter(
          (c) => c.sections_total > BUSY_COURSE_SECTIONS,
        );
        if (busy.length > 0)
          noteParts.push(
            `${busy.map((c) => `${c.course} (${c.sections_total} sections)`).join(", ")}: ` +
              `showing the ${BUSY_COURSE_SHOWN} with the most open seats of each; ` +
              "narrow with days/times to see others.",
          );

        if (merged.length === 0) {
          return okJson({
            term,
            term_description: meta.termDescription,
            program: programName,
            ...frontDoor,
            ...genEdCover,
            catalog_year: resolvedYear,
            requirement,
            total_credits_required: rule.total_credits,
            courses: [],
            sections: [],
            courses_not_offered: notOffered,
            ...(notFitting.length ? { courses_not_fitting: notFitting } : {}),
            applied_constraints: appliedConstraints,
            data_as_of: meta.fetchedAt,
            _source: registrar
              ? registrarSource(registrar.rules_from, meta.fetchedAt)
              : `Clemson University Online Catalog (gc_advisor) + Banner schedule ${meta.fetchedAt}`,
            ...(registrar ? { registrar_requirement: registrar } : {}),
            note:
              noteParts.length > 0
                ? noteParts.join(" ")
                : "No sections are offered in this term for this requirement's course list.",
          });
        }

        // subject_course is spaceless ("GC3010"); catalog.course.code is spaced
        // ("GC 3010"). Compare space-insensitively and key the map spaceless so
        // the per-section lookup below (keyed on subjectCourse) hits.
        const subjectCourses = [...new Set(merged.map((s) => s.subjectCourse))];
        const scPhs = subjectCourses.map(() => "?").join(",");
        const courseRows = schedDb
          .prepare(
            `SELECT code, prereq_text, prereq_parsed
           FROM catalog.course WHERE REPLACE(code, ' ', '') IN (${scPhs})`,
          )
          .all(...subjectCourses) as CourseRow[];
        const courseMap = new Map(courseRows.map((c) => [normCode(c.code), c]));
        const completedSet = new Set(completedCoursesArr.map(normCode));
        // The rule get-course-details states — Banner's, composed with the
        // catalog's conditions — so a label never contradicts the answer
        // (Chip, 2026-12-04). Unreadable: the catalog wording, as before.
        const rules = loadRuleFacts(courseRows.map((c) => c.code));
        const spaced = new Set(
          completedCoursesArr.map((c) =>
            c
              .toUpperCase()
              .replace(/^([A-Z]{2,5})\s*(\d{4}[A-Z]?)$/, "$1 $2")
              .trim(),
          ),
        );
        const student = {
          completed: spaced,
          inProgress: new Set<string>(),
          sameTerm: new Set<string>(),
        };

        const sections = merged.map((s) => {
          const courseInfo = courseMap.get(normCode(s.subjectCourse));
          const facts = courseInfo ? rules?.get(courseInfo.code) : undefined;
          if (rules && courseInfo)
            return {
              ...s,
              prereqEligible: prereqEligibility(facts ?? null, student)
                .prereq_eligibility,
              prereqText: facts?.prereqText ?? null,
              ...(facts?.note ? { prereqNote: facts.note } : {}),
            };
          return {
            ...s,
            prereqEligible: checkPrereqEligible(
              courseInfo?.prereq_parsed ?? null,
              completedSet,
              courseInfo?.prereq_text ?? null,
              courseInfo !== undefined,
            ),
            prereqText: courseInfo?.prereq_text ?? null,
          };
        });

        // Rank whole courses and list a page of them (Chip, 2026-12-02).
        const key = (c: string) => c.replace(/\s+/g, "").toUpperCase();
        const prereqOf = (course: string) => {
          const states = sections
            .filter((x) => key(x.subjectCourse) === key(course))
            .map((x) => x.prereqEligible);
          return states.includes("eligible")
            ? ("eligible" as const)
            : states.includes("undetermined")
              ? ("undetermined" as const)
              : ("not_eligible" as const);
        };
        // Chip: courses that satisfy the program's later prerequisites
        // matter most for graduating on time.
        const unlocksMap = resolvedYear
          ? programUnlocksFor(
              resolvedYear,
              programName ?? "",
              new Set(
                [...completedSet].map(
                  (c) => normalizeCourseCode(c) ?? c.toUpperCase(),
                ),
              ),
            )
          : new Map<string, string[]>();
        const ranked = rankCourses(
          courseEntries.map((c) => ({
            ...c,
            prereq: prereqOf(c.course),
            unlocks: (unlocksMap.get(c.course) ?? []).length,
            unlockList: unlocksMap.get(c.course) ?? [],
            openSeats: c.open_seats,
            hasFittingOpenSeat: c.open_sections > 0,
            alsoCountsFor: alsoCounts.get(c.course) ?? [],
          })),
        );
        const { page, more } = pageOf(ranked, offset, limit);
        const onPage = new Set(page.map((c) => key(c.course)));
        const result: Record<string, unknown> = {
          term,
          term_description: meta.termDescription,
          program: programName,
          ...frontDoor,
          ...genEdCover,
          catalog_year: resolvedYear,
          requirement,
          total_credits_required: rule.total_credits,
          // Every fitting section, including those of busy courses not shown.
          total_matched: courseEntries.reduce(
            (n, c) => n + c.sections_total,
            0,
          ),
          courses: page.map((c) => ({
            course: c.course,
            prereq: c.prereq,
            sections_total: c.sections_total,
            open_sections: c.open_sections,
            open_seats: c.open_seats,
            ...(c.unlockList.length ? { unlocks: c.unlockList } : {}),
            ...(c.alsoCountsFor.length
              ? { also_counts_for: c.alsoCountsFor }
              : {}),
          })),
          more,
          offset,
          limit,
          ...(more > 0 ? { by_subject: bySubject(ranked) } : {}),
          courses_not_offered: notOffered,
          ...(notFitting.length ? { courses_not_fitting: notFitting } : {}),
          sections: sections.filter((x) => onPage.has(key(x.subjectCourse))),
          // What the tags on the shown sections mean (review minor).
          ...shownTagNames(
            sections.filter((x) => onPage.has(key(x.subjectCourse))),
            tagNames,
          ),
          applied_constraints: appliedConstraints,
          data_as_of: meta.fetchedAt,
          _source: registrar
            ? registrarSource(registrar.rules_from, meta.fetchedAt)
            : `Clemson University Online Catalog (gc_advisor) + Banner schedule ${meta.fetchedAt}`,
          ...(registrar ? { registrar_requirement: registrar } : {}),
        };
        // Counts-twice labels cite the policy behind them.
        if (resolvedYear && page.some((c) => c.alsoCountsFor.length)) {
          const policy = doubleCountingPolicy(resolvedYear);
          if (policy) result.double_counting_policy = policy;
        }
        if (noteParts.length > 0) result.note = noteParts.join(" ");

        return okJson(result);
      } finally {
        try {
          schedDb.prepare("DETACH DATABASE catalog").run();
        } catch {
          /* ok */
        }
        schedDb.close();
      }
    },
  };
}

/** A course with more sections than this is summarised (2026-12-02). */
const BUSY_COURSE_SECTIONS = 15;
const BUSY_COURSE_SHOWN = 5;

export const findRequirementSections: McpToolDefinition =
  makeFindRequirementSections();

// ---------------------------------------------------------------------------
// get-program-requirements — surfaces the requirement_rule_effective rows (gc_advisor's bogus-filtered view) in
// catalog.db for any program (minor, certificate, or the GC BS), by name.
// Unlike find-requirement-sections this does NOT open a Banner schedule
// snapshot — it's a pure read of the catalog DB, so the GC program-loaded
// restriction that gates that tool doesn't apply here: any of the 133
// minors/certificates plus the GC BS can be looked up.
// ---------------------------------------------------------------------------

interface ProgramRow {
  id: number;
  name: string;
  year: string;
}

export const getProgramRequirements: McpToolDefinition = {
  operation: "clemson.gc_program_requirements",
  category: "curriculum-extras",
  tool: {
    name: "get-program-requirements",
    description:
      "Get the requirement rules a Clemson MINOR or CERTIFICATE requires " +
      "(total credits, required courses, elective rules) from the catalog. " +
      "Use for 'what does the Accounting minor require?'. Partial/misspelled " +
      "names return candidate program names to pick from. Some majors also " +
      "have a full semester-by-semester plan — the response lists which " +
      "(programs_with_full_plan); use get-program-plan for those. " +
      "Takes program + catalog_year; there is no default program.",
    inputSchema: {
      type: "object" as const,
      properties: {
        program: {
          type: "string",
          description:
            "Program name, e.g. 'Accounting Minor' or 'Cybersecurity Minor'. " +
            "Any catalog program — minor, certificate, or major — not only " +
            "the eight selectable degree programs. A partial name returns " +
            "candidates. Required; there is no default.",
        },
        catalog_year: {
          type: "string",
          description:
            CATALOG_YEAR_ARG_DESCRIPTION + " Optional; defaults to the latest.",
        },
        name: { type: "string", description: NAME_ALIAS_DESCRIPTION },
        year: { type: "string", description: YEAR_ALIAS_DESCRIPTION },
      },
      additionalProperties: false,
    },
  },
  async handler(args) {
    try {
      assertMcpOperation("clemson.gc_program_requirements");
    } catch (e) {
      return permissionErr(e);
    }

    const name = resolveProgramArg(args);
    if (!name)
      return err(
        missingProgramMessage(
          " This tool also accepts any minor or certificate by its full " +
            "catalog name.",
        ),
      );

    const year = resolveCatalogYearArg(args) ?? undefined;

    let db: Database.Database;
    try {
      db = new Database(CATALOG_DB, { readonly: true });
    } catch {
      return err(
        `Could not open the Clemson catalog database (catalog.db). It may not be loaded yet.`,
      );
    }

    try {
      const exactRow = db
        .prepare(
          `SELECT p.id, p.name, cy.label AS year FROM program p
           JOIN catalog_year cy ON p.catalog_year_id = cy.id
           WHERE LOWER(p.name) = LOWER(?) ${year ? "AND cy.label = ?" : ""}
           ORDER BY cy.label DESC LIMIT 1`,
        )
        .get(...(year ? [name, year] : [name])) as ProgramRow | undefined;

      if (!exactRow) {
        const candidates = db
          .prepare(
            "SELECT DISTINCT name FROM program WHERE name LIKE ? ORDER BY name LIMIT 20",
          )
          .all(`%${name}%`) as { name: string }[];

        if (candidates.length > 0) {
          return okJson({
            query: name,
            candidates: candidates.map((c) => c.name),
            note: "No exact match — pick one of these program names and call again.",
          });
        }

        return err(
          `No Clemson program matches "${name}". Check the spelling, or ask for a minor/certificate by its full name.`,
        );
      }

      const ruleRows = db
        .prepare(
          "SELECT slot_type, rule FROM requirement_rule_effective WHERE program_id = ?",
        )
        .all(exactRow.id) as { slot_type: string; rule: string }[];

      const requirements: Record<string, unknown>[] = [];
      for (const row of ruleRows) {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(row.rule) as Record<string, unknown>;
        } catch {
          continue;
        }
        requirements.push({ slot_type: row.slot_type, ...parsed });
      }

      const withPlan = db
        .prepare(
          `SELECT DISTINCT p.name FROM plan_item pi
           JOIN requirement_group rg ON pi.group_id = rg.id
           JOIN program p ON rg.program_id = p.id
           JOIN catalog_year cy ON p.catalog_year_id = cy.id
           WHERE cy.label = ? ORDER BY p.name`,
        )
        .all(exactRow.year) as { name: string }[];

      return okJson({
        program: exactRow.name,
        catalog_year: exactRow.year,
        requirements,
        _source: "Clemson Online Catalog (gc_advisor)",
        programs_with_full_plan: withPlan.map((r) => r.name),
      });
    } finally {
      db.close();
    }
  },
};

registerTools([findRequirementSections, getProgramRequirements]);
