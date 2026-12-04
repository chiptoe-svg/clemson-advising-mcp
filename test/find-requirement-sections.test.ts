// test/find-requirement-sections.test.ts
//
// find-requirement-sections (Task 6 of the local-model-tool-surface plan) —
// the reshape of the former find-eligible-sections: requirement -> offered-
// sections join (catalog.db) with section-side filtering routed through
// the shared querySectionsEngine (src/mcp-tools/section-query.ts), one call
// per explicit course code. Builds a hermetic fixture catalog.db (same
// schema as test/clemson-advising.test.ts) plus a fixture Banner schedule
// snapshot DB via writeScheduleDb (same pattern as test/core-search.test.ts)
// under a temp STATE_DIR. See .superpowers/sdd/task-6-brief.md.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

import { catalogFixtureDdl } from "./_catalog-fixture-ddl.ts";

const TMP = fs.mkdtempSync(
  path.join(os.tmpdir(), "advising-mcp-find-req-sections-"),
);
process.env.STATE_DIR = TMP;

const GC_DB_PATH = path.join(TMP, "catalog.db");
process.env.CATALOG_DB = GC_DB_PATH;

// Current date in this environment is 2026-08-14 -> defaultTerm resolves to
// Fall 2026 (202608, month 8 is in the May-Nov Fall window) — the fixture
// schedule DB is written at this exact code so a no-`term` call exercises
// the real default path, not a hardcoded pin.
const TERM = "202608";
// Pin the resolver's clock inside the Fall-2026 window so the default-term
// path is stable regardless of the wall clock (review T3).
const { __setTermClockForTest } = await import("../src/term-resolve.ts");
__setTermClockForTest(() => new Date("2026-08-14T12:00:00-04:00"));
const PROGRAM = "Graphic Communications, BS";
const SLOT = "Specialty Area Requirement";

