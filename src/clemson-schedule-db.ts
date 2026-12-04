// src/clemson-schedule-db.ts
// Per-term Banner schedule SQLite store.
//
// Schema: sections + meetings (per-day interval rows) + instructors + meta.
// Atomic write: write to <term>.db.tmp, fs.renameSync to <term>.db.
// Conflict check works directly on the meetings table via interval overlap.
import crypto from "crypto";
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";

import { STATE_DIR } from "./config-mcp.js";
import { log } from "./log.js";
import { roomCapacity } from "./clemson-room-capacity.js";
import { toEasternIso } from "./eastern-time.js";
import type {
  ClemsonMeeting,
  ClemsonSearchParams,
  ClemsonSearchResult,
  ClemsonSection,
  ClemsonTermSnapshot,
} from "./clemson-classes.js";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function scheduleDir(): string {
  return path.join(STATE_DIR, "clemson");
}
/** A Banner term code: four-digit year + two-digit month, e.g. 202608. */
export function isTermCode(term: string): boolean {
  return /^\d{6}$/.test(term);
}

export function scheduleDbPath(term: string): string {
  // The term is a path component. Every tool that accepts one should resolve
  // it first, but this is the one place a stray "../x" cannot get past —
  // openScheduleDb turns the throw into "no snapshot", never into a file read.
  if (!isTermCode(term))
    throw new Error(`not a term code: ${JSON.stringify(term)}`);
  return path.join(scheduleDir(), `${term}.db`);
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT
  );
  CREATE TABLE IF NOT EXISTS sections (
    crn                  TEXT NOT NULL,
    term                 TEXT NOT NULL,
    subject_course       TEXT NOT NULL,
    section              TEXT NOT NULL,
    title                TEXT NOT NULL,
    campus               TEXT,
    schedule_type        TEXT,
    instructional_method TEXT,
    -- Banner's part-of-term: "1" full term, "H1"/"H2" first/second half
    -- (Summer 1 / Summer 2), "MMA".."MMD" mini-mesters. Free in the search
    -- response and previously discarded, which is why "which part of summer
    -- was this?" was unanswerable (2026-09-08).
    part_of_term         TEXT,
    -- Banner's cross-list group code ("GC3"); see ClemsonSection.crossList.
    -- Meta "cross_list" = "recorded" when every row's value was read from
    -- Banner; a column added by a slice write-back leaves older rows null
    -- (unknown, not "not cross-listed").
    cross_list           TEXT,
    credit_hours         REAL,
    enrollment           INTEGER NOT NULL DEFAULT 0,
    max_enrollment       INTEGER NOT NULL DEFAULT 0,
    seats_available      INTEGER NOT NULL DEFAULT 0,
    wait_count           INTEGER NOT NULL DEFAULT 0,
    wait_capacity        INTEGER NOT NULL DEFAULT 0,
    open                 INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (crn, term)
  );
  CREATE TABLE IF NOT EXISTS meetings (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    crn       TEXT NOT NULL,
    term      TEXT NOT NULL,
    day       TEXT NOT NULL,
    start_min INTEGER,
    end_min   INTEGER,
    building  TEXT,
    room      TEXT,
    type      TEXT
  );
  CREATE TABLE IF NOT EXISTS instructors (
    crn       TEXT NOT NULL,
    term      TEXT NOT NULL,
    name      TEXT NOT NULL,
    email     TEXT,
    primary_i INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (crn, term, name)
  );
  CREATE INDEX IF NOT EXISTS idx_sections_subject ON sections(subject_course);
  CREATE INDEX IF NOT EXISTS idx_sections_term    ON sections(term);
  CREATE INDEX IF NOT EXISTS idx_meetings_crn     ON meetings(crn, term);
  CREATE INDEX IF NOT EXISTS idx_meetings_time    ON meetings(term, day, start_min, end_min);
`;

// ---------------------------------------------------------------------------
// Time helpers
// ---------------------------------------------------------------------------

function hhmMToMins(t: string): number | null {
  if (!t || t.length !== 4) return null;
  const h = parseInt(t.slice(0, 2), 10);
  const m = parseInt(t.slice(2), 10);
  return Number.isNaN(h) || Number.isNaN(m) ? null : h * 60 + m;
}

export function minsToHHMM(m: number): string {
  return (
    String(Math.floor(m / 60)).padStart(2, "0") +
    String(m % 60).padStart(2, "0")
  );
}

// ---------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------

/** Insert sections with their meetings and instructors. The caller owns the
 *  transaction. Shared by the full write and the slice write-back, so both
 *  store a section the same way. */
/** Banner section attributes, every one (2026-12-02): NONL, GLCH, HONR, …
 *  Created by insertSections, so snapshots written before it gain it on
 *  their next write. Meta "attributes" = "recorded" when every section's
 *  list was read from Banner. */
const SECTION_ATTRIBUTES_DDL = `
  CREATE TABLE IF NOT EXISTS section_attributes (
    crn         TEXT NOT NULL,
    term        TEXT NOT NULL,
    code        TEXT NOT NULL,
    description TEXT,
    PRIMARY KEY (crn, term, code)
  );
`;

function insertSections(
  db: Database.Database,
  term: string,
  sections: readonly ClemsonSection[],
): void {
  const insertSection = db.prepare(`
    INSERT OR REPLACE INTO sections
      (crn, term, subject_course, section, title, campus, schedule_type,
       instructional_method, part_of_term, cross_list, credit_hours,
       enrollment, max_enrollment, seats_available, wait_count,
       wait_capacity, open)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  const insertMeeting = db.prepare(`
    INSERT INTO meetings (crn, term, day, start_min, end_min, building, room, type)
    VALUES (?,?,?,?,?,?,?,?)
  `);
  db.exec(SECTION_ATTRIBUTES_DDL);
  const insertAttribute = db.prepare(
    "INSERT OR REPLACE INTO section_attributes (crn, term, code, description) VALUES (?,?,?,?)",
  );
  const insertInstructor = db.prepare(`
    INSERT OR REPLACE INTO instructors (crn, term, name, email, primary_i)
    VALUES (?,?,?,?,?)
  `);
  for (const s of sections) {
    insertSection.run(
      s.crn,
      term,
      s.subjectCourse,
      s.section,
      s.title,
      s.campus,
      s.scheduleType,
      s.instructionalMethod,
      s.partOfTerm ?? null,
      s.crossList ?? null,
      s.creditHours,
      s.enrollment,
      s.maxEnrollment,
      s.seatsAvailable,
      s.waitCount,
      s.waitCapacity,
      s.open ? 1 : 0,
    );
    for (const m of s.meetings) {
      if (!m.beginTime || !m.endTime) continue;
      const startMin = hhmMToMins(m.beginTime);
      const endMin = hhmMToMins(m.endTime);
      if (startMin === null || endMin === null) continue;
      for (const day of [...m.days]) {
        insertMeeting.run(
          s.crn,
          term,
          day,
          startMin,
          endMin,
          m.building,
          m.room,
          m.type,
        );
      }
    }
    for (const at of s.attributes ?? [])
      insertAttribute.run(s.crn, term, at.code, at.description);
    for (const inst of s.instructors) {
      insertInstructor.run(
        s.crn,
        term,
        inst.name,
        inst.email,
        inst.primary ? 1 : 0,
      );
    }
  }
}

