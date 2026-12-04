// find-requirement-sections for any Degree Works requirement (2026-12-02):
// "find a Literature class next term". A catalog slot name keeps today's
// path exactly; any other name is looked up among the program's Degree Works
// rules and filled with the term's sections whose course can count.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

import { catalogFixtureDdl } from "./_catalog-fixture-ddl.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "frs-registrar-"));
process.env.STATE_DIR = TMP;
process.env.CATALOG_DB = path.join(TMP, "catalog.db");
fs.cpSync(
  path.join(HERE, "fixtures", "dw-whatif"),
  path.join(TMP, "registrar"),
  {
    recursive: true,
  },
);
fs.mkdirSync(path.join(TMP, "clemson"), { recursive: true });

const TERM = "202701";
const PROGRAM = "Graphic Communications, BS";
const SLOT = "GC Technical";
{
  const db = new Database(process.env.CATALOG_DB);
  db.exec(
    catalogFixtureDdl(
      "catalog_year",
      "program",
      "requirement_rule",
      "requirement_rule_effective",
      "course",
      "gen_ed_category",
      "academic_regulation",
    ),
  );
  db.exec(`
    INSERT INTO catalog_year (id, label, catoid) VALUES (1, '2025-2026', 46);
    INSERT INTO academic_regulation (catalog_year_id, section, text)
      VALUES (1, 'Double-Counting of Coursework', 'Courses may double-count.');
    INSERT INTO program (id, catalog_year_id, poid, name, kind)
      VALUES (1, 1, 501, '${PROGRAM}', 'major');
    INSERT INTO requirement_rule (program_id, slot_type, rule) VALUES
      (1, '${SLOT}', '{"slot_type":"${SLOT}","total_credits":6,"explicit_courses":["GC 4070"],"raw_text":"t"}');
    INSERT INTO course (code, subject, number, title, description) VALUES
      ('HIST 3210', 'HIST', '3210', 'History of Printing', 'The printing press and the book trade.'),
      ('MKT 3030', 'MKT', '3030', 'Global Marketing', 'Selling across borders.');
  `);
  db.close();
}

const { writeScheduleDb } = await import("../src/clemson-schedule-db.ts");
const sec = (crn: string, course: string, codes: string[]) => ({
  term: TERM,
  termDescription: "Spring 2027",
  crn,
  subjectCourse: course,
  section: "001",
  title: course,
  campus: "Main",
  scheduleType: "Lecture",
  instructionalMethod: null,
  partOfTerm: "1",
  crossList: null,
  creditHours: 3,
  enrollment: 1,
  maxEnrollment: 20,
  seatsAvailable: 19,
  waitCount: 0,
  waitCapacity: 0,
  open: true,
  meetings: [],
  instructors: [],
  attributes: codes.map((code) => ({ code, description: null })),
});
writeScheduleDb({
  term: TERM,
  termDescription: "Spring 2027",
  fetchedAt: "2026-12-02T00:00:00Z",
  sectionCount: 68,
  sections: [
    sec("11", "ENGL2120", ["LIT", "CCA"]),
    sec("12", "PHIL1010", ["NONL"]),
    sec("13", "GC4070", []),
    sec("14", "COMM1500", []),
    sec("15", "AS1090", []),
    sec("16", "MKT3030", ["GLCH"]),
    sec("17", "HIST3210", ["GLCH"]),
    sec("18", "PKSC4500", []),
    // 61 courses that can count for MAJOR REQUIREMENT I (ECON 3160:4999):
    // more than the old 60-course refusal.
    ...Array.from({ length: 61 }, (_, i) =>
      sec(`9${String(i).padStart(3, "0")}`, `ECON${3160 + i}`, []),
    ),
  ],
});

const { findRequirementSections } =
  await import("../src/mcp-tools/clemson-advising.ts");
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const text = (r: CallToolResult) => (r.content[0] as { text: string }).text;
async function call(requirement: string, extra: Record<string, unknown> = {}) {
  return (await findRequirementSections.handler({
    requirement,
    program: PROGRAM,
    term: TERM,
    completed_courses: [],
    ...extra,
  })) as CallToolResult;
}
async function ok(requirement: string, extra: Record<string, unknown> = {}) {
  const r = await call(requirement, extra);
  assert.equal(r.isError, undefined, text(r));
  return JSON.parse(text(r));
}
const courses = (b: { sections: { subjectCourse: string }[] }) =>
  [
    ...new Set(b.sections.map((s) => s.subjectCourse.replace(/\s/g, ""))),
  ].sort();

test("a gen-ed requirement by name returns the term's sections that can count", async () => {
  const b = await ok("Arts and Humanities (Literature)");
  assert.deepEqual(courses(b), ["ENGL2120"]);
  assert.equal(b.registrar_requirement.id, "17");
  assert.equal(b.registrar_requirement.unit, "credits");
  assert.match(b._source, /Degree Works/);
});

