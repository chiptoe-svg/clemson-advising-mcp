// Which of a program's later courses each course unlocks (Chip, 2026-12-02:
// "Having courses that satisfy future prereqs are way more important for
// graduating on time and it is not even close"). A course unlocks a program
// course when that course's prerequisite names it, directly or down a chain.
// Edges are the catalog's prerequisite lists, replaced by a reviewed rule
// where one is valid (as course-dependents.ts reads them).
import type Database from "better-sqlite3";

import { normalizeCourseCode } from "./catalog-read.js";
import { reviewedRules } from "./reviewed-prereq.js";

/**
 * prerequisite course → the program courses (not yet completed) that need
 * it, directly or in a chain. `programCourses` are the plan's own courses.
 */
export function programUnlocks(
  db: Database.Database,
  programCourses: readonly string[],
  completed: ReadonlySet<string>,
): Map<string, string[]> {
  const norm = (c: string) => normalizeCourseCode(c) ?? c.trim().toUpperCase();
  const rows = db
    .prepare("SELECT code, prereq_parsed FROM course")
    .all() as { code: string; prereq_parsed: string | null }[];
  const rules = reviewedRules(db);
  const needs = new Map<string, string[]>();
  for (const r of rows) {
    const reviewed = rules.get(r.code);
    let names: string[] = [];
    if (reviewed) names = [...reviewed.names];
    else
      try {
        const parsed = JSON.parse(r.prereq_parsed ?? "[]") as unknown;
        if (Array.isArray(parsed))
          names = parsed.filter((x): x is string => typeof x === "string");
      } catch {
        names = [];
      }
    needs.set(norm(r.code), names.map(norm));
  }
  const out = new Map<string, string[]>();
  for (const p of new Set(programCourses.map(norm))) {
    if (completed.has(p)) continue;
    const seen = new Set<string>();
    const stack = [...(needs.get(p) ?? [])];
    while (stack.length) {
      const a = stack.pop()!;
      if (seen.has(a) || a === p) continue;
      seen.add(a);
      stack.push(...(needs.get(a) ?? []));
    }
    for (const a of seen) {
      if (!out.has(a)) out.set(a, []);
      out.get(a)!.push(p);
    }
  }
  for (const v of out.values()) v.sort();
  return out;
}
