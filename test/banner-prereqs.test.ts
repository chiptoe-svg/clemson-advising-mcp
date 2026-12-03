// Banner's Browse Course Catalog prerequisites (2026-12-02): the table Banner
// returns per course, and the rule it reads as. Fixtures follow the shape of
// real responses (CPSC 4040, MATH 1060, ACCT 2010 for 202701).
import assert from "node:assert/strict";
import test from "node:test";

import {
  bannerRowsToExpr,
  parseBannerPrereqHtml,
} from "../src/banner-prereqs.ts";
import { renderPrereq } from "../src/prereq-expr.ts";

type Cells = [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
];
const table = (rows: Cells[]) => `<section aria-labelledby="preReqs">
    <h3>Catalog Prerequisites</h3>
            <table class="basePreqTable">
                <thead><tr><th>And/Or</th><th></th><th>Test</th><th>Score</th>
                <th>Subject</th><th>Course Number</th><th>Level</th><th>Grade</th><th></th></tr></thead>
                <tbody>
${rows.map((r) => `<tr>\n${r.map((c) => `  <td>${c}</td>`).join("\n")}\n</tr>`).join("\n")}
                </tbody>
            </table>
</section>`;

const CPSC4040 = table([
  ["", "(", "", "", "CPSC-Computer Science", "2120", "Undergraduate", "D", ""],
  [
    "And",
    "",
    "",
    "",
    "MTHS-Mathematical Sciences",
    "3110",
    "Undergraduate",
    "D",
    ")",
  ],
  [
    "Or",
    "",
    "",
    "",
    "DPA-Digital Production Arts",
    "4010",
    "Undergraduate",
    "D",
    "",
  ],
  [
    "Or",
    "(",
    "",
    "",
    "CPSC-Computer Science",
    "2120",
    "Undergraduate",
    "D",
    "",
  ],
  [
    "And",
    "",
    "",
    "",
    "MATH-Mathematical Sciences",
    "3110",
    "Undergraduate",
    "D",
    ")",
  ],
]);
const MATH1060 = table([
  ["", "", "SAT Math Max", "680", "", "", "", "", ""],
  ["Or", "", "ACT Math Max", "29", "", "", "", "", ""],
  ["Or", "", "Clemson Math Placement Test", "080", "", "", "", "", ""],
]);
const NONE = `<section aria-labelledby="preReqs">
    <h3>Catalog Prerequisites</h3>
        No prerequisite information available.
</section>`;

const exprOf = (html: string) => {
  const rows = parseBannerPrereqHtml(html);
  assert.ok(rows);
  return bannerRowsToExpr(rows);
};

test("a course table parses row by row", () => {
  const rows = parseBannerPrereqHtml(CPSC4040);
  assert.equal(rows?.length, 5);
  assert.deepEqual(rows?.[1], {
    andOr: "And",
    open: 0,
    test: null,
    score: null,
    subject: "MTHS",
    number: "3110",
    level: "Undergraduate",
    grade: "D",
    close: 1,
  });
});

test("no prerequisites is an empty list, not a failure", () => {
  assert.deepEqual(parseBannerPrereqHtml(NONE), []);
  assert.equal(bannerRowsToExpr([]).expr, null);
});

test("anything that is not a prerequisites response is a failure", () => {
  assert.equal(parseBannerPrereqHtml(""), null);
  assert.equal(
    parseBannerPrereqHtml("<html><title>Login</title></html>"),
    null,
  );
});

test("parenthesised groups keep Banner's nesting", () => {
  const r = exprOf(CPSC4040);
  assert.equal(
    renderPrereq(r.expr!),
    "(CPSC 2120>=D & MTHS 3110>=D) | DPA 4010>=D | (CPSC 2120>=D & MATH 3110>=D)",
  );
  assert.equal(r.ambiguous, false);
});

test("test-score rows become test conditions", () => {
  const r = exprOf(MATH1060);
  assert.equal(
    renderPrereq(r.expr!),
    "[test:SAT Math Max 680] | [test:ACT Math Max 29] | [test:Clemson Math Placement Test 080]",
  );
});

