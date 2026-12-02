// Ranking a large requirement answer (Chip, 2026-12-02): prerequisites met
// first, then how many of the program's later courses it unlocks ("way more
// important for graduating on time"), then a fitting open seat, then seats;
// counting twice is only the last tie-breaker (120 hours either way).
import assert from "node:assert/strict";
import test from "node:test";

import { rankCourses, pageOf, bySubject } from "../src/requirement-ranking.ts";

const c = (
  course: string,
  over: Partial<{
    alsoCountsFor: string[];
    prereq: "eligible" | "undetermined" | "not_eligible";
    unlocks: number;
    openSeats: number;
    hasFittingOpenSeat: boolean;
  }> = {},
) => ({
  course,
  alsoCountsFor: [],
  prereq: "eligible" as const,
  unlocks: 0,
  openSeats: 0,
  hasFittingOpenSeat: false,
  ...over,
});

test("prerequisites beat unlocks, which beat seats; counting twice only breaks ties", () => {
  const ranked = rankCourses([
    c("A 1000", { openSeats: 50, hasFittingOpenSeat: true }),
    c("B 1000", { alsoCountsFor: ["X"], prereq: "not_eligible", unlocks: 9 }),
    c("C 1000", {
      prereq: "undetermined",
      openSeats: 99,
      hasFittingOpenSeat: true,
    }),
    c("D 1000", { openSeats: 5, hasFittingOpenSeat: true, unlocks: 2 }),
    c("E 1000"),
    c("F 1000", { alsoCountsFor: ["X"] }),
  ]);
  assert.deepEqual(
    ranked.map((x) => x.course),
    ["D 1000", "A 1000", "F 1000", "E 1000", "C 1000", "B 1000"],
  );
});

test("pageOf cuts a page and says how many more", () => {
  const xs = Array.from({ length: 15 }, (_, i) => i);
  assert.deepEqual(pageOf(xs, 0, 12), { page: xs.slice(0, 12), more: 3 });
  assert.deepEqual(pageOf(xs, 12, 12), { page: [12, 13, 14], more: 0 });
  assert.deepEqual(pageOf(xs, 99, 12), { page: [], more: 0 });
});

test("bySubject counts courses by subject, largest first", () => {
  assert.deepEqual(
    bySubject([c("ENGL 2120"), c("ENGL 2130"), c("SPAN 3040")]),
    { ENGL: 2, SPAN: 1 },
  );
});
