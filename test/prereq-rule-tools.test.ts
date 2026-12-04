// Banner's rule reaches every prerequisite surface (Chip, 2026-12-03): course
// details, course facts, the catalog server's get-course, the reverse lookup,
// the eligibility check, and the program graph. Runs on the committed
// catalog.db with a small synthetic Banner capture.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import Database from "better-sqlite3";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prereq-rule-tools-"));
process.env.STATE_DIR = dir;
process.env.BANNER_PREREQS_DB = path.join(dir, "banner-prereqs.db");

const { openBannerPrereqDb } = await import("../src/banner-prereqs.ts");
const { CATALOG_DB } = await import("../src/config-mcp.ts");
const { getCourseDetails, getCourseFacts } =
  await import("../src/mcp-tools/core-search.ts");
const { getCourse } = await import("../src/mcp-tools/catalog.ts");
const { loadRuleFacts, prereqEligibility } =
  await import("../src/prereq-eligibility.ts");
const { loadGraphInputs } = await import("../src/program-graph.ts");

const row = (andOr: string | null, subject: string, number: string) => ({
  andOr,
  open: 0,
  test: null,
  score: null,
  subject,
  number,
  level: "Undergraduate",
  grade: "D",
  close: 0,
});
{
  const b = openBannerPrereqDb(process.env.BANNER_PREREQS_DB);
  const put = b.prepare(
    "INSERT INTO banner_prereq VALUES ('202701', ?, 'x', ?)",
  );
  put.run(
    "CH 2020",
    JSON.stringify([row(null, "CH", "1020"), row("And", "CH", "2010")]),
  );
  // GC 2070 without GC 1050, which its reviewed rule adds.
  put.run(
    "GC 2070",
    JSON.stringify([
      row(null, "GC", "1010"),
      row("And", "GC", "1020"),
      row("And", "GC", "1040"),
    ]),
  );
  b.close();
}

async function body(
  tool: { handler: (a: Record<string, unknown>) => Promise<unknown> },
  args: Record<string, unknown>,
) {
  const res = (await tool.handler(args)) as {
    isError?: boolean;
    content: { text: string }[];
  };
  assert.equal(res.isError, undefined, res.content[0].text);
  return JSON.parse(res.content[0].text);
}

test("get-course-details serves Banner's rule alone", async () => {
  const b = await body(getCourseDetails, { course_code: "CH 2020" });
  assert.equal(
    b.prereq_rule,
    "CH 1020 and CH 2010 (may be taken the same term)",
  );
  assert.equal(b.prereq_source, "Banner, Spring 2027");
  assert.equal("prereq_text" in b, false);
  assert.equal(b.prereq_differs, undefined);
});

// The reviewer's GC 1050 is not noted: GC 1040 already requires it (Chip,
// 2026-12-04; test/prereq-note-covered.test.ts).
test("GC 2070: Banner's rule, and no note for the GC 1050 GC 1040 covers", async () => {
  const b = await body(getCourseDetails, { course_code: "GC 2070" });
  assert.doesNotMatch(b.prereq_rule, /GC 1050/);
  assert.match(b.prereq_rule, /Graphic Communications major/);
  assert.equal(b.prereq_differs, undefined);
  assert.equal(b.prereq_note, undefined);
  assert.equal(b.review_note, undefined);
});

test("get-course-facts carries the structured rule", async () => {
  const b = await body(getCourseFacts, { courses: ["CH 2020"] });
  assert.equal(b.courses[0].prereq_expr, "CH 1020 & ~CH 2010");
  assert.equal("prereq_text" in b.courses[0], false);
});

test("get-course and the reverse lookup follow Banner: GC 1050 no longer leads to GC 2070", async () => {
  const c = await body(getCourse, { course: "GC 2070" });
  assert.doesNotMatch(c.prereq_rule, /GC 1050/);
  const dep = await body(getCourse, { course: "GC 1050" });
  const codes = (dep.prerequisite_for.dependents as { code: string }[]).map(
    (d) => d.code,
  );
  assert.equal(codes.includes("GC 2070"), false);
  const up = await body(getCourse, { course: "CH 2010" });
  const ch = (
    up.prerequisite_for.dependents as { code: string; prereq_rule?: string }[]
  ).find((d) => d.code === "CH 2020");
  assert.match(ch?.prereq_rule ?? "", /same term/);
});

test("eligibility: CH 2010 in the same term meets CH 2020's rule", () => {
  const facts = loadRuleFacts(["CH 2020"])!.get("CH 2020")!;
  const e = prereqEligibility(facts, {
    completed: new Set(["CH 1020"]),
    inProgress: new Set(),
    sameTerm: new Set(["CH 2010"]),
  });
  assert.equal(e.prereq_eligibility, "eligible");
  const no = prereqEligibility(facts, {
    completed: new Set(["CH 1020"]),
    inProgress: new Set(),
    sameTerm: new Set(),
  });
  assert.deepEqual(no.missing, ["CH 2010"]);
});

test("eligibility follows Banner over the reviewed rule: GC 2070 no longer waits on GC 1050", () => {
  const facts = loadRuleFacts(["GC 2070"])!.get("GC 2070")!;
  const e = prereqEligibility(facts, {
    completed: new Set(["GC 1010", "GC 1020", "GC 1040"]),
    inProgress: new Set(),
    sameTerm: new Set(),
  });
  // The courses are done; only the major condition is left to confirm.
  assert.equal(e.prereq_eligibility, "undetermined");
  assert.equal(e.missing, undefined);
  assert.doesNotMatch(e.prereq_text ?? "", /GC 1050/);
});

test("the program graph uses Banner's rule", () => {
  const db = new Database(CATALOG_DB, { readonly: true });
  try {
    const inp = loadGraphInputs(db, "2026-2027", "Graphic Communications, BS");
    const f = inp.courses.get("GC 2070")!;
    assert.equal(f.banner, true);
    assert.doesNotMatch(f.expr ?? "", /GC 1050/);
  } finally {
    db.close();
  }
});
