// Which lecture/lab corequisites must share a section number (Chip,
// 2026-12-05): the registrar's rule ("some MATH and STAT courses and all
// foreign languages, including ASL") and 34 terms of enrollment evidence.
import assert from "node:assert/strict";
import test from "node:test";

import { sectionMatch } from "../src/lab-section-match.ts";
import { findCoreqs } from "../src/mcp-tools/gc-coreqs.ts";
import { SKIP_NO_CORE_DB, requireCoreArtifacts } from "./_artifacts.ts";

requireCoreArtifacts();

test("the MATH and STAT pairs Math's sections match are required, either way round", () => {
  for (const [a, b] of [
    ["MATH 1020", "MATH 1021"],
    ["MATH 1030", "MATH 1031"],
    ["MATH 2070", "MATH 2071"],
    ["STAT 3090", "STAT 3091"],
  ]) {
    assert.equal(sectionMatch(a, b)?.section_match, "required", a);
    assert.equal(sectionMatch(b, a)?.section_match, "required", b);
    assert.match(sectionMatch(a, b)!.section_match_source, /Clemson Registrar/);
  }
});

test("every foreign language and ASL lecture/lab pair is required, by subject", () => {
  assert.equal(
    sectionMatch("SPAN 2010", "SPAN 2011")?.section_match,
    "required",
  );
  assert.equal(sectionMatch("ASL 1010", "ASL 1011")?.section_match, "required");
  assert.equal(
    sectionMatch("ARAB 1020", "ARAB 1021")?.section_match,
    "required",
  );
  // A language course not yet in the catalog is covered too.
  assert.equal(
    sectionMatch("JAPN 3990", "JAPN 3991")?.section_match,
    "required",
  );
});

test("MATH 1990/1991 is preferred", () => {
  assert.equal(
    sectionMatch("MATH 1990", "MATH 1991")?.section_match,
    "preferred",
  );
});

test("pooled and unconfirmed pairs carry no rule", () => {
  for (const [a, b] of [
    ["STAT 2300", "STAT 2301"],
    ["MATH 1050", "MATH 1051"],
    ["MATH 1980", "MATH 1981"],
    ["GC 3400", "GC 3401"],
    ["ML 1010", "ML 1011"], // Military Leadership, not a language
    ["SPAN 2010", "ENGL 1031"],
  ])
    assert.equal(sectionMatch(a, b), null, `${a}/${b}`);
});

test(
  "the corequisite entries get-course-details and get-course-facts serve carry it",
  { skip: SKIP_NO_CORE_DB },
  () => {
    const math = findCoreqs("MATH 1020").find((c) => c.code === "MATH 1021");
    assert.equal(math?.section_match, "required");
    assert.match(math?.section_match_source ?? "", /Clemson Registrar/);
    const gc = findCoreqs("GC 3400").find((c) => c.code === "GC 3401");
    assert.ok(gc);
    assert.equal("section_match" in gc, false);
  },
);
