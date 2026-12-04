// test/core-search.test.ts
//
// The four 8766 front-door tools (Task 5 of the MCP-tool-surface rebuild):
// search-classes, find-alternatives, check-conflicts, get-course-details.
// Builds a hermetic fixture Banner schedule snapshot DB via writeScheduleDb
// (same pattern as test/section-query.test.ts) under a temp STATE_DIR, then
// exercises: tool registration + literal description substrings, the term
// resolver ("Spring 2027" -> 202701), find-alternatives fit filtering,
// check-conflicts against a direct findConflicts computation plus the
// unknown-CRN redirect, get-course-details routing via injected deps, and
// each tool's missing-discriminator redirect. See
// .superpowers/sdd/task-5-brief.md.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "advising-mcp-core-search-"));
process.env.STATE_DIR = TMP;

const { writeScheduleDb, openScheduleDb, getMeetingsForCrns, findConflicts } =
  await import("../src/clemson-schedule-db.ts");
const {
  searchClasses,
  findAlternatives,
  checkConflicts,
  getCourseDetails,
  makeGetCourseDetails,
  makeGetCourseFacts,
  getCourseFacts,
  makeSearchClasses,
} = await import("../src/mcp-tools/core-search.ts");
const { toolsForScope } = await import("../src/mcp-tools/server.ts");
const { allExposedOperations } =
  await import("../src/mcp-tools/permissions.ts");
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type {
  ClemsonTermSnapshot,
  ClemsonSearchResult,
} from "../src/clemson-classes.ts";

const TERM = "202701"; // Spring 2027
// Refresh tests here share one fixture snapshot; keep their live results out
// of it. Write-back has its own isolated tests (schedule-writeback.test.ts).
const noWriteBack = () => false;

