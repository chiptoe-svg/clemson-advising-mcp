// Past-term snapshots gain Banner's section attributes from a backfill
// (2026-12-02), the same frozen-but-corrected path as the cross-list labels:
// only the attribute rows change, everything recorded stays.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";

const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "attrs-backfill-"));
process.env.STATE_DIR = STATE;
fs.mkdirSync(path.join(STATE, "clemson"), { recursive: true });

const { backfillBannerFields, scheduleDbPath, attributesRecorded } =
  await import("../src/clemson-schedule-db.ts");

/** A snapshot written before section_attributes existed. */
function oldSnapshot(term: string) {
  const db = new Database(scheduleDbPath(term));
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO meta VALUES ('fetched_at','2018-01-01T00:00:00Z');
    CREATE TABLE sections (crn TEXT NOT NULL, term TEXT NOT NULL,
      subject_course TEXT NOT NULL, section TEXT NOT NULL, title TEXT NOT NULL,
      part_of_term TEXT, cross_list TEXT, credit_hours REAL,
      enrollment INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (crn, term));
    INSERT INTO sections (crn, term, subject_course, section, title, credit_hours, enrollment)
      VALUES ('1', '${term}', 'COMM1800', '001', 'Old', 3, 33),
             ('2', '${term}', 'GC1040', '001', 'Old', 3, 12);
  `);
  db.close();
}

const f = (codes: string[]) => ({
  crossList: null,
  creditHours: 3,
  attributes: codes.map((code) => ({ code, description: null })),
});

test("backfill writes attribute rows into an old snapshot and claims them", () => {
  oldSnapshot("201801");
  const r = backfillBannerFields(
    "201801",
    new Map([
      ["1", f(["NONL"])],
      ["2", f([])],
    ]),
  );
  assert.equal(r.ok, true);
  assert.equal(r.ok && r.attributeRows, 1);
  const db = new Database(scheduleDbPath("201801"), { readonly: true });
  assert.deepEqual(
    db.prepare("SELECT crn, code FROM section_attributes").all(),
    [{ crn: "1", code: "NONL" }],
  );
  assert.equal(
    (
      db.prepare("SELECT enrollment FROM sections WHERE crn='1'").get() as {
        enrollment: number;
      }
    ).enrollment,
    33,
  );
  assert.equal(attributesRecorded(db), true);
  db.close();
});

test("a fetch missing a snapshot CRN leaves attributes unclaimed", () => {
  oldSnapshot("201805");
  const r = backfillBannerFields("201805", new Map([["1", f(["GLCH"])]]));
  assert.equal(r.ok, true);
  const db = new Database(scheduleDbPath("201805"), { readonly: true });
  assert.equal(attributesRecorded(db), false);
  db.close();
});

test("a rerun replaces a section's attributes rather than adding to them", () => {
  oldSnapshot("201808");
  backfillBannerFields(
    "201808",
    new Map([
      ["1", f(["NONL"])],
      ["2", f([])],
    ]),
  );
  backfillBannerFields(
    "201808",
    new Map([
      ["1", f(["GLCH"])],
      ["2", f([])],
    ]),
  );
  const db = new Database(scheduleDbPath("201808"), { readonly: true });
  assert.deepEqual(
    db.prepare("SELECT code FROM section_attributes WHERE crn='1'").all(),
    [{ code: "GLCH" }],
  );
  db.close();
});
