// src/mcp-tools/section-query.ts
//
// Shared section-query engine over the per-term Banner schedule snapshot DB.
// Every new front-door tool in this redesign (search-classes, find-eligible-
// sections, show-schedule-options, ...) calls THIS instead of hand-rolling
// its own SQL — one filter pipeline, one needs_narrowing envelope, one set
// of building/day/fit semantics. Term resolution happens upstream (Task 1's
// resolveTerm); this engine takes a resolved term code only. No live Banner
// calls here — snapshot only; refresh overlay stays in search-classes.
import type Database from "better-sqlite3";

import {
  attributesRecorded,
  snapshotHasColumn,
  openScheduleDb,
  getScheduleDbMeta,
  sliceFetchedAt,
  getMeetingsForCrns,
  minsToHHMM,
  nameWords,
} from "../clemson-schedule-db.js";
import { roomCapacity } from "../clemson-room-capacity.js";
import { nameKey, subjectName } from "../clemson-subjects.js";

/**
 * Appended to every day/time filter parameter description. 4,968 of 10,769
 * Fall-2026 sections have no timed meetings; a day/time filter silently
 * dropped all of them and nothing in the tool schemas said so (2026-08-26
 * review, D12). Disclosure at decision time, in the schema the model reads.
 */
export const UNTIMED_FILTER_NOTE =
  " Sections with no scheduled meeting times (online/asynchronous/TBA) never " +
  "match a day or time filter and are excluded — say so when a filter is applied.";

// ---------------------------------------------------------------------------
// Public interface
// ---------------------------------------------------------------------------

export interface SectionFilters {
  term: string; // already resolved (Task 1) — engine takes codes only
  subject?: string;
  courseNumber?: string;
  /** Exactly these courses, spaceless ("PKSC2200"): the way to check a
   *  requirement's few courses without a subject-wide search. */
  courses?: string[];
  instructor?: string; // every word must appear in one name (nameWords), instructors table
  buildingRoom?: string; // every word must appear in one meeting's building+room
  days?: string; // e.g. "TR" — every meeting day ∈ set
  excludeDays?: string[];
  noMeetingBefore?: string; // "HHMM"
  noMeetingAfter?: string; // "HHMM"
  openSeatsOnly?: boolean;
  credits?: number; // within 0.01
  /** A Banner section tag (GLCH, NONL, …), any case: only sections carrying it. */
  attribute?: string;
  fitsAroundCrns?: string[]; // exclude any section whose meetings overlap these CRNs' meetings
  excludeCrns?: string[]; // never return these (find-alternatives: the section being swapped out)
  max?: number;
  offset?: number;
  /** Every match, never paged or narrowed — for callers that judge whole
   *  courses (find-alternatives' verdicts), where a cut list is a wrong one. */
  unpaged?: boolean;
}

export interface EngineMeeting {
  day: string;
  start: string; // "HHMM"
  end: string; // "HHMM"
  building: string | null;
  room: string | null;
  /** Seats in the room; omitted when unknown, so unknown never reads as 0. */
  roomCapacity?: number;
}

/** A meeting's room capacity as an optional field (absent when unknown). */
export function withRoomCapacity(
  building: string | null,
  room: string | null,
): { roomCapacity?: number } {
  const seats = roomCapacity(building, room);
  return seats === null ? {} : { roomCapacity: seats };
}

export interface EngineSection {
  crn: string;
  subjectCourse: string;
  /** Banner's section number ("001", "002"): tells two sections of one course apart. */
  section: string;
  /**
   * Banner's part-of-term code, passed through VERBATIM and never bucketed:
   * "1" (full term), "H1"/"H2" (Summer 1 / Summer 2), "MMA".."MMD" (the short
   * mini-mester sessions). Chip's call 2026-09-08 — collapsing MMA..MMD into a
   * single "custom" label would throw away which session a course actually ran
   * in, which is the question being asked. Null on snapshots written before
   * the column existed.
   */
  partOfTerm: string | null;
  title: string;
  creditHours: number | null;
  enrollment: number;
  maxEnrollment: number;
  seatsAvailable: number;
  instructors: string[];
  meetings: EngineMeeting[];
  /** Banner section tags (GLCH, NONL, …); absent when none or not recorded. */
  attributes?: string[];
}

