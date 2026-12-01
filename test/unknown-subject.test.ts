// A subject with no sections in the term is a wrong code, not "nothing fits"
// (Cob_advisor 2026-12-01): the advisor's model guessed "MKTG" for Marketing
// (Clemson's code is MKT), find-alternatives answered "No course can be
// added", and the advisor said there was nothing to add.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "advising-mcp-subject-"));
process.env.STATE_DIR = TMP;

const { writeScheduleDb } = await import("../src/clemson-schedule-db.ts");
const { findAlternatives, searchClasses } =
  await import("../src/mcp-tools/core-search.ts");
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ClemsonTermSnapshot } from "../src/clemson-classes.ts";

const TERM = "202701";
type Section = ClemsonTermSnapshot["sections"][number];
function sec(
  crn: string,
  subjectCourse: string,
  title: string,
  days: string,
  begin: string,
): Section {
  return {
    term: TERM,
    termDescription: "Spring 2027",
    crn,
    subjectCourse,
    section: "001",
    title,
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
    meetings: [
      {
        days,
        beginTime: begin,
        endTime: String(Number(begin) + 115).padStart(4, "0"),
        building: "Godfrey Hall",
        room: "101",
        roomCapacity: null,
        startDate: null,
        endDate: null,
        type: "Class",
      },
    ],
  };
}
const KEPT = "10001";
const sections = [
  sec(KEPT, "GC1010", "Graphic Communications I", "MW", "0800"),
  sec("10002", "MKT4270", "Marketing Research", "TR", "1100"),
  sec("10003", "MKT3010", "Principles of Marketing", "TR", "0800"),
  sec("10004", "MATH1060", "Calculus I", "MWF", "1000"),
  sec("10005", "GC2070", "Imaging", "F", "0900"),
];
writeScheduleDb({
  term: TERM,
  termDescription: "Spring 2027",
  fetchedAt: "2026-12-01T05:00:00.000Z",
  sectionCount: sections.length,
  sections,
});

const text = (res: CallToolResult) => (res.content[0] as { text: string }).text;

test("find-alternatives: an unknown subject is an error naming the close code", async () => {
  const res = await findAlternatives.handler({
    term: TERM,
    current_crns: [KEPT],
    subject: "MKTG",
  });
  assert.equal(res.isError, true, text(res));
  assert.match(text(res), /No section with subject "MKTG" in Spring 2027/);
  assert.match(
    text(res),
    /Did you mean MKT \(Marketing; e\.g\. MKT 3010 Principles of Marketing\)\?/,
  );
  assert.doesNotMatch(text(res), /MATH/);
});

test("find-alternatives: a subject nothing is close to says check the code, no guess", async () => {
  const res = await findAlternatives.handler({
    term: TERM,
    current_crns: [KEPT],
    subject: "ZZZZ",
  });
  assert.equal(res.isError, true, text(res));
  assert.match(text(res), /No section with subject "ZZZZ" in Spring 2027/);
  assert.doesNotMatch(text(res), /Did you mean/);
});

test("find-alternatives: a real subject still answers normally", async () => {
  const res = await findAlternatives.handler({
    term: TERM,
    current_crns: [KEPT],
    subject: "mkt",
  });
  assert.equal(res.isError, undefined, text(res));
  assert.match(JSON.parse(text(res)).summary.text, /can be added/);
});

test("a longer code suggests the subject it starts with", async () => {
  const res = await searchClasses.handler({ term: TERM, subject: "GCOM" });
  assert.equal(res.isError, true, text(res));
  assert.match(
    text(res),
    /Did you mean GC \(Graphic Communications; e\.g\. GC 1010 Graphic Communications I\)\?/,
  );
});

test("search-classes: an unknown subject is an error naming the close code", async () => {
  const res = await searchClasses.handler({ term: TERM, subject: "MKTG" });
  assert.equal(res.isError, true, text(res));
  assert.match(text(res), /No section with subject "MKTG" in Spring 2027/);
  assert.match(text(res), /Did you mean MKT /);
});

test("search-classes: a real subject that the filters empty keeps the absence note", async () => {
  const res = await searchClasses.handler({
    term: TERM,
    subject: "MKT",
    days: "F",
  });
  assert.equal(res.isError, undefined, text(res));
  const body = JSON.parse(text(res));
  assert.equal(body.totalCount, 0);
  assert.match(body.note, /not evidence that none exist/);
});

test("a subject name is accepted and resolves to its code", async () => {
  const fa = await findAlternatives.handler({
    term: TERM,
    current_crns: [KEPT],
    subject: "Marketing",
  });
  assert.equal(fa.isError, undefined, text(fa));
  assert.equal(JSON.parse(text(fa)).subject, "MKT");
  const sc = await searchClasses.handler({ term: TERM, subject: "marketing" });
  assert.equal(sc.isError, undefined, text(sc));
  assert.equal(JSON.parse(text(sc)).totalCount, 2);
});

test("a guess that starts a subject's name is suggested by name", async () => {
  const res = await searchClasses.handler({ term: TERM, subject: "MARKET" });
  assert.equal(res.isError, true, text(res));
  assert.match(text(res), /Did you mean MKT \(Marketing/);
});