function buildGcAdvisorFixture(): void {
  const db = new Database(GC_DB_PATH);
  // Shared with test/clemson-advising.test.ts and pinned against the real
  // schema.sql by test/fixture-schema-drift.test.ts. requirement_group and
  // plan_item are deliberately NOT created here: this fixture never had them,
  // and "table missing" and "table empty" are different answers.
  db.exec(
    catalogFixtureDdl(
      "catalog_year",
      "program",
      "requirement_rule",
      "requirement_rule_effective",
      "course",
    ),
  );

  db.prepare(
    "INSERT INTO catalog_year (id, label, catoid) VALUES (?, ?, ?)",
  ).run(1, "2024-2025", 100);
  db.prepare(
    "INSERT INTO catalog_year (id, label, catoid) VALUES (?, ?, ?)",
  ).run(2, "2025-2026", 101);

  db.prepare(
    "INSERT INTO program (id, catalog_year_id, poid, name, kind) VALUES (?, ?, ?, ?, 'major')",
  ).run(1, 1, 500, PROGRAM); // 2024-2025 — older catalog
  db.prepare(
    "INSERT INTO program (id, catalog_year_id, poid, name, kind) VALUES (?, ?, ?, ?, 'major')",
  ).run(2, 2, 501, PROGRAM); // 2025-2026 — latest

  const insertRule = db.prepare(
    "INSERT INTO requirement_rule (program_id, slot_type, rule) VALUES (?, ?, ?)",
  );
  // Old catalog year: 2 eligible courses, 6 credits.
  insertRule.run(
    1,
    SLOT,
    JSON.stringify({
      slot_type: SLOT,
      total_credits: 6,
      explicit_courses: ["GC 3010", "GC 3020"],
      raw_text: "old catalog rule",
    }),
  );
  // Latest catalog year: 4 eligible courses (incl. an async one), 12 credits.
  insertRule.run(
    2,
    SLOT,
    JSON.stringify({
      slot_type: SLOT,
      total_credits: 12,
      explicit_courses: ["GC 3010", "GC 3020", "GC 3030", "GC 3040"],
      raw_text: "latest catalog rule",
    }),
  );
  // Dedicated requirement whose single explicit course offers more sections
  // than querySectionsEngine's NARROW_THRESHOLD (15) — exercises the
  // narrowedCourses note path (clemson-advising.ts ~554-561). Kept out of
  // SLOT's explicit_courses so it can't perturb any of the SLOT-based tests.
  const NARROW_SLOT = "Narrow Test Requirement";
  insertRule.run(
    2,
    NARROW_SLOT,
    JSON.stringify({
      slot_type: NARROW_SLOT,
      total_credits: 3,
      explicit_courses: ["GC 3050"],
      raw_text: "narrow test rule",
    }),
  );

  // T5 (2026-08-26 review): a slot whose single course has TWO parsed
  // prerequisites. `every` vs `some` in checkPrereqEligible is invisible with
  // one-element prereq lists — and every existing prereq fixture has exactly
  // one — so the mutant survived. Kept in its own slot so it cannot perturb
  // any SLOT-based test.
  const TWO_PREREQ_SLOT = "Two Prereq Requirement";
  insertRule.run(
    2,
    TWO_PREREQ_SLOT,
    JSON.stringify({
      slot_type: TWO_PREREQ_SLOT,
      total_credits: 3,
      explicit_courses: ["GC 3060"],
      raw_text: "two prereq test rule",
    }),
  );

  const OR_PREREQ_SLOT = "Or Prereq Requirement";
  insertRule.run(
    2,
    OR_PREREQ_SLOT,
    JSON.stringify({
      slot_type: OR_PREREQ_SLOT,
      total_credits: 3,
      explicit_courses: ["GC 3070"],
      raw_text: "or prereq test rule",
    }),
  );
  insertRule.run(
    2,
    "Uncatalogued Requirement",
    JSON.stringify({
      slot_type: "Uncatalogued Requirement",
      total_credits: 3,
      explicit_courses: ["GC 3095"],
      raw_text: "uncatalogued test rule",
    }),
  );
  const GATED_PREREQ_SLOT = "Gated Prereq Requirement";
  insertRule.run(
    2,
    GATED_PREREQ_SLOT,
    JSON.stringify({
      slot_type: GATED_PREREQ_SLOT,
      total_credits: 3,
      explicit_courses: ["GC 3090"],
      raw_text: "gated prereq test rule",
    }),
  );
  const UNPARSED_PREREQ_SLOT = "Unparsed Prereq Requirement";
  insertRule.run(
    2,
    UNPARSED_PREREQ_SLOT,
    JSON.stringify({
      slot_type: UNPARSED_PREREQ_SLOT,
      total_credits: 3,
      explicit_courses: ["GC 3080"],
      raw_text: "unparsed prereq test rule",
    }),
  );

  // A rule gc_advisor has flagged bogus (the footnote mis-association family —
  // the real case is Management, BS 2025-2026 "Natural Science Requirement"
  // -> MGT 4150). requirement_rule_effective hides it; the tool must read
  // through the view so the slot reads as unknown rather than offering the
  // course's sections as if they filled the requirement. GC 3010 has sections
  // in the schedule fixture, so a raw-table read would return them.
  const BOGUS_SLOT = "Natural Science Requirement";
  db.prepare(
    "INSERT INTO requirement_rule (program_id, slot_type, rule, bogus) VALUES (?, ?, ?, 1)",
  ).run(
    2,
    BOGUS_SLOT,
    JSON.stringify({
      slot_type: BOGUS_SLOT,
      total_credits: 4,
      explicit_courses: ["GC 3010"],
      raw_text: "mis-associated footnote",
    }),
  );

  const insertCourse = db.prepare(
    "INSERT INTO course (code, subject, number, prereq_text, prereq_parsed) VALUES (?, ?, ?, ?, ?)",
  );
  insertCourse.run("GC 3010", "GC", "3010", null, null); // no prereq
  insertCourse.run(
    "GC 3020",
    "GC",
    "3020",
    "GC 3010",
    JSON.stringify(["GC 3010"]),
  ); // requires GC 3010
  insertCourse.run("GC 3030", "GC", "3030", null, null);
  insertCourse.run("GC 3040", "GC", "3040", null, null);
  insertCourse.run("GC 3050", "GC", "3050", null, null); // no prereq — narrowedCourses fixture
  // OR-prereq: the shape that produced a confident FALSE NEGATIVE on required
  // coursework (MKT 3010 in the live catalog: a Marketing student holding
  // ECON 2110 was told they could not take their own major's gateway course).
  insertCourse.run(
    "GC 3070",
    "GC",
    "3070",
    "GC 3010 or GC 3020",
    JSON.stringify(["GC 3010", "GC 3020"]),
  );
  // Prereq text that did not parse at all — 820 such courses live. The flat
  // list is empty, so the OLD code read them as prereq-FREE: the opposite
  // error, admitting students who cannot enrol.
  insertCourse.run(
    "GC 3080",
    "GC",
    "3080",
    "Junior standing and consent of instructor",
    null,
  );
  // A course AND a gate the code list cannot see (GC 4550 "GC 3500 and
  // consent" live): the listed course done is not eligibility.
  insertCourse.run(
    "GC 3090",
    "GC",
    "3090",
    "GC 3010 and consent of instructor",
    JSON.stringify(["GC 3010"]),
  );
  // Two parsed prerequisites — the ALL-of fixture (T5).
  insertCourse.run(
    "GC 3060",
    "GC",
    "3060",
    "GC 3010 and GC 3020",
    JSON.stringify(["GC 3010", "GC 3020"]),
  );

  db.close();
}
buildGcAdvisorFixture();

const { writeScheduleDb } = await import("../src/clemson-schedule-db.ts");
const { makeFindRequirementSections, findRequirementSections } =
  await import("../src/mcp-tools/clemson-advising.ts");
const { toolsForScope } = await import("../src/mcp-tools/server.ts");
const { allExposedOperations } =
  await import("../src/mcp-tools/permissions.ts");
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ClemsonTermSnapshot } from "../src/clemson-classes.ts";

function meeting(days: string, beginTime: string, endTime: string) {
  return {
    days,
    beginTime,
    endTime,
    building: "Lee Hall",
    room: "100",
    roomCapacity: null,
    startDate: null,
    endDate: null,
    type: "Lecture",
  };
}