/**
 * Write a term snapshot atomically (tmp + rename). Returns false — and leaves
 * whatever was on disk untouched — when the write fails. Callers MUST check it:
 * a refresh that swallowed this and reported "N sections" left the old
 * snapshot serving with nothing saying so (2026-08-28 review).
 */
export function writeScheduleDb(snap: ClemsonTermSnapshot): boolean {
  try {
    fs.mkdirSync(scheduleDir(), { recursive: true });
    const tmp = `${scheduleDbPath(snap.term)}.tmp`;
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ok if missing */
    }
    const db = new Database(tmp);
    try {
      db.exec(SCHEMA);
      const setMeta = db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)");
      setMeta.run("fetched_at", snap.fetchedAt);
      setMeta.run("term_description", snap.termDescription);
      // Only a Banner fetch carries the label on every section; a rebuild
      // from an older .json.gz archive does not, and must not claim it.
      if (snap.sections.every((s) => s.crossList !== undefined))
        setMeta.run("cross_list", "recorded");
      if (snap.sections.every((s) => s.attributes !== undefined))
        setMeta.run("attributes", "recorded");

      db.transaction(() => insertSections(db, snap.term, snap.sections))();
    } finally {
      db.close();
    }
    fs.renameSync(tmp, scheduleDbPath(snap.term));
    log.info("clemson schedule db written", {
      term: snap.term,
      sections: snap.sections.length,
    });
    return true;
  } catch (err) {
    log.warn("clemson schedule db write failed", {
      term: snap.term,
      err: String(err),
    });
    return false;
  }
}

/** What a live fetch covered: a subject (e.g. "GC") or one course of it
 *  ("GC" + "3450"). `complete` means the fetch holds every section Banner has
 *  for that slice — only then may sections missing from it be deleted. */
export interface ScheduleSlice {
  subject: string;
  courseNumber?: string;
  complete: boolean;
}

function sliceKey(slice: ScheduleSlice): string {
  return `${slice.subject.toUpperCase()}${(slice.courseNumber ?? "").toUpperCase()}`;
}

function inSlice(subjectCourse: string, slice: ScheduleSlice): boolean {
  const subject = slice.subject.toUpperCase();
  return slice.courseNumber
    ? subjectCourse === sliceKey(slice)
    : subjectCourse.startsWith(subject) &&
        /^[0-9]/.test(subjectCourse.slice(subject.length));
}

function removeSqliteFiles(file: string): void {
  for (const ext of ["", "-journal", "-wal", "-shm"])
    fs.rmSync(file + ext, { force: true });
}

/** Copies (and journals) a killed write left behind. Only stale ones: a fresh
 *  copy may be another writer's, mid-write. */
const STALE_SLICE_COPY_MS = 10 * 60 * 1000;
function sweepStaleSliceCopies(live: string): void {
  const dir = path.dirname(live);
  const prefix = `${path.basename(live)}.slice-tmp`;
  for (const f of fs.readdirSync(dir)) {
    if (!f.startsWith(prefix)) continue;
    const full = path.join(dir, f);
    try {
      if (Date.now() - fs.statSync(full).mtimeMs > STALE_SLICE_COPY_MS)
        fs.rmSync(full, { force: true });
    } catch {
      /* raced with its owner: theirs to clean */
    }
  }
}

/**
 * Write a live fetch back into the term's snapshot (2026-10-27: a refresh
 * showed GC 3450 at 2:00 and the next snapshot answer in the same chat showed
 * the morning's 3:30).
 *
 * The live file is never opened for writing: the slice is applied to this
 * write's own copy, which is renamed over it, exactly as the nightly full
 * write does. A write killed part-way leaves only its copy (swept once stale),
 * never a journal beside the live file — the hostile review of the in-place
 * version reproduced readers failing on such a journal, and the next nightly
 * file being silently rolled back by it. If the file was replaced between the
 * copy and the rename (a nightly), this write is dropped so the nightly
 * stands; a nightly that renames after this write simply supersedes it.
 *
 * A complete fetch replaces its slice, dropping sections Banner no longer
 * lists. An incomplete one (Banner-side filters such as open seats only, or
 * pages that did not add up) only replaces the sections it holds and deletes
 * nothing else. Duplicate CRNs keep the last copy. Refused — false, nothing
 * written — when there is no snapshot file to update (a slice must never pose
 * as a whole term), when the fetch is empty, when any section falls outside
 * the slice or the term, or when the file predates part_of_term (archived
 * terms are frozen).
 */
