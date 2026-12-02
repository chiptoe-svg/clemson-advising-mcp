// The course-against-rule matcher (2026-12-02), shared verbatim with
// CUassistant. Chip's rulings: a match against Degree Works' own rule is a
// firm yes; a gen-ed tag no source shows is maybe (a program's substitutions
// could still allow it), never no; no only for a course the rule excepts.
import assert from "node:assert/strict";
import test from "node:test";

import { matchCourse, type CourseFacts } from "../src/requirement-match.ts";
import type { DwOption, DwRule } from "../src/dw-rules.ts";

const opt = (
  o: Partial<DwOption> & { subject: string; number: string },
): DwOption => ({
  numberEnd: null,
  attributes: [],
  resident: false,
  ...o,
});
const rule = (options: DwOption[], over: Partial<DwRule> = {}): DwRule => ({
  id: "R",
  label: "Rule",
  dwLabel: "Rule",
  need: 1,
  unit: "classes",
  options,
  except: [],
  shared: false,
  group: null,
  parent: null,
  branch: null,
  ...over,
});
const facts = (over: Partial<CourseFacts> = {}): CourseFacts => ({
  tags: null,
  tagSource: null,
  genEdLists: {},
  ...over,
});

test("a course the rule names is yes", () => {
  const r = matchCourse(
    rule([opt({ subject: "GC", number: "4400" })]),
    "GC 4400",
    facts(),
  );
  assert.equal(r?.verdict, "yes");
  assert.equal(r?.option, 0);
});

test("ranges use both ends", () => {
  const upper = rule([
    opt({ subject: "@", number: "3000", numberEnd: "4999" }),
  ]);
  assert.equal(matchCourse(upper, "GC 4400", facts())?.verdict, "yes");
  assert.equal(matchCourse(upper, "GC 2070", facts()), null);
  const lower = rule([
    opt({ subject: "@", number: "1000", numberEnd: "2999" }),
  ]);
  assert.equal(matchCourse(lower, "ECON 3160", facts()), null);
  const dept = rule([
    opt({ subject: "ECON", number: "3160", numberEnd: "4999" }),
  ]);
  assert.equal(matchCourse(dept, "ECON 3160", facts())?.verdict, "yes");
  assert.equal(matchCourse(dept, "FIN 3160", facts()), null);
});

test("a letter suffix is compared on its number", () => {
  const r = rule([opt({ subject: "HON", number: "2000", numberEnd: "2999" })]);
  assert.equal(matchCourse(r, "HON 2030H", facts())?.verdict, "yes");
});

test("@ @ with no condition is any course", () => {
  const r = rule([opt({ subject: "@", number: "@" })]);
  assert.equal(matchCourse(r, "ART 2100", facts())?.verdict, "yes");
});

test("an excepted course is no, by name; a whole excepted subject too", () => {
  const r = rule(
    [opt({ subject: "ECON", number: "3160", numberEnd: "4999" })],
    {
      except: [
        { subject: "ECON", number: "3990", numberEnd: null },
        { subject: "AGRB", number: "@", numberEnd: null },
      ],
    },
  );
  const no = matchCourse(r, "ECON 3990", facts());
  assert.equal(no?.verdict, "no");
  assert.match(no!.reason, /ECON 3990/);
  assert.equal(matchCourse(r, "AGRB 3570", facts())?.verdict, "no");
  assert.equal(matchCourse(r, "ECON 4000", facts())?.verdict, "yes");
});

const lit = rule([opt({ subject: "@", number: "@", attributes: ["LIT"] })]);

test("an attribute the course carries is yes", () => {
  const r = matchCourse(
    lit,
    "ENGL 2120",
    facts({ tags: ["VARI", "LIT", "CCA"], tagSource: "banner" }),
  );
  assert.equal(r?.verdict, "yes");
  assert.match(r!.reason, /LIT/);
});

test("tags without the attribute are maybe, naming substitutions", () => {
  const r = matchCourse(
    lit,
    "PHIL 1010",
    facts({ tags: ["NONL"], tagSource: "banner" }),
  );
  assert.equal(r?.verdict, "maybe");
  assert.match(r!.reason, /substitution/);
});

