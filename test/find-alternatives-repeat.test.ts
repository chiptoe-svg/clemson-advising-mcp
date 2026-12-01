// find-alternatives leaves out a course the student already took unless its
// repeat rule leaves room (Cob_advisor 2026-12-01). The rule is read from the
// catalog description; a course that may be repeated stays, with a note.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";

import { catalogFixtureDdl } from "./_catalog-fixture-ddl.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "advising-mcp-alt-repeat-"));
process.env.STATE_DIR = TMP;
process.env.CATALOG_DB = path.join(TMP, "catalog.db");
{
  const cat = new Database(process.env.CATALOG_DB);
  cat.exec(catalogFixtureDdl("course"));
  const add = cat.prepare(
    "INSERT INTO course (code, subject, number, title, credits, description) VALUES (?,?,?,?,?,?)",
  );
  const c = (code: string, credits: string, description: string) => {
    const [s, n] = code.split(" ");
    add.run(code, s, n, code, credits, description);
  };
  c("GC 3460", "3", "Digital imaging. Preq: GC 2070.");
  c(
    "GC 4900",
    "3",
    "Special topics. May be repeated for a maximum of six credits, but only if different topics are covered.",
  );
  c(
    "GC 4990",
    "1-6",
    "Independent study. May be repeated for a maximum of six credits.",
  );
  c(
    "GC 3450",
    "3",
    "Flexography II. May be repeated once for credit with departmental consent.",
  );
  // Review findings: BE 1990-4990, BUS 3700 and HON 1900 wordings.
  c(
    "GC 1990",
    "1-3",
    "Projects. May be taken twice for a maximum of six credits.",
  );
  c(
    "GC 3700",
    "1-2",
    "Seminar. Each course should be repeated once toward the certificate. May be repeated for a maximum of four credits.",
  );
  c("GC 1900", "3", "Honors seminar. Topics vary.");
  cat.close();
}

const { writeScheduleDb } = await import("../src/clemson-schedule-db.ts");
const { findAlternatives } = await import("../src/mcp-tools/core-search.ts");
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ClemsonTermSnapshot } from "../src/clemson-classes.ts";