function section(
  overrides: Partial<ClemsonTermSnapshot["sections"][number]> & {
    crn: string;
    subjectCourse: string;
  },
): ClemsonTermSnapshot["sections"][number] {
  return {
    term: TERM,
    termDescription: "Fall 2026",
    section: "001",
    title: "Untitled",
    campus: "Main",
    scheduleType: "Lecture",
    instructionalMethod: null,
    partOfTerm: "1",
    creditHours: 3,
    enrollment: 10,
    maxEnrollment: 20,
    seatsAvailable: 10,
    waitCount: 0,
    waitCapacity: 0,
    open: true,
    instructors: [],
    meetings: [],
    ...overrides,
  };
}

const SNAP: ClemsonTermSnapshot = {
  term: TERM,
  termDescription: "Fall 2026",
  fetchedAt: "2026-07-20T05:00:00.000Z",
  sectionCount: 0,
  sections: [
    // GC3010-90001: Friday meeting — excluded by exclude_days:["F"].
    section({
      crn: "90001",
      subjectCourse: "GC3010",
      section: "001",
      title: "Studio A",
      meetings: [meeting("F", "1000", "1050")],
    }),
    // GC3010-90002: pre-9:00 Monday meeting — excluded by no_meeting_before:"0900".
    section({
      crn: "90002",
      subjectCourse: "GC3010",
      section: "002",
      title: "Studio B",
      meetings: [meeting("M", "0800", "0850")],
    }),
    // GC3020-90003: 9:00+ Monday meeting — kept under no_meeting_before:"0900".
    section({
      crn: "90003",
      subjectCourse: "GC3020",
      section: "001",
      title: "Print Systems",
      meetings: [meeting("M", "0900", "0950")],
    }),
    // GC3020-90004: conflicts with anchor CRN 90010 (10:30-11:30 overlaps 10:00-11:00)
    // — excluded by fits_around_crns:["90010"].
    section({
      crn: "90004",
      subjectCourse: "GC3020",
      section: "002",
      title: "Print Systems Lab",
      meetings: [meeting("M", "1000", "1100")],
    }),
    // GC3030-90005: back-to-back (11:00-12:00) with anchor CRN 90011 (12:00-13:00)
    // — adjacent boundary, must NOT be excluded by fits_around_crns.
    section({
      crn: "90005",
      subjectCourse: "GC3030",
      section: "001",
      title: "Color Theory",
      meetings: [meeting("M", "1100", "1200")],
    }),
    // GC3030-90006: full — excluded by open_seats_only:true.
    section({
      crn: "90006",
      subjectCourse: "GC3030",
      section: "002",
      title: "Color Theory Lab",
      enrollment: 20,
      seatsAvailable: 0,
      open: false,
      meetings: [meeting("T", "1300", "1350")],
    }),
    // GC3040-90007: zero-meeting async section.
    section({
      crn: "90007",
      subjectCourse: "GC3040",
      section: "001",
      title: "Async Elective",
      scheduleType: "Online",
      instructionalMethod: "DE",
      enrollment: 5,
      seatsAvailable: 15,
      meetings: [],
    }),
    // Anchor sections (student's current schedule) — not in any explicit_courses list.
    section({
      crn: "90010",
      subjectCourse: "MATH1060",
      section: "001",
      title: "Trig",
      enrollment: 10,
      seatsAvailable: 5,
      meetings: [meeting("M", "1030", "1130")],
    }),
    section({
      crn: "90011",
      subjectCourse: "MATH1080",
      section: "001",
      title: "Calc",
      enrollment: 10,
      seatsAvailable: 5,
      meetings: [meeting("M", "1200", "1300")],
    }),
    // GC3060-90020: the only section of "Two Prereq Requirement"'s only
    // course. Not referenced by SLOT, so it cannot affect any test above.
    section({
      crn: "90020",
      subjectCourse: "GC3060",
      section: "001",
      title: "Capstone Prep",
      meetings: [meeting("W", "1400", "1450")],
    }),
    // GC3070-90021: OR-prereq fixture. GC3080-90022: prereq text that did not parse.
    section({
      crn: "90021",
      subjectCourse: "GC3070",
      section: "001",
      title: "Or Prereq Course",
      meetings: [meeting("W", "1500", "1550")],
    }),
    section({
      crn: "90022",
      subjectCourse: "GC3080",
      section: "001",
      title: "Unparsed Prereq Course",
      meetings: [meeting("W", "1600", "1650")],
    }),
    section({
      crn: "90024",
      subjectCourse: "GC3095",
      section: "001",
      title: "Not In Catalog",
      meetings: [meeting("W", "1800", "1850")],
    }),
    section({
      crn: "90023",
      subjectCourse: "GC3090",
      section: "001",
      title: "Gated Prereq Course",
      meetings: [meeting("W", "1700", "1750")],
    }),
    // GC3050: 16 sections (> querySectionsEngine's NARROW_THRESHOLD of 15) —
    // "Narrow Test Requirement"'s only explicit course, dedicated to the
    // narrowedCourses note test. Not referenced by SLOT, so it can't affect
    // any SLOT-based test above.
    ...Array.from({ length: 16 }, (_, i) =>
      section({
        crn: `91${String(i).padStart(3, "0")}`,
        subjectCourse: "GC3050",
        section: String(i + 1).padStart(3, "0"),
        title: `Narrow Elective ${i + 1}`,
        meetings: [meeting("MWF", "0900", "0950")],
      }),
    ),
  ],
};
SNAP.sectionCount = SNAP.sections.length;
writeScheduleDb(SNAP);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function text(res: CallToolResult): string {
  return (res.content[0] as { text: string }).text;
}

