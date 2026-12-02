// check-course-requirements (2026-12-02): what a course CAN count for in a
// program, against Degree Works' own rules, with a one-word catalog link for
// each answer (Chip: "just a word with hyperlink").
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import Database from "better-sqlite3";

import { catalogFixtureDdl } from "./_catalog-fixture-ddl.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "check-course-reqs-"));
process.env.STATE_DIR = TMP;
process.env.CATALOG_DB = path.join(TMP, "catalog.db");
fs.cpSync(
  path.join(HERE, "fixtures", "dw-whatif"),
  path.join(TMP, "registrar"),
  {
    recursive: true,
  },
);
fs.mkdirSync(path.join(TMP, "clemson"), { recursive: true });

const PROGRAM_URL =
  "https://catalog.clemson.edu/preview_program.php?catoid=46&poid=1";
const ENGL_URL =
  "https://catalog.clemson.edu/preview_course_nopop.php?catoid=49&coid=284641";
{
  const db = new Database(process.env.CATALOG_DB);
  db.exec(
    catalogFixtureDdl(
      "catalog_year",
      "program",
      "gen_ed_category",
      "course",
      "registrar_requirement",
      "academic_regulation",
    ),
  );
  db.exec(`
    INSERT INTO catalog_year (id, label) VALUES (1, '2025-2026'), (2, '2026-2027');
    INSERT INTO program (catalog_year_id, name, source_url)
      VALUES (1, 'Graphic Communications, BS', '${PROGRAM_URL}'),
             (2, 'Graphic Communications, BS', NULL);
    INSERT INTO gen_ed_category (catalog_year_id, name, allowed_courses, subcategories) VALUES
      (2, 'Arts and Humanities', '[]',
        '[{"name":"Literature","allowed_courses":["ENGL 2120"]},{"name":"Non-Literature","allowed_courses":[]}]');
    INSERT INTO academic_regulation (catalog_year_id, section, text) VALUES
      (1, 'Double Major', 'A student may be awarded a double major.'),
      (1, 'Double-Counting of Coursework', 'Courses that meet General Education requirements may double-count.');
    INSERT INTO course (code, subject, number, source_url)
      VALUES ('ENGL 2120', 'ENGL', '2120', '${ENGL_URL}');
  `);
  db.close();
}

const { writeScheduleDb } = await import("../src/clemson-schedule-db.ts");
const sec = (crn: string, course: string, codes: string[]) => ({
  term: "202701",
  termDescription: "Spring 2027",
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
  attributes: codes.map((code) => ({ code, description: null })),
});
writeScheduleDb({
  term: "202701",
  termDescription: "Spring 2027",
  fetchedAt: "2026-12-02T00:00:00Z",
  sectionCount: 2,
  sections: [sec("1", "PHIL1010", ["NONL"]), sec("2", "GC4400", [])],
});

const { checkCourseRequirements } =
  await import("../src/mcp-tools/check-course-requirements.ts");
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const GC = "Graphic Communications, BS";
async function call(args: Record<string, unknown>) {
  return (await checkCourseRequirements.handler(args)) as CallToolResult;
}
async function ok(args: Record<string, unknown>) {
  const res = await call(args);
  assert.equal(res.isError, undefined, JSON.stringify(res.content));
  return JSON.parse((res.content[0] as { text: string }).text);
}
const course = (b: any, code: string) =>
  b.courses.find((c: any) => c.course === code);
const rule = (c: any, id: string) => c.counts_for.find((r: any) => r.id === id);

test("a gen-ed course on the catalog list can count, citing the Gen Ed page", async () => {
  const b = await ok({
    courses: ["ENGL 2120"],
    program: GC,
    catalog_year: "2025-2026",
  });
  const c = course(b, "ENGL 2120");
  const lit = rule(c, "17");
  assert.equal(lit.verdict, "yes");
  assert.equal(lit.need, 3);
  assert.equal(lit.unit, "credits");
  assert.match(lit.sources.catalog, /catoid=49&poid=16610/); // newest Gen Ed page
  assert.equal(c.catalog, ENGL_URL);
});

test("a named major course can count, citing the program page", async () => {
  const b = await ok({
    courses: ["GC 4400"],
    program: GC,
    catalog_year: "2025-2026",
  });
  const r = rule(course(b, "GC 4400"), "10");
  assert.equal(r.verdict, "yes");
  assert.equal(r.sources.catalog, PROGRAM_URL);
});

