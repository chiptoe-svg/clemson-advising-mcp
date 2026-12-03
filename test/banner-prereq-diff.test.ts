// Banner's prerequisites against the catalog's (2026-12-02): one verdict per
// course, so Chip can read where they part before anything serves Banner's.
import assert from "node:assert/strict";
import test from "node:test";

import type { BannerPrereqRow } from "../src/banner-prereqs.ts";
import { compareCourse } from "../src/banner-prereq-diff.ts";

const course = (
  subject: string,
  number: string,
  grade = "D",
  andOr: "And" | "Or" | null = null,
  open = 0,
  close = 0,
): BannerPrereqRow => ({
  andOr,
  open,
  test: null,
  score: null,
  subject,
  number,
  level: "Undergraduate",
  grade,
  close,
});
const known = new Set([
  "CPSC 2120",
  "CPSC 2310",
  "MATH 3110",
  "DPA 4010",
  "ACCT 2010",
  "GC 1010",
  "GC 1050",
]);
const cmp = (
  banner: BannerPrereqRow[] | undefined,
  catalog: { text?: string; parsed?: string[]; reviewed?: string },
) =>
  compareCourse({
    banner,
    text: catalog.text ?? null,
    parsed: catalog.parsed ?? [],
    reviewed: catalog.reviewed ?? null,
    known,
  });

test("the same courses read as same, with D taken as no stated grade", () => {
  const v = cmp([course("ACCT", "2010")], {
    text: "ACCT 2010",
    parsed: ["ACCT 2010"],
  });
  assert.equal(v.verdict, "same");
});

test("a course code no longer in the catalog is an old alternate, not a difference", () => {
  const v = cmp(
    [
      course("CPSC", "2120", "D", null, 1),
      course("MTHS", "3110", "D", "And", 0, 1),
      course("DPA", "4010", "D", "Or"),
      course("CPSC", "2120", "D", "Or", 1),
      course("MATH", "3110", "D", "And", 0, 1),
    ],
    {
      text: "CPSC 2120 and MATH 3110; or DPA 4010",
      parsed: ["CPSC 2120", "MATH 3110", "DPA 4010"],
    },
  );
  assert.equal(v.verdict, "same");
  assert.deepEqual(v.old_codes, ["MTHS 3110"]);
});

test("different courses are named on each side", () => {
  const v = cmp([course("GC", "1010"), course("GC", "1050", "D", "And")], {
    text: "GC 1010",
    parsed: ["GC 1010"],
  });
  assert.equal(v.verdict, "courses differ");
  assert.deepEqual(v.banner_only, ["GC 1050"]);
  assert.deepEqual(v.catalog_only, []);
});

test("a Banner grade the catalog text never states is a grade difference", () => {
  const v = cmp([course("ACCT", "2010", "C")], {
    text: "ACCT 2010",
    parsed: ["ACCT 2010"],
  });
  assert.equal(v.verdict, "grade differs");
});

test("a grade the catalog states matches Banner's", () => {
  const v = cmp(
    [course("CPSC", "2120", "C"), course("CPSC", "2310", "C", "And")],
    {
      text: "CPSC 2120 and CPSC 2310, each with a C or better",
      parsed: ["CPSC 2120", "CPSC 2310"],
    },
  );
  assert.equal(v.verdict, "same");
});

test("one side empty", () => {
  assert.equal(cmp([], {}).verdict, "both none");
  assert.equal(
    cmp([], { text: "Junior standing", parsed: [] }).verdict,
    "catalog conditions only",
  );
  assert.equal(
    cmp([], { text: "ACCT 2010", parsed: ["ACCT 2010"] }).verdict,
    "catalog only",
  );
  assert.equal(cmp([course("ACCT", "2010")], {}).verdict, "banner only");
  assert.equal(cmp(undefined, { text: "ACCT 2010" }).verdict, "not fetched");
});

test("a reviewed rule is compared with Banner's reading", () => {
  const rows = [course("GC", "1010"), course("GC", "1050", "D", "And")];
  assert.equal(
    cmp(rows, {
      text: "GC 1010",
      parsed: ["GC 1010"],
      reviewed: "GC 1010 & GC 1050",
    }).reviewed,
    "agrees",
  );
  assert.equal(
    cmp(rows, { text: "GC 1010", parsed: ["GC 1010"], reviewed: "GC 1010" })
      .reviewed,
    "differs",
  );
});

test("a course both name is not a difference, even if the catalog no longer lists it", () => {
  // ANTH 4280: both name JUST 2880, which has no catalog entry of its own.
  const v = cmp([course("ANTH", "2010"), course("JUST", "2880", "D", "Or")], {
    text: "ANTH 2010 or JUST 2880",
    parsed: ["ANTH 2010", "JUST 2880"],
  });
  assert.equal(v.verdict, "same");
  assert.deepEqual(v.catalog_only, []);
});

test("a reviewed rule that differs only by conditions or same-term courses says so", () => {
  // GC 3500: Banner's table has no major/consent conditions and no
  // "may be taken in the same term" mark.
  const rows = [course("GC", "1040"), course("COOP", "2010", "D", "And")];
  const v = cmp(rows, {
    text: "GC 1040",
    parsed: ["GC 1040", "COOP 2010"],
    reviewed: "GC 1040 & [major:Graphic Communications] & ~COOP 2010",
  });
  assert.equal(v.reviewed, "differs");
  assert.equal(v.reviewed_detail, "conditions or same-term only");
});

test("a reviewed rule naming other courses differs in courses", () => {
  const rows = [course("GC", "1010"), course("GC", "1020", "D", "And")];
  const v = cmp(rows, {
    text: "GC 1010 and GC 1020",
    parsed: ["GC 1010", "GC 1020"],
    reviewed: "GC 1010 & GC 1020 & GC 1050",
  });
  assert.equal(v.reviewed_detail, "courses");
});

test("test scores alone on both sides differ only in conditions", () => {
  const v = cmp(
    [
      {
        ...course("", ""),
        subject: null,
        number: null,
        test: "SAT Math Max",
        score: "680",
        grade: null,
      },
    ],
    { text: "SAT Math 680", parsed: [], reviewed: "[test:SAT Math>=680]" },
  );
  assert.equal(v.reviewed_detail, "conditions or same-term only");
});
