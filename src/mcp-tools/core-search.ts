// src/mcp-tools/core-search.ts
//
// The four "front door" tools on the public MCP server (8766): search-classes,
// find-alternatives, check-conflicts, get-course-details. This is the
// task-aligned replacement for search-clemson-classes, get-clemson-section-
// details, find-clemson-instructor-classes, get-clemson-room-availability
// (all formerly in clemson-classes.ts) and check-schedule-conflicts (formerly
// in clemson-schedule.ts) — a breaking, no-aliases change by design. See
// .superpowers/sdd/task-5-brief.md.
//
// Every front door resolves term FIRST via resolveTerm (Task 1, src/term-
// resolve.ts): a TermError becomes `err(<its error text>)` verbatim — the
// "redirect" that steers a model toward a valid term instead of guessing one.
// search-classes and find-alternatives then compose querySectionsEngine
// (Task 2, ./section-query.ts) — the shared snapshot-backed filter pipeline.
// querySectionsEngine itself enforces NO required discriminator, so each tool
// here supplies its own (subject/course_number, current_crns, crns,
// course_code/crn) to avoid an unbounded scan.
import { courseProfile, PROFILE_PARTS } from "../course-profiles.js";
import {
  searchClemsonClasses as searchClemsonClassesLive,
  getClemsonSectionDetails as getClemsonSectionDetailsLive,
  type ClemsonSection,
} from "../clemson-classes.js";
import {
  getGcCourse as getGcCourseLive,
  getGcCourseDependents as getGcCourseDependentsLive,
} from "../gc-curriculum.js";
import { normalizeCourseCode } from "../catalog-read.js";
import { findCoreqs as findCoreqsLive } from "./gc-coreqs.js";
import {
  addedName,
  canAddText,
  courseUnitVerdicts,
  type UnitVerdict,
  type VerdictFilters,
} from "./course-fit.js";
import Database from "better-sqlite3";
import {
  openScheduleDb,
  getScheduleDbMeta,
  getMeetingsForCrns,
  findConflicts,
  getSectionsByCrn,
  writeScheduleSlice,
  scheduleCourseFacts,
  summerHalves as summerHalvesLive,
} from "../clemson-schedule-db.js";
import {
  querySectionsEngine,
  matchesInstructor,
  matchesBuildingRoom,
  namesRoom,
  pageOrNarrow,
  matchesDayTimeFilters,
  type EngineSection,
  type EngineMeeting,
  UNTIMED_FILTER_NOTE,
  withRoomCapacity,
  unknownSubjectError,
} from "./section-query.js";
import { resolveSubject, subjects } from "../clemson-subjects.js";
import {
  loadRepeatFacts,
  repeatRoom,
  repeatRule,
  type RepeatRoom,
} from "../repeat-rule.js";

import { toEasternIso } from "../eastern-time.js";
import { log } from "../log.js";
import { resolveTerm } from "../term-resolve.js";
import { RULE_FIELDS_NOTE, ruleFieldsFor } from "../prereq-rule.js";
import { loadRuleFacts, prereqEligibility } from "../prereq-eligibility.js";
import { assertMcpOperation } from "./permissions.js";
import { registerTools } from "./server.js";
import { err, okJson, permissionErr, type McpToolDefinition } from "./types.js";

// ---------------------------------------------------------------------------
// Tool descriptions — VERBATIM from task-5-brief.md, plus the needsNarrowing
// top-page sentences from the 2026-08-16 T3 display fix. These are the design
// artifact; test/core-search.test.ts asserts literal substrings against them.
// ---------------------------------------------------------------------------

// Who teaches what: the teaching tools are admin-only (clemson.admin), so a
// consumer without them gets the route it can call. Naming a tool the reader
// cannot call cost the advisor a step per question (Cob_advisor, 2026-11-22).
const TEACHING_HINT_ADMIN =
  "For who teaches what — one person's teaching in a term, or every " +
  "instructor of a subject — call get-instructor-classes or " +
  "get-teaching-load (scheduling tools) instead of listing sections " +
  "course by course. ";
const TEACHING_HINT_SEARCH =
  "For who teaches what — one person's teaching in a term — call " +
  "search-classes with the `instructor` filter plus a subject, one call " +
  "per subject the person teaches in, instead of listing sections course " +
  "by course. ";

function teachingHint(scopes: Set<string>): string {
  return scopes.has("clemson.instructor_classes") &&
    scopes.has("clemson.teaching_load")
    ? TEACHING_HINT_ADMIN
    : TEACHING_HINT_SEARCH;
}

const searchClassesDescription = (hint: string) =>
  "Search Clemson class sections by subject and/or course number, by a " +
  "list of courses (courses: the way to check a requirement's few courses " +
  "— never search a whole subject for them), or by " +
  "room (building_room 'Godfrey 201' alone: what meets in that room). Optional " +
  "filters: instructor, building_room, days, no_meeting_before, no_meeting_after, " +
  "open_seats_only. Term is optional — defaults to the current registration term; " +
  "accepts names like 'Spring 2027' or codes. Do NOT use this to check conflicts " +
  "(check-conflicts) or to find what fits an existing schedule, including a " +
  "replacement when swapping out a section (find-alternatives). " +
  hint +
  "A result too large to list is CUT: it returns the top sections by open " +
  "seats plus a `truncated` block that states the cut in words. Never answer " +
  '"what was offered" or "how many" from a truncated page — those sections ' +
  "are the emptiest ones, not a sample, and a course missing from it was " +
  "not checked — only courses_not_offered means not offered. Narrow or page " +
  "(offset: 0, then the next offset each page gives; max up to 500). " +
  'Sections carry part_of_term verbatim ("1" full term, "H1"/' +
  '\"H2\" Summer 1/2, \"MMA\"..\"MMD\" mini-mesters; null on snapshots ' +
  "taken before 2026-09-08).";

const FIND_ALTERNATIVES_DESCRIPTION =
  "Which COURSES can be added around a student's existing schedule without " +
  'time conflicts — including to SWAP or REPLACE a section ("swap out X", ' +
  '"drop X for something else") and "what else could she take?". Requires ' +
  "current_crns — the CRNs the student is KEEPING, not the one being " +
  "dropped — plus subject, courses, or replacing_crn (the dropped section's " +
  "subject and credit hours become the default filters, and it is never " +
  "offered back). Answers course by course, never as a section count: a " +
  "lecture and its required lab are one course that fits only when a " +
  "section of each fits (options lists the CRN combinations, with credit " +
  "hours); a lab is never listed alone; zero-capacity placeholder sections " +
  "are skipped; a course with no set meeting times is 'arranged'. A subject " +
  "search lists undergraduate courses only unless include_graduate: true. " +
  "summary.text says how many courses can be added — relay that count, not " +
  'a number of sections. To check SPECIFIC courses ("which of these ' +
  "required courses could she add?\"), pass courses: ['GC 3460', ...] " +
  "instead of subject; each gets a verdict, with the reason when it does " +
  "not fit. Optional filters: credits, days, no_meeting_before, " +
  "no_meeting_after, exclude_days, open_seats_only. Term is optional — " +
  "defaults to the current registration term. " +
  "Pass completed_courses (and in_progress_courses) to check prerequisites: " +
  'each course gets prereq_eligibility — "eligible", "not_eligible" (with ' +
  'missing), or "undetermined" (pending or reason; never call it eligible) ' +
  "— and not-eligible courses move from can_add to summary.not_eligible. " +
  "Without them, prerequisites are NOT checked.";

const CHECK_CONFLICTS_DESCRIPTION =
  "Check which CRNs in a schedule have time conflicts, pair by pair. Optional " +
  "candidate_crns tests whether adding sections would conflict with crns. " +
  "Deterministic, from the daily snapshot. Term is optional — defaults to the " +
  "current registration term.";