test("Banner's section tags decide a gen-ed attribute", async () => {
  const b = await ok({
    courses: ["PHIL 1010"],
    program: GC,
    catalog_year: "2025-2026",
  });
  const c = course(b, "PHIL 1010");
  assert.equal(c.tags_from, "banner 202701");
  assert.equal(rule(c, "31").verdict, "yes");
  // LIT: tags held but without LIT → not in counts_for (noise on every
  // course), but named as possible only by substitution — never "no".
  assert.equal(rule(c, "17"), undefined);
  assert.ok(
    c.if_substituted.some((l: string) =>
      /Arts and Humanities \(Literature\)/.test(l),
    ),
  );
});

test("tags from the caller's audit win", async () => {
  const b = await ok({
    courses: ["GEOL 1250"],
    program: GC,
    catalog_year: "2025-2026",
    attributes: { "GEOL 1250": ["GLCH"] },
  });
  const c = course(b, "GEOL 1250");
  assert.equal(c.tags_from, "caller");
  const g = rule(c, "21-1");
  assert.equal(g.verdict, "yes");
  assert.equal(g.shared, true);
});

test("an excepted course is no, by name", async () => {
  const b = await ok({
    courses: ["ECON 3990"],
    program: GC,
    catalog_year: "2025-2026",
  });
  assert.equal(rule(course(b, "ECON 3990"), "35").verdict, "no");
});

test("the catalog year defaults to the newest held for the program", async () => {
  const b = await ok({
    courses: ["GC 4400"],
    program: "graphic communications",
  });
  assert.equal(b.program, GC);
  assert.equal(b.catalog_year, "2025-2026");
});

test("no rules held for a program/year is an error, not 'counts for nothing'", async () => {
  const res = await call({
    courses: ["GC 4400"],
    program: GC,
    catalog_year: "2022-2023",
  });
  assert.equal(res.isError, true);
  assert.match(
    (res.content[0] as { text: string }).text,
    /no Degree Works rules held/i,
  );
});

test("more than 20 courses is refused", async () => {
  const many = Array.from({ length: 21 }, (_, i) => `GC ${1000 + i}`);
  const res = await call({ courses: many, program: GC });
  assert.equal(res.isError, true);
});