test("no tags: the catalog list decides yes, otherwise maybe — never no", () => {
  const lists = { LIT: ["ENGL 2120"] };
  assert.equal(
    matchCourse(lit, "ENGL 2120", facts({ genEdLists: lists }))?.verdict,
    "yes",
  );
  const r = matchCourse(lit, "GEOL 1250", facts({ genEdLists: lists }));
  assert.equal(r?.verdict, "maybe");
});

test("residency never makes a planned course maybe", () => {
  const r = rule([
    opt({
      subject: "@",
      number: "3000",
      numberEnd: "4999",
      attributes: ["GLCH"],
      resident: true,
    }),
  ]);
  assert.equal(
    matchCourse(
      r,
      "MKT 3030",
      facts({ tags: ["TBBS", "GLCH"], tagSource: "banner" }),
    )?.verdict,
    "yes",
  );
});

test("the best option wins and is named", () => {
  const r = rule([
    opt({
      subject: "@",
      number: "1000",
      numberEnd: "2999",
      attributes: ["GLCH"],
    }),
    opt({
      subject: "@",
      number: "3000",
      numberEnd: "4999",
      attributes: ["GLCH"],
    }),
  ]);
  const m = matchCourse(
    r,
    "MKT 3030",
    facts({ tags: ["GLCH"], tagSource: "banner" }),
  );
  assert.equal(m?.verdict, "yes");
  assert.equal(m?.option, 1);
});

test("an unreadable course code matches nothing", () => {
  assert.equal(matchCourse(lit, "not a course", facts()), null);
});

test("a code written without the space is read the same", () => {
  const r = matchCourse(
    lit,
    "engl2120",
    facts({ genEdLists: { LIT: ["ENGL 2120"] } }),
  );
  assert.equal(r?.verdict, "yes");
  assert.match(r!.reason, /^ENGL 2120 /);
});

// Cob_advisor's review of 87438fc: a shape the matcher can't read must never
// fall silent, because silence reads as "can't count".
test("a lettered number in a rule matches exactly that course", () => {
  const r = rule([opt({ subject: "HON", number: "2030H" })]);
  assert.equal(matchCourse(r, "HON 2030H", facts())?.verdict, "yes");
  assert.equal(matchCourse(r, "HON 2030", facts()), null);
});

test("an option number Degree Works wrote oddly is maybe, never silence", () => {
  for (const n of ["4950.", "4150*", "3@"]) {
    const r = rule([opt({ subject: "WS", number: n })]);
    const m = matchCourse(r, "WS 4950", facts());
    assert.equal(m?.verdict, "maybe", n);
    assert.match(m!.reason, /not understood/, n);
  }
  // A different subject still can't count.
  assert.equal(
    matchCourse(
      rule([opt({ subject: "WS", number: "4950." })]),
      "GC 4400",
      facts(),
    ),
    null,
  );
});

test("a rule with no option the matcher understands is maybe", () => {
  assert.equal(matchCourse(rule([]), "GC 4400", facts())?.verdict, "maybe");
  const pseudo = rule([opt({ subject: "@PSEUDO", number: "@" })]);
  const m = matchCourse(pseudo, "GC 4400", facts());
  assert.equal(m?.verdict, "maybe");
  assert.match(m!.reason, /not understood/);
});

test("catalog list entries are normalized like course codes", () => {
  const r = matchCourse(
    lit,
    "ENGL 2120",
    facts({ genEdLists: { LIT: ["engl2120"] } }),
  );
  assert.equal(r?.verdict, "yes");
});

// Final review, Important 1: a course on the newest gen-ed list counts even
// when its only Banner tags come from a term before that category existed
// (Chip: "as new geneds are added, they are OK to take").
test("a newest-list course is yes even when older tags lack the attribute", () => {
  const glch = rule([opt({ subject: "@", number: "@", attributes: ["GLCH"] })]);
  const r = matchCourse(
    glch,
    "HIST 3210",
    facts({
      tags: ["STS"],
      tagSource: "banner",
      genEdLists: { GLCH: ["HIST 3210"] },
    }),
  );
  assert.equal(r?.verdict, "yes");
  assert.match(r!.reason, /GLCH gen-ed list/);
});
