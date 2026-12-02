// Banner section attributes (Chip, 2026-12-02): the search response carries
// each section's attributes (NONL, GLCH, HONR, …) and the snapshot dropped
// them. Degree Works decides gen-ed rules from these tags, so every one is
// kept, one row per section and code.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "section-attrs-"));
process.env.STATE_DIR = STATE;
fs.mkdirSync(path.join(STATE, "clemson"), { recursive: true });

const { mapSection } = await import("../src/clemson-classes.ts");
const {
  writeScheduleDb,
  writeScheduleSlice,
  scheduleDbPath,
  attributesRecorded,
} = await import("../src/clemson-schedule-db.ts");

type Attr = { code: string; description: string | null };
function section(
  crn: string,
  course: string,
  attributes: Attr[] | undefined,
  term = "202701",
) {
  return {
    term,
    termDescription: "Spring 2027",
    crn,
    subjectCourse: course,
    section: "001",
    title: `${course} title`,
    campus: "C",
    scheduleType: "Lecture",
    instructionalMethod: "F",
    partOfTerm: "1",
    crossList: null,
    creditHours: 3,
    enrollment: 5,
    maxEnrollment: 20,
    seatsAvailable: 15,
    waitCount: 0,
    waitCapacity: 0,
    open: true,
    meetings: [],
    instructors: [],
    ...(attributes === undefined ? {} : { attributes }),
  };
}
const a = (code: string, description: string | null = null): Attr => ({
  code,
  description,
});

function rows(term: string) {
  const db = new Database(scheduleDbPath(term), { readonly: true });
  try {
    return db
      .prepare(
        "SELECT crn, code, description FROM section_attributes ORDER BY crn, code",
      )
      .all() as { crn: string; code: string; description: string | null }[];
  } finally {
    db.close();
  }
}

test("mapSection keeps Banner's sectionAttributes, entities decoded", () => {
  const base = { courseReferenceNumber: "12146", subjectCourse: "PHIL1010" };
  assert.deepEqual(
    mapSection({
      ...base,
      sectionAttributes: [
        {
          code: "NONL",
          description: "Arts &amp; Hum Non-Lit Gen Ed Req",
          termCode: "202701",
        },
      ],
    }).attributes,
    [{ code: "NONL", description: "Arts & Hum Non-Lit Gen Ed Req" }],
  );
  assert.deepEqual(
    mapSection({ ...base, sectionAttributes: [] }).attributes,
    [],
  );
  assert.equal(mapSection(base).attributes, undefined);
});

test("writeScheduleDb stores every attribute and claims them when all were read", () => {
  assert.equal(
    writeScheduleDb({
      term: "202701",
      termDescription: "Spring 2027",
      fetchedAt: "2026-12-02T00:00:00Z",
      sectionCount: 2,
      sections: [
        section("1", "PHIL1010", [a("NONL", "Non-Lit"), a("CCA")]),
        section("2", "GC1040", []),
      ],
    }),
    true,
  );
  assert.deepEqual(rows("202701"), [
    { crn: "1", code: "CCA", description: null },
    { crn: "1", code: "NONL", description: "Non-Lit" },
  ]);
  const db = new Database(scheduleDbPath("202701"), { readonly: true });
  assert.equal(attributesRecorded(db), true);
  db.close();
});

test("a snapshot where a section was not read does not claim attributes", () => {
  writeScheduleDb({
    term: "202608",
    termDescription: "Fall 2026",
    fetchedAt: "2026-12-02T00:00:00Z",
    sectionCount: 2,
    sections: [
      section("1", "PHIL1010", [a("NONL")], "202608"),
      section("2", "GC1040", undefined, "202608"),
    ],
  });
  const db = new Database(scheduleDbPath("202608"), { readonly: true });
  assert.equal(attributesRecorded(db), false);
  db.close();
});

test("a slice write-back replaces the slice's attributes and keeps the others", () => {
  writeScheduleDb({
    term: "202605",
    termDescription: "Summer 2026",
    fetchedAt: "2026-12-02T00:00:00Z",
    sectionCount: 2,
    sections: [
      section("1", "PHIL1010", [a("NONL")], "202605"),
      section("2", "GC1040", [a("HONR")], "202605"),
    ],
  });
  assert.equal(
    writeScheduleSlice(
      "202605",
      { subject: "GC", complete: true },
      [section("2", "GC1040", [a("GLCH")], "202605")],
      "2026-12-02T01:00:00Z",
    ),
    true,
  );
  assert.deepEqual(
    rows("202605").map((r) => `${r.crn}:${r.code}`),
    ["1:NONL", "2:GLCH"],
  );
});

test("a slice write-back into a snapshot without the table adds it, unclaimed", () => {
  const term = "202601";
  const db = new Database(scheduleDbPath(term));
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO meta VALUES ('fetched_at','2026-01-01T00:00:00Z');
    CREATE TABLE sections (crn TEXT NOT NULL, term TEXT NOT NULL,
      subject_course TEXT NOT NULL, section TEXT NOT NULL, title TEXT NOT NULL,
      campus TEXT, schedule_type TEXT, instructional_method TEXT,
      part_of_term TEXT, cross_list TEXT, credit_hours REAL,
      enrollment INTEGER NOT NULL DEFAULT 0, max_enrollment INTEGER NOT NULL DEFAULT 0,
      seats_available INTEGER NOT NULL DEFAULT 0, wait_count INTEGER NOT NULL DEFAULT 0,
      wait_capacity INTEGER NOT NULL DEFAULT 0, open INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (crn, term));
    CREATE TABLE meetings (crn TEXT, term TEXT, day TEXT, start_min INTEGER,
      end_min INTEGER, building TEXT, room TEXT, type TEXT);
    CREATE TABLE instructors (crn TEXT, term TEXT, name TEXT, email TEXT,
      primary_i INTEGER, PRIMARY KEY (crn, term, name));
    INSERT INTO sections (crn, term, subject_course, section, title, part_of_term)
      VALUES ('1', '${term}', 'GC1040', '001', 'Old', '1');
  `);
  db.close();
  assert.equal(
    writeScheduleSlice(
      term,
      { subject: "GC", complete: true },
      [section("1", "GC1040", [a("GLCH")], term)],
      "2026-12-02T00:00:00Z",
    ),
    true,
  );
  assert.deepEqual(
    rows(term).map((r) => r.code),
    ["GLCH"],
  );
  const r = new Database(scheduleDbPath(term), { readonly: true });
  assert.equal(attributesRecorded(r), false);
  r.close();
});