export interface EngineResult {
  totalCount: number;
  sections: EngineSection[];
  /** What each tag on the shown sections means (GLCH → Global Challenges). */
  attribute_names?: Record<string, string>;
  /** Present ONLY when the result was cut. Its `note` says so in words —
   *  see the truncation branch in pageOrNarrow for why a count alone
   *  proved insufficient. */
  truncated?: {
    shown: number;
    total: number;
    ordered_by: string;
    note: string;
    /** Every course in the full result with no section on this page, with
     *  its counts: "PKSC 2200: 1 section, none open". A course cut by the
     *  open-seats order is still named (2026-12-04). */
    courses_not_shown?: string[];
  };
  needsNarrowing?: { total: number; bySubject: Record<string, number> };
  snapshotDate: string;
}

// Same threshold + by-subject breakdown behavior as find-sections-by-schedule
// (src/mcp-tools/clemson-advising.ts) — too many matches to list usefully in
// chat, so return a subject breakdown instead of a page of sections.
// Kept small (Chip, 2026-12-04): a subject-wide search is not the way to
// check a few courses — the courses filter is — so it is not made heavier;
// a cut page names what it left out (courses_not_shown) instead.
export const NARROW_THRESHOLD = 15;

// Above NARROW_THRESHOLD the result still carries a displayable page: the top
// sections by open seats. Without it, "show me a few options" turns cannot
// display anything and models ask or loop instead — the T3a/T3c failure
// diagnosed in the 2026-08-16 fair grid.
const TOP_PAGE_WHEN_NARROWING = 12;

// ---------------------------------------------------------------------------
// Internal row shapes
// ---------------------------------------------------------------------------

interface SectionRow {
  crn: string;
  subject_course: string;
  section: string;
  part_of_term: string | null;
  title: string;
  credit_hours: number | null;
  enrollment: number;
  max_enrollment: number;
  seats_available: number;
}

interface MeetingRow {
  crn: string;
  day: string;
  start_min: number;
  end_min: number;
  building: string | null;
  room: string | null;
}

// ---------------------------------------------------------------------------
// Shared filter predicates — exported so callers that get sections from
// somewhere other than this engine (e.g. core-search.ts's search-classes
// refresh:true live-Banner path) can post-filter with IDENTICAL semantics to
// the SQL EXISTS clauses above, instead of re-deriving their own substring
// rules that could silently drift from these.
// ---------------------------------------------------------------------------

/** Does any instructor's name contain every word of `query` (nameWords)?
 * Mirrors the `instructors` EXISTS clause above. */
export function matchesInstructor(
  instructors: string[],
  query: string,
): boolean {
  const words = nameWords(query);
  if (words.length === 0) return false;
  return instructors.some((name) => {
    const lower = name.toLowerCase();
    return words.every((w) => lower.includes(w));
  });
}

/** Does any ONE meeting's "building room" (space-joined, missing side blank)
 * contain every word of `query` (nameWords)? Mirrors the `meetings` EXISTS
 * clause above exactly, including the null-coalescing-to-empty-string behavior. */
