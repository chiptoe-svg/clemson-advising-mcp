// Degree Works What-If exports read into exact rules (2026-12-02). The old
// text import lost range upper bounds, per-option conditions and the shared
// flag; these come straight from Degree Works' JSON.
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadDwRules, dwProgramsHeld } from "../src/dw-rules.ts";

const DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "dw-whatif",
);
const GC = "Graphic Communications, BS";
const rules = loadDwRules(GC, "2025-2026", DIR)!;
const byId = (id: string) => rules.find((r) => r.id === id)!;

test("the held program/year is listed and loads", () => {
  assert.deepEqual(dwProgramsHeld(DIR), [{ program: GC, year: "2025-2026" }]);
  assert.ok(rules.length > 0);
});

test("a year with no export is null, not an empty rule list", () => {
  assert.equal(loadDwRules(GC, "2022-2023", DIR), null);
  assert.equal(loadDwRules("Nursing, BS", "2025-2026", DIR), null);
});

test("every rule's label is unique, even when label and tag both repeat", () => {
  const labels = rules.map((r) => r.label);
  assert.equal(new Set(labels).size, labels.length);
  assert.ok(labels.includes("SC REACH ACT REQUIREMENT [RANM 12-1]"));
});

test("only course rules are rules; block and audit rows are not", () => {
  assert.equal(
    rules.find((r) => r.id === "1"),
    undefined,
  );
  assert.deepEqual(byId("10").options, [
    {
      subject: "GC",
      number: "4400",
      numberEnd: null,
      attributes: [],
      resident: false,
      minGrade: null,
    },
  ]);
  assert.equal(byId("10").need, 1);
  assert.equal(byId("10").unit, "classes");
});

test("two requirements printed alike get distinct labels and ids", () => {
  const lit = byId("17");
  const nonl = byId("31");
  assert.notEqual(lit.label, nonl.label);
  assert.match(lit.label, /Arts and Humanities/);
  assert.deepEqual(lit.options[0].attributes, ["LIT"]);
  assert.equal(lit.unit, "credits");
  assert.equal(lit.need, 3);
});

test("a Subset's options keep their own ranges, attributes and residency, and inherit shared", () => {
  const g = byId("21-1");
  assert.equal(g.shared, true);
  assert.deepEqual(g.options, [
    {
      subject: "@",
      number: "1000",
      numberEnd: "2999",
      attributes: ["GLCH"],
      resident: false,
      minGrade: null,
    },
    {
      subject: "@",
      number: "3000",
      numberEnd: "4999",
      attributes: ["GLCH"],
      resident: true,
      minGrade: null,
    },
  ]);
  assert.equal(g.parent?.label, "GENERAL EDUCATION - Global Challenges (6 Cr)");
  assert.match(
    g.label,
    /Global Challenges .*#1 - Any Global Challenges course/,
  );
});

test("a Choose-from-N group's options carry the group", () => {
  const opt = byId("24-1");
  assert.deepEqual(opt.group, {
    id: "24",
    label: "GENERAL EDUCATION - Oral Communication (3 Cr)",
    needed: 2,
    of: 2,
  });
});

test("except lists keep course and whole-subject exclusions", () => {
  assert.deepEqual(byId("35").except, [
    { subject: "ECON", number: "3990", numberEnd: null },
    { subject: "AGRB", number: "@", numberEnd: null },
  ]);
  assert.equal(byId("35").branch, "else");
});

test("nothing from the record sections leaks into rules", () => {
  assert.doesNotMatch(JSON.stringify(rules), /PLANTED NAME|ZZZ/);
});

// Deferred review minor, done (Chip 2026-12-02 "do all the open items"): a
// rule inside an if/else Subset or Group carries that branch.
test("a rule inside an if/else Subset inherits the branch", async () => {
  const { rulesFromAudit } = await import("../src/dw-rules.ts");
  const rules = rulesFromAudit({
    blockArray: [
      {
        ruleArray: [
          {
            ruleType: "Subset",
            ruleId: "5",
            label: "REACH Act",
            ifElsePart: "ElsePart",
            requirement: {},
            ruleArray: [
              {
                ruleType: "Course",
                ruleId: "5-1",
                label: "History option",
                requirement: {
                  classesBegin: "1",
                  courseArray: [{ discipline: "HIST", number: "1010" }],
                },
              },
            ],
          },
        ],
      },
    ],
  });
  assert.equal(rules[0].branch, "else");
});

test("a re-exported program name is seen without a restart", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { dwProgramsHeld } = await import("../src/dw-rules.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dw-held-"));
  fs.mkdirSync(path.join(dir, "source", "2025-2026"), { recursive: true });
  fs.mkdirSync(path.join(dir, "2025-2026"), { recursive: true });
  fs.writeFileSync(path.join(dir, "source", "2025-2026", "x.json"), "{}");
  const parsed = path.join(dir, "2025-2026", "x.json");
  fs.writeFileSync(parsed, JSON.stringify({ program: "Old Name, BS" }));
  assert.equal(dwProgramsHeld(dir)[0].program, "Old Name, BS");
  fs.writeFileSync(parsed, JSON.stringify({ program: "New Name, BS" }));
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(parsed, later, later);
  assert.equal(dwProgramsHeld(dir)[0].program, "New Name, BS");
});