const getCourseDetailsDescription = (hint: string) =>
  "Details for one course or one section: description, prerequisites, " +
  "corequisites, restrictions (course_code also includes credits). With " +
  "course_code it also answers the reverse question — prerequisite_for: the " +
  'courses whose prerequisite names this one ("what is GC 3460 a ' +
  'prerequisite for?"), each with its own prerequisite wording to quote; ' +
  "include_chain for everything further down. For planning across " +
  "several courses or semesters, call get-program-graph (catalog server) " +
  "once instead of this tool course by course. " +
  hint +
  "Pass " +
  "course_code (e.g. 'GC 3010') for catalog information, or crn for a " +
  "specific section. Not a search — use search-classes to find sections. " +
  "Each entry in coreqs comes from the catalog's structured corequisite " +
  "field (source 'catalog_coreq'); a course with none listed returns an " +
  "empty coreqs list — do not infer one. A coreq with section_match " +
  "'required' must be taken in the same section number as its lecture " +
  "(e.g. MATH 1020-201 with MATH 1021-201); 'preferred' means the same " +
  "number when one exists; absent means any section. " +
  "With course_code, a course that has a profile (a representative " +
  "syllabus synthesized from its sections, internal) carries " +
  "profile.summary; profile.more lists the other " +
  "parts, which include adds: outcomes, grading, sections (how sections " +
  "differ, textbooks), expectations, advising (term-planning cautions, " +
  "prerequisites, seat pressure), topics, catalog_text, schedule (one " +
  "section's printed schedule), capture (curriculum capture notes), other, " +
  "or all. A topics course (Selected/Special Topics, Special Projects, " +
  "Creative Inquiry; GC 1990, 2990, 3990, 4900, 4990) is a different " +
  "course for each topic: profile.by_topic has one entry per topic with " +
  "its title, beside any whole-course profile; topic (a section title, " +
  "e.g. 'Analog Photography' or Banner's shortened 'Proactive Selling') " +
  "keeps only the matching topic. Sections often carry a topic title the " +
  "profiles don't have: no match means no profile for that topic. " +
  RULE_FIELDS_NOTE;

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function numOrUndef(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}

