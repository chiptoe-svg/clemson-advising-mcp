// A gen-ed area a program's required courses already cover (Chip,
// 2026-12-04): GC's ENSP 2000 and GC 4440 cover Global Challenges; STAT 2300
// covers Mathematics for Packaging Science. Said outright, with how much,
// so "the courses that fill it" never reads as "pick one of these".
import assert from "node:assert/strict";
import test from "node:test";

import {
  areaForLabel,
  coverage,
  type GenEdArea,
} from "../src/gen-ed-coverage.ts";

const AREAS: GenEdArea[] = [
  {
    name: "Global Challenges",
    courses: new Set(["ENSP 2000", "GC 4440", "MGT 4150", "HIST 3210"]),
    minCredits: 6,
    alsoCounts: "any course with Banner's GLCH tag",
  },
  {
    name: "Mathematics",
    courses: new Set(["MATH 1060", "STAT 2300", "MATH 1020"]),
    minCredits: 3,
    alsoCounts: "any course on the 2026-2027 catalog's Mathematics list",
  },
  {
    name: "Communication",
    courses: new Set(["ENGL 1030", "COMM 1500"]),
    minCredits: 6,
    alsoCounts: "any course on the 2026-2027 catalog's Communication list",
  },
  {
    name: "Arts and Humanities (Literature)",
    courses: new Set(["ENGL 2120"]),
    minCredits: 3,
    alsoCounts: "any course with Banner's LIT tag",
  },
  {
    name: "Arts and Humanities (Non-Literature)",
    courses: new Set(["PHIL 1010"]),
    minCredits: 3,
    alsoCounts: "any course with Banner's NONL tag",
  },
];

test("a gen-ed label finds its area; a major slot that shares a word does not", () => {
  assert.equal(
    areaForLabel(
      "GENERAL EDUCATION - Mathematics - Specific Course Required (3 Cr)",
      AREAS,
    )?.name,
    "Mathematics",
  );
  assert.equal(
    areaForLabel("Global Challenges", AREAS)?.name,
    "Global Challenges",
  );
  assert.equal(
    areaForLabel(
      "GENERAL EDUCATION - Arts and Humanities (Literature) (3 Cr)",
      AREAS,
    )?.name,
    "Arts and Humanities (Literature)",
  );
  assert.equal(
    areaForLabel(
      "GENERAL EDUCATION - Arts and Humanities (Non-Literature) (3 Cr)",
      AREAS,
    )?.name,
    "Arts and Humanities (Non-Literature)",
  );
  assert.equal(
    areaForLabel("Graphic Communication Technical Requirement", AREAS),
    null,
  );
  assert.equal(areaForLabel("Specialty Area Requirement", AREAS), null);
});

const req = (code: string, credits: number) => ({ code, credits });

test("required courses that meet the area's credits cover it", () => {
  const c = coverage(AREAS[0], [
    req("ENSP 2000", 3),
    req("GC 4440", 3),
    req("GC 1010", 3),
  ]);
  assert.deepEqual(c?.covered_by_major, ["ENSP 2000", "GC 4440"]);
  assert.equal(c?.coverage, "full");
  assert.match(c!.coverage_note, /no separate course is needed/);
  assert.equal(c?.also_counts, "any course with Banner's GLCH tag");
});

test("STAT 2300 required by the program covers Mathematics", () => {
  const c = coverage(AREAS[1], [req("STAT 2300", 3), req("MATH 1060", 4)]);
  assert.deepEqual(c?.covered_by_major, ["MATH 1060", "STAT 2300"]);
  assert.equal(c?.coverage, "full");
});

test("a required course short of the area's credits covers part and says how much", () => {
  const c = coverage(AREAS[2], [req("ENGL 1030", 3)]);
  assert.deepEqual(c?.covered_by_major, ["ENGL 1030"]);
  assert.equal(c?.coverage, "partial");
  assert.match(c!.coverage_note, /3 of the 6 credits/);
});

test("no required course in the area: nothing to say", () => {
  assert.equal(coverage(AREAS[0], [req("GC 1010", 3)]), null);
});
