// Section tags in schedule answers (Chip, 2026-12-02): Banner's section
// attributes (GLCH, NONL, …) are the best measure of whether a course meets a
// gen-ed in a vacuum, so section results carry them and can be filtered by
// them; check-course-requirements answers from them when no program is given.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";

import { catalogFixtureDdl } from "./_catalog-fixture-ddl.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "section-tags-"));
process.env.STATE_DIR = TMP;
process.env.CATALOG_DB = path.join(TMP, "catalog.db");
fs.mkdirSync(path.join(TMP, "clemson"), { recursive: true });
{
  const db = new Database(process.env.CATALOG_DB);
  db.exec(
    catalogFixtureDdl("catalog_year", "program", "gen_ed_category", "course"),
  );
  db.exec(`
    INSERT INTO catalog_year (id, label) VALUES (1, '2026-2027');
    INSERT INTO gen_ed_category (catalog_year_id, name, allowed_courses, subcategories) VALUES
      (1, 'Global Challenges', '["HIST 3210"]', NULL);
  `);
  db.close();
}

const { writeScheduleDb } = await import("../src/clemson-schedule-db.ts");
const sec = (
  term: string,
  crn: string,
  course: string,
  tags: [string, string][] | undefined,
) => ({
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
  maxEnrollment: 20,
  seatsAvailable: 20,
  waitCount: 0,
  waitCapacity: 0,
  open: true,
  meetings: [],
  instructors: [],
  ...(tags
    ? { attributes: tags.map(([code, description]) => ({ code, description })) }
    : {}),
});
writeScheduleDb({
  term: "202701",
  termDescription: "Spring 2027",
  fetchedAt: "2026-12-02T00:00:00Z",
  sectionCount: 3,
  sections: [
    sec("202701", "1", "PHIL1010", [["NONL", "Arts & Humanities Non-Lit"]]),
    sec("202701", "2", "ENSP2000", [
      ["GLCH", "Global Challenges"],
      ["HONR", "Honors"],
    ]),
    sec("202701", "3", "GC4400", []),
  ],
});
// A term whose tags were never read.
writeScheduleDb({
  term: "201908",
  termDescription: "Fall 2019",
  fetchedAt: "2019-08-01T00:00:00Z",
  sectionCount: 1,
  sections: [sec("201908", "9", "ENSP2000", undefined)],
});

// A term whose tags were read for one slice only: the table exists, but the
// term's tags were never recorded in full.
writeScheduleDb({
  term: "201801",
  termDescription: "Spring 2018",
  fetchedAt: "2018-01-01T00:00:00Z",
  sectionCount: 2,
  sections: [
    sec("201801", "11", "HIST1010", [["GLCH", "Global Challenges"]]),
    sec("201801", "12", "PHIL1010", undefined),
  ],
});

const { querySectionsEngine } =
  await import("../src/mcp-tools/section-query.ts");
const { searchClasses } = await import("../src/mcp-tools/core-search.ts");
const { checkCourseRequirements } =
  await import("../src/mcp-tools/check-course-requirements.ts");
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const text = (r: CallToolResult) => (r.content[0] as { text: string }).text;
const engine = (f: Record<string, unknown>) => {
  const r = querySectionsEngine({ term: "202701", ...f } as never);
  assert.ok(!("error" in r), JSON.stringify(r));
  return r as Exclude<typeof r, { error: string }>;
};

test("engine sections carry their tag codes; an untagged section has none", () => {
  const r = engine({ subject: "ENSP" });
  assert.deepEqual(r.sections[0].attributes, ["GLCH", "HONR"]);
  const gc = engine({ subject: "GC" });
  assert.equal("attributes" in gc.sections[0], false);
});

test("the attribute filter keeps only sections carrying the tag, any case", () => {
  const r = engine({ attribute: "glch" });
  assert.deepEqual(
    r.sections.map((s) => s.subjectCourse),
    ["ENSP2000"],
  );
});

test("an attribute filter on a term whose tags were never read is an error", () => {
  const r = querySectionsEngine({
    term: "201908",
    attribute: "GLCH",
  } as never);
  assert.ok("error" in r);
  assert.match((r as { error: string }).error, /tags/i);
});