export function matchesBuildingRoom(
  meetings: EngineMeeting[],
  query: string,
): boolean {
  const words = nameWords(query);
  if (words.length === 0) return false;
  return meetings.some((m) => {
    const hay = `${m.building ?? ""} ${m.room ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** A building_room query that names a room (a word with a digit, e.g.
 *  "Godfrey 201") is scope enough on its own; a bare building is not. */
export function namesRoom(query: string | undefined): boolean {
  return nameWords(query ?? "").some((w) => /\d/.test(w));
}

export function hhmmToMins(t: string): number | null {
  if (!/^\d{4}$/.test(t)) return null;
  const h = parseInt(t.slice(0, 2), 10);
  const m = parseInt(t.slice(2), 10);
  if (h > 23 || m > 59) return null;
  return h * 60 + m;
}

export interface DayTimeFilters {
  days?: string; // e.g. "MWF" — every meeting day must be within this set
  excludeDays?: string[];
  noMeetingBefore?: string; // "HHMM"
  noMeetingAfter?: string; // "HHMM"
}

/** True if `meetings` clears every given days/excludeDays/noMeetingBefore/
 * noMeetingAfter constraint — mirrors the row-level day/time filtering block
 * below (the `timeDayConstraintGiven` / `violates` logic) exactly, including
 * two easy-to-miss rules: (1) a section with NO meetings (async/online) is
 * excluded whenever ANY of these constraints is given, never silently kept,
 * and (2) a section only survives if EVERY one of its meetings clears EVERY
 * given constraint, not just one meeting or one constraint. No constraints
 * given -> always true (a no-op filter). */
export function matchesDayTimeFilters(
  meetings: EngineMeeting[],
  filters: DayTimeFilters,
): boolean {
  const daysWithin = filters.days?.toUpperCase();
  const excludeDaySet =
    filters.excludeDays && filters.excludeDays.length > 0
      ? new Set(filters.excludeDays.map((d) => d.toUpperCase()))
      : null;
  const noMeetingBeforeMins =
    filters.noMeetingBefore !== undefined
      ? hhmmToMins(filters.noMeetingBefore)
      : null;
  const noMeetingAfterMins =
    filters.noMeetingAfter !== undefined
      ? hhmmToMins(filters.noMeetingAfter)
      : null;

  const constraintGiven =
    daysWithin !== undefined ||
    excludeDaySet !== null ||
    noMeetingBeforeMins !== null ||
    noMeetingAfterMins !== null;
  if (!constraintGiven) return true;
  if (meetings.length === 0) return false; // async/online can't satisfy a time/day rule (see UNTIMED_FILTER_NOTE)

  if (
    daysWithin !== undefined &&
    meetings.some((m) => !daysWithin.includes(m.day))
  )
    return false;
  if (excludeDaySet && meetings.some((m) => excludeDaySet.has(m.day)))
    return false;
  if (
    noMeetingBeforeMins !== null &&
    meetings.some(
      (m) => (hhmmToMins(m.start) ?? -Infinity) < noMeetingBeforeMins,
    )
  )
    return false;
  if (
    noMeetingAfterMins !== null &&
    meetings.some((m) => (hhmmToMins(m.end) ?? Infinity) > noMeetingAfterMins)
  )
    return false;

  return true;
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export function querySectionsEngine(
  filters: SectionFilters,
): EngineResult | { error: string } {
  const term = filters.term;
  const db = openScheduleDb(term);
  if (!db) {
    return {
      error: `No Banner snapshot available for term ${term}. Try again after the daily refresh.`,
    };
  }

  try {
    const meta = getScheduleDbMeta(db);
    // A subject (or course) refreshed live since the full write reports its
    // own, later time; anything wider reports the file's (the oldest data).
    const snapshotDate =
      sliceFetchedAt(db, filters.subject, filters.courseNumber) ??
      meta.fetchedAt;

    // -------------------------------------------------------------------
    // SQL bounding filters — narrow the candidate section rows first.
    // subject/courseNumber reuse queryScheduleDb's spaceless subject_course
    // GLOB discipline verbatim (src/clemson-schedule-db.ts:390-431): subject
    // is anchored to the alpha→digit boundary so "AS" doesn't also match
    // "ASTR…".
    // -------------------------------------------------------------------
    const conditions: string[] = ["term = ?"];
    const bindings: unknown[] = [term];

    const subject = filters.subject?.toUpperCase();
    if (subject && filters.courseNumber) {
      conditions.push("subject_course = ?");
      bindings.push(`${subject}${filters.courseNumber}`);
    } else if (subject) {
      conditions.push("subject_course GLOB ?");
      bindings.push(`${subject}[0-9]*`);
    } else if (filters.courseNumber) {
      conditions.push("subject_course LIKE ?");
      bindings.push(`%${filters.courseNumber}`);
    }

    if (filters.courses?.length) {
      conditions.push(
        `subject_course IN (${filters.courses.map(() => "?").join(",")})`,
      );
      bindings.push(...filters.courses);
    }

    if (filters.credits !== undefined) {
      conditions.push("ABS(credit_hours - ?) < 0.01");
      bindings.push(filters.credits);
    }

    if (filters.openSeatsOnly) {
      conditions.push("seats_available > 0");
    }

    // Banner section tags (Chip, 2026-12-02). A term whose tags were never
    // read in full cannot answer "which carry GLCH": an error, not a short list.
    const attribute = filters.attribute?.trim().toUpperCase();
    if (attribute) {
      if (!attributesRecorded(db))
        return {
          error:
            `Section tags (e.g. ${attribute}) are not recorded for term ${term}; ` +
            "search without attribute" +
            (subject ? "" : " (by subject)") +
            ", or use search-classes with refresh: true and a subject.",
        };
      conditions.push(
        "EXISTS (SELECT 1 FROM section_attributes a WHERE a.crn = sections.crn " +
          "AND a.term = sections.term AND UPPER(a.code) = ?)",
      );
      bindings.push(attribute);
    }

    if (filters.instructor) {
      // Every word must appear in ONE instructor's name (nameWords). No words
      // at all matches nothing — never an absent condition, which would match
      // every section.
      const words = nameWords(filters.instructor);
      if (words.length === 0) {
        conditions.push("0");
      } else {
        conditions.push(
          "EXISTS (SELECT 1 FROM instructors i WHERE i.crn = sections.crn " +
            "AND i.term = sections.term AND " +
            words.map(() => "LOWER(i.name) LIKE ?").join(" AND ") +
            ")",
        );
        bindings.push(...words.map((w) => `%${w}%`));
      }
    }

    if (filters.buildingRoom) {
      // Every word must appear in ONE meeting's "building room", so
      // "Godfrey 201" finds Godfrey Hall 201. No words matches nothing.
      const words = nameWords(filters.buildingRoom);
      if (words.length === 0) {
        conditions.push("0");
      } else {
        conditions.push(
          "EXISTS (SELECT 1 FROM meetings m WHERE m.crn = sections.crn " +
            "AND m.term = sections.term AND " +
            words
              .map(
                () =>
                  "LOWER(COALESCE(m.building,'') || ' ' || COALESCE(m.room,'')) LIKE ?",
              )
              .join(" AND ") +
            ")",
        );
        bindings.push(...words.map((w) => `%${w}%`));
      }
    }

    const where = conditions.join(" AND ");
    // part_of_term only exists on snapshots written after 2026-09-08; archived
    // terms are frozen and can never gain it (see snapshotHasColumn).
    const hasPot = snapshotHasColumn(db, "part_of_term");
    const rows = db
      .prepare(
        `SELECT crn, subject_course, section, title, credit_hours, enrollment, max_enrollment, seats_available` +
          (hasPot ? ", part_of_term" : "") +
          ` FROM sections WHERE ${where} ORDER BY subject_course, section`,
      )
      .all(...bindings) as SectionRow[];

    if (rows.length === 0) {
      return { totalCount: 0, sections: [], snapshotDate };
    }

    const crns = rows.map((r) => r.crn);
    const crnPhs = crns.map(() => "?").join(",");

    const meetingRows = db
      .prepare(
        `SELECT crn, day, start_min, end_min, building, room
         FROM meetings WHERE term = ? AND crn IN (${crnPhs})
           AND start_min IS NOT NULL AND end_min IS NOT NULL`,
      )
      .all(term, ...crns) as MeetingRow[];
    const meetingsByCrn = new Map<string, MeetingRow[]>();
    for (const m of meetingRows) {
      if (!meetingsByCrn.has(m.crn)) meetingsByCrn.set(m.crn, []);
      meetingsByCrn.get(m.crn)!.push(m);
    }

    const instructorRows = db
      .prepare(
        `SELECT crn, name FROM instructors WHERE term = ? AND crn IN (${crnPhs})`,
      )
      .all(term, ...crns) as Array<{ crn: string; name: string }>;
    const instructorsByCrn = new Map<string, string[]>();
    for (const i of instructorRows) {
      if (!instructorsByCrn.has(i.crn)) instructorsByCrn.set(i.crn, []);
      instructorsByCrn.get(i.crn)!.push(i.name);
    }

    const tagsByCrn = new Map<string, string[]>();
    const tagNames = new Map<string, string>();
    // Only a term whose tags were read in full: a partly-read term would
    // show tags on some sections and silently none on others (review minor).
    if (attributesRecorded(db)) {
      const tagRows = db
        .prepare(
          `SELECT crn, code, description FROM section_attributes
           WHERE term = ? AND crn IN (${crnPhs}) ORDER BY code`,
        )
        .all(term, ...crns) as {
        crn: string;
        code: string;
        description: string | null;
      }[];
      for (const t of tagRows) {
        if (!tagsByCrn.has(t.crn)) tagsByCrn.set(t.crn, []);
        tagsByCrn.get(t.crn)!.push(t.code);
        if (t.description) tagNames.set(t.code, t.description);
      }
    }

    // fitsAroundCrns: exclude any section whose meetings overlap the anchor
    // CRNs' meetings — getMeetingsForCrns + the same overlap test as
    // fittingSet (scripts/schedule-options-benchmark/chain-scenarios.ts:41-66).
    // Untimed/online sections (no meetings) never conflict.
    const fitsAroundCrns =
      filters.fitsAroundCrns && filters.fitsAroundCrns.length > 0
        ? filters.fitsAroundCrns
        : null;
    const anchorMeetings = fitsAroundCrns
      ? getMeetingsForCrns(db, term, fitsAroundCrns)
      : [];

    // -------------------------------------------------------------------
    // Row-level filters — day/time window + fit, adapted from
    // find-sections-by-schedule's handler (src/mcp-tools/clemson-advising.ts,
    // tool at ~line 713). days: a section qualifies only if EVERY meeting
    // day is in the given set (a MW course fits "MWF"; a MWF course does
    // NOT fit "MW").
    // -------------------------------------------------------------------
    const daysWithin = filters.days?.toUpperCase();
    const excludeDaySet =
      filters.excludeDays && filters.excludeDays.length > 0
        ? new Set(filters.excludeDays.map((d) => d.toUpperCase()))
        : null;
    const noMeetingBeforeMins =
      filters.noMeetingBefore !== undefined
        ? hhmmToMins(filters.noMeetingBefore)
        : null;
    const noMeetingAfterMins =
      filters.noMeetingAfter !== undefined
        ? hhmmToMins(filters.noMeetingAfter)
        : null;

    const timeDayConstraintGiven =
      daysWithin !== undefined ||
      excludeDaySet !== null ||
      noMeetingBeforeMins !== null ||
      noMeetingAfterMins !== null;

    const matched: EngineSection[] = [];

    for (const row of rows) {
      const mgs = meetingsByCrn.get(row.crn) ?? [];
      const hasMeetings = mgs.length > 0;

      // Async/online sections (no meeting rows) can't satisfy a time/day
      // rule at all — exclude them from a time/day search rather than
      // silently keeping them.
      if (timeDayConstraintGiven && !hasMeetings) continue;

      if (timeDayConstraintGiven && hasMeetings) {
        let violates = false;
        if (
          daysWithin !== undefined &&
          mgs.some((m) => !daysWithin.includes(m.day))
        )
          violates = true;
        if (
          !violates &&
          excludeDaySet &&
          mgs.some((m) => excludeDaySet.has(m.day))
        )
          violates = true;
        if (
          !violates &&
          noMeetingBeforeMins !== null &&
          mgs.some((m) => m.start_min < noMeetingBeforeMins!)
        )
          violates = true;
        if (
          !violates &&
          noMeetingAfterMins !== null &&
          mgs.some((m) => m.end_min > noMeetingAfterMins!)
        )
          violates = true;
        if (violates) continue;
      }

      if (filters.excludeCrns?.includes(row.crn)) continue;
      if (fitsAroundCrns) {
        if (fitsAroundCrns.includes(row.crn)) continue; // anchors themselves aren't candidates
        const conflict = mgs.some((cm) =>
          anchorMeetings.some(
            (am) =>
              cm.day === am.day &&
              cm.start_min < am.endMin &&
              am.startMin < cm.end_min,
          ),
        );
        if (conflict) continue;
      }

      matched.push({
        crn: row.crn,
        subjectCourse: row.subject_course,
        section: row.section,
        partOfTerm: row.part_of_term ?? null,
        title: row.title,
        creditHours: row.credit_hours,
        enrollment: row.enrollment,
        maxEnrollment: row.max_enrollment,
        seatsAvailable: row.seats_available,
        instructors: instructorsByCrn.get(row.crn) ?? [],
        meetings: mgs.map((m) => ({
          day: m.day,
          start: minsToHHMM(m.start_min),
          end: minsToHHMM(m.end_min),
          building: m.building,
          room: m.room,
          ...withRoomCapacity(m.building, m.room),
        })),
        ...(tagsByCrn.has(row.crn)
          ? { attributes: tagsByCrn.get(row.crn)! }
          : {}),
      });
    }

    const named = (shown: EngineSection[]) => {
      const codes = new Set(shown.flatMap((s) => s.attributes ?? []));
      const names = Object.fromEntries(
        [...codes]
          .filter((c) => tagNames.has(c))
          .map((c) => [c, tagNames.get(c)!]),
      );
      return Object.keys(names).length ? { attribute_names: names } : {};
    };
    if (filters.unpaged)
      return {
        totalCount: matched.length,
        sections: matched,
        ...named(matched),
        snapshotDate,
      };
    const page = pageOrNarrow(matched, filters);
    return {
      ...page,
      ...named(page.sections),
      snapshotDate,
    };
  } finally {
    db.close();
  }
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++)
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    prev = cur;
  }
  return prev[b.length];
}

/** An error when `subject` has no section at all in the term's snapshot,
 *  else null. A wrong code read as "nothing fits" (Cob_advisor 2026-12-01:
 *  "MKTG" for MKT told the advisor nothing could be added), so the answer
 *  names the term and the term's close subject codes, each with one course
 *  title so the model can tell which it meant. Null when there is no
 *  snapshot: the caller's own no-snapshot answer stands. */
export function unknownSubjectError(
  term: string,
  subject: string,
): string | null {
  const db = openScheduleDb(term);
  if (!db) return null;
  try {
    const code = subject.trim().toUpperCase();
    const hit = db
      .prepare(
        "SELECT 1 FROM sections WHERE term = ? AND subject_course GLOB ? LIMIT 1",
      )
      .get(term, `${code}[0-9]*`);
    if (hit) return null;
    const rows = db
      .prepare(
        "SELECT subject_course, title FROM sections WHERE term = ? ORDER BY subject_course",
      )
      .all(term) as { subject_course: string; title: string }[];
    const example = new Map<string, string>();
    for (const r of rows) {
      const m = /^([A-Z]+)(.*)$/.exec(r.subject_course);
      if (m && !example.has(m[1]))
        example.set(m[1], `${m[1]} ${m[2]} ${r.title}`);
    }
    // One letter off, or one code a prefix of the other (MKTG→MKT,
    // GCOM→GC); two letters off was mostly noise on the real term list.
    // Then a guess that starts a subject's name (MARKET→Marketing).
    const byCode = [...example.keys()]
      .map((s) => ({ s, d: editDistance(code, s) }))
      .filter(({ s, d }) => d <= 1 || s.startsWith(code) || code.startsWith(s))
      .sort((a, b) => a.d - b.d || a.s.localeCompare(b.s))
      .map(({ s }) => s);
    const key = nameKey(subject);
    const byName =
      key.length >= 4
        ? [...example.keys()].filter((s) =>
            nameKey(subjectName(s) ?? "").startsWith(key),
          )
        : [];
    const close = [...new Set([...byCode, ...byName])].slice(0, 4).map((s) => {
      const n = subjectName(s);
      return `${s} (${n ? `${n}; ` : ""}e.g. ${example.get(s)})`;
    });
    const name = getScheduleDbMeta(db).termDescription;
    const when = name ? `${name} (${term})` : term;
    const known = subjectName(code);
    return (
      (known
        ? `${code} (${known}) has no section in ${when}, so nothing was searched. `
        : `No section with subject "${code}" in ${when}: the code is wrong or ` +
          "the subject is not offered that term, so nothing was searched. ") +
      (close.length
        ? `Did you mean ${close.join(" or ")}?`
        : "No subject code offered that term is close to it; check the code.")
    );
  } finally {
    db.close();
  }
}

/** Each course with no section on the page, with its section and open
 *  counts, so a cut page never reads as "not offered". */
function notShown(matched: EngineSection[], page: EngineSection[]): string[] {
  const onPage = new Set(page.map((s) => s.subjectCourse));
  const byCourse = new Map<string, { n: number; open: number }>();
  for (const s of matched) {
    if (onPage.has(s.subjectCourse)) continue;
    const c = byCourse.get(s.subjectCourse) ?? { n: 0, open: 0 };
    c.n++;
    if (s.seatsAvailable > 0) c.open++;
    byCourse.set(s.subjectCourse, c);
  }
  return [...byCourse.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([code, c]) => {
      const spaced = code.replace(/^([A-Za-z]+)/, "$1 ");
      return `${spaced}: ${c.n} section${c.n > 1 ? "s" : ""}, ${c.open ? `${c.open} open` : "none open"}`;
    });
}

/** The sections to return for a full match list: all of them (paged by
 *  offset/max) when few, else the most-open page with a PARTIAL RESULT note
 *  that asks for a narrower query. Shared by the snapshot engine and
 *  search-classes' live path so a cut list is flagged the same way on both. */
export function pageOrNarrow(
  matched: EngineSection[],
  paging: { offset?: number; max?: number },
): Omit<EngineResult, "snapshotDate"> {
  // Most-open sections first — matches find-sections-by-schedule.
  matched.sort((a, b) => b.seatsAvailable - a.seatsAvailable);

  const totalCount = matched.length;

  // No offset and too many: the narrowing envelope. An explicit offset is a
  // paging call and must move (2026-10-28: offset 0/12/84 all returned the
  // same top 12, so a model obeying "page with offset" looped).
  if (totalCount > NARROW_THRESHOLD && paging.offset === undefined) {
    const bySubject = new Map<string, number>();
    for (const m of matched) {
      const subj = m.subjectCourse.match(/^[A-Za-z]+/)?.[0] ?? "?";
      bySubject.set(subj, (bySubject.get(subj) ?? 0) + 1);
    }
    const by_subject = [...bySubject.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([subject, count]) => [subject, count]);
    const shown = matched.slice(0, TOP_PAGE_WHEN_NARROWING);
    return {
      totalCount,
      sections: shown,
      // Say it in words, not only in a count a reader has to compare.
      // needsNarrowing carried the numbers already and was still read as a
      // complete answer: asked for Summer 2026's GC 4000-level courses, a
      // model got this page, filtered it, found the two zero-credit
      // internships that float to the top on open seats, and reported them
      // as the whole list — 2 of 18 (2026-09-08). Naming the bias matters as
      // much as naming the cut: a sample ordered by open seats is the
      // EMPTIEST sections, so it is not representative of what ran, and is
      // exactly inverted for demand questions.
      truncated: {
        shown: shown.length,
        total: totalCount,
        ordered_by: "seats_available desc",
        note:
          `PARTIAL RESULT: showing ${shown.length} of ${totalCount} matching ` +
          "sections, chosen as the ones with the MOST OPEN SEATS. This is " +
          "not a complete list and not a representative sample — the " +
          "fullest sections are the ones missing. Do NOT answer " +
          '"what was offered", "how many", or any demand question from ' +
          "this page. To get everything, either narrow the query " +
          "(course_number, days, instructor) or page: call again with " +
          "offset: 0 (and max up to 500), then the next offset each page " +
          `gives, until you have all ${totalCount}. courses_not_shown ` +
          "names every course left off this page — those ARE offered.",
        courses_not_shown: notShown(matched, shown),
      },
      needsNarrowing: {
        total: totalCount,
        bySubject: Object.fromEntries(by_subject),
      },
    };
  }

  const offset = paging.offset ?? 0;
  const max = Math.min(Math.max(paging.max ?? 50, 1), 500);
  const page = matched.slice(offset, offset + max);
  const next = offset + page.length;
  if (next >= totalCount) return { totalCount, sections: page };
  return {
    totalCount,
    sections: page,
    truncated: {
      shown: page.length,
      total: totalCount,
      ordered_by: "seats_available desc",
      note:
        `PAGE: sections ${offset + 1}–${next} of ${totalCount}, most open ` +
        `seats first. Not the whole list: call again with offset: ${next} ` +
        `for the next page, until you have all ${totalCount}. ` +
        "courses_not_shown names every course with no section on this page.",
      courses_not_shown: notShown(matched, page),
    },
  };
}