const TERM = "202608";
type Section = ClemsonTermSnapshot["sections"][number];
function sec(
  crn: string,
  subjectCourse: string,
  days: string,
  begin: string,
  end: string,
): Section {
  return {
    term: TERM,
    termDescription: "Fall 2026",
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
    meetings: [
      {
        days,
        beginTime: begin,
        endTime: end,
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
const KEPT = "80001";
const sections = [
  sec(KEPT, "GC1010", "MW", "0800", "0915"),
  sec("80002", "GC3460", "TR", "0800", "0915"),
  sec("80003", "GC4900", "TR", "1100", "1215"),
  sec("80004", "GC4990", "MW", "1300", "1415"),
  sec("80005", "GC3450", "F", "0900", "1150"),
  sec("80006", "GC1990", "W", "1500", "1550"),
  sec("80007", "GC3700", "R", "1500", "1550"),
  sec("80008", "GC1900", "F", "1300", "1350"),
];
writeScheduleDb({
  term: TERM,
  termDescription: "Fall 2026",
  fetchedAt: "2026-12-01T05:00:00.000Z",
  sectionCount: sections.length,
  sections,
});

const raw = (args: Record<string, unknown>) =>
  findAlternatives.handler({
    term: TERM,
    current_crns: [KEPT],
    subject: "GC",
    ...args,
  });
async function alt(args: Record<string, unknown>) {
  const res: CallToolResult = await raw(args);
  assert.equal(res.isError, undefined, JSON.stringify(res.content));
  return JSON.parse((res.content[0] as { text: string }).text);
}
const unit = (b: any, code: string) =>
  b.courses.find((u: any) => u.course === code);
const taken = (b: any, code: string) =>
  b.summary.already_taken.find((t: any) => t.course === code);

test("a course taken that is not repeatable leaves can_add for already_taken", async () => {
  const b = await alt({ completed_courses: ["GC 3460"] });
  assert.ok(!b.summary.can_add.includes("GC 3460"));
  assert.match(taken(b, "GC 3460").reason, /not repeatable/);
  assert.match(b.summary.text, /already taken: GC 3460/);
});

test("in progress counts as taken", async () => {
  const b = await alt({
    completed_courses: [],
    in_progress_courses: ["GC 3460"],
  });
  assert.ok(!b.summary.can_add.includes("GC 3460"));
});

test("a repeatable course with room stays, with a note and the credits left", async () => {
  const b = await alt({ completed_courses: ["GC 4900"] });
  assert.ok(b.summary.can_add.includes("GC 4900"));
  const t = unit(b, "GC 4900").already_taken;
  assert.equal(t.verdict, "keep");
  assert.equal(t.repeat_credits_left, 3);
  assert.match(t.reason, /different topic/);
  assert.match(b.summary.text, /may be repeated: GC 4900/);
});

test("taken twice at three credits fills a six-credit cap", async () => {
  const b = await alt({ completed_courses: ["GC 4900", "GC 4900"] });
  assert.ok(!b.summary.can_add.includes("GC 4900"));
  assert.match(taken(b, "GC 4900").reason, /6 of 6 repeat credits/);
  assert.equal(taken(b, "GC 4900").repeat_credits_left, 0);
});

test("completed_credits decides a variable-credit course", async () => {
  const full = await alt({
    completed_courses: ["GC 4990"],
    completed_credits: { gc4990: 6 },
  });
  assert.ok(!full.summary.can_add.includes("GC 4990"));
  const room = await alt({
    completed_courses: ["GC 4990"],
    completed_credits: { "GC 4990": 5 },
  });
  assert.ok(room.summary.can_add.includes("GC 4990"));
  assert.equal(unit(room, "GC 4990").already_taken.repeat_credits_left, 1);
});

test("variable credits without completed_credits stay, unconfirmed", async () => {
  const b = await alt({ completed_courses: ["GC 4990"] });
  assert.ok(b.summary.can_add.includes("GC 4990"));
  assert.equal(unit(b, "GC 4990").already_taken.verdict, "unconfirmed");
  assert.match(b.summary.text, /could not be confirmed for GC 4990/);
});

test("consent and the times cap", async () => {
  const once = await alt({ completed_courses: ["GC 3450"] });
  assert.ok(once.summary.can_add.includes("GC 3450"));
  assert.match(unit(once, "GC 3450").already_taken.reason, /consent/);
  const twice = await alt({ completed_courses: ["GC 3450", "GC 3450"] });
  assert.ok(!twice.summary.can_add.includes("GC 3450"));
});

test("exclude_taken: false keeps every course", async () => {
  const b = await alt({ completed_courses: ["GC 3460"], exclude_taken: false });
  assert.ok(b.summary.can_add.includes("GC 3460"));
  assert.equal(b.summary.already_taken, undefined);
});

test("without completed_courses nothing is checked", async () => {
  const b = await alt({});
  assert.ok(b.summary.can_add.includes("GC 3460"));
  assert.equal(b.summary.already_taken, undefined);
});

test("completed_credits must map course codes to numbers", async () => {
  const res = await raw({
    completed_courses: ["GC 4990"],
    completed_credits: { "GC 4990": "six" },
  });
  assert.equal(res.isError, true);
  const bad = await raw({
    completed_courses: [],
    completed_credits: { nope: 3 },
  });
  assert.equal(bad.isError, true);
});

test("'may be taken twice' leaves room for a second taking (BE 1990)", async () => {
  const b = await alt({
    completed_courses: ["GC 1990"],
    completed_credits: { "GC 1990": 2 },
  });
  assert.ok(b.summary.can_add.includes("GC 1990"));
  assert.equal(unit(b, "GC 1990").already_taken.repeat_credits_left, 4);
});

test("a stray 'once' is no times cap (BUS 3700)", async () => {
  const b = await alt({
    completed_courses: ["GC 3700", "GC 3700"],
    completed_credits: { "GC 3700": 2 },
  });
  assert.ok(b.summary.can_add.includes("GC 3700"));
  assert.equal(unit(b, "GC 3700").already_taken.repeat_credits_left, 2);
});

test("topics vary with no repeat sentence stays, unconfirmed", async () => {
  const b = await alt({ completed_courses: ["GC 1900"] });
  assert.ok(b.summary.can_add.includes("GC 1900"));
  assert.equal(unit(b, "GC 1900").already_taken.verdict, "unconfirmed");
});
