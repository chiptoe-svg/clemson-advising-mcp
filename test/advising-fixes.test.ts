// Six deferred review minors and the logic review's catalog fallbacks
// (Chip, 2026-12-02): check-course-requirements and find-requirement-sections
// answer programs and years with no Degree Works export from the catalog,
// name minimum grades, resolve the term they are given, and read caller tags
// in any case.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";

import { catalogFixtureDdl } from "./_catalog-fixture-ddl.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "advising-fixes-"));
process.env.STATE_DIR = TMP;
process.env.CATALOG_DB = path.join(TMP, "catalog.db");
fs.cpSync(
  path.join(HERE, "fixtures", "dw-whatif"),
  path.join(TMP, "registrar"),
  { recursive: true },
);
// A second program whose one rule carries a minimum grade.
const MG = "Minimum Grade Test, BS";
fs.writeFileSync(
  path.join(TMP, "registrar", "source", "2025-2026", "mg-test.json"),
  JSON.stringify({
    blockArray: [
      {
        ruleArray: [
          {
            ruleType: "Course",
            ruleId: "1",
            label: "Major Course",
            requirement: {
              classesBegin: "1",
              courseArray: [{ discipline: "GC", number: "4400", withArray: [] }],
              qualifierArray: [{ name: "MINGRADE", minGrade: "2.0" }],
            },
          },
        ],
      },
    ],
  }),
);
fs.writeFileSync(
  path.join(TMP, "registrar", "2025-2026", "mg-test.json"),
  JSON.stringify({ program: MG }),
);
fs.mkdirSync(path.join(TMP, "clemson"), { recursive: true });

const GC = "Graphic Communications, BS";
const PB = "Pre-Business";
{
  const db = new Database(process.env.CATALOG_DB);
  db.exec(
    catalogFixtureDdl(
      "catalog_year",
      "program",
      "requirement_rule",
      "requirement_rule_effective",
      "requirement_group",
      "plan_item",
      "footnote",
      "advisor_course",
      "gen_ed_category",
      "course",
    ),
  );
  db.exec(`
    INSERT INTO catalog_year (id, label) VALUES (1, '2022-2023'), (2, '2025-2026');
    INSERT INTO program (id, catalog_year_id, name) VALUES
      (1, 1, '${GC}'), (2, 2, '${PB}'), (3, 2, '${GC}');
    INSERT INTO requirement_rule (program_id, slot_type, rule) VALUES
      (2, 'Social Science Requirement',
        '${JSON.stringify({ slot_type: "Social Science Requirement", total_credits: 0, explicit_courses: ["ANTH 2010", "PSYC 2010", "STAT 2300"], raw_text: "" })}'),
      (2, 'Science and Technology in Society Requirement',
        '${JSON.stringify({ slot_type: "Science and Technology in Society Requirement", total_credits: 3, explicit_courses: ["ENSP 2000", "STS 1010"], raw_text: "Select STS 1010. ENSP 2000 may not be used to fulfill the Science and Technology in Society Requirement." })}');
    INSERT INTO requirement_group (id, program_id, label, kind) VALUES
      (1, 1, 'Freshman Fall', 'term'), (2, 2, 'Freshman Fall', 'term'),
      (3, 3, 'Freshman Fall', 'term');
    INSERT INTO plan_item (group_id, kind, course_code, one_of, slot_type, credits, ordering) VALUES
      (1, 'slot', NULL, NULL, 'Arts and Humanities (Literature) Requirement', 3, 1),
      (2, 'slot', NULL, NULL, 'Social Science Requirement', 3, 1),
      (2, 'slot', NULL, NULL, 'Global Challenges Requirement', 3, 2),
      (2, 'fixed_course', 'ECON 2110', NULL, NULL, 3, 3),
      (1, 'fixed_course', 'GC 3400', NULL, NULL, 3, 2),
      (2, 'slot', NULL, NULL, 'Natural Science Requirement', 4, 4),
      (3, 'slot', NULL, NULL, 'Social Science Requirement', 3, 1),
      (1, 'fixed_course', 'FIN 3110', NULL, NULL, 3, 3);
    INSERT INTO course (code, subject, number, prereq_parsed) VALUES
      ('GC 3400', 'GC', '3400', '["GC 2400"]'),
      ('GC 2400', 'GC', '2400', '["ENGL 2120"]'),
      ('ENGL 2120', 'ENGL', '2120', '[]'),
      ('ENGL 2130', 'ENGL', '2130', '[]');
    INSERT INTO course (code, subject, number, prereq_text, prereq_parsed) VALUES
      ('FIN 3110', 'FIN', '3110', 'ENGL 2130 or PSYC 3090', '["ENGL 2130", "PSYC 3090"]');
    INSERT INTO plan_item (group_id, kind, course_code, slot_type, credits, footnote_refs, ordering)
      VALUES (2, 'fixed_course', 'STAT 2300', NULL, 3, '[3]', 6);
    INSERT INTO footnote (program_id, number, text) VALUES
      (2, 3, 'Students planning to major in Accounting should take STAT 2300. All other students should select from ANTH 2010, PSYC 2010, or SOC 2010 to fulfill a general education social science requirement.');
    INSERT INTO advisor_course (program, slot_type, code, action, note) VALUES
      ('${PB}', 'Social Science Requirement', 'STAT 2300', 'deny',
       'registrar files STAT 2300 under DEPARTMENTAL MATHEMATICS');
    INSERT INTO gen_ed_category (catalog_year_id, name, allowed_courses, subcategories) VALUES
      (2, 'Global Challenges', '["HIST 3210"]', NULL);
  `);
  db.close();
}

