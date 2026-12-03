// The one prerequisite rule every tool serves (Chip, 2026-12-03): Banner's
// current-term courses and grades, the catalog's same-term allowance, and the
// catalog's standing/consent/major conditions. A catalog difference rides
// along as a note, never as a second rule. Synthetic courses only.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import Database from "better-sqlite3";

import { openBannerPrereqDb } from "../src/banner-prereqs.ts";
import { parsePrereq } from "../src/prereq-expr.ts";
import {
  catalogConditions,
  describePrereq,
  prereqRules,
  ruleFields,
} from "../src/prereq-rule.ts";
import { catalogFixtureDdl } from "./_catalog-fixture-ddl.ts";

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

type Row = [
  andOr: string | null,
  subject: string | null,
  number: string | null,
  grade: string | null,
  open?: number,
  close?: number,
  test?: string,
  score?: string,
];

function fixture(opts: {
  courses: [
    code: string,
    text: string | null,
    parsed: string[],
    description?: string,
  ][];
  reviewed?: [code: string, expr: string, note?: string][];
  banner?: Record<string, Row[]>;
  term?: string;
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prereq-rule-"));
  const db = new Database(":memory:");
  db.exec(catalogFixtureDdl("catalog_year", "course"));
  db.exec(
    `CREATE TABLE prereq_expression (code TEXT PRIMARY KEY, expr TEXT NOT NULL,
       source_text_hash TEXT NOT NULL, note TEXT)`,
  );
  db.prepare(
    "INSERT INTO catalog_year (label, catoid) VALUES ('2026-2027', 49)",
  ).run();
  const ins = db.prepare(
    "INSERT INTO course (code, subject, number, prereq_text, prereq_parsed, description) VALUES (?, ?, ?, ?, ?, ?)",
  );
  for (const [code, text, parsed, description] of opts.courses) {
    const [s, n] = code.split(" ");
    ins.run(code, s, n, text, JSON.stringify(parsed), description ?? null);
  }
  for (const [code, expr, note] of opts.reviewed ?? []) {
    const text = opts.courses.find((c) => c[0] === code)![1]!;
    db.prepare("INSERT INTO prereq_expression VALUES (?, ?, ?, ?)").run(
      code,
      expr,
      sha(text),
      note ?? null,
    );
  }
  const bannerDb = path.join(dir, "banner-prereqs.db");
  if (opts.banner) {
    const b = openBannerPrereqDb(bannerDb);
    const put = b.prepare(
      "INSERT INTO banner_prereq (term, code, fetched_at, rows_json) VALUES (?, ?, ?, ?)",
    );
    for (const [code, rows] of Object.entries(opts.banner))
      put.run(
        opts.term ?? "202701",
        code,
        "2026-12-02T00:00:00Z",
        JSON.stringify(
          rows.map(
            ([andOr, subject, number, grade, open, close, t, score]) => ({
              andOr,
              open: open ?? 0,
              test: t ?? null,
              score: score ?? null,
              subject,
              number,
              level: "Undergraduate",
              grade,
              close: close ?? 0,
            }),
          ),
        ),
      );
    b.close();
  }
  return { db, bannerDb };
}

test("CH 2020: Banner's courses, with the catalog's same-term allowance", () => {
  const { db, bannerDb } = fixture({
    courses: [
      ["CH 1020", null, []],
      ["CH 2010", null, []],
      [
        "CH 2020",
        "CH 1020. Preq or concurrent enrollment: CH 2010",
        ["CH 1020", "CH 2010"],
      ],
    ],
    banner: {
      "CH 2020": [
        [null, "CH", "1020", "D"],
        ["And", "CH", "2010", "D"],
      ],
    },
  });
  const r = prereqRules(db, { bannerDb }).get("CH 2020")!;
  assert.equal(r.expr, "CH 1020 & ~CH 2010");
  assert.equal(r.source, "banner");
  assert.equal(r.term, "202701");
  assert.equal(r.differs, undefined);
  assert.equal(r.note, undefined);
  assert.deepEqual([...r.names].sort(), ["CH 1020", "CH 2010"]);
});

test("a grade the catalog states and Banner does not: Banner's rule, the catalog in the note", () => {
  const { db, bannerDb } = fixture({
    courses: [
      ["MATH 3110", null, []],
      ["MATH 4100", "MATH 3110 with a C or better", ["MATH 3110"]],
    ],
    banner: { "MATH 4100": [[null, "MATH", "3110", "D"]] },
  });
  const r = prereqRules(db, { bannerDb }).get("MATH 4100")!;
  assert.equal(r.expr, "MATH 3110");
  assert.equal(r.differs, true);
  assert.match(r.note!, /2026-27 catalog/);
  assert.match(r.note!, /MATH 3110 with a C or better/);
});

test("a grade Banner states is kept", () => {
  const { db, bannerDb } = fixture({
    courses: [
      ["ARCH 3500", "ARCH 2510", ["ARCH 2510"]],
      ["ARCH 2510", null, []],
    ],
    banner: { "ARCH 3500": [[null, "ARCH", "2510", "C"]] },
  });
  const r = prereqRules(db, { bannerDb }).get("ARCH 3500")!;
  assert.equal(r.expr, "ARCH 2510>=C");
  assert.equal(r.differs, true);
});

test("the catalog's standing and consent are kept beside Banner's courses", () => {
  const { db, bannerDb } = fixture({
    courses: [
      ["ACCT 2010", null, []],
      [
        "ACCT 3990",
        "ACCT 2010 and Junior standing and consent of instructor",
        ["ACCT 2010"],
      ],
    ],
    banner: { "ACCT 3990": [[null, "ACCT", "2010", "D"]] },
  });
  const r = prereqRules(db, { bannerDb }).get("ACCT 3990")!;
  assert.equal(r.expr, "ACCT 2010 & [standing:junior] & [consent:instructor]");
  assert.equal(r.differs, undefined);
});

test("a condition with no Banner course: the catalog's words, kept as they are", () => {
  const { db, bannerDb } = fixture({
    courses: [
      [
        "FDSC 4000",
        "Food Science and Human Nutrition major or Food Science minor",
        [],
      ],
    ],
    banner: { "FDSC 4000": [] },
  });
  const r = prereqRules(db, { bannerDb }).get("FDSC 4000")!;
  assert.equal(
    r.expr,
    '?"Food Science and Human Nutrition major or Food Science minor"',
  );
  assert.equal(r.differs, undefined);
});

test("Banner lists none while the catalog names courses: no prerequisite, with a note", () => {
  const { db, bannerDb } = fixture({
    courses: [
      ["ART 1510", null, []],
      ["ART 2070", "ART 1510", ["ART 1510"]],
    ],
    banner: { "ART 2070": [] },
  });
  const r = prereqRules(db, { bannerDb }).get("ART 2070")!;
  assert.equal(r.expr, null);
  assert.equal(r.names.size, 0);
  assert.equal(r.differs, true);
  assert.match(r.note!, /ART 1510/);
});

test("Banner enforces a rule the catalog lacks", () => {
  const { db, bannerDb } = fixture({
    courses: [
      ["AGM 2060", null, []],
      ["MATH 1020", null, []],
    ],
    banner: { "AGM 2060": [[null, "MATH", "1020", "D"]] },
  });
  const r = prereqRules(db, { bannerDb }).get("AGM 2060")!;
  assert.equal(r.expr, "MATH 1020");
  assert.equal(r.differs, true);
  assert.match(r.note!, /lists no prerequisite/);
});

test("an old subject code Banner still accepts is left out of the rule", () => {
  const { db, bannerDb } = fixture({
    courses: [
      ["MATH 1060", null, []],
      ["PHYS 1220", "MATH 1060", ["MATH 1060"]],
    ],
    banner: {
      "PHYS 1220": [
        [null, "MATH", "1060", "D"],
        ["Or", "MTHS", "1060", "D"],
      ],
    },
  });
  assert.equal(
    prereqRules(db, { bannerDb }).get("PHYS 1220")!.expr,
    "MATH 1060",
  );
});

test("Banner's And/Or unclear: the catalog's reading stands, as before", () => {
  const { db, bannerDb } = fixture({
    courses: [
      [
        "ME 2000",
        "ME 1000 and (MATH 1060 or MATH 1080)",
        ["ME 1000", "MATH 1060", "MATH 1080"],
      ],
    ],
    reviewed: [["ME 2000", "ME 1000 & (MATH 1060 | MATH 1080)"]],
    banner: {
      "ME 2000": [
        [null, "ME", "1000", "D"],
        ["And", "MATH", "1060", "D"],
        ["Or", "MATH", "1080", "D"],
      ],
    },
  });
  const r = prereqRules(db, { bannerDb }).get("ME 2000")!;
  assert.equal(r.source, "reviewed");
  assert.equal(r.expr, "ME 1000 & (MATH 1060 | MATH 1080)");
});

test("GC 2070: Banner's courses win over the reviewed reading, which becomes the note; its conditions and same-term marks stay", () => {
  const text =
    "GC 1010, GC 1020, and GC 1040; and Graphic Communications major";
  const { db, bannerDb } = fixture({
    courses: [
      ["GC 1010", null, []],
      ["GC 1020", null, []],
      ["GC 1040", null, []],
      ["GC 1050", null, []],
      ["GC 2070", text, ["GC 1010", "GC 1020", "GC 1040"]],
    ],
    reviewed: [
      [
        "GC 2070",
        "[major:Graphic Communications] & GC 1010 & GC 1020 & ~GC 1040 & GC 1050",
        "Correction: GC 1050 also required",
      ],
    ],
    banner: {
      "GC 2070": [
        [null, "GC", "1010", "D"],
        ["And", "GC", "1020", "D"],
        ["And", "GC", "1040", "D"],
      ],
    },
  });
  const r = prereqRules(db, { bannerDb }).get("GC 2070")!;
  assert.equal(r.source, "banner");
  assert.equal(
    r.expr,
    "GC 1010 & GC 1020 & ~GC 1040 & [major:Graphic Communications]",
  );
  assert.equal(r.differs, true);
  assert.match(r.note!, /GC 1050/);
});

test("a course Banner was not asked about keeps its reviewed rule", () => {
  const { db, bannerDb } = fixture({
    courses: [
      ["GC 3400", "GC 2070", ["GC 2070"]],
      ["GC 2070", null, []],
    ],
    reviewed: [["GC 3400", "GC 2070"]],
    banner: {},
  });
  const r = prereqRules(db, { bannerDb }).get("GC 3400")!;
  assert.equal(r.source, "reviewed");
  assert.equal(r.expr, "GC 2070");
});

test("no Banner capture at all: the reviewed rules, unchanged", () => {
  const { db } = fixture({
    courses: [
      ["GC 3400", "GC 2070", ["GC 2070"]],
      ["GC 2070", null, []],
    ],
    reviewed: [["GC 3400", "GC 2070"]],
  });
  const rules = prereqRules(db, { bannerDb: "/nonexistent/banner-prereqs.db" });
  assert.equal(rules.get("GC 3400")!.expr, "GC 2070");
  assert.equal(rules.size, 1);
});

test("only the latest captured term is used", () => {
  const { db, bannerDb } = fixture({
    courses: [
      ["CH 1020", null, []],
      ["CH 1010", null, []],
      ["CH 2010", "CH 1020", ["CH 1020"]],
    ],
    banner: { "CH 2010": [[null, "CH", "1020", "D"]] },
    term: "202701",
  });
  const b = new Database(bannerDb);
  b.prepare(
    "INSERT INTO banner_prereq VALUES ('202601', 'CH 2010', 'x', ?)",
  ).run(
    JSON.stringify([
      {
        andOr: null,
        open: 0,
        test: null,
        score: null,
        subject: "CH",
        number: "1010",
        level: "U",
        grade: "D",
        close: 0,
      },
    ]),
  );
  b.close();
  assert.equal(prereqRules(db, { bannerDb }).get("CH 2010")!.expr, "CH 1020");
});

test("describePrereq reads as a sentence", () => {
  assert.equal(describePrereq(null), "None");
  assert.equal(
    describePrereq(parsePrereq("CH 1020 & ~CH 2010")),
    "CH 1020 and CH 2010 (may be taken the same term)",
  );
  assert.equal(
    describePrereq(
      parsePrereq(
        "(ECON 2110>=C | ECON 2120) & [standing:sophomore] & [consent:instructor]",
      ),
    ),
    "(ECON 2110 with C or better or ECON 2120) and sophomore standing and consent of instructor",
  );
  assert.equal(
    describePrereq(
      parsePrereq(
        '[major:Marketing] & ?"six credits of 4000-level marketing courses"',
      ),
    ),
    'Marketing major — also, per the catalog: "six credits of 4000-level marketing courses"',
  );
  assert.equal(
    describePrereq(parsePrereq("[test:SAT Math Max 640] | MATH 1040>=C")),
    "test: SAT Math Max 640 or MATH 1040 with C or better",
  );
});

test("ruleFields: one rule shown; the catalog's differing words only in the note", () => {
  const { db, bannerDb } = fixture({
    courses: [
      ["MATH 3110", null, []],
      ["MATH 4100", "MATH 3110 with a C or better", ["MATH 3110"]],
      [
        "CH 2020",
        "CH 1020. Preq or concurrent enrollment: CH 2010",
        ["CH 1020", "CH 2010"],
      ],
      ["CH 1020", null, []],
      ["CH 2010", null, []],
      ["ART 2070", "ART 1510", ["ART 1510"]],
      ["ART 1510", null, []],
      ["GC 3400", "GC 2070", ["GC 2070"]],
      ["GC 2070", null, []],
    ],
    reviewed: [["GC 3400", "GC 2070", "Confirm: judgment call"]],
    banner: {
      "MATH 4100": [[null, "MATH", "3110", "D"]],
      "CH 2020": [
        [null, "CH", "1020", "D"],
        ["And", "CH", "2010", "D"],
      ],
      "ART 2070": [],
    },
  });
  const rules = prereqRules(db, { bannerDb });
  const math = {
    prereq_text: "MATH 3110 with a C or better",
    ...ruleFields(rules, "MATH 4100"),
  };
  assert.deepEqual(JSON.parse(JSON.stringify(math)), {
    prereq_rule: "MATH 3110",
    prereq_source: "Banner, Spring 2027",
    prereq_differs: true,
    prereq_note: '2026-27 catalog: "MATH 3110 with a C or better"',
  });
  assert.deepEqual(ruleFields(rules, "CH 2020", { expr: true }), {
    prereq_text: undefined,
    prereq_parsed: undefined,
    prereq_rule: "CH 1020 and CH 2010 (may be taken the same term)",
    prereq_source: "Banner, Spring 2027",
    prereq_expr: "CH 1020 & ~CH 2010",
  });
  assert.equal(
    ruleFields(rules, "ART 2070", { expr: true }).prereq_rule,
    "None",
  );
  assert.equal(
    "prereq_expr" in ruleFields(rules, "ART 2070", { expr: true }),
    false,
  );
  // A reviewed rule keeps the fields it always had.
  assert.deepEqual(ruleFields(rules, "GC 3400", { expr: true }), {
    prereq_expr: "GC 2070",
    review_note: "Confirm: judgment call",
    reviewed_prereq: "GC 2070",
  });
  assert.deepEqual(ruleFields(rules, "ART 1510"), {});
});

test("a catalog corequisite Banner lists as a prerequisite may be taken the same term (BIOL 1050)", () => {
  const { db, bannerDb } = fixture({
    courses: [
      ["BIOL 1030", null, []],
      ["BIOL 1050", null, []],
    ],
    banner: { "BIOL 1050": [[null, "BIOL", "1030", "D"]] },
  });
  db.prepare(
    "UPDATE course SET coreq_text = 'BIOL 1030', coreq_parsed = '[\"BIOL 1030\"]' WHERE code = 'BIOL 1050'",
  ).run();
  const r = prereqRules(db, { bannerDb }).get("BIOL 1050")!;
  assert.equal(r.expr, "~BIOL 1030");
  // The catalog's corequisite is the same rule: nothing to note.
  assert.equal(r.differs, undefined);
});

test("a reviewer's reading is noted only where the catalog's wording is not", () => {
  const text =
    "ECON 2000 or ECON 2110 or any 2000-level AGRB course; and sophomore standing";
  const { db, bannerDb } = fixture({
    courses: [
      ["ECON 2000", null, []],
      ["ECON 2110", null, []],
      ["AGRB 2020", null, []],
      ["MKT 3010", text, ["ECON 2000", "ECON 2110"]],
    ],
    reviewed: [
      [
        "MKT 3010",
        '(ECON 2000 | ECON 2110 | ?"any 2000-level AGRB course") & [standing:sophomore]',
      ],
    ],
    banner: {
      "MKT 3010": [
        [null, "ECON", "2000", "D"],
        ["Or", "ECON", "2110", "D"],
        ["Or", "AGRB", "2020", "D"],
      ],
    },
  });
  const r = prereqRules(db, { bannerDb }).get("MKT 3010")!;
  assert.equal(r.note, `2026-27 catalog: "${text}"`);
});

test("a pass (P) or F minimum is any completion, like D (PRTM 4250, ENT 4090)", () => {
  const { db, bannerDb } = fixture({
    courses: [
      ["PRTM 2060", null, []],
      ["PRTM 2070", null, []],
      ["PRTM 4250", "PRTM 2060 and PRTM 2070", ["PRTM 2060", "PRTM 2070"]],
    ],
    banner: {
      "PRTM 4250": [
        [null, "PRTM", "2060", "P"],
        ["And", "PRTM", "2070", "F"],
      ],
    },
  });
  assert.equal(
    prereqRules(db, { bannerDb }).get("PRTM 4250")!.expr,
    "PRTM 2060 & PRTM 2070",
  );
});

test("a Banner rule that would not read back is not served; the catalog's stands", () => {
  const { db, bannerDb } = fixture({
    courses: [["MATH 1020", "A placement score", []]],
    banner: { "MATH 1020": [[null, null, null, null, 0, 0, "Odd] Test", "1"]] },
  });
  assert.equal(prereqRules(db, { bannerDb }).get("MATH 1020"), undefined);
});

test("the catalog wording in the description counts when the prerequisite field is empty (GC 1050)", () => {
  const { db, bannerDb } = fixture({
    courses: [
      ["GC 1020", null, []],
      [
        "GC 1050",
        null,
        [],
        "Design principles and end use. Preq or concurrent enrollment: GC 1020.",
      ],
    ],
    banner: { "GC 1050": [[null, "GC", "1020", "D"]] },
  });
  const r = prereqRules(db, { bannerDb }).get("GC 1050")!;
  assert.equal(r.expr, "~GC 1020");
  assert.equal(r.differs, undefined);
});

test("same-term wording runs to the sentence end, past a semicolon (CE 3510)", () => {
  const text =
    "GEOL 1010. Preq or concurrent enrollment: CE 2060; and IE 3610 or MATH 3020";
  const { db, bannerDb } = fixture({
    courses: [
      ["GEOL 1010", null, []],
      ["CE 2060", null, []],
      ["IE 3610", null, []],
      ["MATH 3020", null, []],
      ["CE 3510", text, ["GEOL 1010", "CE 2060", "IE 3610", "MATH 3020"]],
    ],
    banner: {
      "CE 3510": [
        [null, "GEOL", "1010", "D"],
        ["And", "CE", "2060", "D"],
        ["And", "IE", "3610", "D", 1],
        ["Or", "MATH", "3020", "D", 0, 1],
      ],
    },
  });
  assert.equal(
    prereqRules(db, { bannerDb }).get("CE 3510")!.expr,
    "GEOL 1010 & ~CE 2060 & (~IE 3610 | ~MATH 3020)",
  );
});

test('"(concurrent enrollment is allowed)" marks the courses it introduces (ENGR 1020)', () => {
  const text =
    "A score of 640 on SAT Math; or one of the following MATH courses (concurrent enrollment is allowed): MATH 1040 or MATH 1060 with a grade of C or better";
  const { db, bannerDb } = fixture({
    courses: [
      ["MATH 1040", null, []],
      ["MATH 1060", null, []],
      ["ENGR 1020", text, ["MATH 1040", "MATH 1060"]],
    ],
    banner: {
      "ENGR 1020": [
        [null, "MATH", "1040", "C"],
        ["Or", "MATH", "1060", "C"],
      ],
    },
  });
  assert.equal(
    prereqRules(db, { bannerDb }).get("ENGR 1020")!.expr,
    "~MATH 1040>=C | ~MATH 1060>=C",
  );
});

test("a reviewed either-or of conditions is kept (PKSC 2010: major or minor)", () => {
  const text = "Packaging Science major or minor";
  const { db, bannerDb } = fixture({
    courses: [
      ["PKSC 1020", null, []],
      ["PKSC 2010", text, []],
    ],
    reviewed: [
      [
        "PKSC 2010",
        "([major:Packaging Science] | [minor:Packaging Science]) & ~PKSC 1020",
      ],
    ],
    banner: { "PKSC 2010": [[null, "PKSC", "1020", "D"]] },
  });
  assert.equal(
    prereqRules(db, { bannerDb }).get("PKSC 2010")!.expr,
    "~PKSC 1020 & ([major:Packaging Science] | [minor:Packaging Science])",
  );
});

test("a term captured only in part is not used: the last complete one is", () => {
  const { db, bannerDb } = fixture({
    courses: [
      ["CH 1020", null, []],
      ["CH 1010", null, []],
      ["CH 2010", "CH 1020", ["CH 1020"]],
      ["CH 2020", null, []],
    ],
    banner: { "CH 2010": [[null, "CH", "1020", "D"]], "CH 2020": [] },
    term: "202701",
  });
  const b = new Database(bannerDb);
  // 202708 has started: one course of two.
  b.prepare(
    "INSERT INTO banner_prereq VALUES ('202708', 'CH 2010', 'x', ?)",
  ).run(
    JSON.stringify([
      {
        andOr: null,
        open: 0,
        test: null,
        score: null,
        subject: "CH",
        number: "1010",
        level: "U",
        grade: "D",
        close: 0,
      },
    ]),
  );
  b.close();
  const r = prereqRules(db, { bannerDb }).get("CH 2010")!;
  assert.equal(r.term, "202701");
  assert.equal(r.expr, "CH 1020");
});

test("built once per catalog and capture; rebuilt when either file changes", () => {
  const { db: mem, bannerDb } = fixture({
    courses: [
      ["CH 1020", null, []],
      ["CH 2010", "CH 1020", ["CH 1020"]],
    ],
    banner: { "CH 2010": [[null, "CH", "1020", "D"]] },
  });
  const file = path.join(path.dirname(bannerDb), "catalog.db");
  mem.exec(`VACUUM INTO '${file}'`);
  const db = new Database(file, { readonly: true });
  const a = prereqRules(db, { bannerDb });
  assert.equal(prereqRules(db, { bannerDb }), a, "same build reused");
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(bannerDb, later, later);
  assert.notEqual(prereqRules(db, { bannerDb }), a, "capture changed: rebuilt");
  // An in-memory catalog is never reused.
  assert.notEqual(
    prereqRules(mem, { bannerDb }),
    prereqRules(mem, { bannerDb }),
  );
});

test("describePrereq sets the catalog's own words apart from the rule", () => {
  assert.equal(
    describePrereq(
      parsePrereq('ANTH 2010 & ?"ANTH 2010 and Anthropology major"'),
    ),
    'ANTH 2010 — also, per the catalog: "ANTH 2010 and Anthropology major"',
  );
  assert.equal(
    describePrereq(parsePrereq('?"Visual Arts majors only"')),
    'Per the catalog: "Visual Arts majors only"',
  );
  // A reviewer's ?"…" inside an either-or reads in place.
  assert.equal(
    describePrereq(parsePrereq('ECON 2000 | ?"any 2000-level AGRB course"')),
    "ECON 2000 or any 2000-level AGRB course",
  );
});

test("an option Banner lists twice is listed once (CE 3510)", () => {
  const { db, bannerDb } = fixture({
    courses: [
      ["IE 3610", null, []],
      ["MATH 3020", null, []],
      ["CE 3510", null, []],
    ],
    banner: {
      "CE 3510": [
        [null, "MATH", "3020", "D"],
        ["Or", "MATH", "3020", "D"],
        ["Or", "IE", "3610", "D"],
      ],
    },
  });
  assert.equal(
    prereqRules(db, { bannerDb }).get("CE 3510")!.expr,
    "MATH 3020 | IE 3610",
  );
});

test("catalogConditions: Banner owns the courses, so any piece naming one is left out; plain standing and consent are structured; other conditions are kept in the catalog's words", () => {
  const show = (t: string, bannerList = false) =>
    catalogConditions(t, bannerList).map((e) => JSON.stringify(e));
  const standing = (v: string) =>
    `{"t":"cond","kind":"standing","value":"${v}"}`;
  const consent = (v: string) => `{"t":"cond","kind":"consent","value":"${v}"}`;
  const words = (w: string) => `{"t":"unknown","text":"${w}"}`;
  assert.deepEqual(show("Sophomore standing and consent of instructor"), [
    standing("sophomore"),
    consent("instructor"),
  ]);
  assert.deepEqual(
    show("ACCT 2010 and Junior standing and consent of instructor"),
    [standing("junior"), consent("instructor")],
  );
  assert.deepEqual(show("ANTH 2010 and Anthropology major"), [
    words("Anthropology major"),
  ]);
  assert.deepEqual(show("PSYC 3100 and Junior or Senior standing"), [
    words("Junior or Senior standing"),
  ]);
  // Standing stays structured beside other wording (NUTR 4180, ED 3010).
  assert.deepEqual(
    show("Food Science and Human Nutrition major and junior standing"),
    [standing("junior"), words("Food Science and Human Nutrition major")],
  );
  assert.deepEqual(
    show("Sophomore standing and a 2.0 minimum grade-point average"),
    [standing("sophomore"), words("a 2.0 minimum grade-point average")],
  );
  assert.deepEqual(
    show(
      "Senior standing; and one of COMM 1500 or ENGL 3140; and one of BIOL 3350 or BIOL 4610",
    ),
    [standing("senior")],
  );
  // Lists stay whole (FNR 4900, NURS 3600).
  assert.deepEqual(
    show(
      "Senior standing in one of the following majors: Environmental and Natural Resources; or Forestry; or Wildlife and Fisheries Biology",
    ),
    [
      words(
        "Senior standing in one of the following majors: Environmental and Natural Resources; or Forestry; or Wildlife and Fisheries Biology",
      ),
    ],
  );
  assert.deepEqual(
    show(
      "Nursing, Public Health Sciences, Nutrition, or Prephysician Assistant major",
    ),
    [
      words(
        "Nursing, Public Health Sciences, Nutrition, or Prephysician Assistant major",
      ),
    ],
  );
  // Course lists, even labelled by major, are Banner's (ART 2070, WS 4980).
  assert.deepEqual(
    show(
      "ART 1510 and ART 1530 and ART 3060 (Visual Arts majors); ART 1030 (non- Art Majors); ARCH 1520 (Architecture majors)",
    ),
    [],
  );
  assert.deepEqual(
    show("WS 4970 or any 4000-level WS course with an honors contract"),
    [],
  );
  // A condition offered as an alternative to a course is not required (HIST 4800).
  assert.deepEqual(show("HIST 2140 or sophomore standing"), []);
  // Either-or majors stay either-or (ECE 4950).
  assert.deepEqual(
    show(
      "Electrical Engineering major and ECE 2220 and ECE 3800, each with a grade of C or higher; or Computer Engineering major and ECE 2230. Preq or concurrent enrollment: ECE 4090",
    ),
    [words("Electrical Engineering major; or Computer Engineering major")],
  );
  // Several pieces with the same course list between them (EDSC 4240).
  assert.deepEqual(
    show(
      "Second semester Junior standing, admission to the professional level, ED 1050 and ED 3010; at least 18 hours of English coursework and a minimum grade-point average of 2.75",
    ),
    [
      words(
        "Second semester Junior standing; admission to the professional level; at least 18 hours of English coursework; a minimum grade-point average of 2.75",
      ),
    ],
  );
  // Exceptions and advice are not requirements (ECE 4300, MICR 4150, BCHM 4920).
  assert.deepEqual(
    show(
      "ECE 3170 and ECE 3300; and consent of instructor. Consent is not required for honors students",
    ),
    [consent("instructor")],
  );
  assert.deepEqual(
    show(
      "MICR 4120. Non-Microbiology majors are eligible to enroll without credit for MICR 4120 but must request a registration override from the instructor",
    ),
    [],
  );
  assert.deepEqual(
    show(
      "Students are expected to have completed or be concurrently enrolled in BCHM 4910",
    ),
    [],
  );
  // Course wording is Banner's.
  assert.deepEqual(show("One 3000-level German course"), [
    words("One 3000-level German course"),
  ]);
  assert.deepEqual(show("CH 1020. Preq or concurrent enrollment: CH 2010"), []);
  // Conditions on the student without the old keywords are kept (review of
  // dcd9379: HLTH 4190's GPA, BIOL 1910's status).
  assert.deepEqual(
    show("Junior standing in Health Science and a minimum GPA of 2.0"),
    [words("Junior standing in Health Science; a minimum GPA of 2.0")],
  );
  assert.deepEqual(
    show(
      "Entering high school junior or senior status and consent of faculty research supervisor",
    ),
    [
      consent("faculty research supervisor"),
      words("Entering high school junior or senior status"),
    ],
  );
  // How much coursework, which no course code states, is kept in the
  // catalog's words (Chip, 2026-12-03: GC 4510 must not read as junior
  // standing alone).
  assert.deepEqual(
    show(
      "Junior standing and completion of three graphic communications courses",
    ),
    [
      standing("junior"),
      words("completion of three graphic communications courses"),
    ],
  );
  assert.deepEqual(
    show(
      "ED 1050; at least 18 hours of English coursework and a minimum grade-point average of 2.75",
    ),
    [
      words(
        "at least 18 hours of English coursework; a minimum grade-point average of 2.75",
      ),
    ],
  );
  assert.deepEqual(
    show(
      "Senior standing and completion of 3000/4000 sequence in the chosen studio area, minimum grade-point average of 3.0 in focus studio area, participation in senior studio interview",
    ),
    [
      standing("senior"),
      words(
        "completion of 3000/4000 sequence in the chosen studio area; minimum grade-point average of 3.0 in focus studio area, participation in senior studio interview",
      ),
    ],
  );
  assert.deepEqual(
    show(
      "General Education mathematics requirement; and admission to the professional level; and MATH 1150",
    ),
    [
      words(
        "General Education mathematics requirement; admission to the professional level",
      ),
    ],
  );
  assert.deepEqual(
    show(
      "Marketing major and MKT 3010 and six credits of 4000-level marketing courses",
    ),
    [words("Marketing major; six credits of 4000-level marketing courses")],
  );
  assert.deepEqual(show("Nine credits of physics at the 3000 or 4000 level"), [
    words("Nine credits of physics at the 3000 or 4000 level"),
  ]);
  assert.deepEqual(
    show("At least six credits of 3000- or 4000-level SPAN coursework"),
    [words("At least six credits of 3000- or 4000-level SPAN coursework")],
  );
  // ...unless Banner's rule already lists that subject's courses for it
  // (SPAN 3040: one of SPAN 3010, SPAN 3020, ... is the three credits;
  // GER 4050).
  assert.deepEqual(
    show("At least three credits of 3000-level SPAN coursework", true),
    [],
  );
  assert.deepEqual(show("One 3000-level German course", true), []);
  // ...but not what a list cannot hold (LAIB 4000, BIOL 2100).
  assert.deepEqual(
    show(
      "CHIN 3160 or SPAN 3160; and the completion of 12 credits in a Language and International Business technical option",
      true,
    ),
    [
      words(
        "the completion of 12 credits in a Language and International Business technical option",
      ),
    ],
  );
  // Notes and repeat limits are not coursework.
  assert.deepEqual(
    show("CE 3420. This 4000-level course has a 6000-level counterpart"),
    [],
  );
  assert.deepEqual(
    show(
      "Consent of faculty member/mentor. May be repeated for a maximum of eight credits",
    ),
    [consent("faculty member/mentor")],
  );
  // A major is kept beside courses in its own subject (PRTM 3230).
  assert.deepEqual(
    show("PRTM 2600 and PRTM-Recreational Therapy major", true),
    [words("PRTM-Recreational Therapy major")],
  );
  // Coursework naming its courses is Banner's, as before.
  assert.deepEqual(show("Six credits of BIOL 4910"), []);
});
