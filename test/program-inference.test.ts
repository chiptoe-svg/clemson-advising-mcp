// Which programs have a requirement of this name (Chip, 2026-12-04): one is
// inferred, several are asked about, none falls back to asking.
import assert from "node:assert/strict";
import test from "node:test";

import { programsWithRequirement } from "../src/program-inference.ts";

const slots = new Map([
  ["Graphic Communications, BS", ["Specialty Area Requirement", "REACH"]],
  ["Economics, BS", ["Support Area Requirement", "REACH"]],
  ["Financial Management, BS", ["Emphasis Area Requirement", "REACH"]],
]);

test("a slot only one program has names that program", () => {
  assert.deepEqual(
    programsWithRequirement("specialty area", slots, new Map()),
    ["Graphic Communications, BS"],
  );
});

test("a slot several programs have names them all", () => {
  assert.deepEqual(programsWithRequirement("REACH", slots, new Map()), [
    "Economics, BS",
    "Financial Management, BS",
    "Graphic Communications, BS",
  ]);
});

test("no program has it: none", () => {
  assert.deepEqual(
    programsWithRequirement("basketweaving", slots, new Map()),
    [],
  );
});