const { writeScheduleDb } = await import("../src/clemson-schedule-db.ts");
const sec = (crn: string, course: string, codes: string[]) => ({
  term: "202701",
  termDescription: "Spring 2027",
  crn,
  subjectCourse: course,
  section: "001",
  title: course,
  campus: null,
  scheduleType: null,
  instructionalMethod: null,
  partOfTerm: "1",
  crossList: null,
  creditHours: 3,
  enrollment: 0,
  maxEnrollment: 20,
  seatsAvailable: 20,
  waitCount: 0,
  waitCapacity: 0,
  open: true,
  meetings: [],
  instructors: [],
  attributes: codes.map((code) => ({ code, description: `${code} name` })),
});
writeScheduleDb({
  term: "202701",
  termDescription: "Spring 2027",
  fetchedAt: "2026-12-02T00:00:00Z",
  sectionCount: 8,
  sections: [
    sec("1", "PHIL1010", ["NONL"]),
    sec("2", "ENGL2120", ["LIT"]),
    sec("3", "MKT3030", []),
    sec("4", "HIST3210", ["GLCH"]),
    sec("5", "ANTH2010", ["SOSC"]),
    { ...sec("6", "ENGL2130", ["LIT"]), seatsAvailable: 50 },
    sec("7", "STAT2300", []),
    sec("8", "ENSP2000", []),
  ],
});

const { checkCourseRequirements } =
  await import("../src/mcp-tools/check-course-requirements.ts");
const { findRequirementSections } =
  await import("../src/mcp-tools/clemson-advising.ts");
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const text = (r: CallToolResult) => (r.content[0] as { text: string }).text;
async function ccr(args: Record<string, unknown>) {
  const r = (await checkCourseRequirements.handler(args)) as CallToolResult;
  assert.equal(r.isError, undefined, text(r));
  return JSON.parse(text(r));
}
async function frs(args: Record<string, unknown>) {
  return (await findRequirementSections.handler({
    term: "202701",
    completed_courses: [],
    ...args,
  })) as CallToolResult;
}
const ruleOf = (b: any, id: string) =>
  b.courses[0].counts_for.find((r: any) => r.id === id);

// --- Six minors -------------------------------------------------------------

test("a choose-from group says how many of how many, not 'one of N needed'", async () => {
  const b = await ccr({ courses: ["COMM 1500"], program: GC });
  const r = ruleOf(b, "24-0");
  assert.doesNotMatch(r.choose, /one of \d+ needed/);
  assert.match(r.choose, /2 of the 2/);
});

test("a class-unit requirement reports no credit total, not 0", async () => {
  const r = await frs({ requirement: "Marketing Elective", program: GC });
  assert.equal(r.isError, undefined, text(r));
  const b = JSON.parse(text(r));
  assert.notEqual(b.total_credits_required, 0);
  assert.equal(b.registrar_requirement.unit, "classes");
});

test("a minimum grade is named in the answer", async () => {
  const b = await ccr({ courses: ["GC 4400"], program: MG });
  const r = ruleOf(b, "1");
  assert.equal(r.min_grade, "C");
  assert.match(r.reason, /minimum grade C/);
});

