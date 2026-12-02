// Concentrations (emphasis areas) from Degree Works What-If exports of a
// major with one emphasis chosen (Chip, 2026-12-02: "it is concentrations,
// and it is by major"). Each export is the major's audit plus a CONC block.
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  dwConcentrationsHeld,
  dwProgramsHeld,
  loadDwConcentration,
} from "../src/dw-rules.ts";

const DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "dw-whatif",
);
const GC = "Graphic Communications, BS";
const Y = "2025-2026";

test("a major's concentrations are listed from the year's index", () => {
  assert.deepEqual(dwConcentrationsHeld(GC, Y, DIR), [
    { name: "Emphasis in Test Printing", code: "E901" },
    { name: "Emphasis in Retired, Old Media", code: "E902" },
  ]);
  assert.deepEqual(dwConcentrationsHeld(GC, "2024-2025", DIR), []);
  assert.deepEqual(dwConcentrationsHeld("Nursing, BS", Y, DIR), []);
});

test("concentration exports are not taken for majors", () => {
  assert.deepEqual(dwProgramsHeld(DIR), [{ program: GC, year: Y }]);
});

test("a concentration loads as the major's rules plus its own layer", () => {
  const c = loadDwConcentration(GC, Y, "Test Printing", DIR);
  assert.ok(!("error" in c));
  assert.deepEqual(c.concentration, {
    name: "Emphasis in Test Printing",
    code: "E901",
  });
  const conc = c.rules.filter((r) => r.layer === "concentration");
  assert.deepEqual(
    conc.map((r) => r.dwLabel),
    ["Printing Elective (3 Cr)", "Advanced Finishing (3 Cr)"],
  );
  assert.ok(
    c.rules.some(
      (r) => r.layer === "major" && r.dwLabel === "Commercial Printing (4 Cr)",
    ),
  );
  assert.equal(c.remark, undefined);
});

test("a concentration is found by full name, code or a unique part", () => {
  for (const asked of [
    "Emphasis in Test Printing",
    "e901",
    "test print",
    "printing",
  ]) {
    const c = loadDwConcentration(GC, Y, asked, DIR);
    assert.ok(!("error" in c), asked);
    assert.equal(c.concentration.code, "E901", asked);
  }
});

test("an unknown or ambiguous concentration is an error naming those held", () => {
  const none = loadDwConcentration(GC, Y, "Packaging", DIR);
  assert.ok("error" in none);
  assert.match(none.error, /Test Printing/);
  assert.match(none.error, /Old Media/);
  const two = loadDwConcentration(GC, Y, "emphasis", DIR);
  assert.ok("error" in two);
  assert.match(two.error, /more than one/);
  const year = loadDwConcentration(GC, "2024-2025", "Test Printing", DIR);
  assert.ok("error" in year);
  assert.match(year.error, /2024-2025/);
});

test("a retired emphasis carries Degree Works' remark and no rules of its own", () => {
  const c = loadDwConcentration(GC, Y, "Old Media", DIR);
  assert.ok(!("error" in c));
  assert.equal(c.rules.filter((r) => r.layer === "concentration").length, 0);
  assert.equal(
    c.remark,
    "Old Media Emphasis changed to Test Printing beginning 2025-2026. Please see Advisor.",
  );
});
