// Course search by topic (Chip, 2026-12-04: "a course that meets my non-lit
// requirement that has a design element"): keyword search over every
// course's title and catalog description, plus its profile where one is
// filed, optionally limited to a pool of courses (a requirement's list).
// Synthetic catalog and profiles only.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import Database from "better-sqlite3";

import { catalogFixtureDdl } from "./_catalog-fixture-ddl.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "advising-mcp-search-"));
process.env.STATE_DIR = TMP;
const CATALOG = path.join(TMP, "catalog.db");
const PROFILES = path.join(TMP, "course-profiles");
{
  const cat = new Database(CATALOG);
  cat.exec(catalogFixtureDdl("course"));
  const add = cat.prepare(
    "INSERT INTO course (code, subject, number, title, credits, description) VALUES (?,?,?,?,?,?)",
  );
  add.run(
    "LARC 1160",
    "LARC",
    "1160",
    "History of Landscape Architecture",
    "3",
    "Landscape design from antiquity to the present.",
  );
  add.run(
    "THEA 2790",
    "THEA",
    "2790",
    "Theatre Practicum",
    "1",
    "Practical work in scenic designing and construction.",
  );
  add.run(
    "AAH 1010",
    "AAH",
    "1010",
    "Survey of Art and Architectural History I",
    "3",
    "Painting, sculpture and architecture to 1400.",
  );
  add.run(
    "MUSC 2100",
    "MUSC",
    "2100",
    "Music Appreciation",
    "3",
    "Listening to Western music.",
  );
  add.run(
    "GC 1040",
    "GC",
    "1040",
    "Graphic Communications I",
    "4",
    "Printing processes.",
  );
  add.run("GC 4900", "GC", "4900", "Selected Topics", "3", "Topics vary.");
  cat.close();
}
fs.mkdirSync(PROFILES);
const profile = (head: string, what: string, outcomes: string) =>
  `${head}\n\nCourse profile from the GC curriculum tool capture (2026-10-07).\n\n## A. Best guess\n\n### What the course is\n\n${what}\n\n### Likely outcomes\n\n${outcomes}\n`;
fs.writeFileSync(
  path.join(PROFILES, "GC-1040.md"),
  profile(
    "# GC 1040: Graphic Communications I",
    "An introduction to print.",
    "1. **Applying** typography and layout to packaging. Dimension: Do.",
  ),
);
fs.writeFileSync(
  path.join(PROFILES, "GC-4900--special-topics-analog-photography.md"),
  profile(
    "# GC 4900: Special Topics: Analog Photography",
    "Film cameras and darkroom printing.",
    "1. **Composing** photographs. Dimension: Do.",
  ),
);

const { searchCourses } = await import("../src/course-search.ts");
const run = (o: Parameters<typeof searchCourses>[0]) =>
  searchCourses({ catalogDb: CATALOG, profilesDir: PROFILES, ...o });

test("a word finds courses whose title or description uses it, in any form", () => {
  const r = run({ query: "design" });
  assert.deepEqual(r.results.map((h) => h.code).sort(), [
    "LARC 1160",
    "THEA 2790",
  ]);
  assert.ok(r.results.every((h) => h.match));
  assert.match(
    r.results.find((h) => h.code === "THEA 2790")!.snippet!,
    /designing/,
  );
});

test("a course's profile is searched too, and says so", () => {
  const r = run({ query: "typography" });
  assert.deepEqual(
    r.results.map((h) => h.code),
    ["GC 1040"],
  );
  assert.equal(r.results[0].has_profile, true);
  // A topic of a special-project course is found under its topic title.
  const t = run({ query: "darkroom" });
  assert.deepEqual(
    t.results.map((h) => [h.code, h.topic]),
    [["GC 4900", "Special Topics: Analog Photography"]],
  );
});

test("OR widens a search", () => {
  const r = run({ query: "design OR architecture" });
  assert.deepEqual(r.results.map((h) => h.code).sort(), [
    "AAH 1010",
    "LARC 1160",
    "THEA 2790",
  ]);
});

test("a pool limits the search; a small pool lists its other courses after the matches", () => {
  const r = run({
    query: "design",
    pool: ["LARC 1160", "AAH 1010", "MUSC 2100"],
  });
  assert.deepEqual(
    r.results.map((h) => [h.code, h.match]),
    [
      ["LARC 1160", true],
      ["AAH 1010", false],
      ["MUSC 2100", false],
    ],
  );
  assert.equal(r.total_matches, 1);
  assert.equal(r.pool_size, 3);
  assert.match(r.results[1].snippet!, /Painting, sculpture/);
});

test("punctuation in a query is read as words, never an error", () => {
  const r = run({ query: `scenic's "design (` });
  assert.deepEqual(
    r.results.map((h) => h.code),
    ["THEA 2790"],
  );
});

test("a profile added later is found without a restart", () => {
  assert.deepEqual(
    run({ query: "listening" }).results.map((h) => h.code),
    ["MUSC 2100"],
  );
  fs.writeFileSync(
    path.join(PROFILES, "MUSC-2100.md"),
    profile(
      "# MUSC 2100: Music Appreciation",
      "Concert reports and score reading.",
      "1. **Critiquing** live concerts. Dimension: Understand.",
    ),
  );
  const r = run({ query: "concerts" });
  assert.deepEqual(
    r.results.map((h) => h.code),
    ["MUSC 2100"],
  );
  assert.equal(r.results[0].has_profile, true);
});