function json(res: CallToolResult): any {
  assert.notEqual(res.isError, true, text(res));
  return JSON.parse(text(res));
}

function errText(res: CallToolResult): string {
  assert.equal(res.isError, true, "expected an error result");
  return text(res);
}

async function call(args: Record<string, unknown>) {
  return json(await findRequirementSections.handler(args));
}

// Phase B4: `program` no longer defaults to Graphic Communications, BS — every
// call names the program it is asking about.
const BASE_ARGS = {
  requirement: SLOT,
  completed_courses: [] as string[],
  program: PROGRAM,
};

// ---------------------------------------------------------------------------
// Registration + literal name/description (VERBATIM from task-6-brief.md)
// ---------------------------------------------------------------------------

// Updated in Phase B4: `program` is now required (no GC default) and
// catalog_year is called out as defaulting to the program's latest.
const EXPECTED_DESCRIPTION =
  "Use this FIRST for any question about which courses or sections fill " +
  "a requirement in a term — it looks up the requirement's courses itself, " +
  "so do not call get-requirement-rules, get-degree-requirements or " +
  "search-classes first. " +
  "Finds sections that fill a named degree requirement and that the s" +
  "tudent is eligible to take (prerequisites checked against completed_co" +
  'urses). `prereqEligible` is THREE-VALUED — "eligible", "not_eligible",' +
  ' or "undetermined" — never a boolean. "undetermined" means the stated ' +
  "rule cannot be decided from the structured data (an OR it cannot settl" +
  "e, a standing, consent, major or admission gate, text that did not par" +
  "se, or a course not in the catalog); READ `prereqText` and say what th" +
  "e rule actually is rather than reporting the student ineligible. prere" +
  "qText is the rule get-course-details states as prereq_rule; prereqNote" +
  ", when present, is the catalog's differing wording — say it only if th" +
  "e student asks. R" +
  "equires requirement — a catalog slot name, or any Degree Works require" +
  "ment of the program by name or id (e.g. 'Arts and Humanities (Literatu" +
  "re)', 'Global Challenges'; loose names like 'specialty area' work): then the sections listed are those whose c" +
  "ourse CAN count by the registrar's rule, gen-ed tags from Banner, with" +
  " maybe_count for courses the data cannot decide; an unknown name retur" +
  "ns both lists — and program, which has no default (a loose name like 'Financial Management' or 'Econ BS' resolves, program_note says how); omit it only for a gen-ed area (answered for any major, applies_to) or a requirement one program alone has (program_inferred). Optional: catalog_y" +
  "ear (defaults to the program's latest), completed_courses, fits_around" +
  "_crns, days, no_meeting_before, no_meeting_after, exclude_days, open_s" +
  "eats_only, subjects (narrow to subject codes), query (topic words). Answers list whole COUR" +
  "SES, ranked — prerequisites met first, then those that unlock more of " +
  "the program's later planned courses (unlocks), then open seats; also_c" +
  "ounts_for only breaks ties (double_counting_policy quotes and links " +
  "the catalog year's rule behind it) — the top `limit` (default 12) with their s" +
  "ections; `more` and `offset` page on and by_subject says where the res" +
  "t are, so ask the student for a preference rather than listing everyth" +
  "ing. courses_not_offered lists EVERY requirement course (after subjects and query) with no section " +
  "this term; courses_not_fitting, those offered but with no section that " +
  "fits the constraints. When the program's required courses already cover a gen-ed area, covered_by_major names them (coverage full or partial, coverage_note) — say so before listing more. A course with many sections shows its most open few. A requiremen" +
  "t that admits any course (open_rule) answers in one line: ask for subj" +
  "ects. Term is optional — defaults to the current registration term.";

test("registered with the exact kebab-case name and the verbatim brief description", () => {
  assert.equal(findRequirementSections.tool.name, "find-requirement-sections");
  assert.equal(findRequirementSections.tool.description, EXPECTED_DESCRIPTION);
  assert.deepEqual(findRequirementSections.tool.inputSchema.required, [
    "requirement",
  ]);
});

test("passes policy and appears in the exposed tool list", () => {
  const names = toolsForScope(allExposedOperations()).map((t) => t.name);
  assert.ok(names.includes("find-requirement-sections"));
});

// ---------------------------------------------------------------------------
// Requirement discriminator: missing / unknown
// ---------------------------------------------------------------------------

test("missing requirement returns a clear error", async () => {
  const res = await findRequirementSections.handler({});
  assert.match(errText(res), /requirement is required/);
});