test("search-classes takes an attribute alone and names the tags it shows", async () => {
  const r = (await searchClasses.handler({
    term: "202701",
    attribute: "GLCH",
  })) as CallToolResult;
  assert.equal(r.isError, undefined, text(r));
  const b = JSON.parse(text(r));
  assert.equal(b.sections.length, 1);
  assert.deepEqual(b.sections[0].attributes, ["GLCH", "HONR"]);
  assert.equal(b.attribute_names.GLCH, "Global Challenges");
});

async function ccr(args: Record<string, unknown>) {
  const r = (await checkCourseRequirements.handler(args)) as CallToolResult;
  assert.equal(r.isError, undefined, text(r));
  return JSON.parse(text(r));
}

test("without a program, a course's Banner tag answers the gen-ed", async () => {
  const b = await ccr({ courses: ["PHIL 1010"] });
  assert.equal(b.program, undefined);
  const c = b.courses[0];
  assert.equal(c.tags_from, "banner 202701");
  assert.deepEqual(c.tags, ["NONL"]);
  const nonl = c.gen_ed.find((g: any) => g.area === "NONL");
  assert.equal(nonl.verdict, "yes");
  assert.equal("counts_for" in c, false);
  assert.match(b._note, /program/);
});

test("without a program, the newest gen-ed list answers an untagged course", async () => {
  const b = await ccr({ courses: ["HIST 3210"] });
  const g = b.courses[0].gen_ed.find((x: any) => x.area === "GLCH");
  assert.equal(g.verdict, "yes");
  assert.match(g.reason, /list/);
});

test("without a program, a course with no gen-ed tag lists no gen-ed", async () => {
  const b = await ccr({ courses: ["GC 4400"] });
  assert.deepEqual(b.courses[0].gen_ed, []);
});

// Final review, Important 1: an attribute that empties a live answer is a
// filter Banner never saw, so the answer keeps its hedge and names it.
test("a live search the attribute empties keeps its hedge and names the filter", async () => {
  const { makeSearchClasses } = await import("../src/mcp-tools/core-search.ts");
  const tool = makeSearchClasses({
    searchLive: async () =>
      ({
        totalCount: 1,
        sections: [sec("202701", "1", "HIST1010", [["HONR", "Honors"]])],
        snapshotDate: null,
        scope: "live",
      }) as never,
    writeBack: () => true,
  } as never);
  const r = (await tool.handler({
    term: "202701",
    subject: "HIST",
    attribute: "GLCH",
    refresh: true,
  })) as CallToolResult;
  const b = JSON.parse(text(r));
  assert.equal(b.filters_applied.attribute, "GLCH");
  assert.doesNotMatch(b.note, /Banner lists no/);
});

// Final review, Important 2: an empty gen_ed is not "no" (Chip: an off-list
// gen-ed is maybe, never no).
test("without a program, the answer says unlisted areas are not a no", async () => {
  const b = await ccr({ courses: ["GC 4400"] });
  assert.match(b._note, /not listed/i);
  assert.match(b._note, /maybe/i);
});

// --- Review minors, done (Chip, 2026-12-02: "Do all the open items") --------

test("the not-recorded error does not tell a subject search to add a subject", () => {
  const r = querySectionsEngine({
    term: "201908",
    subject: "ENSP",
    attribute: "GLCH",
  } as never);
  assert.ok("error" in r);
  const e = (r as { error: string }).error;
  assert.doesNotMatch(e, /search by subject instead/);
  assert.match(e, /without attribute/);
});

test("a term whose tags were only partly read shows no tags at all", () => {
  const r = querySectionsEngine({ term: "201801", subject: "HIST" } as never);
  assert.ok(!("error" in r));
  const sections = (r as unknown as { sections: Record<string, unknown>[] })
    .sections;
  assert.equal("attributes" in sections[0], false);
});

test("with no tags held anywhere, tags_from says so", async () => {
  const b = await ccr({ courses: ["ZZZ 1234"] });
  assert.equal(b.courses[0].tags_from, "none held");
});