function meeting(
  days: string,
  beginTime: string,
  endTime: string,
  building = "Lee Hall",
  room = "100",
) {
  return {
    days,
    beginTime,
    endTime,
    building,
    room,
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
    termDescription: "Spring 2027",
    section: "001",
    title: "Untitled",
    campus: "Main",
    scheduleType: "Lecture",
    instructionalMethod: null,
    partOfTerm: "1",
    creditHours: 3,
    enrollment: 5,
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
  termDescription: "Spring 2027",
  fetchedAt: "2026-07-20T05:00:00.000Z",
  sectionCount: 0,
  sections: [
    // search-classes resolver target.
    section({
      crn: "30001",
      subjectCourse: "GC1010",
      title: "Intro to GC",
      creditHours: 3,
      seatsAvailable: 10,
      instructors: [{ name: "Jane Smith", email: null, primary: true }],
      meetings: [meeting("MWF", "0900", "0950")],
    }),
    // Conflicting pair for check-conflicts: overlaps 1030-1100 on M and W.
    section({
      crn: "30010",
      subjectCourse: "MATH1060",
      title: "Trig A",
      meetings: [meeting("MW", "1000", "1100")],
    }),
    section({
      crn: "30011",
      subjectCourse: "MATH1070",
      title: "Trig B",
      meetings: [meeting("MW", "1030", "1130")],
    }),
    // Clear of 30010/30011 — candidate_crns conflict-free target.
    section({
      crn: "30012",
      subjectCourse: "MATH1080",
      title: "Calc",
      meetings: [meeting("TR", "1300", "1400")],
    }),
    // Anchor (student's current schedule) for find-alternatives.
    section({
      crn: "30020",
      subjectCourse: "ENGL1010",
      title: "Composition",
      meetings: [meeting("MW", "1000", "1100")],
    }),
    // Overlaps the anchor — find-alternatives must exclude this.
    section({
      crn: "30021",
      subjectCourse: "GC1020",
      title: "GC Lab",
      meetings: [meeting("MW", "1030", "1130")],
    }),
    // Clear of the anchor — find-alternatives must include this.
    section({
      crn: "30022",
      subjectCourse: "GC1030",
      title: "GC Studio",
      meetings: [meeting("MW", "1200", "1250")],
    }),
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

function crns(sections: Array<{ crn: string }>): string[] {
  return sections.map((s) => s.crn).sort();
}

// ---------------------------------------------------------------------------
// Registration + literal description substrings
// ---------------------------------------------------------------------------

test("all four front doors are registered with exact kebab-case names", () => {
  assert.equal(searchClasses.tool.name, "search-classes");
  assert.equal(findAlternatives.tool.name, "find-alternatives");
  assert.equal(checkConflicts.tool.name, "check-conflicts");
  assert.equal(getCourseDetails.tool.name, "get-course-details");
});

test("all four front doors pass policy and appear in the exposed tool list", () => {
  const names = toolsForScope(allExposedOperations()).map((t) => t.name);
  assert.ok(names.includes("search-classes"));
  assert.ok(names.includes("find-alternatives"));
  assert.ok(names.includes("check-conflicts"));
  assert.ok(names.includes("get-course-details"));
});

test("search-classes: description names the discriminator and both siblings", () => {
  const desc = searchClasses.tool.description ?? "";
  assert.match(desc, /subject and\/or course number/);
  assert.match(desc, /check-conflicts/);
  assert.match(desc, /find-alternatives/);
  // The description must warn about the cut, not merely mention it: a page
  // ordered by open seats was reported as a complete course list (2026-09-08).
  assert.match(desc, /top sections by open seats/);
  assert.match(desc, /truncated/);
  assert.match(desc, /emptiest/);
  assert.match(desc, /part_of_term/);
});

test("find-alternatives: description names current_crns as required", () => {
  const desc = findAlternatives.tool.description ?? "";
  assert.match(desc, /Requires current_crns/);
  // Courses, not a section count a model would relay (2026-11-04).
  assert.match(desc, /course by course, never as a section count/);
  assert.match(desc, /required lab/);
  assert.match(desc, /include_graduate/);
});

test("check-conflicts: description names pair-by-pair + candidate_crns", () => {
  const desc = checkConflicts.tool.description ?? "";
  assert.match(desc, /pair by pair/);
  assert.match(desc, /candidate_crns/);
});

test("get-course-details: description routes course_code vs crn and points at search-classes", () => {
  const desc = getCourseDetails.tool.description ?? "";
  assert.match(desc, /course_code/);
  assert.match(desc, /crn for a specific section/);
  assert.match(desc, /search-classes/);
});

// ---------------------------------------------------------------------------
// search-classes: term resolver + missing discriminator
// ---------------------------------------------------------------------------

test("search-classes: 'Spring 2027' resolves to the 202701 fixture and returns its sections", async () => {
  const res = await searchClasses.handler({
    term: "Spring 2027",
    subject: "GC",
  });
  const body = json(res);
  assert.ok(crns(body.sections).includes("30001"));
  assert.equal(
    body.sections.find((s: any) => s.crn === "30001").subjectCourse,
    "GC1010",
  );
});

test("search-classes: EngineSection fields are present on each result", async () => {
  const res = await searchClasses.handler({
    term: "Spring 2027",
    subject: "GC",
    course_number: "1010",
  });
  const body = json(res);
  const s = body.sections.find((x: any) => x.crn === "30001");
  assert.equal(s.crn, "30001");
  assert.equal(s.subjectCourse, "GC1010");
  assert.equal(s.title, "Intro to GC");
  assert.equal(s.creditHours, 3);
  assert.equal(s.seatsAvailable, 10);
  // section()'s defaults (not overridden for 30001) — enrollment/maxEnrollment
  // must round-trip through the snapshot engine, not just seatsAvailable.
  assert.equal(s.enrollment, 5);
  assert.equal(s.maxEnrollment, 20);
  assert.deepEqual(s.instructors, ["Jane Smith"]);
  assert.ok(Array.isArray(s.meetings) && s.meetings.length === 3);
});

test("search-classes: each snapshot row carries its Banner section number", async () => {
  const res = await searchClasses.handler({
    term: "Spring 2027",
    subject: "GC",
    course_number: "1010",
  });
  const body = json(res);
  assert.equal(
    body.sections.find((x: any) => x.crn === "30001").section,
    "001",
  );
});

test("search-classes: refresh:true rows carry the live section number", async () => {
  const liveSections = [
    section({ crn: "40051", subjectCourse: "GC1010", section: "002" }),
  ];
  const searchLive = async (): Promise<ClemsonSearchResult> => ({
    totalCount: liveSections.length,
    sections: liveSections,
    snapshotDate: null,
    scope: "live",
  });
  const tool = makeSearchClasses({ searchLive, writeBack: noWriteBack });
  const res = await tool.handler({
    term: "Spring 2027",
    subject: "GC",
    refresh: true,
  });
  assert.equal(
    json(res).sections.find((x: any) => x.crn === "40051").section,
    "002",
  );
});

test("search-classes: refresh:true maps live enrollment/maxEnrollment through toEngineSections, not just seatsAvailable", async () => {
  const liveSections = [
    section({
      crn: "40050",
      subjectCourse: "GC1010",
      enrollment: 18,
      maxEnrollment: 20,
      seatsAvailable: 2,
      meetings: [meeting("MWF", "0900", "0950")],
    }),
  ];
  const searchLive = async (): Promise<ClemsonSearchResult> => ({
    totalCount: liveSections.length,
    sections: liveSections,
    snapshotDate: null,
    scope: "live",
  });
  const tool = makeSearchClasses({ searchLive, writeBack: noWriteBack });

  const res = await tool.handler({
    term: "Spring 2027",
    subject: "GC",
    refresh: true,
  });
  const body = json(res);
  const s = body.sections.find((x: any) => x.crn === "40050");
  assert.equal(s.enrollment, 18);
  assert.equal(s.maxEnrollment, 20);
});

test("search-classes: refresh:true post-filters live results by instructor", async () => {
  const liveSections = [
    section({
      crn: "40001",
      subjectCourse: "GC1010",
      instructors: [{ name: "Jane Smith", email: null, primary: true }],
      meetings: [meeting("MWF", "0900", "0950")],
    }),
    section({
      crn: "40002",
      subjectCourse: "GC1010",
      instructors: [{ name: "Bob Jones", email: null, primary: true }],
      meetings: [meeting("MWF", "0900", "0950")],
    }),
  ];
  const searchLive = async (): Promise<ClemsonSearchResult> => ({
    totalCount: liveSections.length,
    sections: liveSections,
    snapshotDate: null,
    scope: "live",
  });
  const tool = makeSearchClasses({ searchLive, writeBack: noWriteBack });

  const res = await tool.handler({
    term: "Spring 2027",
    subject: "GC",
    refresh: true,
    instructor: "smith",
  });
  const body = json(res);
  assert.deepEqual(crns(body.sections), ["40001"]);
  assert.equal(body.totalCount, 1); // recomputed post-filter, not Banner's pre-filter count
  assert.equal(body.scope, "live");
});

test("search-classes: refresh:true post-filters live results by building_room", async () => {
  const liveSections = [
    section({
      crn: "40010",
      subjectCourse: "GC1010",
      meetings: [meeting("MWF", "0900", "0950", "Godfrey Hall", "205")],
    }),
    section({
      crn: "40011",
      subjectCourse: "GC1010",
      meetings: [meeting("MWF", "0900", "0950", "Lee Hall", "100")],
    }),
  ];
  const searchLive = async (): Promise<ClemsonSearchResult> => ({
    totalCount: liveSections.length,
    sections: liveSections,
    snapshotDate: null,
    scope: "live",
  });
  const tool = makeSearchClasses({ searchLive, writeBack: noWriteBack });

  const res = await tool.handler({
    term: "Spring 2027",
    subject: "GC",
    refresh: true,
    building_room: "godfrey",
  });
  const body = json(res);
  assert.deepEqual(crns(body.sections), ["40010"]);
  assert.equal(body.totalCount, 1);
});

test("search-classes: refresh:true post-filters live results by days (every meeting day must be within the set)", async () => {
  const liveSections = [
    section({
      crn: "40020",
      subjectCourse: "GC1010",
      meetings: [meeting("MW", "1000", "1050")],
    }),
    section({
      crn: "40021",
      subjectCourse: "GC1010",
      meetings: [meeting("MWF", "1000", "1050")], // F isn't within "MW" -> violates
    }),
  ];
  const searchLive = async (): Promise<ClemsonSearchResult> => ({
    totalCount: liveSections.length,
    sections: liveSections,
    snapshotDate: null,
    scope: "live",
  });
  const tool = makeSearchClasses({ searchLive, writeBack: noWriteBack });

  const res = await tool.handler({
    term: "Spring 2027",
    subject: "GC",
    refresh: true,
    days: "MW",
  });
  const body = json(res);
  assert.deepEqual(crns(body.sections), ["40020"]);
  assert.equal(body.totalCount, 1);
});

test("search-classes: refresh:true post-filters live results by no_meeting_before", async () => {
  const liveSections = [
    section({
      crn: "40030",
      subjectCourse: "GC1010",
      meetings: [meeting("MWF", "0900", "0950")], // starts at the bound -> kept
    }),
    section({
      crn: "40031",
      subjectCourse: "GC1010",
      meetings: [meeting("MWF", "0800", "0850")], // starts earlier -> excluded
    }),
  ];
  const searchLive = async (): Promise<ClemsonSearchResult> => ({
    totalCount: liveSections.length,
    sections: liveSections,
    snapshotDate: null,
    scope: "live",
  });
  const tool = makeSearchClasses({ searchLive, writeBack: noWriteBack });

  const res = await tool.handler({
    term: "Spring 2027",
    subject: "GC",
    refresh: true,
    no_meeting_before: "0900",
  });
  const body = json(res);
  assert.deepEqual(crns(body.sections), ["40030"]);
  assert.equal(body.totalCount, 1);
});

test("search-classes: refresh:true post-filters live results by no_meeting_after", async () => {
  const liveSections = [
    section({
      crn: "40040",
      subjectCourse: "GC1010",
      meetings: [meeting("MWF", "1600", "1700")], // ends at the bound -> kept
    }),
    section({
      crn: "40041",
      subjectCourse: "GC1010",
      meetings: [meeting("MWF", "1630", "1730")], // ends later -> excluded
    }),
  ];
  const searchLive = async (): Promise<ClemsonSearchResult> => ({
    totalCount: liveSections.length,
    sections: liveSections,
    snapshotDate: null,
    scope: "live",
  });
  const tool = makeSearchClasses({ searchLive, writeBack: noWriteBack });

  const res = await tool.handler({
    term: "Spring 2027",
    subject: "GC",
    refresh: true,
    no_meeting_after: "1700",
  });
  const body = json(res);
  assert.deepEqual(crns(body.sections), ["40040"]);
  assert.equal(body.totalCount, 1);
});

test("search-classes: an unrecognized term returns the TermError redirect verbatim", async () => {
  const res = await searchClasses.handler({
    term: "not a term",
    subject: "GC",
  });
  assert.match(errText(res), /Unrecognized term/);
});

test("search-classes: missing subject AND course_number returns the redirect error", async () => {
  const res = await searchClasses.handler({ term: "Spring 2027" });
  assert.match(errText(res), /subject or course_number is required/);
});

// "What is in Godfrey 201 on T/Th?" (2026-10-27): a room is a small enough
// scope on its own; a bare building name is not.
test("search-classes: a room needs no subject — building_room 'Lee 100' alone", async () => {
  const body = json(
    await searchClasses.handler({
      term: "Spring 2027",
      building_room: "Lee 100",
      days: "TR",
    }),
  );
  assert.ok(crns(body.sections).includes("30012"), JSON.stringify(body));
  assert.ok(
    !crns(body.sections).includes("30001"),
    "MWF section excluded by days",
  );
});

test("search-classes: a building alone still needs a subject", async () => {
  const res = await searchClasses.handler({
    term: "Spring 2027",
    building_room: "Lee Hall",
  });
  assert.match(errText(res), /subject or course_number is required/);
});

test("search-classes: refresh:true still needs a subject or course_number", async () => {
  const res = await searchClasses.handler({
    term: "Spring 2027",
    building_room: "Lee 100",
    refresh: true,
  });
  assert.match(errText(res), /subject or course_number/);
});

// 2026-10-27: Banner returned the first 50 of 87 Spring 2027 GC sections and
// the room filter ran on those 50 alone, so "Godfrey 205, T/Th" came back
// empty while GC 4441-002 met there 2:00–4:45. A filtered live search must
// see every page before filtering.
test("search-classes: refresh:true with a filter pages through every Banner page", async () => {
  const all = Array.from({ length: 87 }, (_, i) =>
    section({
      crn: String(50000 + i),
      subjectCourse: "GC1010",
      meetings: [
        i === 70
          ? meeting("TR", "1400", "1645", "Godfrey Hall", "205")
          : meeting("MW", "0900", "0950"),
      ],
    }),
  );
  const searchLive = async (p: {
    offset?: number;
  }): Promise<ClemsonSearchResult> => {
    const off = p.offset ?? 0;
    return {
      totalCount: all.length,
      sections: all.slice(off, off + 50), // Banner's page, whatever max says
      snapshotDate: null,
      scope: "live",
    };
  };
  const tool = makeSearchClasses({ searchLive, writeBack: noWriteBack });
  const body = json(
    await tool.handler({
      term: "Spring 2027",
      subject: "GC",
      refresh: true,
      building_room: "Godfrey 205",
      days: "TR",
    }),
  );
  assert.deepEqual(crns(body.sections), ["50070"]);
});

// Too many to list is said out loud on the live path too, exactly as the
// snapshot path says it: a short page plus a PARTIAL RESULT note. Before, a
// live search returned Banner's first 50 of 87 with nothing marking the cut.
test("search-classes: refresh:true with too many matches says PARTIAL RESULT and asks to narrow", async () => {
  const all = Array.from({ length: 87 }, (_, i) =>
    section({
      crn: String(60000 + i),
      subjectCourse: "GC1010",
      meetings: [meeting("MW", "0900", "0950")],
    }),
  );
  const searchLive = async (p: {
    offset?: number;
  }): Promise<ClemsonSearchResult> => {
    const off = p.offset ?? 0;
    return {
      totalCount: all.length,
      sections: all.slice(off, off + 50),
      snapshotDate: null,
      scope: "live",
    };
  };
  const tool = makeSearchClasses({ searchLive, writeBack: noWriteBack });
  const body = json(
    await tool.handler({ term: "Spring 2027", subject: "GC", refresh: true }),
  );
  assert.equal(body.totalCount, 87);
  assert.equal(body.truncated?.total, 87);
  assert.match(body.truncated?.note ?? "", /PARTIAL RESULT/);
  assert.match(body.truncated?.note ?? "", /narrow the query/);
  assert.ok(body.sections.length < 87);
  assert.equal(body.scope, "live");
});

// An empty result is not proof of absence (2026-10-27: "Godfrey 205 — no
// T/Th sections at all" came from an empty search). Say so, and echo the
// filters that ran so the too-narrow one is visible.
test("search-classes: no matches carries a note and the filters applied", async () => {
  const body = json(
    await searchClasses.handler({
      term: "Spring 2027",
      subject: "GC",
      building_room: "Nowhere 999",
      days: "TR",
    }),
  );
  assert.equal(body.totalCount, 0);
  assert.match(body.note, /not evidence that none exist/);
  assert.deepEqual(body.filters_applied, {
    term: "202701",
    subject: "GC",
    building_room: "Nowhere 999",
    days: "TR",
  });
});

// A course with no sections live is 0 with the absence note, not an outage
// error (Cob_advisor 2026-10-28: GC 2510, 4070, ... all said "unavailable").
test("search-classes: a live, unfiltered 0 says plainly that Banner lists none", async () => {
  const searchLive = async (): Promise<ClemsonSearchResult> => ({
    totalCount: 0,
    sections: [],
    snapshotDate: null,
    scope: "live",
  });
  const tool = makeSearchClasses({ searchLive, writeBack: noWriteBack });
  const body = json(
    await tool.handler({
      term: "Spring 2027",
      subject: "GC",
      course_number: "2510",
      refresh: true,
    }),
  );
  assert.equal(body.totalCount, 0);
  assert.match(
    body.note,
    /^Banner lists no Spring 2027 sections of GC 2510 \(live, checked /,
  );
  assert.doesNotMatch(body.note, /not evidence/);
});

test("search-classes: a live 0 under a client-side filter still hedges", async () => {
  const searchLive = async (): Promise<ClemsonSearchResult> => ({
    totalCount: 1,
    sections: [
      section({
        crn: "40098",
        subjectCourse: "GC2510",
        meetings: [meeting("MW", "0900", "0950")],
      }),
    ],
    snapshotDate: null,
    scope: "live",
  });
  const tool = makeSearchClasses({ searchLive, writeBack: noWriteBack });
  const body = json(
    await tool.handler({
      term: "Spring 2027",
      subject: "GC",
      course_number: "2510",
      days: "TR",
      refresh: true,
    }),
  );
  assert.equal(body.totalCount, 0);
  assert.match(body.note, /not evidence that none exist/);
});

test("search-classes: refresh:true no matches carries the note too", async () => {
  const searchLive = async (): Promise<ClemsonSearchResult> => ({
    totalCount: 1,
    sections: [
      section({
        crn: "40099",
        subjectCourse: "GC1010",
        meetings: [meeting("MW", "0900", "0950")],
      }),
    ],
    snapshotDate: null,
    scope: "live",
  });
  const tool = makeSearchClasses({ searchLive, writeBack: noWriteBack });
  const body = json(
    await tool.handler({
      term: "Spring 2027",
      subject: "GC",
      days: "TR",
      refresh: true,
    }),
  );
  assert.equal(body.totalCount, 0);
  assert.match(body.note, /not evidence that none exist/);
  assert.equal(body.filters_applied.refresh, true);
});

test("search-classes: a non-empty result has no absence note", async () => {
  const body = json(
    await searchClasses.handler({ term: "Spring 2027", subject: "GC" }),
  );
  assert.ok(body.totalCount > 0);
  assert.equal(body.note, undefined);
});

test("search-classes: refresh:true building_room matches word by word", async () => {
  const liveSections = [
    section({
      crn: "40012",
      subjectCourse: "GC1010",
      meetings: [meeting("TR", "0930", "1020", "Godfrey Hall", "201")],
    }),
    section({
      crn: "40013",
      subjectCourse: "GC1010",
      meetings: [meeting("TR", "0930", "1020", "Godfrey Hall", "205")],
    }),
  ];
  const searchLive = async (): Promise<ClemsonSearchResult> => ({
    totalCount: liveSections.length,
    sections: liveSections,
    snapshotDate: null,
    scope: "live",
  });
  const tool = makeSearchClasses({ searchLive, writeBack: noWriteBack });
  const body = json(
    await tool.handler({
      term: "Spring 2027",
      subject: "GC",
      refresh: true,
      building_room: "Godfrey 201",
    }),
  );
  assert.deepEqual(crns(body.sections), ["40012"]);
});

// ---------------------------------------------------------------------------
// find-alternatives: fits-around filtering + missing discriminator
// ---------------------------------------------------------------------------

test("find-alternatives: excludes an overlapping section, includes a clear one, excludes the anchor itself", async () => {
  const res = await findAlternatives.handler({
    term: "Spring 2027",
    current_crns: ["30020"],
    subject: "GC",
  });
  const body = json(res);
  const fitting = body.courses.flatMap((c: any) =>
    (c.options ?? []).flatMap((o: any) => o.crns),
  );
  assert.ok(!fitting.includes("30021")); // overlaps anchor
  assert.ok(fitting.includes("30022")); // clear
  assert.ok(!fitting.includes("30020")); // anchor itself
});

test("find-alternatives: missing current_crns returns the redirect error", async () => {
  const res = await findAlternatives.handler({ term: "Spring 2027" });
  assert.match(errText(res), /current_crns is required/);
});

// ---------------------------------------------------------------------------
// check-conflicts: verdict matches findConflicts + unknown CRN + candidates
// ---------------------------------------------------------------------------

test("check-conflicts: verdict matches a direct findConflicts computation", async () => {
  const db = openScheduleDb(TERM)!;
  const expected = findConflicts(
    getMeetingsForCrns(db, TERM, ["30010", "30011"]),
  );
  db.close();

  const res = await checkConflicts.handler({
    term: "Spring 2027",
    crns: ["30010", "30011"],
  });
  const body = json(res);
  assert.deepEqual(body.conflicts, expected);
  assert.equal(body.has_conflicts, true);
  assert.deepEqual(body.conflict_free, []);
});

test("check-conflicts: a conflict-free set reports no conflicts", async () => {
  const res = await checkConflicts.handler({
    term: "Spring 2027",
    crns: ["30010", "30012"],
  });
  const body = json(res);
  assert.deepEqual(body.conflicts, []);
  assert.equal(body.has_conflicts, false);
  assert.deepEqual(body.conflict_free.sort(), ["30010", "30012"]);
});

test("check-conflicts: candidate_crns flags which candidates conflict with crns", async () => {
  const res = await checkConflicts.handler({
    term: "Spring 2027",
    crns: ["30010"],
    candidate_crns: ["30011", "30012"],
  });
  const body = json(res);
  const byC = Object.fromEntries(body.candidates.map((c: any) => [c.crn, c]));
  assert.equal(byC["30011"].conflict_free, false);
  assert.equal(byC["30012"].conflict_free, true);
});

test("check-conflicts: an unknown CRN returns an error naming it", async () => {
  const res = await checkConflicts.handler({
    term: "Spring 2027",
    crns: ["30010", "99999"],
  });
  assert.match(errText(res), /99999/);
});

test("check-conflicts: missing crns returns the redirect error", async () => {
  const res = await checkConflicts.handler({ term: "Spring 2027" });
  assert.match(errText(res), /crns is required/);
});

// ---------------------------------------------------------------------------
// get-course-details: routes course_code vs crn (injected deps) + missing discriminator
// ---------------------------------------------------------------------------

test("get-course-details: course_code routes to the GC catalog lookup, not the Banner section fetch", async () => {
  const courseCalls: string[] = [];
  const crnCalls: string[] = [];
  const tool = makeGetCourseDetails({
    getGcCourse: async (code: string) => {
      courseCalls.push(code);
      return { code, title: "Mock Course" };
    },
    getClemsonSectionDetails: async (term: string, crn: string) => {
      crnCalls.push(crn);
      return null;
    },
  });
  const res = await tool.handler({
    term: "Spring 2027",
    course_code: "GC 3010",
  });
  const body = json(res);
  assert.deepEqual(courseCalls, ["GC 3010"]);
  assert.deepEqual(crnCalls, []);
  assert.equal(body.code, "GC 3010");
  assert.equal(body.title, "Mock Course");
});

test("get-course-details: crn routes to the Banner section fetch, not the GC catalog lookup", async () => {
  const courseCalls: string[] = [];
  const crnCalls: Array<{ term: string; crn: string }> = [];
  const tool = makeGetCourseDetails({
    getGcCourse: async (code: string) => {
      courseCalls.push(code);
      return { code };
    },
    getClemsonSectionDetails: async (term: string, crn: string) => {
      crnCalls.push({ term, crn });
      return {
        term,
        crn,
        description: "A section.",
        prerequisites: null,
        corequisites: null,
        restrictions: null,
        attributes: null,
        bookstoreUrl: null,
      };
    },
  });
  const res = await tool.handler({ term: "Spring 2027", crn: "30001" });
  const body = json(res);
  assert.deepEqual(courseCalls, []);
  assert.deepEqual(crnCalls, [{ term: TERM, crn: "30001" }]);
  assert.equal(body.description, "A section.");
});

test("get-course-details: missing course_code AND crn returns the redirect error", async () => {
  const res = await getCourseDetails.handler({ term: "Spring 2027" });
  assert.match(errText(res), /course_code or crn is required/);
});

// ---------------------------------------------------------------------------
// get-course-details: coreq pairing (findCoreqs, injected)
// ---------------------------------------------------------------------------

test("get-course-details: course_code with a coreq pair returns the coreqs array", async () => {
  const coreqCalls: string[] = [];
  const tool = makeGetCourseDetails({
    getGcCourse: async (code: string) => ({
      code,
      title: "Package and Specialty Printing",
    }),
    findCoreqs: (code: string) => {
      coreqCalls.push(code);
      return [
        {
          code: "GC 4061",
          title: "Package and Specialty Printing Laboratory",
          credits: "0",
          relationship: "required non-credit lab (coreq)",
          source: "catalog_coreq" as const,
        },
      ];
    },
  });
  const res = await tool.handler({ course_code: "GC 4060" });
  const body = json(res);
  assert.deepEqual(coreqCalls, ["GC 4060"]);
  assert.equal(body.code, "GC 4060");
  assert.deepEqual(body.coreqs, [
    {
      code: "GC 4061",
      title: "Package and Specialty Printing Laboratory",
      credits: "0",
      relationship: "required non-credit lab (coreq)",
      source: "catalog_coreq",
    },
  ]);
});

test("get-course-details: course_code with no coreq omits the coreqs field", async () => {
  const tool = makeGetCourseDetails({
    getGcCourse: async (code: string) => ({
      code,
      title: "Some Standalone Course",
    }),
    findCoreqs: () => [],
  });
  const res = await tool.handler({ course_code: "GC 3010" });
  const body = json(res);
  assert.equal(body.code, "GC 3010");
  assert.equal("coreqs" in body, false);
});

// ---------------------------------------------------------------------------
// get-course-facts: batch catalog facts (injected deps)
// ---------------------------------------------------------------------------

test("get-course-facts is registered and passes policy", () => {
  assert.equal(getCourseFacts.tool.name, "get-course-facts");
  const names = toolsForScope(allExposedOperations()).map((t) => t.name);
  assert.ok(names.includes("get-course-facts"));
});

test("get-course-facts: found true/false mix, normalization, dedupe, projection", async () => {
  const calls: string[] = [];
  const tool = makeGetCourseFacts({
    getGcCourse: async (code: string) => {
      calls.push(code);
      if (code === "GC 3010")
        return {
          code,
          title: "T",
          credits: "3",
          prereq_text: "GC 1010",
          prereq_parsed: '["GC 1010"]',
          coreq_parsed: null,
          description: "long prose that the batch read must NOT serve",
        };
      return null;
    },
    findCoreqs: () => [],
  });
  const res = await tool.handler({
    courses: ["gc3010", "GC 3010", " gc  3010 ", "ABCD 9999"],
  });
  const body = json(res);
  assert.deepEqual(calls, ["GC 3010", "ABCD 9999"]);
  const list = body.courses as Array<Record<string, unknown>>;
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], {
    code: "GC 3010",
    found: true,
    title: "T",
    credits: "3",
    prereq_text: "GC 1010",
    prereq_parsed: '["GC 1010"]',
    coreq_parsed: null,
    // A description with no repeat sentence: not repeatable. The prose
    // itself is still not served.
    repeatable: "no",
    repeat_max_credits: null,
    repeat_max_times: null,
    repeat_different_topics: false,
    repeat_needs_consent: false,
    repeat_text: null,
  });
  assert.deepEqual(list[1], { code: "ABCD 9999", found: false });
});

test("get-course-facts: junk that is not a course code fails the whole call", async () => {
  const tool = makeGetCourseFacts({
    getGcCourse: async () => null,
    findCoreqs: () => [],
  });
  const res = await tool.handler({ courses: ["GC 3010", "not-a-code"] });
  assert.match(errText(res), /Not course codes: not-a-code/);
});

test("get-course-facts: empty and oversized batches are refused", async () => {
  const tool = makeGetCourseFacts({
    getGcCourse: async () => null,
    findCoreqs: () => [],
  });
  assert.match(errText(await tool.handler({ courses: [] })), /at least one/);
  const many = Array.from({ length: 201 }, (_, i) => `GC ${1000 + i}`);
  assert.match(errText(await tool.handler({ courses: many })), /At most 200/);
});

test("get-course-facts: coreqs attach only when the pairing is non-empty", async () => {
  const tool = makeGetCourseFacts({
    getGcCourse: async (code: string) => ({ code, title: null, credits: "3" }),
    findCoreqs: (code: string) =>
      code === "GC 4060"
        ? [
            {
              code: "GC 4061",
              title: "Lab",
              credits: "0",
              relationship: "required non-credit lab (coreq)",
              source: "catalog_coreq" as const,
            },
          ]
        : [],
  });
  const body = json(await tool.handler({ courses: ["GC 4060", "GC 3010"] }));
  const [a, b] = body.courses as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(a.coreqs) && (a.coreqs as unknown[]).length === 1);
  assert.ok(!("coreqs" in b));
});

test("get-course-facts: a thrown catalog read fails the whole call loudly", async () => {
  const tool = makeGetCourseFacts({
    getGcCourse: async () => {
      throw new Error("catalog.db unreadable");
    },
    findCoreqs: () => [],
  });
  assert.match(
    errText(await tool.handler({ courses: ["GC 3010"] })),
    /catalog\.db unreadable/,
  );
});

// Room capacity per meeting (Cob_advisor's hold-to-see colouring: red =
// enrollment at or over the room's seats). Known rooms carry roomCapacity;
// an unknown room omits it, so unknown never reads as 0.
test("search-classes: each meeting carries its room's capacity when known", async () => {
  const res = await searchClasses.handler({
    term: "Spring 2027",
    subject: "GC",
    course_number: "1010",
  });
  const s = json(res).sections.find((x: any) => x.crn === "30001");
  // Lee Hall 100 seats 52 in data/clemson-room-capacity.json.
  assert.deepEqual(
    s.meetings.map((m: any) => m.roomCapacity),
    [52, 52, 52],
  );
});

test("search-classes: refresh:true meetings carry room capacity; an unknown room omits it", async () => {
  const liveSections = [
    section({
      crn: "40060",
      subjectCourse: "GC1010",
      meetings: [
        meeting("M", "0900", "0950"),
        meeting("W", "0900", "0950", "Barre Hall", "200"),
      ],
    }),
  ];
  const searchLive = async (): Promise<ClemsonSearchResult> => ({
    totalCount: liveSections.length,
    sections: liveSections,
    snapshotDate: null,
    scope: "live",
  });
  const tool = makeSearchClasses({ searchLive, writeBack: noWriteBack });
  const res = await tool.handler({
    term: "Spring 2027",
    subject: "GC",
    refresh: true,
  });
  const s = json(res).sections.find((x: any) => x.crn === "40060");
  const lee = s.meetings.find((m: any) => m.building === "Lee Hall");
  const barre = s.meetings.find((m: any) => m.building === "Barre Hall");
  assert.equal(lee.roomCapacity, 52);
  assert.ok(!("roomCapacity" in barre), JSON.stringify(barre));
});

// ---------------------------------------------------------------------------
// search-classes: a list of courses (Chip, 2026-12-04: "it should only
// search for those 3 classes" — a subject-wide search to check three
// requirement courses came back cut and read as "not offered")
// ---------------------------------------------------------------------------

test("search-classes: courses returns exactly those courses' sections, across subjects", async () => {
  const body = json(
    await searchClasses.handler({
      term: "Spring 2027",
      courses: ["GC 1010", "math1060"],
    }),
  );
  const codes = new Set(body.sections.map((s: any) => s.subjectCourse));
  assert.deepEqual([...codes].sort(), ["GC1010", "MATH1060"]);
  assert.equal(body.truncated, undefined);
  assert.equal(body.courses_not_offered, undefined);
});

test("search-classes: a listed course with no section at all that term is named as not offered", async () => {
  const body = json(
    await searchClasses.handler({
      term: "Spring 2027",
      courses: ["GC 1010", "PKSC 9999"],
    }),
  );
  assert.deepEqual(body.courses_not_offered, ["PKSC 9999"]);
  assert.ok(body.sections.some((s: any) => s.subjectCourse === "GC1010"));
});

test("search-classes: a courses entry that is not a course code is an error", async () => {
  const res = await searchClasses.handler({
    term: "Spring 2027",
    courses: ["GC 1010", "packaging"],
  });
  assert.equal(res.isError, true);
  assert.match((res.content[0] as { text: string }).text, /packaging/);
});