test("an unknown requirement returns the valid slot list inline (no extra round)", async () => {
  const calls: Array<{ year: string; name: string }> = [];
  const tool = makeFindRequirementSections({
    getGcRequirementRules: async (year: string, name: string) => {
      calls.push({ year, name });
      return [
        { slot_type: "Specialty Area Requirement", rule: {} },
        { slot_type: "Graphic Communication Technical Requirement", rule: {} },
      ];
    },
  });
  const res = await tool.handler({
    requirement: "Bogus Requirement",
    completed_courses: [],
    program: PROGRAM,
  });
  const t = errText(res);
  assert.match(t, /Unknown requirement "Bogus Requirement"/);
  assert.match(t, /Specialty Area Requirement/);
  assert.match(t, /Graphic Communication Technical Requirement/);
  // Resolved against the latest catalog year (2025-2026) for the named program
  // — proves the redirect doesn't need catalog_year to be supplied.
  assert.deepEqual(calls, [{ year: "2025-2026", name: PROGRAM }]);
});

// Phase B4: the GC default is gone. A call with no program is an error that
// says so, not a silent answer about a degree nobody asked about.
// Since 2026-12-04 a requirement only one program has infers that program
// (program_inferred, see find-requirement-sections-registrar.test.ts); a
// name no program has still never defaults to Graphic Communications.
test("a missing program returns a clear error instead of defaulting to Graphic Communications", async () => {
  const res = await findRequirementSections.handler({
    requirement: "No Such Requirement Anywhere",
    completed_courses: [],
  });
  assert.equal(res.isError, true);
  assert.match(errText(res), /program is required/);
  assert.match(errText(res), /no default program/);
});

test("the deprecated `name` alias still resolves the program for one release", async () => {
  const out = await call({
    requirement: SLOT,
    completed_courses: [],
    name: PROGRAM,
  });
  assert.equal(out.program, PROGRAM);
});

test("every response echoes the resolved program and catalog_year", async () => {
  const latest = await call(BASE_ARGS);
  assert.equal(latest.program, PROGRAM);
  assert.equal(
    latest.catalog_year,
    "2025-2026",
    "defaulted to the program's latest",
  );
  const older = await call({ ...BASE_ARGS, catalog_year: "2024-2025" });
  assert.equal(older.program, PROGRAM);
  assert.equal(older.catalog_year, "2024-2025");
});

test("the inputSchema is closed — a wrong key is a visible error, not a silent default", () => {
  assert.equal(
    (
      findRequirementSections.tool.inputSchema as {
        additionalProperties?: boolean;
      }
    ).additionalProperties,
    false,
  );
});

test("a rule gc_advisor flagged bogus is invisible: the slot reads as unknown, never as offering sections", async () => {
  const tool = makeFindRequirementSections({
    getGcRequirementRules: async () => [{ slot_type: SLOT, rule: {} }],
  });
  const res = await tool.handler({
    term: TERM,
    requirement: "Natural Science Requirement",
    completed_courses: [],
    program: PROGRAM,
  });
  assert.equal(res.isError, true, "bogus slot must not resolve to sections");
  const t = errText(res);
  assert.match(t, /Unknown requirement "Natural Science Requirement"/);
  assert.match(t, /Specialty Area Requirement/);
});

test("an unreachable gc_advisor bridge on the unknown-slot path still returns a clean error, not a throw", async () => {
  const tool = makeFindRequirementSections({
    getGcRequirementRules: async () => {
      throw new Error("gc_advisor unreachable");
    },
  });
  const res = await tool.handler({
    requirement: "Bogus Requirement",
    completed_courses: [],
    program: PROGRAM,
  });
  assert.match(errText(res), /Unknown requirement "Bogus Requirement"/);
});

// ---------------------------------------------------------------------------
// Term default (no term given -> current registration term, per resolveTerm)
// ---------------------------------------------------------------------------

test("no term given resolves to the current registration term and finds the fixture's sections", async () => {
  const out = await call({ ...BASE_ARGS });
  assert.equal(out.term, TERM);
  const crns = out.sections.map((s: any) => s.crn).sort();
  assert.deepEqual(crns, [
    "90001",
    "90002",
    "90003",
    "90004",
    "90005",
    "90006",
    "90007",
  ]);
  assert.equal(out.total_credits_required, 12); // latest catalog year (2025-2026)
});

test("an unrecognized term returns the TermError redirect verbatim", async () => {
  const res = await findRequirementSections.handler({
    ...BASE_ARGS,
    term: "not a term",
  });
  assert.match(errText(res), /Unrecognized term/);
});

// ---------------------------------------------------------------------------
// Section fields (EngineSection shape + prereq fields)
// ---------------------------------------------------------------------------

test("sections carry the EngineSection fields plus prereqEligible/prereqText", async () => {
  const out = await call({ ...BASE_ARGS });
  const s = out.sections.find((x: any) => x.crn === "90001");
  assert.equal(s.crn, "90001");
  assert.equal(s.subjectCourse, "GC3010");
  assert.equal(s.title, "Studio A");
  assert.equal(s.creditHours, 3);
  assert.equal(typeof s.seatsAvailable, "number");
  // Propagated through querySectionsEngine without extra work on this tool's
  // part — fixture default (section() in this file) is enrollment:10,
  // maxEnrollment:20, not overridden for 90001.
  assert.equal(s.enrollment, 10);
  assert.equal(s.maxEnrollment, 20);
  assert.ok(Array.isArray(s.instructors));
  assert.ok(Array.isArray(s.meetings));
  assert.equal(s.prereqEligible, "eligible"); // GC 3010 has no prereq
});