export function writeScheduleSlice(
  term: string,
  slice: ScheduleSlice,
  sections: readonly ClemsonSection[],
  fetchedAt: string,
): boolean {
  if (!isTermCode(term) || sections.length === 0) return false;
  if (
    !sections.every((s) => s.term === term && inSlice(s.subjectCourse, slice))
  )
    return false;
  const p = scheduleDbPath(term);
  if (!fs.existsSync(p)) return false;
  // Each write its own copy: a name shared across processes let concurrent
  // writers delete and rename each other's copies (hostile review, round 2).
  const tmp = `${p}.slice-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const unique = [...new Map(sections.map((s) => [s.crn, s])).values()];
  try {
    sweepStaleSliceCopies(p);
    const ino = fs.statSync(p).ino;
    fs.copyFileSync(p, tmp);
    const db = new Database(tmp, { fileMustExist: true });
    try {
      if (!snapshotHasColumn(db, "part_of_term")) return false;
      if (!snapshotHasColumn(db, "cross_list"))
        db.exec("ALTER TABLE sections ADD COLUMN cross_list TEXT");
      const match = slice.courseNumber
        ? { sql: "subject_course = ?", arg: sliceKey(slice) }
        : {
            sql: "subject_course GLOB ?",
            arg: `${slice.subject.toUpperCase()}[0-9]*`,
          };
      db.transaction(() => {
        db.exec(
          "CREATE TABLE IF NOT EXISTS slice_fetched (slice TEXT PRIMARY KEY, fetched_at TEXT NOT NULL)",
        );
        const gone = slice.complete
          ? (
              db
                .prepare(
                  `SELECT crn FROM sections WHERE term = ? AND ${match.sql}`,
                )
                .all(term, match.arg) as { crn: string }[]
            ).map((r) => r.crn)
          : [];
        const del = [
          "DELETE FROM meetings WHERE crn = ? AND term = ?",
          "DELETE FROM instructors WHERE crn = ? AND term = ?",
          "DELETE FROM sections WHERE crn = ? AND term = ?",
        ];
        db.exec(SECTION_ATTRIBUTES_DDL);
        const delStmts = [
          ...del,
          "DELETE FROM section_attributes WHERE crn = ? AND term = ?",
        ].map((q) => db.prepare(q));
        for (const crn of new Set([...gone, ...unique.map((s) => s.crn)]))
          for (const d of delStmts) d.run(crn, term);
        insertSections(db, term, unique);
        if (slice.complete)
          db.prepare("INSERT OR REPLACE INTO slice_fetched VALUES (?, ?)").run(
            sliceKey(slice),
            fetchedAt,
          );
      })();
    } finally {
      db.close();
    }
    // A nightly that replaced the file since the copy was taken wins: renaming
    // this pre-nightly copy over it would throw the whole refresh away.
    if (fs.statSync(p).ino !== ino) {
      log.warn("clemson schedule slice dropped: snapshot replaced meanwhile", {
        term,
        slice: sliceKey(slice),
      });
      return false;
    }
    fs.renameSync(tmp, p);
    log.info("clemson schedule slice written", {
      term,
      slice: sliceKey(slice),
      complete: slice.complete,
      sections: unique.length,
    });
    return true;
  } catch (err) {
    log.warn("clemson schedule slice write failed", {
      term,
      slice: sliceKey(slice),
      err: String(err),
    });
    return false;
  } finally {
    removeSqliteFiles(tmp); // gone after a rename; cleared after a refusal
  }
}

/** What the backfill takes from Banner for one CRN. */
export interface BackfillFields {
  crossList: string | null;
  creditHours: number | null;
  /** Banner's section attributes; absent = not fetched, rows left alone. */
  attributes?: { code: string; description: string | null }[];
}

/**
 * Correct a past-term snapshot from a fresh Banner fetch of the same term,
 * changing two columns only (2026-10-30): the cross-list label, which wasn't
 * kept before, and credit hours, which were stored at the course minimum for
 * variable-credit sections before 3e8c25a. Past terms are frozen otherwise:
 * enrollments and meetings stay as recorded. CRNs the snapshot doesn't hold
 * are counted and ignored; its CRNs the fetch lacks are left alone. Same
 * copy-and-rename as writeScheduleSlice, dropped if a nightly replaced the
 * file meanwhile. Refused when there is no snapshot.
 */
export function backfillBannerFields(
  term: string,
  fields: ReadonlyMap<string, BackfillFields>,
):
  | {
      ok: true;
      labeled: number;
      creditsChanged: number;
      /** Attribute rows written (2026-12-02). */
      attributeRows: number;
      unknownCrns: number;
      /** Snapshot CRNs the fetch lacked: their labels stay unknown. */
      missingFromFetch: number;
      /** Whether the snapshot now claims every label (missingFromFetch 0). */
      recorded: boolean;
    }
  | { ok: false; reason: string } {
  if (!isTermCode(term)) return { ok: false, reason: "not a term code" };
  const p = scheduleDbPath(term);
  if (!fs.existsSync(p)) return { ok: false, reason: "no snapshot" };
  const tmp = `${p}.slice-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    sweepStaleSliceCopies(p);
    const ino = fs.statSync(p).ino;
    fs.copyFileSync(p, tmp);
    const db = new Database(tmp, { fileMustExist: true });
    let labeled = 0;
    let creditsChanged = 0;
    let unknownCrns = 0;
    let missingFromFetch = 0;
    let attributeRows = 0;
    let attributesFetched = true;
    try {
      db.transaction(() => {
        if (!snapshotHasColumn(db, "cross_list"))
          db.exec("ALTER TABLE sections ADD COLUMN cross_list TEXT");
        const get = db.prepare(
          "SELECT credit_hours FROM sections WHERE crn = ? AND term = ?",
        );
        const set = db.prepare(
          "UPDATE sections SET cross_list = ?, credit_hours = ? WHERE crn = ? AND term = ?",
        );
        db.exec(SECTION_ATTRIBUTES_DDL);
        const clearAttrs = db.prepare(
          "DELETE FROM section_attributes WHERE crn = ? AND term = ?",
        );
        const addAttr = db.prepare(
          "INSERT OR REPLACE INTO section_attributes (crn, term, code, description) VALUES (?,?,?,?)",
        );
        for (const [crn, f] of fields) {
          const row = get.get(crn, term) as
            { credit_hours: number | null } | undefined;
          if (!row) {
            unknownCrns++;
            continue;
          }
          set.run(f.crossList, f.creditHours, crn, term);
          if (f.attributes === undefined) attributesFetched = false;
          else {
            clearAttrs.run(crn, term);
            for (const at of f.attributes) {
              addAttr.run(crn, term, at.code, at.description);
              attributeRows++;
            }
          }
          if (f.crossList) labeled++;
          if (row.credit_hours !== f.creditHours) creditsChanged++;
        }
        const crns = db
          .prepare("SELECT crn FROM sections WHERE term = ?")
          .all(term) as { crn: string }[];
        missingFromFetch = crns.filter((r) => !fields.has(r.crn)).length;
        // Labels are claimed only when every section's came from Banner.
        if (missingFromFetch === 0)
          db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(
            "cross_list",
            "recorded",
          );
        if (missingFromFetch === 0 && attributesFetched)
          db.prepare("INSERT OR REPLACE INTO meta VALUES (?, ?)").run(
            "attributes",
            "recorded",
          );
      })();
    } finally {
      db.close();
    }
    if (fs.statSync(p).ino !== ino)
      return { ok: false, reason: "snapshot replaced meanwhile; rerun" };
    fs.renameSync(tmp, p);
    log.info("clemson snapshot backfill written", {
      term,
      labeled,
      creditsChanged,
    });
    return {
      ok: true,
      labeled,
      creditsChanged,
      attributeRows,
      unknownCrns,
      missingFromFetch,
      recorded: missingFromFetch === 0,
    };
  } catch (err) {
    return { ok: false, reason: String(err) };
  } finally {
    removeSqliteFiles(tmp);
  }
}