test("a catalog slot name answers exactly as before", async () => {
  const b = await ok(SLOT);
  assert.deepEqual(courses(b), ["GC4070"]);
  assert.equal("registrar_requirement" in b, false);
});

test("a group option, and the group itself, each fill from their own courses", async () => {
  assert.deepEqual(courses(await ok("-AS Cluster")), ["AS1090"]);
  assert.deepEqual(courses(await ok("Oral Communication")), [
    "AS1090",
    "COMM1500",
  ]);
});

test("a Degree Works id works as the name", async () => {
  assert.deepEqual(courses(await ok("21-1")), ["HIST3210", "MKT3030"]);
});

// The catalog slot list in this message is covered by
// find-requirement-sections.test.ts with an injected slot reader.
test("an unknown name lists the Degree Works requirements", async () => {
  const r = await call("Underwater Basketweaving");
  assert.equal(r.isError, true);
  assert.match(text(r), /Unknown requirement "Underwater Basketweaving"/);
  assert.match(
    text(r),
    /Degree Works requirements: .*Arts and Humanities \(Literature\)/,
  );
});

test("a name matching two different requirements asks which", async () => {
  const r = await call("Arts and Humanities");
  assert.equal(r.isError, true);
  assert.match(text(r), /more than one Degree Works requirement/);
});

// Final review, Important 2: maybe_count counts only real unknowns, not
// every offered course that lacks the tag (3,155 for Literature live).
test("maybe_count leaves out courses whose tags are known", async () => {
  const b = await ok("Arts and Humanities (Literature)");
  assert.equal(b.registrar_requirement.maybe_count, 0);
});

// --- Task 3: open rules, no size refusal -------------------------------------
test("an open rule answers in one line without subjects", async () => {
  const b = await ok("Required Electives");
  assert.equal(b.open_rule, true);
  assert.match(b.accepts, /0001–4999/);
  assert.match(b.accepts, /5000–6999/);
  assert.equal("sections" in b, false);
});

test("an open rule with subjects lists those courses", async () => {
  const b = await ok("Required Electives", { subjects: ["GC"] });
  assert.equal("open_rule" in b, false);
  assert.deepEqual(courses(b), ["GC4070"]);
});

test("days alone keep the one-line answer and ask for a subject", async () => {
  const b = await ok("Required Electives", { exclude_days: ["M"] });
  assert.equal(b.open_rule, true);
  assert.match(b.next, /subject/);
});

test("more than 60 qualifying courses is ranked, not refused", async () => {
  const b = await ok("MAJOR REQUIREMENT I");
  assert.equal(b.courses.length, 12);
  assert.equal(b.more, 49);
});

// --- Task 4: counts twice ------------------------------------------------------
const entry = (b: any, code: string) =>
  b.courses.find((c: any) => c.course === code);

test("a course that also counts for a major rule ranks first under a shared requirement", async () => {
  const b = await ok("21-1");
  assert.equal(b.courses[0].course, "MKT 3030");
  assert.deepEqual(entry(b, "MKT 3030").also_counts_for, [
    "Marketing Elective (3 Cr)",
  ]);
  // HIST 3210 also fits only the open Required Electives: not "counts twice".
  assert.equal("also_counts_for" in entry(b, "HIST 3210"), false);
});

test("an answer with also_counts_for quotes and links that year's policy", async () => {
  const b = await ok("21-1");
  assert.deepEqual(b.double_counting_policy, {
    section: "Double-Counting of Coursework",
    text: "Courses may double-count.",
    catalog: "https://catalog.clemson.edu/content.php?catoid=46&navoid=1771",
  });
});

test("the major rule shows the shared gen-ed it also counts for", async () => {
  const b = await ok("Marketing Elective");
  // Both Global Challenges options admit it; named once, by their Subset.
  assert.deepEqual(entry(b, "MKT 3030").also_counts_for, [
    "GENERAL EDUCATION - Global Challenges (6 Cr)",
  ]);
});

// Chip (2026-12-02): double counting goes by layer, not by Degree Works'
// shareable marks. A gen-ed course may also meet a major requirement (the
// catalog's Double-Counting of Coursework Policy), so AS 1090 — Oral
// Communication's AS Cluster and the Marketing Elective — counts for both.
test("a gen-ed and a major requirement share a course whatever Degree Works marks", async () => {
  const b = await ok("-AS Cluster");
  assert.deepEqual(entry(b, "AS 1090").also_counts_for, [
    "Marketing Elective (3 Cr)",
  ]);
});

test("two requirements in the same layer never count one course twice", async () => {
  // The Literature and Global Challenges rules are both gen-ed: a course
  // tagged for both would still fill only one.
  const b = await ok("Marketing Elective");
  for (const c of b.courses)
    for (const label of c.also_counts_for ?? [])
      assert.doesNotMatch(label, /Required Electives|MAJOR REQUIREMENT/);
});

test("a catalog slot answer carries no also_counts_for", async () => {
  const b = await ok("GC Technical");
  for (const c of b.courses) assert.equal("also_counts_for" in c, false);
  assert.equal("double_counting_policy" in b, false);
});

