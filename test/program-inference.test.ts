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

// Review 2026-12-04, finding 4: one generic word ("minor") inferred
// Economics, BA. A program is inferred only from a name that says enough.
test("one word that is only a slot's generic part infers nothing", () => {
  const withMinor = new Map([
    ["Economics, BA", ["Minor Requirement"]],
    ["Marketing, BS", ["Emphasis Area Requirement"]],
  ]);
  assert.deepEqual(programsWithRequirement("minor", withMinor, new Map()), []);
  assert.deepEqual(
    programsWithRequirement("Minor Requirement", withMinor, new Map()),
    ["Economics, BA"],
  );
});

// Loose program names (Cob's rerun, 2026-12-04): models write "Financial
// Management", "Econ BS", "FM" — a near miss must not send a weak model to
// list-programs.
import { matchProgram } from "../src/program-inference.ts";

const NAMES = [
  "Accounting, BS",
  "Economics, BA",
  "Economics, BS",
  "Economics Minor",
  "Financial Management, BS",
  "Financial Management Minor",
  "Graphic Communications, BS",
  "Packaging Science, BS",
  "Marketing, BS",
  "Management, BS",
];

test("a major's name without its degree finds the major, not the minor", () => {
  assert.deepEqual(matchProgram("Financial Management", NAMES), {
    program: "Financial Management, BS",
  });
  assert.deepEqual(matchProgram("financial management major", NAMES), {
    program: "Financial Management, BS",
  });
});

test("a degree written loosely, and common short names, resolve", () => {
  assert.deepEqual(matchProgram("Economics BS", NAMES), {
    program: "Economics, BS",
  });
  assert.deepEqual(matchProgram("Econ B.S.", NAMES), {
    program: "Economics, BS",
  });
  assert.deepEqual(matchProgram("FM", NAMES), {
    program: "Financial Management, BS",
  });
  assert.deepEqual(matchProgram("GC", NAMES), {
    program: "Graphic Communications, BS",
  });
  assert.deepEqual(matchProgram("packaging", NAMES), {
    program: "Packaging Science, BS",
  });
});

test("two majors of one name ask which; a minor is found when asked for", () => {
  assert.deepEqual(matchProgram("Economics", NAMES), {
    ambiguous: ["Economics, BA", "Economics, BS"],
  });
  assert.deepEqual(matchProgram("economics minor", NAMES), {
    program: "Economics Minor",
  });
});

test("management never means Financial Management; nothing like it is null", () => {
  assert.deepEqual(matchProgram("Management", NAMES), {
    program: "Management, BS",
  });
  assert.equal(matchProgram("Underwater Basketweaving", NAMES), null);
});

// "Which program?" carries the exact retry calls (Cob, 2026-12-04): a model
// that left program out retries in one hop with nothing to rebuild.
import { retryWithProgram } from "../src/program-inference.ts";

test("the retry calls keep every other argument and fill program", () => {
  const hint = retryWithProgram(
    { requirement: "emphasis area", term: "Fall 2026", open_seats_only: true },
    ["Financial Management, BS", "Marketing, BS"],
  );
  assert.match(hint, /find-requirement-sections/);
  assert.ok(
    hint.includes(
      JSON.stringify({
        requirement: "emphasis area",
        term: "Fall 2026",
        open_seats_only: true,
        program: "Financial Management, BS",
      }),
    ),
    hint,
  );
  assert.ok(hint.includes('"program":"Marketing, BS"'), hint);
});

test("a replaced loose program name is dropped from the retry, never kept beside the new one", () => {
  const hint = retryWithProgram(
    { requirement: "major requirement", program: "Economics" },
    ["Economics, BA", "Economics, BS"],
  );
  assert.ok(!hint.includes('"program":"Economics"'), hint);
  assert.ok(hint.includes('"program":"Economics, BS"'), hint);
});

test("many programs: the list stays short and says how many", () => {
  const hint = retryWithProgram({ requirement: "REACH" }, [
    "A, BS",
    "B, BS",
    "C, BS",
    "D, BS",
    "E, BS",
  ]);
  assert.equal((hint.match(/find-requirement-sections /g) ?? []).length, 3);
  assert.match(hint, /2 more/);
});
