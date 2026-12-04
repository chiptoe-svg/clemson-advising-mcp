// Loose requirement names (Chip, 2026-12-04): "specialty area", "the
// specialty-area box", "oral communication" reach the requirement the
// registrar or the catalog names, and a name that fits several asks which.
import assert from "node:assert/strict";
import test from "node:test";

import { looseKey, matchSlot } from "../src/requirement-names.ts";
import { rulesNamed, rulesNamedExactly } from "../src/registrar-sections.ts";
import type { DwRule } from "../src/dw-rules.ts";

const GC_SLOTS = [
  "Approved Laboratory Science Requirement",
  "Specialty Area Requirement",
  "Graphic Communication Technical Requirement",
  "South Carolina REACH Act Requirement",
];

test("looseKey drops case, punctuation, filler words and plurals", () => {
  assert.equal(
    looseKey("the Specialty-Area box"),
    looseKey("Specialty Area Requirement"),
  );
  assert.equal(
    looseKey("Natural Sciences with Lab"),
    looseKey("natural science with lab"),
  );
  assert.equal(looseKey("Arts & Humanities"), looseKey("arts and humanities"));
});

test("a loose catalog slot name finds the one slot it means", () => {
  assert.deepEqual(matchSlot(GC_SLOTS, "specialty area"), {
    slot: "Specialty Area Requirement",
  });
  assert.deepEqual(matchSlot(GC_SLOTS, "the specialty-area box"), {
    slot: "Specialty Area Requirement",
  });
  assert.deepEqual(matchSlot(GC_SLOTS, "lab science"), {
    slot: "Approved Laboratory Science Requirement",
  });
  assert.deepEqual(matchSlot(GC_SLOTS, "reach act"), {
    slot: "South Carolina REACH Act Requirement",
  });
});

test("a loose slot name that fits two slots asks which; none is null", () => {
  const two = [
    "Support Area Requirement (Arts)",
    "Support Area Requirement (Science)",
  ];
  assert.deepEqual(matchSlot(two, "support area"), { ambiguous: two });
  assert.deepEqual(
    matchSlot(["Major Requirement", "Major Elective Requirement"], "major"),
    {
      slot: "Major Requirement",
    },
  );
  assert.equal(matchSlot(GC_SLOTS, "underwater basketweaving"), null);
});

const rule = (id: string, label: string): DwRule => ({
  id,
  label,
  dwLabel: label,
  need: 3,
  unit: "credits",
  options: [],
  except: [],
  shared: false,
  group: null,
  parent: null,
  branch: null,
});

test("a short name matching several labels prefers the GENERAL EDUCATION one", () => {
  const rules = [
    rule("1", "Technical Communication and Information Design (3 Cr)"),
    rule("2", "GENERAL EDUCATION - Oral Communication (3 Cr)"),
  ];
  assert.deepEqual(
    rulesNamed(rules, "oral communication").map((r) => r.id),
    ["2"],
  );
  assert.deepEqual(
    rulesNamed(rules, "communication").map((r) => r.id),
    ["2"],
  );
});

test("Literature never matches Non-Literature", () => {
  assert.notEqual(
    looseKey("Arts and Humanities (Literature)"),
    looseKey("Arts and Humanities (Non-Literature)"),
  );
  const rules = [
    rule(
      "1",
      "GENERAL EDUCATION - Arts and Humanities (Non-Literature) (3 Cr)",
    ),
  ];
  assert.deepEqual(rulesNamed(rules, "humanities literature"), []);
  assert.deepEqual(rulesNamed(rules, "Literature"), []);
});

test("Degree Works labels match loosely too", () => {
  const rules = [rule("1", "GENERAL EDUCATION - English Composition (3 Cr)")];
  assert.deepEqual(
    rulesNamed(rules, "english comp.").map((r) => r.id),
    [],
  );
  assert.deepEqual(
    rulesNamed(rules, "English-composition").map((r) => r.id),
    ["1"],
  );
});

// Review 2026-12-04, finding 1: one word ("communication") fit GC's
// "Graphic Communication Technical Requirement" and answered it silently.
test("a one-word name never matches a slot by a subset of its words", () => {
  assert.equal(matchSlot(GC_SLOTS, "communication"), null);
  assert.equal(matchSlot(GC_SLOTS, "technical"), null);
});

test("an exact Degree Works phrase is told apart from a loose word match", () => {
  const rules = [
    rule("1", "GENERAL EDUCATION - Oral Communication (3 Cr)"),
    rule("2", "Technical Communication and Information Design (3 Cr)"),
  ];
  assert.deepEqual(
    rulesNamedExactly(rules, "technical communication").map((r) => r.id),
    ["2"],
  );
  assert.deepEqual(rulesNamedExactly(rules, "communication technical"), []);
});
