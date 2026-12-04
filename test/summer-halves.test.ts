// Which part of summer each course ran in, per held summer (Cob_advisor for
// suggest-classes Part 2; Chip, 2026-12-03): Summer I → Summer II chains,
// and a warning when a course's half has moved (GC 4480: H2, full, full, H1).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "advising-mcp-summer-"));
process.env.STATE_DIR = TMP;
process.env.BANNER_PREREQS_DB = "off";

const { writeScheduleDb, summerHalves } =
  await import("../src/clemson-schedule-db.ts");
const { makeGetCourseFacts } = await import("../src/mcp-tools/core-search.ts");
import type {
  ClemsonSection,
  ClemsonTermSnapshot,
} from "../src/clemson-classes.ts";

function section(
  term: string,
  crn: string,
  subjectCourse: string,
  partOfTerm: string,
  scheduleType = "Lecture",
): ClemsonSection {
  return {
    term,
    termDescription: term,
    crn,
    subjectCourse,
    section: "001",
    title: "T",
    campus: "Main",
    scheduleType,
    instructionalMethod: null,
    partOfTerm,
    creditHours: 3,
    enrollment: 0,
    maxEnrollment: 10,
    seatsAvailable: 10,
    waitCount: 0,
    waitCapacity: 0,
    open: true,
    instructors: [],
    meetings: [],
  };
}
function snap(term: string, sections: ClemsonSection[]): ClemsonTermSnapshot {
  return {
    term,
    termDescription: term,
    fetchedAt: "2026-09-08T00:00:00.000Z",
    sectionCount: sections.length,
    sections,
  };
}

writeScheduleDb(snap("202305", [section("202305", "1", "GC4480", "H2")]));
writeScheduleDb(snap("202405", [section("202405", "2", "GC4480", "1")]));
writeScheduleDb(
  snap("202605", [
    section("202605", "3", "GC4480", "H1"),
    // A lab section runs in the same half; it is counted with its course.
    section("202605", "4", "GC4480", "H1", "Laboratory"),
    // Two sections in different halves: both are listed.
    section("202605", "5", "CH1010", "H1"),
    section("202605", "6", "CH1010", "H2"),
    // A Banner mini-session is not a half: kept as Banner names it.
    section("202605", "7", "BIOE4821", "MMA"),
  ]),
);
// A fall term is not a summer.
writeScheduleDb(snap("202608", [section("202608", "8", "GC4480", "1")]));

test("summerHalves: each held summer a course ran in, newest first", () => {
  const r = summerHalves(["GC 4480", "ch1010", "BIOE 4821", "GC 9999"]);
  assert.deepEqual(r.years, [2026, 2024, 2023]);
  assert.deepEqual(r.courses.get("GC 4480"), [
    { year: 2026, half: "H1" },
    { year: 2024, half: "full" },
    { year: 2023, half: "H2" },
  ]);
  assert.deepEqual(r.courses.get("CH 1010"), [
    { year: 2026, half: "H1" },
    { year: 2026, half: "H2" },
  ]);
  assert.deepEqual(r.courses.get("BIOE 4821"), [
    { year: 2026, half: "other", part_of_term: "MMA" },
  ]);
  assert.equal(r.courses.has("GC 9999"), false);
});

test("summerHalves: only the newest five held summers are read", () => {
  for (const y of [2019, 2020, 2021, 2022])
    writeScheduleDb(
      snap(`${y}05`, [section(`${y}05`, `9${y}`, "GC4480", "H1")]),
    );
  const r = summerHalves(["GC 4480"]);
  assert.deepEqual(r.years, [2026, 2024, 2023, 2022, 2021]);
  assert.equal(
    r.courses.get("GC 4480")!.some((h) => h.year < 2021),
    false,
  );
});

test("get-course-facts carries summer_halves, and the summers it read", async () => {
  const tool = makeGetCourseFacts({
    getGcCourse: async (code: string) =>
      code === "GC 9999" ? null : { code, title: "T", credits: "3" },
    findCoreqs: () => [],
  });
  const res = (await tool.handler({
    courses: ["GC 4480", "GC 3010", "GC 9999"],
  })) as { content: { text: string }[] };
  const body = JSON.parse(res.content[0].text);
  assert.deepEqual(body.summer_years, [2026, 2024, 2023, 2022, 2021]);
  const [gc4480, gc3010, gc9999] = body.courses;
  assert.deepEqual(gc4480.summer_halves[0], { year: 2026, half: "H1" });
  // Not run in any of those summers: no field, which summer_years explains.
  assert.equal("summer_halves" in gc3010, false);
  assert.equal("summer_halves" in gc9999, false);
});