/** Whether every section's attribute list was read from Banner. */
export function attributesRecorded(db: Database.Database): boolean {
  try {
    const row = db
      .prepare("SELECT value FROM meta WHERE key = 'attributes'")
      .get() as { value: string } | undefined;
    return row?.value === "recorded";
  } catch {
    return false;
  }
}

/** Whether every section's cross-list label was read from Banner. */
export function crossListRecorded(db: Database.Database): boolean {
  try {
    const row = db
      .prepare("SELECT value FROM meta WHERE key = 'cross_list'")
      .get() as { value: string } | undefined;
    return row?.value === "recorded" && snapshotHasColumn(db, "cross_list");
  } catch {
    return false;
  }
}

/** When a query's slice was last refreshed live, if later than the file:
 *  the subject's time for a subject query; the course's or the subject's,
 *  whichever is later, for a course query. Null when none is recorded. */
export function sliceFetchedAt(
  db: Database.Database,
  subject: string | undefined,
  courseNumber: string | undefined,
): string | null {
  if (!subject) return null;
  const keys = [subject.toUpperCase()];
  if (courseNumber) keys.push(`${subject.toUpperCase()}${courseNumber}`);
  try {
    const row = db
      .prepare(
        `SELECT MAX(fetched_at) t FROM slice_fetched WHERE slice IN (${keys.map(() => "?").join(",")})`,
      )
      .get(...keys) as { t: string | null } | undefined;
    return row?.t ? toEasternIso(row.t) : null;
  } catch {
    return null; // no slice_fetched table: never refreshed since the full write
  }
}

// ---------------------------------------------------------------------------
// Open + meta
// ---------------------------------------------------------------------------

export interface ScheduleDbMeta {
  fetchedAt: string;
  termDescription: string;
}

export function openScheduleDb(term: string): Database.Database | null {
  // Not a term code → no snapshot. Never a thrown path error up into a tool.
  if (!isTermCode(term)) return null;
  const p = scheduleDbPath(term);
  try {
    fs.statSync(p);
  } catch {
    return null;
  }
  try {
    return new Database(p, { readonly: true, fileMustExist: true });
  } catch (err) {
    log.warn("clemson schedule db open failed", { term, err: String(err) });
    return null;
  }
}

/**
 * Whether a snapshot carries a given `sections` column.
 *
 * Snapshots are opened READ-ONLY and past terms are never re-swept — a term
 * that has ended is frozen by design — so a column added later can never be
 * back-filled by migration into the archive. The 34 snapshots held when
 * part_of_term was added (2026-09-08) therefore lack it permanently, and a
 * SELECT naming it unconditionally would fail on every one of them. Callers
 * ask first and report null for the older files, which is the honest answer:
 * the value was not recorded, rather than being absent from Banner.
 */
export function snapshotHasColumn(
  db: Database.Database,
  column: string,
): boolean {
  try {
    const cols = db.prepare("PRAGMA table_info(sections)").all() as Array<{
      name: string;
    }>;
    return cols.some((c) => c.name === column);
  } catch {
    return false;
  }
}

/** One section as the snapshot records it, with its meeting rows. */
export interface SnapshotSection {
  crn: string;
  subject_course: string;
  section: string;
  title: string;
  credit_hours: number | null;
  meetings: Array<{
    day: string;
    start_min: number | null;
    end_min: number | null;
    building: string | null;
    room: string | null;
  }>;
}

/**
 * Look up sections by CRN in a term snapshot, returning the rows that exist AND
 * the CRNs that do not.
 *
 * The `notFound` list is the load-bearing half. This backs the advisor's
 * host-side check that a model-proposed CRN is real, and a fabricated CRN that
 * came back as merely an absent row would be indistinguishable from a section
 * with no meetings — which is exactly the failure the check exists to catch.
 * Absence is reported, never implied.
 */
export function getSectionsByCrn(
  db: Database.Database,
  term: string,
  crns: string[],
): { sections: SnapshotSection[]; notFound: string[] } {
  const unique = [...new Set(crns)];
  if (unique.length === 0) return { sections: [], notFound: [] };
  const phs = unique.map(() => "?").join(",");

  const rows = db
    .prepare(
      `SELECT crn, subject_course, section, title, credit_hours
         FROM sections WHERE term = ? AND crn IN (${phs})`,
    )
    .all(term, ...unique) as Array<Omit<SnapshotSection, "meetings">>;

  const meetingRows = db
    .prepare(
      `SELECT crn, day, start_min, end_min, building, room
         FROM meetings WHERE term = ? AND crn IN (${phs})`,
    )
    .all(term, ...unique) as Array<
    { crn: string } & SnapshotSection["meetings"][number]
  >;

  const byCrn = new Map<string, SnapshotSection>();
  for (const r of rows) byCrn.set(r.crn, { ...r, meetings: [] });
  for (const m of meetingRows) {
    const { crn, ...rest } = m;
    byCrn.get(crn)?.meetings.push(rest);
  }

  return {
    sections: unique.filter((c) => byCrn.has(c)).map((c) => byCrn.get(c)!),
    notFound: unique.filter((c) => !byCrn.has(c)),
  };
}