function strOrUndef(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function strArrOrUndef(v: unknown): string[] | undefined {
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string")
    : undefined;
}

// Live-search sections (search-classes' refresh:true path) come back as
// ClemsonSection, not EngineSection — map them so the response carries the
// same field set regardless of whether it served from the snapshot engine or
// a live Banner query. Task 7's display handoff depends on this shape: crn,
// subjectCourse, section, title, creditHours, enrollment, maxEnrollment,
// seatsAvailable, instructors, meetings.
function toEngineMeetings(
  meetings: ClemsonSection["meetings"],
): EngineMeeting[] {
  const out: EngineMeeting[] = [];
  for (const m of meetings) {
    if (!m.beginTime || !m.endTime) continue; // untimed/online — no day rows
    for (const day of m.days) {
      if (!day.trim()) continue;
      out.push({
        day,
        start: m.beginTime,
        end: m.endTime,
        building: m.building,
        room: m.room,
        ...withRoomCapacity(m.building, m.room),
      });
    }
  }
  return out;
}

function toEngineSections(sections: ClemsonSection[]): EngineSection[] {
  return sections.map((s) => ({
    crn: s.crn,
    subjectCourse: s.subjectCourse,
    section: s.section,
    // Live Banner results carry it too, so a refresh:true page reports the
    // same session codes as a snapshot page.
    partOfTerm: s.partOfTerm ?? null,
    title: s.title,
    creditHours: s.creditHours,
    enrollment: s.enrollment,
    maxEnrollment: s.maxEnrollment,
    seatsAvailable: s.seatsAvailable,
    instructors: s.instructors.map((i) => i.name),
    meetings: toEngineMeetings(s.meetings),
    ...(s.attributes?.length
      ? { attributes: s.attributes.map((a) => a.code).sort() }
      : {}),
  }));
}

function withLiveNames<T extends { sections: EngineSection[] }>(
  page: T,
  fetched: ClemsonSection[],
): T {
  return { ...page, ...liveAttributeNames(page.sections, fetched) };
}

/** What each tag on the shown live sections means, as the snapshot path says. */
function liveAttributeNames(
  shown: EngineSection[],
  fetched: ClemsonSection[],
): { attribute_names?: Record<string, string> } {
  const codes = new Set(shown.flatMap((s) => s.attributes ?? []));
  const names: Record<string, string> = {};
  for (const s of fetched)
    for (const a of s.attributes ?? [])
      if (codes.has(a.code) && a.description) names[a.code] = a.description;
  return Object.keys(names).length ? { attribute_names: names } : {};
}

/** CRNs in `crns` that don't have a section row for `term` in the snapshot. */
function findMissingCrns(
  db: Database.Database,
  term: string,
  crns: string[],
): string[] {
  if (crns.length === 0) return [];
  const placeholders = crns.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT crn FROM sections WHERE term = ? AND crn IN (${placeholders})`,
    )
    .all(term, ...crns) as Array<{ crn: string }>;
  const existing = new Set(rows.map((r) => r.crn));
  return crns.filter((c) => !existing.has(c));
}

// ---------------------------------------------------------------------------
// search-classes
// ---------------------------------------------------------------------------

/** Injectable for tests — defaults to the real live-Banner search. */
export interface SearchClassesDeps {
  searchLive: typeof searchClemsonClassesLive;
  writeBack?: typeof writeScheduleSlice;
}

// An empty search is not proof of absence (2026-10-27: "Godfrey 205 — no T/Th
// sections at all" was an empty result reported as fact). Say so, and echo the
// filters that ran so the model can see which one was too narrow.
const ABSENCE_NOTE =
  "No sections matched these filters. This is not evidence that none exist: " +
  "check the filter values (building_room matches every word, e.g. " +
  "'Godfrey 205'; days use MTWRF), widen one filter, or try refresh: true " +
  "before saying there are none.";

// Filters Banner never sees: a live 0 under one of these is still only "none
// matched", so it keeps the hedge.
const NARROWING_ARGS = [
  "instructor",
  "building_room",
  "days",
  "no_meeting_before",
  "no_meeting_after",
  "open_seats_only",
  "attribute",
];

function withAbsenceNote<T extends { totalCount: number; scope?: string }>(
  result: T,
  term: string,
  args: Record<string, unknown>,
  termName?: string,
): T | (T & { note: string; filters_applied: Record<string, unknown> }) {
  if (result.totalCount !== 0) return result;
  const filters_applied: Record<string, unknown> = { term };
  for (const k of [
    "subject",
    "course_number",
    "courses",
    "instructor",
    "building_room",
    "days",
    "no_meeting_before",
    "no_meeting_after",
    "open_seats_only",
    "attribute",
    "refresh",
  ]) {
    if (args[k] !== undefined && args[k] !== "" && args[k] !== false)
      filters_applied[k] = args[k];
  }
  // A live 0 with no client-side filter is Banner's own answer, confirmed
  // against a term that answers (searchClemsonClasses' control): say it
  // plainly, so a real "not offered" is not hedged (Cob_advisor 2026-10-28).
  const narrowed = NARROWING_ARGS.some(
    (k) => args[k] !== undefined && args[k] !== "" && args[k] !== false,
  );
  if (result.scope === "live" && !narrowed) {
    const subject = strOrUndef(args.subject)?.toUpperCase();
    const number = strOrUndef(args.course_number);
    const what =
      subject && number
        ? `${subject} ${number}`
        : (subject ?? `course number ${number}`);
    const at = toEasternIso(new Date().toISOString()).slice(11, 16);
    return {
      ...result,
      note: `Banner lists no ${termName ?? term} sections of ${what} (live, checked ${at} ET).`,
      filters_applied,
    };
  }
  return { ...result, note: ABSENCE_NOTE, filters_applied };
}

export function makeSearchClasses(
  deps: Partial<SearchClassesDeps> = {},
): McpToolDefinition {
  const searchLive = deps.searchLive ?? searchClemsonClassesLive;
  const writeBack = deps.writeBack ?? writeScheduleSlice;
  return {
    operation: "clemson.search_classes",
    category: "core",
    describe: (scopes) => searchClassesDescription(teachingHint(scopes)),
    tool: {
      name: "search-classes",
      description: searchClassesDescription(TEACHING_HINT_ADMIN),
      inputSchema: {
        type: "object" as const,
        properties: {
          term: {
            type: "string",
            description:
              "Term code (202608) or text ('Spring 2027'). Defaults to the " +
              "current registration term.",
          },
          subject: {
            type: "string",
            description:
              "Subject abbreviation, e.g. CPSC. Required unless course_number is given.",
          },
          course_number: {
            type: "string",
            description:
              "Course number, e.g. 1010. Required unless subject is given.",
          },
          courses: {
            type: "array",
            items: { type: "string" },
            description:
              "Exactly these courses, e.g. ['PKSC 2200', 'PKSC 3200', " +
              "'PKSC 4990'] — up to 50, any subjects. The way to check a " +
              "requirement's courses: never search a whole subject for a " +
              "few courses. courses_not_offered names any with no section " +
              "at all that term.",
          },
          instructor: {
            type: "string",
            description:
              "Faculty name: every word must appear in the name, any order, e.g. 'Cox' or 'Carl Hollingsworth'.",
          },
          building_room: {
            type: "string",
            description:
              "Building and/or room: every word must appear, any order, e.g. " +
              "'Godfrey 201'. A room (a word with a number) needs no subject: " +
              "'Godfrey 201' alone lists everything in that room.",
          },
          days: {
            type: "string",
            description:
              "Day pattern using M T W R F S U, e.g. 'MWF'." +
              UNTIMED_FILTER_NOTE,
          },
          no_meeting_before: {
            type: "string",
            description:
              "HHMM — exclude sections with any meeting starting earlier." +
              UNTIMED_FILTER_NOTE,
          },
          no_meeting_after: {
            type: "string",
            description:
              "HHMM — exclude sections with any meeting ending later." +
              UNTIMED_FILTER_NOTE,
          },
          open_seats_only: {
            type: "boolean",
            description: "Only return sections with seats available.",
          },
          attribute: {
            type: "string",
            description:
              "A Banner section tag, e.g. 'GLCH' (Global Challenges), 'NONL', " +
              "'LIT', 'NSWL', 'SOSC': only sections carrying it. Needs no " +
              "subject (not with refresh). Each section lists its tags in " +
              "`attributes`; `attribute_names` says what they mean.",
          },
          max: {
            type: "integer",
            description: "Max sections to return (default 50, capped at 500).",
          },
          offset: {
            type: "integer",
            description:
              "Page offset. Giving it pages through every match (most open seats first) instead of the narrowed top page; each cut page names the next offset.",
          },
          refresh: {
            type: "boolean",
            description:
              "Force a live Banner query instead of the daily snapshot " +
              "(slower; use only when you need up-to-the-minute seat counts).",
          },
        },
      },
    },
    async handler(args) {
      try {
        assertMcpOperation("clemson.search_classes");
      } catch (e) {
        return permissionErr(e);
      }
      const resolved = resolveTerm(strOrUndef(args.term));
      if ("error" in resolved) return err(resolved.error);
      const { term } = resolved;

      // A subject name ("Marketing") searches as its code.
      const rawSubject = strOrUndef(args.subject);
      const subject = rawSubject && (resolveSubject(rawSubject) ?? rawSubject);
      const courseNumber = strOrUndef(args.course_number);
      let courses: string[] | undefined;
      if (Array.isArray(args.courses) && args.courses.length) {
        const raw = (args.courses as unknown[]).map(String);
        const bad = raw.filter((c) => !normalizeCourseCode(c));
        if (bad.length)
          return err(
            `Not course codes: ${bad.join(", ")} — courses takes codes like "PKSC 2200".`,
          );
        if (raw.length > 50) return err("At most 50 courses per search.");
        if (args.refresh === true)
          return err(
            "courses can't be combined with refresh — refresh one course at a time with subject and course_number.",
          );
        courses = [...new Set(raw.map((c) => normalizeCourseCode(c)!))];
      }
      const roomScope =
        !args.refresh && namesRoom(strOrUndef(args.building_room));
      const attribute = strOrUndef(args.attribute)?.trim().toUpperCase();
      const attributeScope = !args.refresh && !!attribute;
      if (
        !subject &&
        !courseNumber &&
        !courses &&
        !roomScope &&
        !attributeScope
      ) {
        return err(
          "subject or course_number is required to scope the search (e.g. " +
            "subject: 'CPSC') — an unscoped whole-term search is not " +
            "supported; add a subject and/or course_number, name a room " +
            "in building_room (e.g. 'Godfrey 201'), or give an attribute " +
            "(e.g. 'GLCH'); the last two not with refresh.",
        );
      }

      if (args.refresh === true) {
        const instructorFilter = strOrUndef(args.instructor);
        const buildingRoomFilter = strOrUndef(args.building_room);
        const daysFilter = strOrUndef(args.days);
        const noMeetingBeforeFilter = strOrUndef(args.no_meeting_before);
        const noMeetingAfterFilter = strOrUndef(args.no_meeting_after);
        const live = (max?: number, offset?: number) =>
          searchLive({
            term,
            subject,
            courseNumber,
            openOnly: Boolean(args.open_seats_only),
            max,
            offset,
            refresh: true,
          });
        const unavailable = err(
          "Clemson class search unavailable — Banner did not return data after retries. Try again shortly.",
        );

        // Banner's live search has no instructor/building_room/days/
        // no_meeting_before/no_meeting_after params — it only scopes by
        // term/subject/courseNumber/openOnly. Apply ALL of search-classes'
        // other advertised filters here, client-side, with the SAME
        // semantics querySectionsEngine uses (matchesInstructor/
        // matchesBuildingRoom/matchesDayTimeFilters in section-query.ts), so
        // refresh:true can't silently return unfiltered results a caller
        // believes are scoped. Filters run on EVERY page Banner has, never one
        // page (2026-10-27: 50 of 87 GC sections hid Godfrey 205); a scan that
        // can't finish is an error, never a short list; and the result goes
        // through the snapshot path's pageOrNarrow, so too many matches come
        // back as a PARTIAL RESULT asking for a narrower query.
        const MAX_PAGES = 20;
        const got: ClemsonSection[] = [];
        const totals = new Set<number>();
        let result: Awaited<ReturnType<typeof live>> = null;
        for (let i = 0; i < MAX_PAGES; i++) {
          result = await live(500, got.length);
          if (result === null) return unavailable;
          totals.add(result.totalCount);
          got.push(...result.sections);
          if (got.length >= result.totalCount || result.sections.length === 0)
            break;
        }
        if (result === null || got.length < result.totalCount)
          return unavailable;

        // Pages come from separate Banner sessions, so they can disagree: a
        // row repeated on one page and another skipped while the row count
        // still reaches totalCount, or a section dropped between pages that
        // shifts the offsets (hostile review, 2026-10-27). Keep one copy per
        // CRN; the fetch is complete only when every page reported the same
        // total and the distinct CRNs reach it.
        const fetched = [...new Map(got.map((s) => [s.crn, s])).values()];
        const whole = totals.size === 1 && fetched.length >= result.totalCount;
        const complete = !args.open_seats_only && whole;

        // Write the whole fetch (before the client-side filters) back into
        // the snapshot, so the next non-refresh answer agrees with this one.
        // An incomplete fetch updates what it got and deletes nothing. A
        // failed write never fails the search.
        if (subject) {
          try {
            writeBack(
              term,
              { subject, courseNumber, complete },
              fetched,
              new Date().toISOString(),
            );
          } catch (e) {
            log.warn("search-classes write-back threw", { err: String(e) });
          }
        }
        // A fetch known to be short is an error, never a list with sections
        // silently missing.
        if (!whole) return unavailable;

        let sections = toEngineSections(fetched);
        if (attribute) {
          sections = sections.filter((s) =>
            (s.attributes ?? []).includes(attribute),
          );
        }
        if (instructorFilter) {
          sections = sections.filter((s) =>
            matchesInstructor(s.instructors, instructorFilter),
          );
        }
        if (buildingRoomFilter) {
          sections = sections.filter((s) =>
            matchesBuildingRoom(s.meetings, buildingRoomFilter),
          );
        }
        if (daysFilter || noMeetingBeforeFilter || noMeetingAfterFilter) {
          sections = sections.filter((s) =>
            matchesDayTimeFilters(s.meetings, {
              days: daysFilter,
              noMeetingBefore: noMeetingBeforeFilter,
              noMeetingAfter: noMeetingAfterFilter,
            }),
          );
        }

        sections.sort((a, b) => b.seatsAvailable - a.seatsAvailable);
        return okJson(
          withAbsenceNote(
            {
              ...withLiveNames(
                pageOrNarrow(sections, {
                  max: numOrUndef(args.max),
                  offset: numOrUndef(args.offset),
                }),
                fetched,
              ),
              snapshotDate: result.snapshotDate,
              scope: result.scope,
            },
            term,
            args,
            resolved.termName,
          ),
        );
      }

      const engineResult = querySectionsEngine({
        term,
        subject,
        courseNumber,
        ...(courses ? { courses: courses.map((c) => c.replace(" ", "")) } : {}),
        instructor: strOrUndef(args.instructor),
        buildingRoom: strOrUndef(args.building_room),
        days: strOrUndef(args.days),
        noMeetingBefore: strOrUndef(args.no_meeting_before),
        noMeetingAfter: strOrUndef(args.no_meeting_after),
        openSeatsOnly: Boolean(args.open_seats_only),
        attribute,
        max: numOrUndef(args.max),
        offset: numOrUndef(args.offset),
      });
      if ("error" in engineResult) return err(engineResult.error);
      // A listed course with no section at all that term is said so, by
      // name — never left to be inferred from a short list (2026-12-04).
      if (courses) {
        const db = openScheduleDb(term);
        const held = new Set<string>();
        if (db)
          try {
            for (const r of db
              .prepare(
                `SELECT DISTINCT subject_course AS c FROM sections WHERE term = ? AND subject_course IN (${courses.map(() => "?").join(",")})`,
              )
              .all(term, ...courses.map((c) => c.replace(" ", ""))) as {
              c: string;
            }[])
              held.add(r.c);
          } finally {
            db.close();
          }
        const missing = courses.filter((c) => !held.has(c.replace(" ", "")));
        if (missing.length)
          return okJson(
            withAbsenceNote(
              { ...engineResult, courses_not_offered: missing },
              term,
              args,
            ),
          );
      }
      // An empty answer for a subject the term does not have is a wrong code,
      // not "none match these filters".
      if (engineResult.totalCount === 0 && subject) {
        const unknown = unknownSubjectError(term, subject);
        if (unknown) return err(unknown);
      }
      return okJson(withAbsenceNote(engineResult, term, args));
    },
  };
}

export const searchClasses: McpToolDefinition = makeSearchClasses();

// ---------------------------------------------------------------------------
// find-alternatives
// ---------------------------------------------------------------------------

const MAX_VERDICT_COURSES = 20;
const VERDICT_SECTIONS_SHOWN = 10;

export const findAlternatives: McpToolDefinition = {
  operation: "clemson.find_alternatives",
  category: "core",
  tool: {
    name: "find-alternatives",
    description: FIND_ALTERNATIVES_DESCRIPTION,
    inputSchema: {
      type: "object" as const,
      properties: {
        term: {
          type: "string",
          description:
            "Term code (202608) or text ('Spring 2027'). Defaults to the " +
            "current registration term.",
        },
        current_crns: {
          type: "array",
          items: { type: "string" },
          description:
            "CRNs the student is keeping — candidates must not conflict with these.",
        },
        replacing_crn: {
          type: "string",
          description:
            "For a swap: the CRN being dropped. Its subject and credit hours " +
            "become the defaults (subject/credits override), and it is never " +
            "returned. Do not also list it in current_crns.",
        },
        subject: {
          type: "string",
          description: "Subject abbreviation, e.g. CPSC.",
        },
        credits: {
          type: "number",
          description: "Exact credit hours to match.",
        },
        days: {
          type: "string",
          description: "Day pattern using M T W R F S U, e.g. 'MWF'.",
        },
        no_meeting_before: {
          type: "string",
          description:
            "HHMM — exclude sections with any meeting starting earlier.",
        },
        no_meeting_after: {
          type: "string",
          description: "HHMM — exclude sections with any meeting ending later.",
        },
        exclude_days: {
          type: "array",
          items: { type: "string" },
          description: "Days to avoid entirely, e.g. ['F'].",
        },
        open_seats_only: {
          type: "boolean",
          description: "Only return sections with seats available.",
        },
        include_graduate: {
          type: "boolean",
          description:
            "Subject searches list undergraduate (below 5000) courses only; " +
            "true lists graduate courses too.",
        },
        courses: {
          type: "array",
          items: { type: "string" },
          description:
            `Up to ${MAX_VERDICT_COURSES} course codes ('GC 3460') to check ` +
            "one by one instead of a subject search: each gets fits " +
            "true/false from all its sections, the fitting sections, or " +
            "the kept CRNs blocking each section. Not with subject.",
        },
        completed_courses: {
          type: "array",
          items: { type: "string" },
          description:
            'Course codes the student has completed, e.g. ["GC 2070"]. ' +
            "Each course then carries prereq_eligibility, and courses " +
            "she cannot take leave can_add. Omit it and prerequisites are " +
            "NOT checked.",
        },
        in_progress_courses: {
          type: "array",
          items: { type: "string" },
          description:
            "Course codes in progress in a term BEFORE the search term. A " +
            'course waiting on one is "undetermined" with pending — eligible ' +
            "only if she passes it. A course in a kept CRN counts as the " +
            "same term: it meets only a may-be-concurrent prerequisite.",
        },
        completed_credits: {
          type: "object",
          additionalProperties: { type: "number" },
          description:
            'Total credits earned per course, e.g. {"GC 4990": 6}: decides ' +
            "the room left under a repeat maximum exactly (variable-credit " +
            "courses need it). Without it, each listing of a code in " +
            "completed_courses counts one completion at the catalog credits.",
        },
        exclude_taken: {
          type: "boolean",
          description:
            "Default true: with completed_courses, a course already taken " +
            "(completed or in progress) leaves can_add for " +
            "summary.already_taken unless its repeat rule leaves room. " +
            "false keeps every course.",
        },
      },
      required: ["current_crns"],
    },
  },
  async handler(args) {
    try {
      assertMcpOperation("clemson.find_alternatives");
    } catch (e) {
      return permissionErr(e);
    }
    const resolved = resolveTerm(strOrUndef(args.term));
    if ("error" in resolved) return err(resolved.error);

    const currentCrns = strArrOrUndef(args.current_crns);
    if (!currentCrns || currentCrns.length === 0) {
      return err("current_crns is required — the CRNs the student is keeping.");
    }
    let student: StudentLists | undefined;
    if (
      args.completed_courses !== undefined ||
      args.in_progress_courses !== undefined
    ) {
      const lists: Record<string, string[]> = {};
      for (const key of ["completed_courses", "in_progress_courses"]) {
        const raw = args[key] ?? [];
        if (!Array.isArray(raw))
          return err(`${key} must be a list of course codes like 'GC 2070'.`);
        lists[key] = [];
        for (const r of raw) {
          const code = typeof r === "string" ? normalizeCourseCode(r) : null;
          if (!code)
            return err(
              `${key}: ${JSON.stringify(r)} is not a course code like 'GC 2070'.`,
            );
          lists[key].push(code);
        }
      }
      const credits = new Map<string, number>();
      const rawCredits = args.completed_credits;
      if (rawCredits !== undefined) {
        if (
          typeof rawCredits !== "object" ||
          rawCredits === null ||
          Array.isArray(rawCredits)
        )
          return err(
            'completed_credits must map course codes to credits, e.g. {"GC 4990": 6}.',
          );
        for (const [k, v] of Object.entries(rawCredits)) {
          const code = normalizeCourseCode(k);
          if (!code || typeof v !== "number" || !(v >= 0))
            return err(
              `completed_credits: ${JSON.stringify(k)}: ${JSON.stringify(v)} ` +
                'is not a course code with a number of credits, e.g. {"GC 4990": 6}.',
            );
          credits.set(code, v);
        }
      }
      student = {
        completed: lists.completed_courses,
        inProgress: lists.in_progress_courses,
        credits,
        excludeTaken: args.exclude_taken !== false,
      };
    }

    // A swap: the dropped section supplies default filters and is excluded.
    let replacing:
      | {
          crn: string;
          subject_course: string;
          applied: { subject?: string; credits?: number };
          note?: string;
        }
      | undefined;
    let subject = strOrUndef(args.subject);
    let credits = typeof args.credits === "number" ? args.credits : undefined;
    let keepers = currentCrns;
    const replacingCrn = strOrUndef(args.replacing_crn)?.trim();
    if (replacingCrn) {
      const db = openScheduleDb(resolved.term);
      if (!db) return err(`No schedule snapshot for term ${resolved.term}.`);
      let dropped;
      try {
        dropped = getSectionsByCrn(db, resolved.term, [replacingCrn])
          .sections[0];
      } finally {
        db.close();
      }
      if (!dropped)
        return err(
          `replacing_crn ${replacingCrn} is not a section in term ${resolved.term}.`,
        );
      subject ??= /^[A-Z]+/.exec(dropped.subject_course)?.[0];
      credits ??= dropped.credit_hours ?? undefined;
      replacing = {
        crn: replacingCrn,
        subject_course: dropped.subject_course,
        applied: {
          ...(subject !== undefined ? { subject } : {}),
          ...(credits !== undefined ? { credits } : {}),
        },
      };
      if (keepers.includes(replacingCrn)) {
        keepers = keepers.filter((c) => c !== replacingCrn);
        replacing.note =
          `${replacingCrn} was removed from current_crns: it is the section ` +
          "being dropped, so its time slot is free.";
        if (keepers.length === 0)
          return err(
            "current_crns has nothing left once replacing_crn is removed — " +
              "pass the CRNs the student is keeping.",
          );
      }
    }

    const filters: VerdictFilters = {
      days: strOrUndef(args.days),
      excludeDays: strArrOrUndef(args.exclude_days),
      noMeetingBefore: strOrUndef(args.no_meeting_before),
      noMeetingAfter: strOrUndef(args.no_meeting_after),
      openSeatsOnly: Boolean(args.open_seats_only),
      excludeCrns: replacingCrn ? [replacingCrn] : undefined,
    };
    if (args.courses !== undefined) {
      if (args.subject !== undefined)
        return err(
          "Pass courses or subject, not both: courses already names them.",
        );
      const rawCourses = args.courses;
      if (
        !Array.isArray(rawCourses) ||
        rawCourses.length === 0 ||
        rawCourses.length > MAX_VERDICT_COURSES
      )
        return err(
          `courses must be a list of 1–${MAX_VERDICT_COURSES} course codes.`,
        );
      const codes: string[] = [];
      for (const raw of rawCourses) {
        const code = typeof raw === "string" ? normalizeCourseCode(raw) : null;
        if (!code)
          return err(
            `courses: ${JSON.stringify(raw)} is not a course code like 'GC 3460'.`,
          );
        if (!codes.includes(code)) codes.push(code);
      }
      const result = courseVerdicts(
        resolved.term,
        keepers,
        {
          ...filters,
          // Only an explicit credits filter: a swap's default credit hours
          // would hide listed courses of another size.
          credits: typeof args.credits === "number" ? args.credits : undefined,
        },
        { codes },
        student,
      );
      if ("error" in result) return err(result.error);
      return okJson(
        replacing
          ? { ...result.body, replacing: { ...replacing, applied: {} } }
          : result.body,
      );
    }

    if (!subject)
      return err(
        "Pass one of: subject (e.g. 'PKSC') for \"what fits around her " +
          "schedule\" in a department; courses (e.g. ['GC 3460', 'GC 4400']) " +
          'for "which of these could she add"; or replacing_crn (the CRN ' +
          "being dropped) to swap one section. A whole term is too wide to " +
          "judge course by course.",
      );
    // A name ("Marketing") is its code; a guess is an error naming the
    // close codes, before the code-shape check below.
    subject = resolveSubject(subject) ?? subject;
    const unknown = unknownSubjectError(resolved.term, subject);
    if (unknown) return err(unknown);
    if (!/^[A-Za-z]{2,5}$/.test(subject))
      return err("subject must be a subject code like 'PKSC'.");
    const result = courseVerdicts(
      resolved.term,
      keepers,
      { ...filters, credits },
      {
        subject: subject.toUpperCase(),
        includeGraduate: args.include_graduate === true,
      },
      student,
    );
    if ("error" in result) return err(result.error);
    return okJson(replacing ? { ...result.body, replacing } : result.body);
  },
};

/** find-alternatives' verdicts, both modes: one entry per course (its
 *  corequisite lab folded in), never a flat section list. */
interface StudentLists {
  completed: string[];
  inProgress: string[];
  /** completed_credits: total earned per course. */
  credits: Map<string, number>;
  excludeTaken: boolean;
}

function courseVerdicts(
  term: string,
  keepers: string[],
  filters: VerdictFilters,
  scope: { codes: string[] } | { subject: string; includeGraduate: boolean },
  student?: StudentLists,
): { body: Record<string, unknown> } | { error: string } {
  const run = courseUnitVerdicts({ term, keepers, filters, ...scope });
  if ("error" in run) return run;
  // Prerequisites: each unit by its lead course's rule. An unreadable
  // catalog makes every verdict undetermined, never eligible.
  type Units = (UnitVerdict & ReturnType<typeof prereqEligibility>)[];
  const units: Units = run.units as Units;
  if (student) {
    const facts = loadRuleFacts(units.map((u) => u.course));
    const courses = {
      completed: new Set(student.completed),
      inProgress: new Set(student.inProgress),
      sameTerm: new Set(run.keptCourses),
    };
    for (const u of units)
      Object.assign(
        u,
        facts
          ? prereqEligibility(facts.get(u.course) ?? null, courses)
          : {
              prereq_eligibility: "undetermined",
              reason: "the catalog could not be read",
            },
      );
  }
  // Courses already taken (completed or in progress): out unless the repeat
  // rule leaves room. An unreadable catalog leaves each one unconfirmed.
  const withTaken = units as (Units[number] & { already_taken?: TakenNote })[];
  if (student?.excludeTaken) {
    const times = new Map<string, number>();
    for (const c of [...student.completed, ...student.inProgress])
      times.set(c, (times.get(c) ?? 0) + 1);
    const facts = loadRepeatFacts(units.map((u) => u.course));
    for (const u of withTaken) {
      const n = times.get(u.course);
      if (!n) continue;
      const f = facts?.get(u.course);
      const room: RepeatRoom = facts
        ? repeatRoom(repeatRule(f?.description), f?.credits ?? null, {
            times: n,
            credits: student.credits.get(u.course),
          })
        : {
            verdict: "unconfirmed",
            reason: "already taken; the catalog could not be read",
          };
      u.already_taken = { times: n, ...room };
    }
  }
  // Every unit lands in exactly one list. A unit she keeps whole is not an
  // add; one she keeps part of adds the rest. A course she cannot take is
  // not an add either: it is listed under not_eligible, or already_taken.
  const wholeKept = (u: UnitVerdict) => u.already_kept && !u.adds;
  const fitting = withTaken.filter((u) => u.fits && !wholeKept(u));
  const takenOut = fitting
    .filter((u) => u.already_taken?.verdict === "out")
    .map((u) => ({
      course: addedName(u),
      reason: u.already_taken!.reason,
      ...(u.already_taken!.repeat_credits_left !== undefined
        ? { repeat_credits_left: u.already_taken!.repeat_credits_left }
        : {}),
    }));
  const adds = fitting.filter(
    (u) =>
      u.prereq_eligibility !== "not_eligible" &&
      u.already_taken?.verdict !== "out",
  );
  const notEligible = fitting
    .filter(
      (u) =>
        u.prereq_eligibility === "not_eligible" &&
        u.already_taken?.verdict !== "out",
    )
    .map((u) => ({
      course: addedName(u),
      missing: u.missing ?? [],
      ...(u.reason ? { reason: u.reason, prereq_text: u.prereq_text } : {}),
    }));
  const undetermined = adds
    .filter((u) => u.prereq_eligibility === "undetermined")
    .map((u) => ({
      course: addedName(u),
      ...(u.pending ? { pending: u.pending } : {}),
      ...(u.reason ? { reason: u.reason } : {}),
    }));
  const canAdd = adds.map(addedName);
  const arranged = adds.filter((u) => u.how === "arranged").map(addedName);
  const open = run.units.filter((u) => !u.fits && !wholeKept(u));
  const names = (f: (u: UnitVerdict) => boolean) =>
    open.filter(f).map((u) => u.course);
  const notOffered = names((u) => u.failure === "not_offered");
  const outside = names((u) => u.failure === "filters");
  const doNotFit = names(
    (u) => u.failure !== "not_offered" && u.failure !== "filters",
  );
  const kept = run.units.filter(wholeKept).map((u) => u.course);
  const summary = {
    text: [
      canAddText(adds),
      ...prereqText(student, notEligible, undetermined),
      ...takenText(takenOut, adds),
    ].join(" "),
    can_add_count: canAdd.length,
    can_add: canAdd,
    ...(arranged.length ? { arranged } : {}),
    // The pre-coreq names of the same lists, kept for existing readers.
    fit: canAdd,
    do_not_fit: doNotFit,
    not_offered: notOffered,
    ...(kept.length ? { already_kept: kept } : {}),
    ...(outside.length ? { outside_filters: outside } : {}),
    prerequisites_checked: student !== undefined,
    ...(student
      ? { not_eligible: notEligible, prereq_undetermined: undetermined }
      : {}),
    ...(student?.excludeTaken ? { already_taken: takenOut } : {}),
    ...(run.graduate.length ||
    run.placeholdersOnly.length ||
    run.unpairedLabs.length
      ? {
          excluded: {
            ...(run.graduate.length ? { graduate: run.graduate } : {}),
            ...(run.placeholdersOnly.length
              ? { placeholders_only: run.placeholdersOnly }
              : {}),
            ...(run.unpairedLabs.length
              ? { unpaired_labs: run.unpairedLabs }
              : {}),
          },
        }
      : {}),
  };
  const notes: string[] = [];
  if (run.unknownCrns.length)
    notes.push(
      `${run.unknownCrns.join(", ")} not found in term ${term}, so not ` +
        "checked against: confirm the CRNs before relying on these verdicts.",
    );
  if (run.coreqsUnchecked)
    notes.push(
      "The catalog could not be read, so required labs were NOT checked: " +
        "a lecture may be listed as fitting without its lab.",
    );
  for (const o of run.orphans)
    notes.push(
      `Kept ${o.kept} goes with ${o.with}, the course being dropped: if she ` +
        `drops ${o.with} entirely, ${o.kept} may have to go too — its time ` +
        "is still treated as taken here.",
    );
  if (run.unpairedLabs.length)
    notes.push(
      `Labs not listed because their lecture could not be determined: ` +
        `${run.unpairedLabs.join(", ")}.`,
    );
  if ("subject" in scope && run.graduate.length)
    notes.push(
      `Graduate courses (${run.graduate.length}) are not listed; pass ` +
        "include_graduate: true to include them.",
    );
  const body = {
    term,
    snapshotDate: run.snapshotDate,
    current_crns: keepers,
    ...("subject" in scope ? { subject: scope.subject } : {}),
    ...(run.unknownCrns.length ? { unknown_crns: run.unknownCrns } : {}),
    ...(notes.length ? { note: notes.join(" ") } : {}),
    summary,
    courses: units,
  };
  return { body };
}

type TakenNote = RepeatRoom & { times: number };

/** The summary sentences about courses already taken. */
function takenText(
  out: { course: string; reason: string }[],
  adds: { already_taken?: TakenNote }[],
): string[] {
  const lines: string[] = [];
  if (out.length)
    lines.push(
      `${out.length} more fit but were already taken: ` +
        `${out.map((t) => `${t.course} (${t.reason})`).join(", ")}.`,
    );
  const named = (v: RepeatRoom["verdict"]) =>
    (adds as (UnitVerdict & { already_taken?: TakenNote })[])
      .filter((u) => u.already_taken?.verdict === v)
      .map((u) => `${addedName(u)} (${u.already_taken!.reason})`);
  const keep = named("keep");
  if (keep.length)
    lines.push(`Already taken, but may be repeated: ${keep.join(", ")}.`);
  const unsure = named("unconfirmed");
  if (unsure.length)
    lines.push(
      `Already taken; room to repeat could not be confirmed for ` +
        `${unsure.join(", ")} — say so rather than promising the repeat.`,
    );
  return lines;
}

/** The summary sentences about prerequisites — the part a model relays. */
function prereqText(
  student: StudentLists | undefined,
  notEligible: {
    course: string;
    missing: string[];
    reason?: string;
    prereq_text?: string;
  }[],
  undetermined: { course: string; pending?: string[]; reason?: string }[],
): string[] {
  if (!student)
    return [
      "Prerequisites were NOT checked: pass completed_courses to check them.",
    ];
  const out: string[] = [];
  if (notEligible.length)
    out.push(
      `${notEligible.length} more fit but need prerequisites the student ` +
        `lacks: ${notEligible.map((n) => `${n.course} (needs ${n.reason ? `one of the ways in: ${n.prereq_text}` : n.missing.join(", ")})`).join(", ")}.`,
    );
  if (undetermined.length)
    out.push(
      "Prerequisites could not be confirmed for " +
        `${undetermined.map((u) => `${u.course} (${u.reason ?? "see prereq_text"})`).join(", ")}` +
        " — say so rather than calling them eligible.",
    );
  return out;
}

function hhmmMins(hhmm: string): number {
  return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(2, 4));
}

// ---------------------------------------------------------------------------
// check-conflicts
// ---------------------------------------------------------------------------

export const checkConflicts: McpToolDefinition = {
  operation: "clemson.check_conflicts",
  category: "core",
  tool: {
    name: "check-conflicts",
    description: CHECK_CONFLICTS_DESCRIPTION,
    inputSchema: {
      type: "object" as const,
      properties: {
        term: {
          type: "string",
          description:
            "Term code (202608) or text ('Spring 2027'). Defaults to the " +
            "current registration term.",
        },
        crns: {
          type: "array",
          items: { type: "string" },
          description: "CRNs to check for conflicts, pair by pair.",
        },
        candidate_crns: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional — CRNs to test against crns without adding them to the fixed set.",
        },
      },
      required: ["crns"],
    },
  },
  async handler(args) {
    try {
      assertMcpOperation("clemson.check_conflicts");
    } catch (e) {
      return permissionErr(e);
    }
    const resolved = resolveTerm(strOrUndef(args.term));
    if ("error" in resolved) return err(resolved.error);
    const term = resolved.term;

    const crns = strArrOrUndef(args.crns);
    if (!crns || crns.length === 0) {
      return err("crns is required — a non-empty array of CRNs to check.");
    }
    const candidateCrns = strArrOrUndef(args.candidate_crns);

    const db = openScheduleDb(term);
    if (!db) {
      return err(
        `No Banner snapshot available for term ${term}. Try again after the daily refresh.`,
      );
    }
    try {
      const allCrns = [...new Set([...crns, ...(candidateCrns ?? [])])];
      const missing = findMissingCrns(db, term, allCrns);
      if (missing.length > 0) {
        return err(
          `Unknown CRN${missing.length > 1 ? "s" : ""} for term ${term}: ${missing.join(", ")}`,
        );
      }

      const baseConflicts = findConflicts(getMeetingsForCrns(db, term, crns));
      const conflictingCrns = new Set(
        baseConflicts.flatMap((c) => [c.crn_a, c.crn_b]),
      );
      const result: Record<string, unknown> = {
        term,
        snapshot_date: getScheduleDbMeta(db).fetchedAt,
        crns_checked: crns,
        conflict_free: crns.filter((c) => !conflictingCrns.has(c)),
        conflicts: baseConflicts,
        has_conflicts: baseConflicts.length > 0,
      };

      if (candidateCrns && candidateCrns.length > 0) {
        const fixedSet = new Set(crns);
        const allConflicts = findConflicts(
          getMeetingsForCrns(db, term, allCrns),
        );
        result.candidates = candidateCrns.map((crn) => {
          const crnConflicts = allConflicts.filter(
            (c) =>
              (c.crn_a === crn && fixedSet.has(c.crn_b)) ||
              (c.crn_b === crn && fixedSet.has(c.crn_a)),
          );
          return {
            crn,
            conflict_free: crnConflicts.length === 0,
            conflicts: crnConflicts,
          };
        });
      }

      return okJson(result);
    } finally {
      db.close();
    }
  },
};

// ---------------------------------------------------------------------------
// get-course-details
// ---------------------------------------------------------------------------

/** Injectable for tests — defaults to the real catalog/Banner lookups. */
export interface GetCourseDetailsDeps {
  getGcCourse: typeof getGcCourseLive;
  getClemsonSectionDetails: typeof getClemsonSectionDetailsLive;
  findCoreqs: typeof findCoreqsLive;
  getDependents: typeof getGcCourseDependentsLive;
}

export function makeGetCourseDetails(
  deps: Partial<GetCourseDetailsDeps> = {},
): McpToolDefinition {
  const getCourse = deps.getGcCourse ?? getGcCourseLive;
  const getSectionDetails =
    deps.getClemsonSectionDetails ?? getClemsonSectionDetailsLive;
  const findCoreqs = deps.findCoreqs ?? findCoreqsLive;
  const getDependents = deps.getDependents ?? getGcCourseDependentsLive;
  return {
    operation: "clemson.course_details",
    category: "core",
    describe: (scopes) => getCourseDetailsDescription(teachingHint(scopes)),
    tool: {
      name: "get-course-details",
      description: getCourseDetailsDescription(TEACHING_HINT_ADMIN),
      inputSchema: {
        type: "object" as const,
        properties: {
          course_code: {
            type: "string",
            description: 'Course code, e.g. "GC 3010" or "MKTG 3010".',
          },
          crn: {
            type: "string",
            description: "Course Reference Number, e.g. 85865.",
          },
          term: {
            type: "string",
            description:
              "Term code (202608) or text ('Spring 2027'). Only used with crn; " +
              "defaults to the current registration term.",
          },
          include_chain: {
            type: "boolean",
            description:
              "course_code only: in prerequisite_for, also list courses further " +
              "down the chain (each with depth and the course it comes through). " +
              "Default false: only courses that name this one directly.",
          },
          dependents_subject: {
            type: "string",
            description:
              "course_code only: limit prerequisite_for to one subject, e.g. 'GC'.",
          },
          include: {
            type: "array",
            items: { type: "string", enum: [...PROFILE_PARTS, "all"] },
            description:
              "course_code only: profile parts to add beyond the summary " +
              "(see profile.more), or ['all'].",
          },
          topic: {
            type: "string",
            description:
              "course_code only, for a special-project course: the section " +
              "title of the topic wanted, e.g. 'Analog Photography'.",
          },
        },
      },
    },
    async handler(args) {
      try {
        assertMcpOperation("clemson.course_details");
      } catch (e) {
        return permissionErr(e);
      }
      const courseCode = strOrUndef(args.course_code);
      const crn = strOrUndef(args.crn);
      if (!courseCode && !crn) {
        return err(
          "course_code or crn is required — pass course_code (e.g. 'GC 3010') " +
            "for catalog information, or crn for a specific section.",
        );
      }

      // Term resolution is CRN-only: the course_code path (getGcCourse) never
      // consumes term, and the schema says as much ("Only used with crn").
      // Resolving it unconditionally meant a course_code-only lookup could
      // fail on a term/snapshot error it promised immunity from.
      const include = strArrOrUndef(args.include) ?? [];
      const unknownPart = include.find(
        (p) => p !== "all" && !(PROFILE_PARTS as readonly string[]).includes(p),
      );
      if (unknownPart)
        return err(
          `Unknown include "${unknownPart}". Parts: ${PROFILE_PARTS.join(", ")}, or all.`,
        );

      if (courseCode) {
        try {
          const c = await getCourse(courseCode);
          // getCourse returns null for a code the catalog does not have.
          // Spreading null yields {}, which arrived as a SUCCESS with an empty
          // body — indistinguishable from "found, but has no fields". A model
          // cannot tell those apart, and the wrong reading ("the course exists,
          // I just know nothing about it") is the dangerous one. Say it plainly.
          // (Adversarial review, 2026-08-27.)
          if (c === null || c === undefined) {
            // The catalog lags Banner: answer from the schedule when a held
            // term offers the course (logic review 2026-12-02).
            const scheduled = scheduleCourseFacts(courseCode);
            if (scheduled)
              return okJson({
                course: courseCode,
                in_catalog: false,
                in_schedule: scheduled,
                _note:
                  `Not in the catalog database, but Banner offers ${courseCode} ` +
                  `(${scheduled.term}). Title, credit hours and tags are from ` +
                  "the schedule; the description and prerequisites are unknown here.",
              });
            return err(
              `No course "${courseCode}" in the Clemson catalog. Check the code, ` +
                `or use find-course-in-program to see whether a program requires it.`,
            );
          }
          const coreqs = findCoreqs(courseCode);
          const body: Record<string, unknown> = {
            ...(c as object),
            // The repeat rule, read from the description (Cob_advisor
            // 2026-12-01).
            ...repeatRule((c as { description?: string | null }).description),
          };
          // Same convention as compactSearchResult (clemson-classes.ts):
          // absent means "none" — omit rather than including an empty array.
          if (coreqs.length > 0) body.coreqs = coreqs;
          // The rule to follow (Banner's, Chip 2026-12-03), or a reviewer's
          // correction to the catalog wording (GC 2070 went 0/4 when only the
          // graph carried it, 2026-10-20).
          Object.assign(body, ruleFieldsFor([courseCode]).get(courseCode));
          // Always present, even when empty: "what needs this course?" with
          // no answer must read as zero, not as a field that was never asked.
          body.prerequisite_for = await getDependents(courseCode, {
            chain: args.include_chain === true,
            subject: strOrUndef(args.dependents_subject),
          });
          // Absent means no profile is filed for this course.
          const profile = courseProfile(courseCode, include, undefined, {
            topic: strOrUndef(args.topic),
          });
          if (profile) body.profile = profile;
          return okJson(body);
        } catch (e) {
          return err(
            `GC course lookup failed: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }

      const resolved = resolveTerm(strOrUndef(args.term));
      if ("error" in resolved) return err(resolved.error);

      const details = await getSectionDetails(resolved.term, crn!);
      if (details === null) return err("Clemson section details unavailable.");
      return okJson(details);
    },
  };
}

