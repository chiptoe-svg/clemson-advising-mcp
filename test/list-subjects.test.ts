// list-subjects (Chip, 2026-12-01): Clemson's subject codes as a lookup, not
// loaded into every session. Every code with its name, or with a term only
// the subjects that have sections that term.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "advising-mcp-subjects-"));
process.env.STATE_DIR = TMP;

const { writeScheduleDb } = await import("../src/clemson-schedule-db.ts");
const { listSubjects } = await import("../src/mcp-tools/core-search.ts");
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ClemsonTermSnapshot } from "../src/clemson-classes.ts";

type Section = ClemsonTermSnapshot["sections"][number];
const sec = (crn: string, subjectCourse: string): Section => ({
  term: "202701",
  termDescription: "Spring 2027",
  crn,
  subjectCourse,
  section: "001",
  title: subjectCourse,
  campus: "Main",
  scheduleType: "Lecture",
  instructionalMethod: null,
  partOfTerm: "1",
  creditHours: 3,
  enrollment: 0,
  maxEnrollment: 20,
  seatsAvailable: 20,
  waitCount: 0,
  waitCapacity: 0,
  open: true,
  instructors: [],
  meetings: [],
});
const sections = [sec("1", "MKT3010"), sec("2", "GC1010"), sec("3", "GC2070")];
writeScheduleDb({
  term: "202701",
  termDescription: "Spring 2027",
  fetchedAt: "2026-12-01T05:00:00.000Z",
  sectionCount: sections.length,
  sections,
});

const body = (res: CallToolResult) => {
  assert.equal(res.isError, undefined, JSON.stringify(res.content));
  return JSON.parse((res.content[0] as { text: string }).text);
};

test("no term: every known subject with its name", async () => {
  const b = body(await listSubjects.handler({}));
  assert.ok(b.count > 100, `count ${b.count}`);
  assert.deepEqual(
    b.subjects.find((s: { code: string }) => s.code === "MKT"),
    { code: "MKT", name: "Marketing" },
  );
});

test("with a term: only the subjects with sections that term", async () => {
  const b = body(await listSubjects.handler({ term: "Spring 2027" }));
  assert.equal(b.term, "202701");
  assert.deepEqual(b.subjects, [
    { code: "GC", name: "Graphic Communications" },
    { code: "MKT", name: "Marketing" },
  ]);
});

test("a term with no snapshot is an error, not an empty list", async () => {
  const res = await listSubjects.handler({ term: "201001" });
  assert.equal(res.isError, true);
});

test("a meta lookup, not core: the advisor loads it only when needed", () => {
  assert.equal(listSubjects.category, "meta");
});