/**
 * Resolve CRNs from course + section, for pastes that carry no CRN (Clemson
 * Navigator exports). Course codes compare spaceless and case-insensitively
 * ("GC 3400" == "GC3400"). One entry per input, aligned BY INDEX.
 *
 * Null means "no single match" — either nothing matched, or more than one did.
 * Ambiguity is a null, never a guess: picking one of two sections silently
 * assigns a student to a class they may not be in.
 */
export function resolveCrns(
  db: Database.Database,
  term: string,
  wanted: ReadonlyArray<{ subjectCourse: string; section: string }>,
): (string | null)[] {
  const stmt = db.prepare(
    `SELECT crn FROM sections
      WHERE term = ? AND UPPER(REPLACE(subject_course, ' ', '')) = ? AND section = ?`,
  );
  return wanted.map((w) => {
    const rows = stmt.all(
      term,
      w.subjectCourse.replace(/\s+/g, "").toUpperCase(),
      w.section,
    ) as Array<{ crn: string }>;
    return rows.length === 1 ? rows[0]!.crn : null;
  });
}

/** One instructor identity as the snapshot records it. */
export interface InstructorIdentity {
  name: string;
  email: string | null;
}

/** A meeting an instructor teaches, with its section identity. */
export interface InstructorMeeting {
  crn: string;
  subject_course: string;
  section: string;
  title: string;
  day: string;
  start_min: number | null;
  end_min: number | null;
  building: string | null;
  room: string | null;
}

/**
 * The words of a name query: lowercased, split on anything that is not a
 * letter or digit. A name matches when EVERY word appears in it (each as a
 * substring, in any order), so "Carl Hollingsworth", "Hollingsworth, Carl"
 * and "hollingsworth" all find Banner's "Carl W Hollingsworth". A plain
 * substring missed every instructor listed with a middle initial — 359 in
 * Fall 2026 — and reported them as not teaching (2026-09-29). A single word
 * behaves exactly as the old substring did.
 *
 * Returns [] for a query with no words; callers must treat that as matching
 * NOBODY, never as "no condition".
 */
export function nameWords(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/**
 * Distinct instructor identities matching a query — by exact email
 * (case-insensitive) when the query contains "@", by name words otherwise
 * (see nameWords). Returns ALL matches so the caller can distinguish
 * "one person" from "ambiguous name" instead of silently picking one.
 */
export function matchInstructors(
  db: Database.Database,
  term: string,
  query: string,
): InstructorIdentity[] {
  const q = query.trim();
  if (q.includes("@")) {
    return db
      .prepare(
        `SELECT DISTINCT name, email FROM instructors
          WHERE term = ? AND LOWER(email) = LOWER(?)`,
      )
      .all(term, q) as InstructorIdentity[];
  }
  const words = nameWords(q);
  if (words.length === 0) return [];
  const clauses = words
    .map(() => `LOWER(name) LIKE '%' || ? || '%'`)
    .join(" AND ");
  return db
    .prepare(
      `SELECT DISTINCT name, email FROM instructors WHERE term = ? AND ${clauses}`,
    )
    .all(term, ...words) as InstructorIdentity[];
}

/**
 * Every section an instructor teaches in a term, whether or not it has
 * meeting rows. Untimed sections (internships, independent study) have none,
 * so a list built from meetings alone silently drops them (2026-10-07).
 */
export function findInstructorSections(
  db: Database.Database,
  term: string,
  email: string | null,
  name: string,
): { crn: string; subject_course: string; section: string; title: string }[] {
  const who = email ? "LOWER(i.email) = LOWER(?)" : "i.name = ?";
  return db
    .prepare(
      `SELECT DISTINCT s.crn, s.subject_course, s.section, s.title
         FROM instructors i
         JOIN sections s ON s.crn = i.crn AND s.term = i.term
        WHERE i.term = ? AND ${who}
        ORDER BY s.crn`,
    )
    .all(term, email ?? name) as {
    crn: string;
    subject_course: string;
    section: string;
    title: string;
  }[];
}

/**
 * Every meeting an instructor teaches in a term that falls on one of `days`
 * and (when a window is given) overlaps [windowStart, windowEnd) minutes.
 * A meeting with no recorded time cannot overlap a window and is excluded —
 * same convention as check-conflicts.
 */
export function findInstructorMeetings(
  db: Database.Database,
  term: string,
  email: string | null,
  name: string,
  days: readonly string[],
  windowStart: number | null,
  windowEnd: number | null,
): InstructorMeeting[] {
  const dayPhs = days.map(() => "?").join(",");
  const who = email ? "LOWER(i.email) = LOWER(?)" : "i.name = ?";
  const rows = db
    .prepare(
      `SELECT s.crn, s.subject_course, s.section, s.title,
              m.day, m.start_min, m.end_min, m.building, m.room
         FROM instructors i
         JOIN meetings m ON m.crn = i.crn AND m.term = i.term
         JOIN sections s ON s.crn = i.crn AND s.term = i.term
        WHERE i.term = ? AND ${who} AND m.day IN (${dayPhs})
        ORDER BY m.start_min, s.crn`,
    )
    .all(term, email ?? name, ...days) as InstructorMeeting[];
  if (windowStart === null || windowEnd === null) return rows;
  return rows.filter(
    (m) =>
      m.start_min !== null &&
      m.end_min !== null &&
      m.start_min < windowEnd &&
      m.end_min > windowStart,
  );
}

export function getScheduleDbMeta(db: Database.Database): ScheduleDbMeta {
  const rows = db.prepare("SELECT key, value FROM meta").all() as Array<{
    key: string;
    value: string;
  }>;
  const m = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    // Stored as UTC ISO; surfaced with an explicit Eastern offset so the
    // model never reads "09:02Z" as a local 9:02 (see eastern-time.ts).
    fetchedAt: toEasternIso(m["fetched_at"] ?? ""),
    termDescription: m["term_description"] ?? "",
  };
}

// ---------------------------------------------------------------------------
// Internal row types
// ---------------------------------------------------------------------------