test("a term given in words is resolved; an unreadable one is an error", async () => {
  const b = await ccr({
    courses: ["PHIL 1010"],
    program: GC,
    term: "Spring 2027",
  });
  assert.equal(b.courses[0].tags_from, "banner 202701");
  const bad = (await checkCourseRequirements.handler({
    courses: ["PHIL 1010"],
    term: "Spring 20x7",
  })) as CallToolResult;
  assert.equal(bad.isError, true);
});

test("Degree Works rules not held: find-requirement-sections says so", async () => {
  const r = await frs({ requirement: "Specialty Widgets", program: PB });
  assert.equal(r.isError, true);
  assert.match(text(r), /No Degree Works rules are held for Pre-Business/);
});

test("caller tags count in any case", async () => {
  const b = await ccr({
    courses: ["MKT 3030"],
    program: GC,
    attributes: { "MKT 3030": ["nonl"] },
  });
  assert.equal(ruleOf(b, "31").verdict, "yes");
});

// --- Logic review: catalog fallbacks ------------------------------------------

test("Pre-Business is answered from the catalog when Degree Works is not held", async () => {
  const b = await ccr({ courses: ["ANTH 2010", "HIST 3210", "ECON 2110"], program: PB });
  assert.equal(b.rules_from, "catalog");
  const by = (code: string) => b.courses.find((c: any) => c.course === code);
  const yes = (code: string, label: string) =>
    by(code).counts_for.find((r: any) => r.label === label)?.verdict;
  assert.equal(yes("ANTH 2010", "Social Science Requirement"), "yes");
  assert.equal(yes("HIST 3210", "Global Challenges Requirement"), "yes");
  assert.equal(yes("ECON 2110", "Required course ECON 2110"), "yes");
  assert.match(b._note, /catalog/i);
});

test("a catalog year before Degree Works exports answers from its plan", async () => {
  const b = await ccr({
    courses: ["ENGL 2120"],
    program: GC,
    catalog_year: "2022-2023",
  });
  const lit = b.courses[0].counts_for.find(
    (r: any) => r.label === "Arts and Humanities (Literature) Requirement",
  );
  assert.equal(lit.verdict, "yes");
});

test("find-requirement-sections fills a pre-export year's gen-ed plan slot by tag", async () => {
  const r = await frs({
    requirement: "Arts and Humanities (Literature) Requirement",
    program: GC,
    catalog_year: "2022-2023",
  });
  assert.equal(r.isError, undefined, text(r));
  const b = JSON.parse(text(r));
  assert.ok(b.courses.some((c: any) => c.course === "ENGL 2120"));
});

// Chip: courses that satisfy future prereqs matter most for graduating on
// time, so one that unlocks the program's later courses outranks open seats.
test("a course that unlocks later program courses ranks above one with more seats", async () => {
  const r = await frs({
    requirement: "Arts and Humanities (Literature) Requirement",
    program: GC,
    catalog_year: "2022-2023",
  });
  const b = JSON.parse(text(r));
  assert.deepEqual(
    b.courses.map((c: any) => c.course),
    ["ENGL 2120", "ENGL 2130"],
  );
  // GC 2400 is a link in the chain, not a planned course: not counted.
  assert.deepEqual(b.courses[0].unlocks, ["GC 3400"]);
  assert.equal("unlocks" in b.courses[1], false);
});

test("a completed program course is not counted as unlocked", async () => {
  const r = await frs({
    requirement: "Arts and Humanities (Literature) Requirement",
    program: GC,
    catalog_year: "2022-2023",
    completed_courses: ["GC 3400"],
  });
  const b = JSON.parse(text(r));
  assert.deepEqual(
    b.courses.map((c: any) => c.course),
    ["ENGL 2130", "ENGL 2120"],
  );
  assert.equal(b.courses.some((c: any) => "unlocks" in c), false);
});

test("the plan's slot name reaches Degree Works' own rule where it is held", async () => {
  const r = await frs({
    requirement: "Global Challenges Requirement",
    program: GC,
    catalog_year: "2025-2026",
  });
  assert.equal(r.isError, undefined, text(r));
  const b = JSON.parse(text(r));
  assert.match(b.registrar_requirement.label, /GENERAL EDUCATION - Global Challenges/);
  assert.ok(b.courses.some((c: any) => c.course === "HIST 3210"));
});

