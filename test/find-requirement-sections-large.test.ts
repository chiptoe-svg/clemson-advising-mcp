// Large requirement answers (Chip, 2026-12-02): never drop a course without
// saying so. A course with more than 15 sections is summarised with a few of
// its sections; `subjects` narrows any requirement first.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

import { catalogFixtureDdl } from "./_catalog-fixture-ddl.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "frs-large-"));
process.env.STATE_DIR = TMP;
process.env.CATALOG_DB = path.join(TMP, "catalog.db");
fs.mkdirSync(path.join(TMP, "clemson"), { recursive: true });

const TERM = "202701";
const PROGRAM = "Graphic Communications, BS";
export const SLOT = "Big Slot";
const COURSES = ["ENGL 2120", "SPAN 3040", "GC 4070"];
const MANY = Array.from({ length: 14 }, (_, i) => `HIST ${1001 + i}`);
{
  const db = new Database(process.env.CATALOG_DB);
  db.exec(
    catalogFixtureDdl(
      "catalog_year",
      "program",
      "requirement_rule",
      "requirement_rule_effective",
      "course",
    ),
  );
  db.exec(`
    INSERT INTO catalog_year (id, label, catoid) VALUES (1, '2025-2026', 46);
    INSERT INTO program (id, catalog_year_id, poid, name, kind)
      VALUES (1, 1, 501, '${PROGRAM}', 'major');
    INSERT INTO requirement_rule (program_id, slot_type, rule) VALUES
      (1, '${SLOT}', '${JSON.stringify({ slot_type: SLOT, total_credits: 3, explicit_courses: COURSES, raw_text: "t" })}'),
      (1, 'Many Slot', '${JSON.stringify({ slot_type: "Many Slot", total_credits: 3, explicit_courses: MANY, raw_text: "t" })}');
  `);
  db.close();
}

const { writeScheduleDb } = await import("../src/clemson-schedule-db.ts");
const sec = (crn: string, course: string, days: string, seats: number) => ({
  term: TERM,
  termDescription: "Spring 2027",
  crn,
  subjectCourse: course,
  section: crn.slice(-3),
  title: course,
  campus: "Main",
  scheduleType: "Lecture",
  instructionalMethod: null,
  partOfTerm: "1",
  crossList: null,
  creditHours: 3,
  enrollment: 20 - seats,
  maxEnrollment: 20,
  seatsAvailable: seats,
  waitCount: 0,
  waitCapacity: 0,
  open: seats > 0,
  meetings: [
    {
      days,
      beginTime: "0900",
      endTime: "0950",
      building: "Daniel",
      room: "101",
      roomCapacity: null,
      startDate: null,
      endDate: null,
      type: "Class",
    },
  ],
  instructors: [],
  attributes: [],
});
const sections = [
  // ENGL 2120: 20 sections, all MWF, 2 with open seats.
  ...Array.from({ length: 20 }, (_, i) =>
    sec(
      `10${String(i).padStart(3, "0")}`,
      "ENGL2120",
      "MWF",
      i < 2 ? 5 - i : 0,
    ),
  ),
  sec("20001", "SPAN3040", "TR", 3),
  sec("30001", "GC4070", "TR", 0),
  ...MANY.map((c, i) =>
    sec(`4${String(i).padStart(4, "0")}`, c.replace(" ", ""), "TR", i),
  ),
];
writeScheduleDb({
  term: TERM,
  termDescription: "Spring 2027",
  fetchedAt: "2026-12-02T00:00:00Z",
  sectionCount: sections.length,
  sections,
});

const { findRequirementSections } =
  await import("../src/mcp-tools/clemson-advising.ts");
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const text = (r: CallToolResult) => (r.content[0] as { text: string }).text;
export async function ask(extra: Record<string, unknown> = {}) {
  const r = (await findRequirementSections.handler({
    requirement: SLOT,
    program: PROGRAM,
    term: TERM,
    completed_courses: [],
    ...extra,
  })) as CallToolResult;
  assert.equal(r.isError, undefined, text(r));
  return JSON.parse(text(r));
}
const entry = (b: any, code: string) =>
  b.courses.find((c: any) => c.course === code);

test("a course with more than 15 sections is summarised, not omitted", async () => {
  const b = await ask();
  const e = entry(b, "ENGL 2120");
  assert.equal(e.sections_total, 20);
  assert.equal(e.open_sections, 2);
  const shown = b.sections.filter((s: any) => s.subjectCourse === "ENGL2120");
  assert.equal(shown.length, 5);
  assert.equal(shown[0].seatsAvailable, 5); // most open first
  assert.doesNotMatch(b.note ?? "", /omitted/);
});

test("subjects narrows the requirement, case-insensitively", async () => {
  const b = await ask({ subjects: ["engl"] });
  assert.deepEqual(
    b.courses.map((c: any) => c.course),
    ["ENGL 2120"],
  );
});

test("an unknown subject gives an empty answer that names it", async () => {
  const b = await ask({ subjects: ["ZZZ"] });
  assert.deepEqual(b.sections, []);
  assert.match(b.note, /ZZZ/);
});

test("a busy course none of whose sections fit is not listed", async () => {
  const b = await ask({ exclude_days: ["M"] });
  assert.equal(entry(b, "ENGL 2120"), undefined);
  assert.ok(entry(b, "SPAN 3040"));
});

// --- Task 2: rank, page, facet ---------------------------------------------
test("a large answer lists the top 12 courses, says how many more, and breaks them down", async () => {
  const b = await ask({ requirement: "Many Slot" });
  assert.equal(b.courses.length, 12);
  assert.equal(b.more, 2);
  assert.deepEqual(b.by_subject, { HIST: 14 });
  // Most open seats first among equals; sections only for the listed page.
  assert.equal(b.courses[0].course, "HIST 1014");
  assert.equal(new Set(b.sections.map((x: any) => x.subjectCourse)).size, 12);
  assert.equal(b.limit, 12);
  assert.equal(b.offset, 0);
});

test("offset pages on; past the end is an empty page, not an error", async () => {
  const next = await ask({ requirement: "Many Slot", offset: 12 });
  assert.equal(next.courses.length, 2);
  assert.equal(next.more, 0);
  assert.equal("by_subject" in next, false);
  const past = await ask({ requirement: "Many Slot", offset: 99 });
  assert.deepEqual(past.courses, []);
  assert.equal(past.more, 0);
});

test("limit is clamped to 30", async () => {
  const b = await ask({ requirement: "Many Slot", limit: 40 });
  assert.equal(b.limit, 30);
  assert.equal(b.courses.length, 14);
});

test("total_matched counts every fitting section, not only those shown", async () => {
  const b = await ask();
  // ENGL 2120 20 + SPAN 3040 1 + GC 4070 1, of which 5 + 1 + 1 are shown.
  assert.equal(b.total_matched, 22);
  assert.equal(b.sections.length, 7);
});