interface SectionRow {
  crn: string;
  subject_course: string;
  section: string;
  title: string;
  campus: string | null;
  schedule_type: string | null;
  instructional_method: string | null;
  part_of_term: string | null;
  credit_hours: number | null;
  enrollment: number;
  max_enrollment: number;
  seats_available: number;
  wait_count: number;
  wait_capacity: number;
  open: number;
}
interface MeetingRow {
  crn: string;
  day: string;
  start_min: number | null;
  end_min: number | null;
  building: string | null;
  room: string | null;
  type: string | null;
}
interface InstructorRow {
  crn: string;
  name: string;
  email: string | null;
  primary_i: number;
}

// ---------------------------------------------------------------------------
// Reconstruct ClemsonSection[] from DB rows
// ---------------------------------------------------------------------------

function buildSections(
  db: Database.Database,
  term: string,
  termDescription: string,
  rows: SectionRow[],
): ClemsonSection[] {
  if (rows.length === 0) return [];
  const crns = rows.map((r) => r.crn);
  const phs = crns.map(() => "?").join(",");

  const mRows = db
    .prepare(
      `SELECT crn, day, start_min, end_min, building, room, type
       FROM meetings WHERE term = ? AND crn IN (${phs})
         AND start_min IS NOT NULL AND end_min IS NOT NULL`,
    )
    .all(term, ...crns) as MeetingRow[];

  const iRows = db
    .prepare(
      `SELECT crn, name, email, primary_i
       FROM instructors WHERE term = ? AND crn IN (${phs})`,
    )
    .all(term, ...crns) as InstructorRow[];

  // Group meeting rows by crn → interval key → collect days
  type MGroup = {
    startMin: number;
    endMin: number;
    building: string | null;
    room: string | null;
    type: string | null;
    days: string[];
  };
  const meetingMap = new Map<string, Map<string, MGroup>>();
  for (const m of mRows) {
    if (!meetingMap.has(m.crn)) meetingMap.set(m.crn, new Map());
    const key = `${m.start_min}:${m.end_min}:${m.building ?? ""}:${m.room ?? ""}:${m.type ?? ""}`;
    const byInterval = meetingMap.get(m.crn)!;
    if (!byInterval.has(key)) {
      byInterval.set(key, {
        startMin: m.start_min ?? 0,
        endMin: m.end_min ?? 0,
        building: m.building,
        room: m.room,
        type: m.type,
        days: [],
      });
    }
    byInterval.get(key)!.days.push(m.day);
  }

  // Group instructors by crn
  const instMap = new Map<
    string,
    Array<{ name: string; email: string | null; primary: boolean }>
  >();
  for (const i of iRows) {
    if (!instMap.has(i.crn)) instMap.set(i.crn, []);
    instMap.get(i.crn)!.push({
      name: i.name,
      email: i.email,
      primary: i.primary_i === 1,
    });
  }

  const DAY_ORDER = "MTWRFSU";
  return rows.map((row) => {
    const mgMap = meetingMap.get(row.crn);
    const meetings: ClemsonMeeting[] = mgMap
      ? [...mgMap.values()].map((mg) => ({
          days: [...mg.days]
            .sort((a, b) => DAY_ORDER.indexOf(a) - DAY_ORDER.indexOf(b))
            .join(""),
          beginTime: minsToHHMM(mg.startMin),
          endTime: minsToHHMM(mg.endMin),
          building: mg.building,
          room: mg.room,
          roomCapacity: roomCapacity(mg.building, mg.room),
          startDate: null, // not stored in DB — Banner value available on live results only
          endDate: null,
          type: mg.type,
        }))
      : [];
    return {
      term,
      termDescription,
      crn: row.crn,
      subjectCourse: row.subject_course,
      section: row.section,
      title: row.title,
      campus: row.campus,
      scheduleType: row.schedule_type,
      instructionalMethod: row.instructional_method,
      partOfTerm: row.part_of_term,
      creditHours: row.credit_hours,
      enrollment: row.enrollment,
      maxEnrollment: row.max_enrollment,
      seatsAvailable: row.seats_available,
      waitCount: row.wait_count,
      waitCapacity: row.wait_capacity,
      open: row.open === 1,
      instructors: instMap.get(row.crn) ?? [],
      meetings,
    };
  });
}

// ---------------------------------------------------------------------------
// Query (paginated search — mirrors filterFromSnapshot)
// ---------------------------------------------------------------------------

export function queryScheduleDb(
  db: Database.Database,
  params: ClemsonSearchParams,
): ClemsonSearchResult {
  const meta = getScheduleDbMeta(db);
  const conditions: string[] = ["term = ?"];
  const bindings: unknown[] = [params.term];

  // subject_course is stored in Banner's spaceless form ("GC1010"), so filters
  // must match that — not "GC 1010". Subject is anchored to the alpha→digit
  // boundary via GLOB so "AS" does not also match "ASTR…" (real prefix clashes
  // exist: AS/ASTR, CH/CHE, ED/EDL, …).
  const subject = params.subject?.toUpperCase();
  if (subject && params.courseNumber) {
    conditions.push("subject_course = ?");
    bindings.push(`${subject}${params.courseNumber}`);
  } else if (subject) {
    conditions.push("subject_course GLOB ?");
    bindings.push(`${subject}[0-9]*`);
  } else if (params.courseNumber) {
    conditions.push("subject_course LIKE ?");
    bindings.push(`%${params.courseNumber}`);
  }
  if (params.openOnly) conditions.push("open = 1");

  const where = conditions.join(" AND ");
  const allRows = db
    .prepare(
      `SELECT * FROM sections WHERE ${where} ORDER BY subject_course, section`,
    )
    .all(...bindings) as SectionRow[];

  const totalCount = allRows.length;
  const offset = params.offset ?? 0;
  const max = Math.min(Math.max(params.max ?? 50, 1), 500);
  const pageRows = allRows.slice(offset, offset + max);

  return {
    totalCount,
    sections: buildSections(db, params.term, meta.termDescription, pageRows),
    snapshotDate: meta.fetchedAt,
    scope: "snapshot",
  };
}

// ---------------------------------------------------------------------------
// Load ALL sections (for room availability + instructor tools)
// ---------------------------------------------------------------------------

export function loadAllSectionsFromDb(
  db: Database.Database,
  term: string,
): { sections: ClemsonSection[]; meta: ScheduleDbMeta } {
  const meta = getScheduleDbMeta(db);
  const rows = db
    .prepare(
      "SELECT * FROM sections WHERE term = ? ORDER BY subject_course, section",
    )
    .all(term) as SectionRow[];
  return {
    sections: buildSections(db, term, meta.termDescription, rows),
    meta,
  };
}