export const getCourseDetails: McpToolDefinition = makeGetCourseDetails();

// ---------------------------------------------------------------------------
// get-course-facts — the get-course-details catalog fields, batch-shaped.
// Born from a real outage shape (Cob_advisor, 2026-09-06): a graduation-
// planner page build fetched facts for ~150 courses one get-course-details
// call at a time, and its session-per-call client burned ~4 HTTP requests per
// course — one page build spent the consumer's whole 600/min budget in its
// first second. The fix is not a higher ceiling; it is one read per plan.
// ---------------------------------------------------------------------------

const GET_COURSE_FACTS_DESCRIPTION =
  "Catalog facts for MANY courses in one call (up to 200 codes, normalized, " +
  "duplicates collapsed): credits, title, prereq_rule (the prerequisite to " +
  "follow and state, without naming its source; " +
  '"None" means no prerequisite — do not fall back to the catalog), ' +
  "prereq_differs / prereq_note where the catalog says otherwise, " +
  "prereq_text (the catalog wording, only where no prereq_rule is served; " +
  "plus review_note / reviewed_prereq where a reviewer corrected it — use " +
  "those), prereq_expr (the rule as a structured expression — & all, | " +
  'any, ~ same term, >=C grade, [cond:value], ?"text" — for every course ' +
  "that has one; absent: read prereq_rule, else prereq_text), prereq_parsed " +
  "(the catalog's flat list), " +
  "coreq_parsed, and the structured coreqs pairing — the get-course-details " +
  "catalog fields a degree audit needs, batch-shaped: pass every course of " +
  "a plan at once. Three-state per entry: found true with the facts; found " +
  "false when the published catalog has no such course (a data absence, " +
  "NEVER an outage — an unavailable catalog fails the whole call loudly). " +
  "No sections, seats, or offering history — use search-classes / " +
  "get-course-offerings for those. Each entry in coreqs comes from the " +
  "catalog's structured corequisite field; a course with none listed has no " +
  "coreqs field — do not infer one. repeatable (yes / no / unknown), " +
  "repeat_max_credits, repeat_max_times (total completions), " +
  "repeat_different_topics, repeat_needs_consent and repeat_text are the " +
  "catalog's repeat rule read from its description; no means the " +
  "description has no repeat statement. unknown means it hints at one " +
  "(topics vary, a credit maximum) or the wording was not understood, " +
  "never that the course cannot be repeated. summer_halves: the part of " +
  "summer each section ran in, for each summer in summer_years (the newest " +
  "five held, newest first) — H1 (Summer I), H2 (Summer II), full, or " +
  "other (a Banner mini-session, named in part_of_term); labs included. A " +
  "course with no summer_halves ran in none of summer_years.";