test('prereqEligible is "not_eligible" when a PURE-CONJUNCTION prereq is unmet', async () => {
  const out = await call({ ...BASE_ARGS, completed_courses: [] });
  const s = out.sections.find((x: any) => x.crn === "90003"); // GC3020, requires GC 3010
  assert.equal(s.prereqEligible, "not_eligible");
  assert.equal(s.prereqText, "GC 3010");
});

test('prereqEligible is "eligible" once the prereq is in completed_courses', async () => {
  const out = await call({
    ...BASE_ARGS,
    completed_courses: ["GC 1010", "GC 3010"],
  });
  const s = out.sections.find((x: any) => x.crn === "90003"); // GC3020, requires GC 3010
  assert.equal(s.prereqEligible, "eligible");
});

// T5 (2026-08-26 mutation review): mutating checkPrereqEligible's
// `codes.every(...)` to `codes.some(...)` SURVIVED the suite, because every
// other prereq fixture here has a ONE-element prereq_parsed and every/some
// agree on singletons. GC 3060 needs BOTH GC 3010 and GC 3020, so a
// partially-satisfied completed_courses list is the case that separates them.
const TWO_PREREQ_ARGS = {
  requirement: "Two Prereq Requirement",
  program: PROGRAM,
  completed_courses: [] as string[],
};

async function twoPrereqSection(completed: string[]): Promise<any> {
  const out = await call({ ...TWO_PREREQ_ARGS, completed_courses: completed });
  const s = out.sections.find((x: any) => x.crn === "90020"); // GC3060
  assert.ok(s, "the two-prereq fixture section must be returned");
  return s;
}

test('prereqEligible is "not_eligible" when only ONE of a two-course prereq is completed', async () => {
  const first = await twoPrereqSection(["GC 3010"]);
  assert.equal(
    first.prereqEligible,
    "not_eligible",
    "GC 3060 needs GC 3010 AND GC 3020 — one of the two is not eligibility",
  );
  const second = await twoPrereqSection(["GC 3020"]);
  assert.equal(
    second.prereqEligible,
    "not_eligible",
    "the other half alone is not eligibility either",
  );
  const neither = await twoPrereqSection([]);
  assert.equal(
    neither.prereqEligible,
    "not_eligible",
    "neither prereq completed",
  );
  assert.equal(neither.prereqText, "GC 3010 and GC 3020");
});

test('prereqEligible is "eligible" only when BOTH courses of a two-course prereq are completed', async () => {
  const s = await twoPrereqSection(["GC 3010", "GC 3020", "GC 1010"]);
  assert.equal(s.prereqEligible, "eligible");
});

// ---------------------------------------------------------------------------
// fits_around_crns filtering (via the fixture DB, through querySectionsEngine)
// ---------------------------------------------------------------------------

test("fits_around_crns excludes a section that overlaps a current-schedule CRN", async () => {
  const out = await call({ ...BASE_ARGS, fits_around_crns: ["90010"] });
  const crns = out.sections.map((s: any) => s.crn);
  assert.ok(
    !crns.includes("90004"),
    "90004 (10:00-11:00) overlaps current 90010 (10:30-11:30)",
  );
});

test("fits_around_crns keeps a section that is only adjacent (touching boundary) to a current-schedule CRN", async () => {
  const out = await call({ ...BASE_ARGS, fits_around_crns: ["90011"] });
  const crns = out.sections.map((s: any) => s.crn);
  assert.ok(
    crns.includes("90005"),
    "90005 (11:00-12:00) is adjacent to current 90011 (12:00-13:00), not a conflict",
  );
});

// ---------------------------------------------------------------------------
// Other scheduling-side filters, all routed through querySectionsEngine
// ---------------------------------------------------------------------------

test("exclude_days excludes a Friday-meeting section", async () => {
  const out = await call({ ...BASE_ARGS, exclude_days: ["F"] });
  const crns = out.sections.map((s: any) => s.crn);
  assert.ok(!crns.includes("90001"), "Friday section 90001 should be excluded");
  assert.ok(crns.includes("90002"), "non-Friday section 90002 should remain");
});

test("no_meeting_before excludes a pre-9:00 section and keeps a 9:00+ one", async () => {
  const out = await call({ ...BASE_ARGS, no_meeting_before: "0900" });
  const crns = out.sections.map((s: any) => s.crn);
  assert.ok(!crns.includes("90002"), "0800 section should be excluded");
  assert.ok(crns.includes("90003"), "0900 section should be kept");
});

test("open_seats_only excludes a seats_available<=0 section", async () => {
  const out = await call({ ...BASE_ARGS, open_seats_only: true });
  const crns = out.sections.map((s: any) => s.crn);
  assert.ok(!crns.includes("90006"), "full section 90006 should be excluded");
  assert.ok(crns.includes("90005"), "open section 90005 should remain");
});

test("a time/day constraint excludes the zero-meeting async section (no separate envelope — engine semantics)", async () => {
  const out = await call({ ...BASE_ARGS, no_meeting_before: "0900" });
  const crns = out.sections.map((s: any) => s.crn);
  assert.ok(
    !crns.includes("90007"),
    "async section can't satisfy a time/day rule and is excluded",
  );
});