// ---------------------------------------------------------------------------
// Conflict check helpers (used by MCP tools)
// ---------------------------------------------------------------------------

export interface MeetingInterval {
  crn: string;
  day: string;
  startMin: number;
  endMin: number;
  building: string | null;
  room: string | null;
}

export function getMeetingsForCrns(
  db: Database.Database,
  term: string,
  crns: string[],
): MeetingInterval[] {
  if (crns.length === 0) return [];
  const phs = crns.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT crn, day, start_min AS startMin, end_min AS endMin, building, room
       FROM meetings
       WHERE term = ? AND crn IN (${phs})
         AND start_min IS NOT NULL AND end_min IS NOT NULL`,
    )
    .all(term, ...crns) as MeetingInterval[];
  return rows;
}

export interface ConflictPair {
  crn_a: string;
  crn_b: string;
  day: string;
  overlap_start: string; // HHMM
  overlap_end: string; // HHMM
}

export function findConflicts(meetings: MeetingInterval[]): ConflictPair[] {
  const conflicts: ConflictPair[] = [];
  for (let i = 0; i < meetings.length; i++) {
    for (let j = i + 1; j < meetings.length; j++) {
      const a = meetings[i];
      const b = meetings[j];
      if (a.crn === b.crn) continue;
      if (a.day !== b.day) continue;
      // Overlap: a.start < b.end AND b.start < a.end
      if (a.startMin < b.endMin && b.startMin < a.endMin) {
        conflicts.push({
          crn_a: a.crn,
          crn_b: b.crn,
          day: a.day,
          overlap_start: minsToHHMM(Math.max(a.startMin, b.startMin)),
          overlap_end: minsToHHMM(Math.min(a.endMin, b.endMin)),
        });
      }
    }
  }
  return conflicts;
}

/**
 * One row per (instructor, section, meeting) for teaching-load math, with the
 * meeting LEFT-joined so a section with no meeting rows still appears (its
 * start/end come back null). Filters: subject prefix (e.g. "GC" matches
 * GC1010 but not a hypothetical GCX999), and/or one instructor by exact email
 * or exact Banner name. Aggregation happens in the tool layer, where credit
 * hours are counted once per section however many meetings it has.
 * Cross-list labels come only from a snapshot that records them all: one
 * label written back into an older file would split a pair whose partner's
 * label is still unknown.
 */
export interface TeachingLoadRow {
  name: string;
  email: string | null;
  crn: string;
  subject_course: string;
  section: string;
  title: string;
  credit_hours: number | null;
  cross_list: string | null;
  day: string | null;
  start_min: number | null;
  end_min: number | null;
}

export function teachingLoadRows(
  db: Database.Database,
  term: string,
  subject: string | null,
  email: string | null,
  name: string | null,
): TeachingLoadRow[] {
  const conds = ["i.term = ?"];
  const params: unknown[] = [term];
  if (subject) {
    conds.push("s.subject_course GLOB ?");
    params.push(subject.toUpperCase() + "[0-9]*");
  }
  if (email) {
    conds.push("LOWER(i.email) = LOWER(?)");
    params.push(email);
  } else if (name) {
    conds.push("i.name = ?");
    params.push(name);
  }
  return db
    .prepare(
      `SELECT i.name, i.email, s.crn, s.subject_course, s.section, s.title,
              s.credit_hours,
              ${crossListRecorded(db) ? "s.cross_list" : "NULL AS cross_list"},
              m.day, m.start_min, m.end_min
         FROM instructors i
         JOIN sections s ON s.crn = i.crn AND s.term = i.term
         LEFT JOIN meetings m ON m.crn = i.crn AND m.term = i.term
        WHERE ${conds.join(" AND ")}
        ORDER BY i.name, s.crn`,
    )
    .all(...params) as TeachingLoadRow[];
}

/** "comm1800" / "COMM 1800" → "COMM 1800"; null when not a course code. */
function courseKey(code: string): string | null {
  const m = /^\s*([A-Za-z]{2,4})\s*(\d{4}[A-Za-z]?)\s*$/.exec(code);
  return m ? `${m[1].toUpperCase()} ${m[2].toUpperCase()}` : null;
}

/**
 * A course's Banner section attributes (Chip, 2026-12-02: a gen-ed tag
 * follows the term a course is taken, not the student's catalog year). For
 * each course: the given term's tags when that held term offers it, else the
 * tags of the most recent held term that does. Only snapshots whose
 * attributes were read in full count. A course with no section in any of them
 * is absent; one offered without tags has [].
 */
export function courseTags(
  codes: readonly string[],
  term?: string,
): Map<string, { tags: string[]; term: string }> {
  const out = new Map<string, { tags: string[]; term: string }>();
  const want = new Map<string, string>(); // "COMM1800" → "COMM 1800"
  for (const c of codes) {
    const k = courseKey(c);
    if (k) want.set(k.replace(" ", ""), k);
  }
  let held: string[];
  try {
    held = fs
      .readdirSync(scheduleDir())
      .filter((f) => /^\d{6}\.db$/.test(f))
      .map((f) => f.slice(0, 6))
      .sort()
      .reverse();
  } catch {
    return out;
  }
  const order =
    term && held.includes(term)
      ? [term, ...held.filter((t) => t !== term)]
      : held;
  for (const t of order) {
    const pending = [...want.keys()].filter((k) => !out.has(want.get(k)!));
    if (pending.length === 0) break;
    const db = openScheduleDb(t);
    if (!db) continue;
    try {
      if (!attributesRecorded(db)) continue;
      const rows = db
        .prepare(
          `SELECT s.subject_course AS course, a.code AS code
             FROM sections s LEFT JOIN section_attributes a
               ON a.crn = s.crn AND a.term = s.term
            WHERE s.subject_course IN (${pending.map(() => "?").join(",")})`,
        )
        .all(...pending) as { course: string; code: string | null }[];
      const found = new Map<string, Set<string>>();
      for (const r of rows) {
        const set = found.get(r.course) ?? new Set<string>();
        if (r.code) set.add(r.code);
        found.set(r.course, set);
      }
      for (const [course, set] of found)
        out.set(want.get(course)!, { tags: [...set].sort(), term: t });
    } finally {
      db.close();
    }
  }
  return out;
}

/**
 * What Banner's newest held term says of a course the catalog may not list
 * yet (logic review 2026-12-02: 116 Spring 2027 courses, HUM 3060 among them,
 * were "not found" by get-course). Title, credit hours, cross-list group and
 * tags from the most recent term that offers it; null when none does.
 */
export function scheduleCourseFacts(code: string): {
  term: string;
  title: string;
  credit_hours: number | null;
  cross_list: string | null;
  tags: string[] | null;
  sections: number;
} | null {
  const k = courseKey(code);
  if (!k) return null;
  const spaceless = k.replace(" ", "");
  let held: string[];
  try {
    held = fs
      .readdirSync(scheduleDir())
      .filter((f) => /^\d{6}\.db$/.test(f))
      .map((f) => f.slice(0, 6))
      .sort()
      .reverse();
  } catch {
    return null;
  }
  for (const t of held) {
    const db = openScheduleDb(t);
    if (!db) continue;
    try {
      const rows = db
        .prepare(
          `SELECT title, credit_hours${crossListRecorded(db) ? ", cross_list" : ", NULL AS cross_list"}
             FROM sections WHERE term = ? AND subject_course = ?`,
        )
        .all(t, spaceless) as {
        title: string;
        credit_hours: number | null;
        cross_list: string | null;
      }[];
      if (rows.length === 0) continue;
      const tags = attributesRecorded(db)
        ? (
            db
              .prepare(
                `SELECT DISTINCT a.code FROM section_attributes a
                   JOIN sections s ON s.crn = a.crn AND s.term = a.term
                  WHERE s.term = ? AND s.subject_course = ? ORDER BY a.code`,
              )
              .all(t, spaceless) as { code: string }[]
          ).map((r) => r.code)
        : null;
      return {
        term: t,
        title: rows[0].title,
        credit_hours: rows[0].credit_hours,
        cross_list: rows.find((r) => r.cross_list)?.cross_list ?? null,
        tags,
        sections: rows.length,
      };
    } finally {
      db.close();
    }
  }
  return null;
}

export interface SummerHalf {
  year: number;
  /** Banner's part of term: "1" is the full summer; a mini-session (MMA–MMD)
   *  is "other", with Banner's code. */
  half: "H1" | "H2" | "full" | "other";
  part_of_term?: string;
}

/**
 * Which part of summer each course ran in, for each of the newest `limit`
 * held summers, newest first (Cob_advisor for suggest-classes Part 2; Chip,
 * 2026-12-03: Summer I → Summer II chains, and a warning when a course's half
 * has moved — GC 4480 ran H2, full, full, H1). Every section counts, labs
 * included. A course with no section in those summers is absent; `years` says
 * which summers were read.
 */
export function summerHalves(
  codes: readonly string[],
  limit = 5,
): { years: number[]; courses: Map<string, SummerHalf[]> } {
  const want = new Map<string, string>();
  for (const c of codes) {
    const k = courseKey(c);
    if (k) want.set(k.replace(" ", ""), k);
  }
  let held: string[];
  try {
    held = fs
      .readdirSync(scheduleDir())
      .filter((f) => /^\d{4}05\.db$/.test(f))
      .map((f) => f.slice(0, 6))
      .sort()
      .reverse();
  } catch {
    held = [];
  }
  const years: number[] = [];
  const courses = new Map<string, SummerHalf[]>();
  for (const t of held) {
    if (years.length >= limit) break;
    const db = openScheduleDb(t);
    if (!db) continue;
    try {
      if (!snapshotHasColumn(db, "part_of_term")) continue;
      years.push(Number(t.slice(0, 4)));
      if (want.size === 0) continue;
      const rows = db
        .prepare(
          `SELECT DISTINCT subject_course, part_of_term FROM sections
            WHERE term = ? AND part_of_term IS NOT NULL
              AND subject_course IN (${[...want.keys()].map(() => "?").join(",")})
            ORDER BY part_of_term`,
        )
        .all(t, ...want.keys()) as {
        subject_course: string;
        part_of_term: string;
      }[];
      for (const r of rows) {
        const code = want.get(r.subject_course)!;
        const p = r.part_of_term;
        const entry: SummerHalf =
          p === "H1" || p === "H2"
            ? { year: years[years.length - 1], half: p }
            : p === "1"
              ? { year: years[years.length - 1], half: "full" }
              : {
                  year: years[years.length - 1],
                  half: "other",
                  part_of_term: p,
                };
        const list = courses.get(code) ?? [];
        list.push(entry);
        courses.set(code, list);
      }
    } finally {
      db.close();
    }
  }
  return { years, courses };
}

/**
 * The courses carrying each tag in the newest held term whose tags were read
 * in full (logic review 2026-12-02: a catalog year's gen-ed list misses
 * courses tagged since; Chip: the current tag counts regardless of year).
 */
export function coursesTagged(
  tags: readonly string[],
): { term: string; courses: Record<string, string[]> } | null {
  let held: string[];
  try {
    held = fs
      .readdirSync(scheduleDir())
      .filter((f) => /^\d{6}\.db$/.test(f))
      .map((f) => f.slice(0, 6))
      .sort()
      .reverse();
  } catch {
    return null;
  }
  for (const t of held) {
    const db = openScheduleDb(t);
    if (!db) continue;
    try {
      if (!attributesRecorded(db)) continue;
      const rows = db
        .prepare(
          `SELECT DISTINCT a.code AS tag, s.subject_course AS course
             FROM section_attributes a JOIN sections s
               ON s.crn = a.crn AND s.term = a.term
            WHERE a.term = ? AND a.code IN (${tags.map(() => "?").join(",")})
            ORDER BY s.subject_course`,
        )
        .all(t, ...tags) as { tag: string; course: string }[];
      const courses: Record<string, string[]> = {};
      for (const tag of tags) courses[tag] = [];
      for (const r of rows)
        courses[r.tag].push(r.course.replace(/^([A-Z]+)(\d)/, "$1 $2"));
      return { term: t, courses };
    } finally {
      db.close();
    }
  }
  return null;
}