test("And and Or mixed without parentheses reads And first and is flagged", () => {
  const r = exprOf(
    table([
      ["", "", "", "", "ACCT-Accounting", "2010", "Undergraduate", "C", ""],
      ["Or", "", "", "", "ACCT-Accounting", "2020", "Undergraduate", "C", ""],
      ["And", "", "", "", "FIN-Finance", "3060", "Undergraduate", "D", ""],
    ]),
  );
  assert.equal(
    renderPrereq(r.expr!),
    "ACCT 2010>=C | (ACCT 2020>=C & FIN 3060>=D)",
  );
  assert.equal(r.ambiguous, true);
});

test("unbalanced parentheses are reported, not guessed", () => {
  const r = exprOf(
    table([
      ["", "(", "", "", "ACCT-Accounting", "2010", "Undergraduate", "C", ""],
      ["And", "", "", "", "FIN-Finance", "3060", "Undergraduate", "D", ""],
    ]),
  );
  assert.equal(r.expr, null);
  assert.match(r.error ?? "", /parenthes/);
});

// --- capture -----------------------------------------------------------------
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  captureBannerPrereqs,
  openBannerPrereqDb,
} from "../src/banner-prereqs.ts";

const tmpDb = () =>
  openBannerPrereqDb(
    path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bpq-")), "p.db"),
  );

test("capture stores each course, an empty list for none, and waits between requests", async () => {
  const db = tmpDb();
  const waits: number[] = [];
  const asked: string[] = [];
  const r = await captureBannerPrereqs({
    db,
    term: "202701",
    courses: ["CPSC 4040", "ACCT 2010"],
    fetchOne: async (s, n) => {
      asked.push(`${s} ${n}`);
      return s === "CPSC" ? CPSC4040 : NONE;
    },
    delayMs: 1000,
    sleep: async (ms) => void waits.push(ms),
  });
  assert.deepEqual(asked, ["CPSC 4040", "ACCT 2010"]);
  assert.deepEqual(waits, [1000]);
  assert.deepEqual(r, { stored: 2, skipped: 0, failed: null });
  const rows = db
    .prepare("SELECT code, rows_json FROM banner_prereq ORDER BY code")
    .all() as { code: string; rows_json: string }[];
  assert.equal(rows[0].rows_json, "[]");
  assert.equal(JSON.parse(rows[1].rows_json).length, 5);
});

test("capture stops at the first failure and resumes past what it stored", async () => {
  const db = tmpDb();
  const asked: string[] = [];
  const fetchOne = async (s: string, n: string) => {
    asked.push(`${s} ${n}`);
    return n === "2020" ? "<html>Login</html>" : NONE;
  };
  const base = { db, term: "202701", delayMs: 0, sleep: async () => {} };
  const courses = ["ACCT 2010", "ACCT 2020", "ACCT 3030"];
  const r1 = await captureBannerPrereqs({ ...base, courses, fetchOne });
  assert.deepEqual(asked, ["ACCT 2010", "ACCT 2020"]);
  assert.equal(r1.stored, 1);
  assert.match(r1.failed ?? "", /ACCT 2020/);

  asked.length = 0;
  const r2 = await captureBannerPrereqs({
    ...base,
    courses,
    fetchOne: async (s, n) => (asked.push(`${s} ${n}`), NONE),
  });
  assert.deepEqual(asked, ["ACCT 2020", "ACCT 3030"]);
  assert.deepEqual(r2, { stored: 2, skipped: 1, failed: null });
});

test("a thrown fetch is a failure, not a crash", async () => {
  const r = await captureBannerPrereqs({
    db: tmpDb(),
    term: "202701",
    courses: ["ACCT 2010"],
    fetchOne: async () => {
      throw new Error("ECONNRESET");
    },
    delayMs: 0,
    sleep: async () => {},
  });
  assert.match(r.failed ?? "", /ECONNRESET/);
});
