// src/course-dependents.ts
// "What needs this course?" — the downward walk over prerequisite edges.
//
// Prerequisites and dependents are the same edges read in two directions. The
// edges here are the catalog's flat code lists (course.prereq_parsed): they
// record that a course's prerequisite NAMES another course, not how — it may
// be required, one of several options, or allowed in the same term (GC 4060:
// "Preq or concurrent enrollment: GC 3460"). So every dependent carries its
// own prerequisite wording verbatim and nothing is labelled.
//
// Where a hand-reviewed rule exists (prereq_expression, still valid against
// its catalog text), its course codes REPLACE the flat list for that course:
// a review can add a prerequisite the wording omits (GC 2070 also needs GC
// 1050) or remove one it lists (GC 3020 does not need COOP 1010). Such a
// dependent carries review_note, because its wording alone would not show
// why it is listed (2026-10-20). Banner's current-term rule (src/
// prereq-rule.ts, 2026-12-03) replaces both the same way, and such a
// dependent carries prereq_rule instead of the wording. Shared by
// get-course-details (schedule server) and get-course (catalog server) so
// the two can never give different answers.

import type Database from "better-sqlite3";

import { normalizeCourseCode } from "./catalog-read.js";
import { parsePrereq } from "./prereq-expr.js";
import { describePrereq, prereqRules } from "./prereq-rule.js";

export interface Dependent {
  code: string;
  title: string | null;
  /** The dependent's own prerequisite wording, verbatim; absent when
   *  prereq_rule (Banner's rule, the one to follow) is served instead. */
  prereq_text?: string | null;
  prereq_rule?: string;
  /** The catalog's differing wording, beside prereq_rule. */
  prereq_note?: string;
  /** 1 = names the course directly; 2+ = further down the chain. */
  depth: number;
  /** For depth >= 2: the course one level up that this one names. */
  via?: string;
  /** A reviewer's correction or judgment call on this dependent's rule. */
  review_note?: string;
}

export interface DependentsResult {
  course: string;
  dependents: Dependent[];
  /** All matches before the cap. */
  total: number;
  truncated: boolean;
  basis: string;
}

export const DEPENDENTS_BASIS =
  "Courses whose prerequisite names this course: Banner's rule for the " +
  "current term (prereq_rule) where served, else the catalog wording " +
  "(prereq_text) or a reviewer's correction of it (review_note says so). " +
  "Read each one: the course may be required, one of " +
  "several options, or allowed in the same term — this list does not say " +
  "which.";

const DEFAULT_LIMIT = 25;

export function prerequisiteFor(
  db: Database.Database,
  rawCode: string,
  opts: { chain?: boolean; subject?: string; limit?: number } = {},
): DependentsResult {
  const course = normalizeCourseCode(rawCode) ?? rawCode.trim().toUpperCase();
  const limit = Math.max(1, opts.limit ?? DEFAULT_LIMIT);
  const direct = db.prepare(
    `SELECT c.code, c.title, c.prereq_text
       FROM course c, json_each(c.prereq_parsed) j
      WHERE j.value = ? AND c.code <> ?
      ORDER BY c.code`,
  );

  const one = db.prepare(
    "SELECT code, title, prereq_text FROM course WHERE code = ?",
  );
  const rules = prereqRules(db);
  type Row = { code: string; title: string | null; prereq_text: string | null };
  /** Direct dependents: the flat list, overridden by reviewed rules. */
  const directOf = (parent: string): Row[] => {
    const rows = (direct.all(parent, parent) as Row[]).filter(
      (r) => !rules.has(r.code) || rules.get(r.code)!.names.has(parent),
    );
    const have = new Set(rows.map((r) => r.code));
    for (const rule of rules.values())
      if (
        rule.code !== parent &&
        rule.names.has(parent) &&
        !have.has(rule.code)
      ) {
        const r = one.get(rule.code) as Row | undefined;
        if (r) rows.push(r);
      }
    return rows.sort((a, b) => a.code.localeCompare(b.code));
  };

  const found = new Map<string, Dependent>();
  const seen = new Set<string>([course]);
  let frontier = [course];
  for (let depth = 1; frontier.length > 0; depth++) {
    const next: string[] = [];
    for (const parent of frontier) {
      const rows = directOf(parent);
      for (const r of rows) {
        if (seen.has(r.code)) continue;
        seen.add(r.code);
        const rule = rules.get(r.code);
        found.set(r.code, {
          code: r.code,
          title: r.title,
          ...(rule?.source === "banner"
            ? {
                prereq_rule: describePrereq(
                  rule.expr ? parsePrereq(rule.expr) : null,
                ),
                ...(rule.differs ? { prereq_note: rule.note } : {}),
              }
            : {
                prereq_text: r.prereq_text,
                ...(rule?.note ? { review_note: rule.note } : {}),
              }),
          depth,
          ...(depth > 1 ? { via: parent } : {}),
        });
        next.push(r.code);
      }
    }
    if (!opts.chain) break;
    frontier = next;
  }

  const subject = opts.subject?.trim().toUpperCase();
  const all = [...found.values()]
    .filter((d) => !subject || d.code.split(" ")[0] === subject)
    .sort((a, b) => a.depth - b.depth || a.code.localeCompare(b.code));
  return {
    course,
    dependents: all.slice(0, limit),
    total: all.length,
    truncated: all.length > limit,
    basis: DEPENDENTS_BASIS,
  };
}