test("with NO time/day constraint the async section is included normally", async () => {
  const out = await call({ ...BASE_ARGS, open_seats_only: true });
  const crns = out.sections.map((s: any) => s.crn);
  assert.ok(
    crns.includes("90007"),
    "async section belongs in sections when no time/day constraint is given",
  );
});

test("applied_constraints echoes back exactly what was passed (normalized uppercase)", async () => {
  const out = await call({
    ...BASE_ARGS,
    exclude_days: ["f"],
    open_seats_only: true,
    fits_around_crns: ["90010"],
  });
  assert.deepEqual(out.applied_constraints.exclude_days, ["F"]);
  assert.equal(out.applied_constraints.open_seats_only, true);
  assert.deepEqual(out.applied_constraints.fits_around_crns, ["90010"]);
});

// ---------------------------------------------------------------------------
// catalog_year / program
// ---------------------------------------------------------------------------

test("catalog_year selects the older program/rule instead of latest", async () => {
  const out = await call({ ...BASE_ARGS, catalog_year: "2024-2025" });
  assert.equal(out.total_credits_required, 6);
  const crns = out.sections.map((s: any) => s.crn).sort();
  // Old catalog's explicit_courses is only GC3010/GC3020 (no GC3030/GC3040).
  assert.deepEqual(crns, ["90001", "90002", "90003", "90004"]);
  assert.equal(out.applied_constraints.catalog_year, "2024-2025");
});

test("unknown catalog_year returns a clear error", async () => {
  const res = await findRequirementSections.handler({
    ...BASE_ARGS,
    catalog_year: "1999-2000",
  });
  assert.match(errText(res), /not found for catalog year/);
});

test("extra_courses widens the candidate set without touching the published rule", async () => {
  // The departmental overlay's path into the section search (2026-08-31): the
  // caller fetches a department's recorded additions (get-department-rules)
  // and passes the codes here. The published rule itself is never modified —
  // that separation is what keeps the catalog server a faithful mirror.
  // MATH 1060 has sections in the fixture snapshot but is NOT in the slot's
  // explicit_courses.
  // Sections serialize subject_course SPACELESS ("MATH1060") — assert on that
  // form, or both checks pass/fail vacuously.
  const without = await call({ ...BASE_ARGS, catalog_year: "2024-2025" });
  assert.ok(
    !JSON.stringify(without.sections).includes("MATH1060"),
    "control: MATH 1060 must not appear without the overlay",
  );

  const withExtra = await call({
    ...BASE_ARGS,
    catalog_year: "2024-2025",
    extra_courses: ["MATH 1060"],
  });
  assert.ok(
    JSON.stringify(withExtra.sections).includes("MATH1060"),
    "the overlay course's sections must appear",
  );
  assert.deepEqual(
    (withExtra.applied_constraints as Record<string, unknown>).extra_courses,
    ["MATH 1060"],
    "the applied overlay is echoed, so the caller can see it took effect",
  );
});

test("unknown program returns a clear error", async () => {
  const res = await findRequirementSections.handler({
    ...BASE_ARGS,
    program: "Underwater Basket Weaving, BS",
  });
  assert.match(errText(res), /not found in catalog\.db/);
});

// ---------------------------------------------------------------------------
// total_matched / no-snapshot-for-any-course
// ---------------------------------------------------------------------------

test("total_matched reflects the merged section count", async () => {
  const out = await call({ ...BASE_ARGS, catalog_year: "2024-2025" });
  assert.equal(out.total_matched, 4);
  assert.equal(out.sections.length, 4);
});

// ---------------------------------------------------------------------------
// narrowedCourses: a single explicit course exceeding NARROW_THRESHOLD
// ---------------------------------------------------------------------------

test("a course offering more sections than NARROW_THRESHOLD is summarised with its most open few", async () => {
  const out = await call({
    requirement: "Narrow Test Requirement",
    completed_courses: [],
    program: PROGRAM,
  });
  // GC 3050 has 16 sections (> 15). Since 2026-12-02 (Chip: never drop a
  // course without saying so) it is listed with its 5 most open sections and
  // a summary entry, instead of being omitted with a note.
  assert.equal(out.sections.length, 5);
  assert.equal(out.courses.length, 1);
  assert.equal(out.courses[0].course, "GC 3050");
  assert.equal(out.courses[0].sections_total, 16);
  assert.match(out.note, /GC 3050 \(16 sections\)/);
});

// --- three-state prereq eligibility (2026-08-28) ----------------------------
//
// checkPrereqEligible returned a BOOLEAN over a flat code list, so an OR rule
// read as AND. Verified live: MKT 3010's prereq_text is "ECON 2000 or ECON 2110
// or ECON 2120 or any 2000-level AGRB course; and sophomore standing" while its
// prereq_parsed is ["ECON 2000","ECON 2110","ECON 2120"] — a Marketing student
// with ECON 2110 was told they were ineligible for their own gateway course.
// 927 of 2,624 prereq texts contain OR.
//
// The opposite error existed too: 820 courses have prereq text that did not
// parse, so an empty list read as prereq-FREE.

