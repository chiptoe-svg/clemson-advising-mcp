// Where a course's gen-ed tags come from (Chip, 2026-12-02): the tag its
// section carries in the term it is taken, whatever the student's catalog
// year. A held term's tags first, else the course's most recent held tags;
// the newest catalog year's gen-ed lists are the fallback.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

import { catalogFixtureDdl } from "./_catalog-fixture-ddl.ts";

const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "course-tags-"));
process.env.STATE_DIR = STATE;
fs.mkdirSync(path.join(STATE, "clemson"), { recursive: true });

const { writeScheduleDb, courseTags } =
  await import("../src/clemson-schedule-db.ts");
const { genEdListsForAttributes } = await import("../src/catalog-read.ts");

function sec(term: string, crn: string, course: string, codes?: string[]) {
  return {
    term,
    termDescription: term,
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
    maxEnrollment: 0,
    seatsAvailable: 0,
    waitCount: 0,
    waitCapacity: 0,
    open: true,
    meetings: [],
    instructors: [],
    ...(codes
      ? { attributes: codes.map((code) => ({ code, description: null })) }
      : {}),
  };
}
const write = (term: string, sections: ReturnType<typeof sec>[]) =>
  writeScheduleDb({
    term,
    termDescription: term,
    fetchedAt: "2026-12-02T00:00:00Z",
    sectionCount: sections.length,
    sections,
  });

write("201801", [
  sec("201801", "1", "COMM1800", ["NONL"]),
  sec("201801", "2", "GC1040", []),
]);
write("202701", [
  sec("202701", "1", "COMM1800", ["GLCH"]),
  sec("202701", "2", "MKT3030", ["TBBS", "GLCH"]),
]);
// A term whose attributes were never read is skipped, even though it is newest.
write("202705", [sec("202705", "1", "COMM1800")]);

test("the most recent held tags win when no term is asked", () => {
  const t = courseTags(["COMM 1800", "MKT 3030"]);
  assert.deepEqual(t.get("COMM 1800"), { tags: ["GLCH"], term: "202701" });
  assert.deepEqual(t.get("MKT 3030"), {
    tags: ["GLCH", "TBBS"],
    term: "202701",
  });
});

test("a held term asked for gives that term's tags", () => {
  assert.deepEqual(courseTags(["COMM 1800"], "201801").get("COMM 1800"), {
    tags: ["NONL"],
    term: "201801",
  });
});

test("a course offered with no tags has an empty list; one never offered is absent", () => {
  const t = courseTags(["GC 1040", "GEOL 1250"]);
  assert.deepEqual(t.get("GC 1040"), { tags: [], term: "201801" });
  assert.equal(t.has("GEOL 1250"), false);
});

test("codes written without the space are read the same", () => {
  assert.deepEqual(courseTags(["comm1800"]).get("COMM 1800")?.term, "202701");
});

test("gen-ed lists come from the newest catalog year, keyed by attribute", () => {
  const db = new Database(":memory:");
  db.exec(catalogFixtureDdl("catalog_year", "gen_ed_category"));
  db.exec(`
    INSERT INTO catalog_year (id, label) VALUES (1, '2025-2026'), (2, '2026-2027');
    INSERT INTO gen_ed_category (catalog_year_id, name, allowed_courses, subcategories) VALUES
      (1, 'Global Challenges', '["OLD 1000"]', NULL),
      (2, 'Global Challenges', '["MKT 3030"]', NULL),
      (2, 'Natural Sciences with Lab', '["CH 1010"]', NULL),
      (2, 'Social Sciences', '["PSYC 2010"]', NULL),
      (2, 'Arts and Humanities', '[]',
        '[{"name":"Literature","allowed_courses":["ENGL 2120"]},{"name":"Non-Literature","allowed_courses":["PHIL 1010"]}]');
  `);
  assert.deepEqual(genEdListsForAttributes(db), {
    LIT: ["ENGL 2120"],
    NONL: ["PHIL 1010"],
    NSWL: ["CH 1010"],
    SOSC: ["PSYC 2010"],
    GLCH: ["MKT 3030"],
  });
  db.close();
});