// Logic review: find-course-in-program called a course's absence from the
// plan "authoritative" while Degree Works' rules admit it (HUM 3060, GC).
test("find-course-in-program reports what the rules admit, not an authoritative absence", async () => {
  const { findCourseInProgram } = await import("../src/mcp-tools/catalog.ts");
  const r = (await findCourseInProgram.handler({
    course: "HIST 3210",
    program: GC,
    catalog_year: "2025-2026",
  })) as CallToolResult;
  assert.equal(r.isError, undefined, text(r));
  const b = JSON.parse(text(r));
  assert.equal(b.found, false);
  assert.ok(
    b.can_count_for.some(
      (x: any) => /Global Challenges/.test(x.label) && x.verdict === "yes",
    ),
  );
  assert.doesNotMatch(b._note, /authoritative/);
});

// Logic review: 116 Spring 2027 courses Banner offers are missing from the
// catalog database, so get-course and get-course-details said "no such
// course". The schedule snapshot knows their title, credits and tags.
test("get-course falls back to what Banner's schedule says of a course the catalog lacks", async () => {
  const { getCourse } = await import("../src/mcp-tools/catalog.ts");
  const r = (await getCourse.handler({ course: "HIST 3210" })) as CallToolResult;
  const b = JSON.parse(text(r));
  assert.equal(b.found, false);
  assert.equal(b.in_schedule.term, "202701");
  assert.deepEqual(b.in_schedule.tags, ["GLCH"]);
  assert.equal(b.in_schedule.credit_hours, 3);
});

test("get-course-details answers a scheduled course the catalog lacks instead of erroring", async () => {
  const { getCourseDetails } = await import("../src/mcp-tools/core-search.ts");
  const r = (await getCourseDetails.handler({
    course_code: "HIST 3210",
  })) as CallToolResult;
  assert.equal(r.isError, undefined, text(r));
  const b = JSON.parse(text(r));
  assert.equal(b.in_catalog, false);
  assert.equal(b.in_schedule.title, "HIST3210");
});

test("a course in neither the catalog nor any schedule is still an error", async () => {
  const { getCourseDetails } = await import("../src/mcp-tools/core-search.ts");
  const r = (await getCourseDetails.handler({
    course_code: "ZZZ 1234",
  })) as CallToolResult;
  assert.equal(r.isError, true);
});