test("an OR prereq with one option satisfied is NOT reported ineligible", async () => {
  const out = await call({
    requirement: "Or Prereq Requirement",
    program: PROGRAM,
    completed_courses: ["GC 3010"],
  });
  const s = out.sections.find((x: any) => x.crn === "90021");
  assert.ok(s, "the OR-prereq fixture section must be returned");
  assert.notEqual(
    s.prereqEligible,
    "not_eligible",
    'an OR rule must never report "not_eligible" from a flat list — this is the MKT 3010 defect',
  );
  assert.equal(s.prereqEligible, "undetermined");
  assert.equal(
    s.prereqText,
    "GC 3010 or GC 3020",
    "the real rule must reach the caller",
  );
});

test("an OR prereq with ALL options satisfied is eligible (a fortiori)", async () => {
  const out = await call({
    requirement: "Or Prereq Requirement",
    program: PROGRAM,
    completed_courses: ["GC 3010", "GC 3020"],
  });
  const s = out.sections.find((x: any) => x.crn === "90021");
  // Every code satisfied implies the rule holds under ANY reading, so the
  // answer is determinate even though the text carries structure we cannot parse.
  assert.equal(s.prereqEligible, "eligible");
});

test("unparsed prereq text is undetermined, NOT prereq-free", async () => {
  const out = await call({
    requirement: "Unparsed Prereq Requirement",
    program: PROGRAM,
    completed_courses: [],
  });
  const s = out.sections.find((x: any) => x.crn === "90022");
  assert.ok(s, "the unparsed-prereq fixture section must be returned");
  assert.equal(
    s.prereqEligible,
    "undetermined",
    "a rule we cannot read must not be reported as no rule at all",
  );
  assert.equal(s.prereqText, "Junior standing and consent of instructor");
});

test("listed course done but a consent gate left is undetermined, not eligible (2026-11-25)", async () => {
  const out = await call({
    requirement: "Gated Prereq Requirement",
    program: PROGRAM,
    completed_courses: ["GC 3010"],
  });
  const s = out.sections.find((x: any) => x.crn === "90023");
  assert.ok(s, "the gated-prereq fixture section must be returned");
  assert.equal(s.prereqEligible, "undetermined");
});

test("a course missing from the catalog is undetermined, not eligible (2026-11-25)", async () => {
  const out = await call({
    requirement: "Uncatalogued Requirement",
    program: PROGRAM,
    completed_courses: [],
  });
  const s = out.sections.find((x: any) => x.crn === "90024");
  assert.ok(s, "the uncatalogued fixture section must be returned");
  assert.equal(s.prereqEligible, "undetermined");
});

// --- Banner's composed rule (Chip, 2026-12-04) -------------------------------
// find-requirement-sections read the catalog wording while get-course-details
// stated Banner's composed rule, so a label could contradict the answer.
// Eligibility now follows the composed rule; where the catalog says more,
// prereqNote carries its wording.

test("eligibility follows Banner's composed rule; the catalog's stricter wording is a note", async () => {
  const { openBannerPrereqDb } = await import("../src/banner-prereqs.ts");
  const file = path.join(TMP, "banner-prereqs.db");
  const b = openBannerPrereqDb(file);
  // GC 3060: the catalog says GC 3010 and GC 3020; Banner only GC 3010.
  b.prepare("INSERT INTO banner_prereq VALUES ('202701', ?, 'x', ?)").run(
    "GC 3060",
    JSON.stringify([
      {
        andOr: null,
        open: 0,
        test: null,
        score: null,
        subject: "GC",
        number: "3010",
        level: "Undergraduate",
        grade: "D",
        close: 0,
      },
    ]),
  );
  b.close();
  const prior = process.env.BANNER_PREREQS_DB;
  process.env.BANNER_PREREQS_DB = file;
  try {
    const s = await twoPrereqSection(["GC 3010"]);
    assert.equal(s.prereqEligible, "eligible");
    assert.equal(s.prereqText, "GC 3010");
    assert.match(s.prereqNote, /GC 3010 and GC 3020/);
  } finally {
    if (prior === undefined) delete process.env.BANNER_PREREQS_DB;
    else process.env.BANNER_PREREQS_DB = prior;
  }
});

test("courses_not_offered names every requirement course with no section this term", async () => {
  const out = await call({ ...BASE_ARGS, extra_courses: ["GC 3999"] });
  assert.deepEqual(out.courses_not_offered, ["GC 3999"]);
  const none = await call({ ...BASE_ARGS });
  assert.deepEqual(none.courses_not_offered, []);
});

test("a course offered but filtered out by a constraint is courses_not_fitting, not courses_not_offered", async () => {
  const out = await call({ ...BASE_ARGS, no_meeting_before: "0900" });
  assert.ok(out.courses_not_fitting.includes("GC 3040"));
  assert.ok(!out.courses_not_offered.includes("GC 3040"));
});

test("when nothing is offered the answer still lists the courses not offered", async () => {
  const out = await call({
    ...BASE_ARGS,
    subjects: ["ZZZ"],
    extra_courses: ["ZZZ 1000"],
  });
  assert.deepEqual(out.sections, []);
  assert.deepEqual(out.courses_not_offered, ["ZZZ 1000"]);
});

test("a loose slot name finds the slot and the answer names it", async () => {
  const out = await call({
    ...BASE_ARGS,
    requirement: "the specialty-area box",
  });
  assert.equal(out.requirement, SLOT);
  assert.ok(out.sections.length > 0);
});