test("the other option of the same shared Subset is not 'counts twice'", async () => {
  // HIST 3210 fits both Global Challenges options (#1 and #2), which are
  // alternatives inside one shared Subset, not a second count.
  const b = await ok("21-1");
  assert.equal("also_counts_for" in entry(b, "HIST 3210"), false);
});

// --- final review fixes ------------------------------------------------------
test("a Degree Works requirement with an unmatched subject says so and echoes it", async () => {
  const b = await ok("Arts and Humanities (Literature)", { subjects: ["ZZZ"] });
  assert.match(b.note, /No course of this requirement is in ZZZ/);
  assert.deepEqual(b.applied_constraints.subjects, ["ZZZ"]);
});

test("an open rule names the courses it excludes", async () => {
  const b = await ok("Required Electives");
  assert.match(b.accepts, /except MGT 2010, FIN 3060/);
  assert.doesNotMatch(b.next, /^Any such course counts/);
});

test("a concentration's requirement fills from its own courses", async () => {
  const b = await ok("Advanced Finishing", { concentration: "Test Printing" });
  assert.deepEqual(courses(b), ["PKSC4500"]);
  assert.equal(b.registrar_requirement.concentration.code, "E901");
});

test("a concentration's requirement asked without one names those held", async () => {
  const r = await call("Advanced Finishing");
  assert.equal(r.isError, true);
  assert.match(text(r), /concentration: .*Test Printing/);
});

test("a concentration not held is an error naming those held", async () => {
  const r = await call("Advanced Finishing", { concentration: "Packaging" });
  assert.equal(r.isError, true);
  assert.match(text(r), /Held: .*Test Printing/);
});

// One front door (Chip, 2026-12-04): no program needed when the answer
// does not depend on one, or when only one program has the requirement.
async function noProgram(requirement: string) {
  return (await findRequirementSections.handler({
    requirement,
    term: TERM,
  })) as CallToolResult;
}

test("a gen-ed area without a program answers from Banner's tags, for any major", async () => {
  const r = await noProgram("Global Challenges");
  assert.equal(r.isError, undefined, text(r));
  const b = JSON.parse(text(r));
  assert.equal(b.program, null);
  assert.deepEqual(courses(b), ["HIST3210", "MKT3030"]);
  assert.match(b.applies_to, /any major/i);
});

test("a requirement only one program has names that program and says so", async () => {
  const r = await noProgram("GC Technical");
  assert.equal(r.isError, undefined, text(r));
  const b = JSON.parse(text(r));
  assert.equal(b.program, PROGRAM);
  assert.equal(b.program_inferred, true);
  assert.deepEqual(courses(b), ["GC4070"]);
});

test("a requirement no program has still asks for the program", async () => {
  const r = await noProgram("Underwater Basketweaving");
  assert.equal(r.isError, true);
  assert.match(text(r), /program is required/);
});

test("query narrows the requirement's courses to those about the topic", async () => {
  const b = await ok("Global Challenges", { query: "printing" });
  assert.deepEqual(courses(b), ["HIST3210"]);
  assert.equal(b.applied_constraints.query, "printing");
});

// Review 2026-12-04, finding 2: a short list is read whole — never "no
// course is about X" when the words just did not match.
test("a query that matches no course's words keeps a short list whole and says so", async () => {
  const b = await ok("Global Challenges", { query: "basketweaving" });
  assert.deepEqual(courses(b), ["HIST3210", "MKT3030"]);
  assert.match(b.note, /uses the words "basketweaving"/);
  assert.doesNotMatch(b.note, /is about/);
});

// Finding 6: the subjects note fires only when subjects emptied the list.
test("subjects that hold courses never get a 'no course is in' note", async () => {
  const b = await ok("Global Challenges", {
    subjects: ["HIST"],
    query: "basketweaving",
  });
  assert.doesNotMatch(b.note ?? "", /No course of this requirement is in/);
});

// Finding 7: the any-major path echoes what it applied.
test("the any-major answer echoes subjects and query", async () => {
  const r = (await findRequirementSections.handler({
    requirement: "Global Challenges",
    term: TERM,
    subjects: ["HIST"],
    query: "printing",
  })) as CallToolResult;
  const b = JSON.parse(text(r));
  assert.deepEqual(b.applied_constraints.subjects, ["HIST"]);
  assert.equal(b.applied_constraints.query, "printing");
});

// Finding 5: only the area's own name goes to the any-major answer.
test("a name that merely contains an area's word is not answered for any major", async () => {
  const r = await noProgram("literature elective");
  if (!r.isError) assert.equal(JSON.parse(text(r)).applies_to, undefined);
});

test("a loose program name resolves and the answer says how it was read", async () => {
  const b = await ok(SLOT, { program: "graphic communications" });
  assert.equal(b.program, PROGRAM);
  assert.match(
    b.program_note,
    /"graphic communications" was read as Graphic Communications, BS/,
  );
});