// Logic review: get-gen-ed answered one catalog year's lists and said the
// answer never varies by program. Courses tagged now count (Chip), and a
// program can narrow a gen-ed (GC: a 3000-level Global Challenges course).
test("get-gen-ed names courses tagged now that the year's list lacks, and the program's own gen-ed rules", async () => {
  const { genEd } = await import("../src/mcp-tools/catalog.ts");
  const r = (await genEd.handler({
    catalog_year: "2025-2026",
    program: GC,
  })) as CallToolResult;
  assert.equal(r.isError, undefined, text(r));
  const b = JSON.parse(text(r));
  assert.equal(b.tagged_now.term, "202701");
  assert.deepEqual(b.tagged_now.areas.NONL.not_on_list, ["PHIL 1010"]);
  assert.deepEqual(b.tagged_now.areas.GLCH.not_on_list, []);
  const glch = b.program_rules.find((x: any) => /#2 -3000 level/.test(x.label));
  assert.ok(glch.accepts.some((a: string) => /GLCH course numbered 3000–4999/.test(a)));
});

// --- Final review (2026-12-02) -----------------------------------------------

// C1: a program whose Degree Works rules are held is never widened to "any
// tagged course" — Accounting's Social Science is ANTH/PSYC/SOC 2010 only.
test("a held program's gen-ed slot never falls back to any tagged course", async () => {
  const r = await frs({
    requirement: "Social Science Requirement",
    program: GC,
    catalog_year: "2025-2026",
  });
  assert.equal(r.isError, true, text(r));
});

// Final review minor, re-graded: a gen-ed area the program's plan has no
// slot for is not answered with every tagged course.
test("an area the program's plan has no slot for is not answered", async () => {
  const r = await frs({
    requirement: "Arts and Humanities (Literature)",
    program: PB,
  });
  assert.equal(r.isError, true, text(r));
});

// I4: an answer built from tags names its source truthfully.
test("a tag-built answer does not claim Degree Works as its source", async () => {
  const r = await frs({
    requirement: "Arts and Humanities (Literature) Requirement",
    program: GC,
    catalog_year: "2022-2023",
  });
  const b = JSON.parse(text(r));
  assert.doesNotMatch(b._source, /Degree Works rules/);
  assert.match(b._source, /tag/);
});

// I1: a course the rule's own wording excludes is not a yes.
test("a catalog rule's 'may not be used' course is excluded by name", async () => {
  const b = await ccr({ courses: ["ENSP 2000"], program: PB });
  const r = b.courses[0].counts_for.find(
    (x: any) => x.label === "Science and Technology in Society Requirement",
  );
  assert.equal(r.verdict, "no");
});

// I2: a plan slot with no course list is a maybe, never silence.
test("a plan slot the catalog gives no course list for is a maybe", async () => {
  const b = await ccr({ courses: ["BIOL 1030"], program: PB });
  const r = b.courses[0].counts_for.find(
    (x: any) => x.label === "Natural Science Requirement",
  );
  assert.equal(r.verdict, "maybe");
  assert.match(r.reason, /lists no courses here/);
  const { findCourseInProgram } = await import("../src/mcp-tools/catalog.ts");
  const f = JSON.parse(
    text(
      (await findCourseInProgram.handler({
        course: "BIOL 1030",
        program: PB,
        catalog_year: "2025-2026",
      })) as CallToolResult,
    ),
  );
  assert.doesNotMatch(f._note, /no requirement of the program admits/);
  assert.match(f._note, /may count/);
});

// I3: one of several either-or prerequisites does not "unlock" a course.
test("an either-or prerequisite does not count as unlocking", async () => {
  const r = await frs({
    requirement: "Arts and Humanities (Literature) Requirement",
    program: GC,
    catalog_year: "2022-2023",
  });
  const b = JSON.parse(text(r));
  const e2130 = b.courses.find((c: any) => c.course === "ENGL 2130");
  assert.equal("unlocks" in e2130, false);
});

// Chip (2026-12-02): "How is this a question" — STAT 2300 does not count for
// Pre-Business Social Science (advisor deny, 2026-08-25: the registrar files
// it under Departmental Mathematics), yet find-requirement-sections listed
// it while check-course-requirements said no. One answer, from one rule.
test("find-requirement-sections honours the advisor exclusion list", async () => {
  const r = await frs({ requirement: "Social Science Requirement", program: PB });
  assert.equal(r.isError, undefined, text(r));
  const codes = JSON.parse(text(r)).courses.map((c: any) => c.course);
  assert.ok(codes.includes("ANTH 2010"));
  assert.ok(!codes.includes("STAT 2300"));
  const b = await ccr({ courses: ["STAT 2300"], program: PB });
  const ss = b.courses[0].counts_for.find(
    (x: any) => x.label === "Social Science Requirement",
  );
  assert.equal(ss.verdict, "no");
});

test("find-requirement-sections drops a course the rule's wording rules out", async () => {
  const r = await frs({
    requirement: "Science and Technology in Society Requirement",
    program: PB,
  });
  assert.equal(r.isError, undefined, text(r));
  const codes = JSON.parse(text(r)).courses.map((c: any) => c.course);
  assert.ok(!codes.includes("ENSP 2000"));
});

// Chip: "do all the open items" — Pre-Business lists STAT 2300 and ACCT
// 2010 as plan courses, but their footnotes make them required only for
// students planning to major in Accounting.
test("a plan course its footnote limits to one major says so", async () => {
  const b = await ccr({ courses: ["STAT 2300"], program: PB });
  const labels = b.courses[0].counts_for.map((x: any) => x.label);
  assert.ok(
    labels.includes(
      "Required course STAT 2300 (for students planning to major in Accounting)",
    ),
    JSON.stringify(labels),
  );
});

test("find-requirement-sections names the tags its sections carry", async () => {
  const r = await frs({
    requirement: "Arts and Humanities (Literature) Requirement",
    program: GC,
    catalog_year: "2022-2023",
  });
  const b = JSON.parse(text(r));
  assert.equal(b.attribute_names.LIT, "LIT name");
});

// Chip (2026-12-02): double counting by layer. Each answer names its layer,
// and the rule for the catalog year travels with the answer.
test("check-course-requirements names each requirement's layer and the year's double-counting rule", async () => {
  const b = await ccr({ courses: ["AS 1090"], program: GC, catalog_year: "2025-2026" });
  const c = b.courses[0];
  const oral = c.counts_for.find((x: any) => x.id === "24-1");
  const mkt = c.counts_for.find((x: any) => x.id === "40");
  assert.equal(oral.layer, "gen-ed");
  assert.equal(mkt.layer, "major");
  assert.equal(oral.shared, true);
  assert.match(b.double_counting, /at most two requirements/);
  assert.match(b.double_counting, /2025-2026/);
});