/** Injectable for tests — defaults to the real catalog lookups. */
export interface GetCourseFactsDeps {
  getGcCourse: typeof getGcCourseLive;
  findCoreqs: typeof findCoreqsLive;
  summerHalves: typeof summerHalvesLive;
}

export function makeGetCourseFacts(
  deps: Partial<GetCourseFactsDeps> = {},
): McpToolDefinition {
  const getCourse = deps.getGcCourse ?? getGcCourseLive;
  const findCoreqs = deps.findCoreqs ?? findCoreqsLive;
  const summerHalves = deps.summerHalves ?? summerHalvesLive;
  return {
    operation: "clemson.course_facts",
    category: "core",
    tool: {
      name: "get-course-facts",
      description: GET_COURSE_FACTS_DESCRIPTION,
      inputSchema: {
        type: "object" as const,
        properties: {
          courses: {
            type: "array",
            items: { type: "string" },
            description:
              'Course codes, e.g. ["GC 3400", "pksc2200"] — spacing and ' +
              "case are normalized. Duplicates are collapsed. At most 200.",
          },
        },
        required: ["courses"],
        additionalProperties: false,
      },
    },
    async handler(args) {
      try {
        assertMcpOperation("clemson.course_facts");
      } catch (e) {
        return permissionErr(e);
      }
      const rawList = Array.isArray(args.courses)
        ? (args.courses as unknown[]).filter(
            (x): x is string => typeof x === "string" && x.trim() !== "",
          )
        : [];
      if (rawList.length === 0)
        return err("courses is required and must contain at least one code.");
      if (rawList.length > 200)
        return err("At most 200 courses per call — split larger plans.");
      // Junk fails as junk, not as a miss: a string that is not a course code
      // errors the call, while a WELL-FORMED code the catalog lacks comes back
      // found:false — same absence-vs-garbage split as get-course-offerings.
      const bad: string[] = [];
      const codes: string[] = [];
      const seen = new Set<string>();
      for (const raw of rawList) {
        const norm = normalizeCourseCode(raw);
        if (!norm) {
          bad.push(raw);
          continue;
        }
        if (!seen.has(norm)) {
          seen.add(norm);
          codes.push(norm);
        }
      }
      if (bad.length > 0)
        return err(`Not course codes: ${bad.join(", ")} — e.g. "GC 3400".`);
      try {
        const courses: Record<string, unknown>[] = [];
        const reviews = ruleFieldsFor(codes, { expr: true });
        const summers = summerHalves(codes);
        for (const code of codes) {
          const c = (await getCourse(code)) as Record<string, unknown> | null;
          if (c === null || c === undefined) {
            courses.push({ code, found: false });
            continue;
          }
          const entry: Record<string, unknown> = {
            code,
            found: true,
            title: c.title ?? null,
            credits: c.credits ?? null,
            prereq_text: c.prereq_text ?? null,
            prereq_parsed: c.prereq_parsed ?? null,
            coreq_parsed: c.coreq_parsed ?? null,
            ...repeatRule(c.description as string | null | undefined),
            ...reviews.get(code),
          };
          // Same convention as get-course-details: absent means "none listed".
          const coreqs = findCoreqs(code);
          if (coreqs.length > 0) entry.coreqs = coreqs;
          const halves = summers.courses.get(code);
          if (halves) entry.summer_halves = halves;
          courses.push(entry);
        }
        return okJson({
          courses,
          summer_years: summers.years,
          _note:
            '"found": false means the published catalog has no such course ' +
            "code — a data absence, never an outage; an unavailable catalog " +
            "fails this whole call with an error instead.",
          _source:
            "published Clemson catalog — current course inventory, not " +
            "catalog-year-pinned",
        });
      } catch (e) {
        return err(
          `Catalog lookup failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    },
  };
}

export const getCourseFacts: McpToolDefinition = makeGetCourseFacts();

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// list-subjects — Clemson's subject codes as a lookup (Chip, 2026-12-01: the
// advisor's model guessed "MKTG" for Marketing; Clemson's code is MKT). Kept
// out of the server instructions so it costs nothing until it is asked for.
// ---------------------------------------------------------------------------

export const listSubjects: McpToolDefinition = {
  operation: "clemson.list_subjects",
  // A reference lookup like list-clemson-terms: off the always-shown core,
  // so the advisor's small models pay for it only when they load it
  // (Cob_advisor 2026-12-01).
  category: "meta",
  tool: {
    name: "list-subjects",
    description:
      "Clemson's subject codes with their names (MKT Marketing, GC Graphic " +
      "Communications, ...), from Banner. Look a code up here instead of " +
      "guessing it. With term, only the subjects that have sections that " +
      "term. Names are Banner's, some abbreviated. search-classes and " +
      "find-alternatives also take a subject's name as listed.",
    inputSchema: {
      type: "object" as const,
      properties: {
        term: {
          type: "string",
          description:
            'Optional: a term code (202701) or name ("Spring 2027"). Omit for every subject.',
        },
      },
      additionalProperties: false,
    },
  },
  async handler(args) {
    try {
      assertMcpOperation("clemson.list_subjects");
    } catch (e) {
      return permissionErr(e);
    }
    const all = subjects();
    const rawTerm = strOrUndef(args.term);
    if (!rawTerm)
      return okJson({
        count: Object.keys(all).length,
        subjects: Object.entries(all).map(([code, name]) => ({ code, name })),
      });
    const resolved = resolveTerm(rawTerm);
    if ("error" in resolved) return err(resolved.error);
    const db = openScheduleDb(resolved.term);
    if (!db) return err(`No schedule snapshot for term ${resolved.term}.`);
    let codes: string[];
    try {
      const rows = db
        .prepare("SELECT DISTINCT subject_course FROM sections WHERE term = ?")
        .all(resolved.term) as { subject_course: string }[];
      codes = [
        ...new Set(
          rows.map((r) => /^[A-Z]+/.exec(r.subject_course)?.[0] ?? ""),
        ),
      ]
        .filter(Boolean)
        .sort();
    } finally {
      db.close();
    }
    return okJson({
      term: resolved.term,
      count: codes.length,
      subjects: codes.map((code) => ({ code, name: all[code] ?? null })),
    });
  },
};

registerTools([
  searchClasses,
  listSubjects,
  findAlternatives,
  checkConflicts,
  getCourseDetails,
  getCourseFacts,
]);
