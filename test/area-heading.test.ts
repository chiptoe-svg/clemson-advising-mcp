// A gen-ed area asked by name answers from every rule of that area, even when
// Degree Works keeps them apart (GC's Global Challenges #1 and #2 live,
// 2026-12-04) — instead of "names more than one requirement".
import assert from "node:assert/strict";
import test from "node:test";

import { areaHeading, sameRuleHeading } from "../src/registrar-sections.ts";
import type { DwRule } from "../src/dw-rules.ts";

const rule = (id: string, label: string): DwRule => ({
  id,
  label,
  dwLabel: label,
  need: 3,
  unit: "credits",
  options: [],
  except: [],
  shared: true,
  group: null,
  parent: null,
  branch: null,
});

test("two separate rules of the asked gen-ed area answer under the area's name", () => {
  const matched = [
    rule("1", "GENERAL EDUCATION - Global Challenges #1 - ENSP 2000"),
    rule("2", "GENERAL EDUCATION - Global Challenges #2 - GC 4440"),
  ];
  assert.equal(areaHeading(matched, "Global Challenges"), "Global Challenges");
});

test("a match outside the asked area stays ambiguous", () => {
  const matched = [
    rule("1", "GENERAL EDUCATION - Global Challenges #1"),
    rule("3", "Global Challenges in Graphic Communication"),
  ];
  assert.equal(areaHeading(matched, "Global Challenges"), null);
});

test("a name that is not a gen-ed area is never merged", () => {
  const matched = [
    rule("1", "Oral Communication"),
    rule("2", "Communication I"),
  ];
  assert.equal(areaHeading(matched, "Communication"), null);
});

// Financial Management's Degree Works prints SC REACH ACT REQUIREMENT twice
// (top level and under ***ADDITIONAL COURSEWORK***), same courses: one
// requirement, not two (live, 2026-12-04).
test("same-named rules with the same courses answer as one requirement", () => {
  const opt = (number: string) =>
    ({
      subject: "POSC",
      number,
      attributes: [],
    }) as unknown as DwRule["options"][number];
  const a = {
    ...rule("1-1", "SC REACH ACT REQUIREMENT"),
    options: [opt("1010"), opt("1030")],
  };
  const b = {
    ...rule("2-2", "***ADDITIONAL COURSEWORK*** › SC REACH ACT REQUIREMENT"),
    dwLabel: "SC REACH ACT REQUIREMENT",
    options: [opt("1030"), opt("1010")],
  };
  assert.equal(sameRuleHeading([a, b]), "SC REACH ACT REQUIREMENT");
  const c = { ...b, options: [opt("1010")] };
  assert.equal(sameRuleHeading([a, c]), null);
});