test("the description says can count, never will count, and asks for a one-word link", () => {
  const d = checkCourseRequirements.tool.description ?? "";
  assert.match(d, /can count/);
  assert.doesNotMatch(d, /will count/);
  assert.match(d, /\[catalog\]\(/);
  assert.equal(checkCourseRequirements.category, "core");
});

test("get-degree-requirements carries Degree Works' exact rules when held", async () => {
  const { registrarRequirements } = await import("../src/mcp-tools/catalog.ts");
  const held = JSON.parse(
    (
      (
        (await registrarRequirements.handler({
          program: GC,
          catalog_year: "2025-2026",
        })) as CallToolResult
      ).content[0] as { text: string }
    ).text,
  );
  const g = held.dw_rules.find((r: any) => r.id === "21-1");
  assert.equal(g.shared, true);
  assert.equal(g.options.length, 2);
  const none = JSON.parse(
    (
      (
        (await registrarRequirements.handler({
          program: GC,
          catalog_year: "2026-2027",
        })) as CallToolResult
      ).content[0] as { text: string }
    ).text,
  );
  assert.equal("dw_rules" in none, false);
});

test("a major course is not listed as a gen-ed maybe", async () => {
  const b = await ok({
    courses: ["GC 4400"],
    program: GC,
    catalog_year: "2025-2026",
  });
  const c = course(b, "GC 4400");
  assert.deepEqual(
    c.counts_for.map((r: any) => r.verdict),
    c.counts_for.map(() => "yes"),
  );
});

test("with no tag information at all, a gen-ed maybe stays in counts_for", async () => {
  // ART 1999 is in no held term and on no list here.
  const b = await ok({
    courses: ["ART 1999"],
    program: GC,
    catalog_year: "2025-2026",
  });
  const c = course(b, "ART 1999");
  // "none held", not "catalog list": no source had tags (review minor).
  assert.equal(c.tags_from, "none held");
  assert.equal(rule(c, "21-1")?.verdict, "maybe");
  assert.match(rule(c, "21-1").reason, /no tags held/);
});

// Final review, Important 4: Chip's Degree Works gen-ed lists
// (state/registrar/source/attributes/<year>/<CODE>.txt) cover courses never
// offered in a held term and absent from the catalog list.
test("Degree Works' own gen-ed list makes a never-offered course yes", async () => {
  const b = await ok({
    courses: ["GEOL 1250"],
    program: GC,
    catalog_year: "2025-2026",
  });
  const r = rule(course(b, "GEOL 1250"), "21-1");
  assert.equal(r.verdict, "yes");
  assert.match(r.reason, /GLCH gen-ed list/);
});

// Final review, Important 3: a code in neither the catalog nor any held term
// (a typo) must not read as an ordinary course that can count.
test("a course found nowhere is flagged unknown", async () => {
  const b = await ok({
    courses: ["ZZZ 1000", "ENGL 2120"],
    program: GC,
    catalog_year: "2025-2026",
  });
  const z = course(b, "ZZZ 1000");
  assert.equal(z.known, false);
  assert.match(z.note, /not in the catalog/);
  assert.equal("known" in course(b, "ENGL 2120"), false);
});

test("the answer quotes that year's double-counting policy and links it", async () => {
  const b = await ok({
    courses: ["GC 4400"],
    program: GC,
    catalog_year: "2025-2026",
  });
  assert.deepEqual(b.double_counting_policy, {
    section: "Double-Counting of Coursework",
    text: "Courses that meet General Education requirements may double-count.",
    catalog: "https://catalog.clemson.edu/content.php?catoid=46&navoid=1771",
  });
});

test("with a concentration, its own requirements count in the concentration layer", async () => {
  const b = await ok({
    courses: ["PKSC 4500", "GC 4400"],
    program: GC,
    catalog_year: "2025-2026",
    concentration: "Test Printing",
  });
  assert.deepEqual(b.concentration, {
    name: "Emphasis in Test Printing",
    code: "E901",
  });
  const fin = course(b, "PKSC 4500").counts_for;
  assert.deepEqual(
    fin.map((r: any) => [r.label, r.layer, r.verdict]),
    [["Advanced Finishing (3 Cr)", "concentration", "yes"]],
  );
  const layers = course(b, "GC 4400").counts_for.map((r: any) => r.layer);
  assert.deepEqual(layers.sort(), ["concentration", "major"]);
});

test("without a concentration, the ones held are named", async () => {
  const b = await ok({
    courses: ["GC 4400"],
    program: GC,
    catalog_year: "2025-2026",
  });
  assert.deepEqual(b.concentrations_held, [
    "Emphasis in Test Printing",
    "Emphasis in Retired, Old Media",
  ]);
});

test("a concentration not held is an error naming those held", async () => {
  const res = await call({
    courses: ["GC 4400"],
    program: GC,
    catalog_year: "2025-2026",
    concentration: "Packaging",
  });
  assert.equal(res.isError, true);
  assert.match((res.content[0] as { text: string }).text, /Test Printing/);
});

test("a retired concentration says so in Degree Works' words", async () => {
  const b = await ok({
    courses: ["GC 4400"],
    program: GC,
    catalog_year: "2025-2026",
    concentration: "Old Media",
  });
  assert.match(b.concentration_note, /changed to Test Printing/);
});

test("get-degree-requirements reads a concentration's rules, and names those held", async () => {
  const { registrarRequirements } = await import("../src/mcp-tools/catalog.ts");
  const read = async (args: Record<string, unknown>) =>
    (await registrarRequirements.handler({
      program: GC,
      catalog_year: "2025-2026",
      ...args,
    })) as CallToolResult;
  const body = async (args: Record<string, unknown>) =>
    JSON.parse(((await read(args)).content[0] as { text: string }).text);
  const plain = await body({});
  assert.deepEqual(plain.concentrations_held, [
    "Emphasis in Test Printing",
    "Emphasis in Retired, Old Media",
  ]);
  assert.equal(
    plain.dw_rules.some((r: any) => r.layer === "concentration"),
    false,
  );
  const c = await body({ concentration: "E901" });
  assert.equal(c.concentration.name, "Emphasis in Test Printing");
  assert.deepEqual(
    c.dw_rules
      .filter((r: any) => r.layer === "concentration")
      .map((r: any) => r.dwLabel),
    ["Printing Elective (3 Cr)", "Advanced Finishing (3 Cr)"],
  );
  const old = await body({ concentration: "Old Media" });
  assert.match(old.concentration_note, /changed to Test Printing/);
  const bad = await read({ concentration: "Packaging" });
  assert.equal(bad.isError, true);
});
