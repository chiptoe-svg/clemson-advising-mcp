// find-requirement-sections for a Degree Works requirement (2026-12-02):
// which of a term's courses can count for a named Degree Works rule, so the
// tool's existing per-course section search can fill it. Catalog slot names
// never reach here; they keep their own path.
import type Database from "better-sqlite3";

import { courseTags } from "./clemson-schedule-db.js";
import { loadDwRules, withDwAttributeLists, type DwRule } from "./dw-rules.js";
import { getGcRequirementFacts } from "./gc-curriculum.js";
import { matchCourse, type Verdict } from "./requirement-match.js";

const key = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** The rules a name means: an id; else rules, groups or subsets whose label
 *  equals the name; else whose label contains it. */
function rulesNamed(rules: DwRule[], name: string): DwRule[] {
  const n = key(name);
  const byId = rules.filter((r) => key(r.id) === n);
  if (byId.length) return byId;
  const labels = (r: DwRule) =>
    [r.label, r.dwLabel, r.parent?.label, r.group?.label]
      .filter((x): x is string => !!x)
      .map(key);
  const exact = rules.filter((r) => labels(r).includes(n));
  if (exact.length) return exact;
  return rules.filter((r) => labels(r).some((l) => l.includes(n)));
}

/** The label a set of matched rules answers to: their shared parent or
 *  group, else the single rule's own. */
function heading(matched: DwRule[]): string | null {
  const heads = new Set(
    matched.map((r) => r.parent?.label ?? r.group?.label ?? r.label),
  );
  if (heads.size !== 1) return null;
  return matched.length === 1 ? matched[0].label : [...heads][0];
}

/** A rule that admits any course in a whole level band with no condition
 *  ("Required Electives": @ 0001:4999, @ 5000:6999). Listing its sections
 *  is pointless; it is answered in one line (Chip, 2026-12-02). */
export function isOpenRule(rule: DwRule): boolean {
  return (
    rule.options.length > 0 &&
    rule.options.every(
      (o) =>
        o.subject === "@" &&
        o.attributes.length === 0 &&
        (o.number === "@" ||
          (o.numberEnd !== null &&
            Number(o.numberEnd) - Number(o.number) >= 999)),
    )
  );
}

const describeOpen = (rule: DwRule) =>
  rule.options
    .map((o) =>
      o.number === "@" ? "any course" : `any course ${o.number}–${o.numberEnd}`,
    )
    .join(", or ");

export type RegistrarLookup =
  | { kind: "none"; labels: string[] }
  | { kind: "open"; label: string; accepts: string }
  | { kind: "error"; message: string }
  | {
      kind: "found";
      courses: string[];
      info: {
        id: string;
        label: string;
        need: number | null;
        unit: "classes" | "credits" | null;
        shared: boolean;
        maybe_count: number;
        maybe_examples: { course: string; reason: string }[];
      };
    };

/**
 * The term's courses that can count ("yes") for the Degree Works
 * requirement `name` of `program` in `year`. "none" (with the program's
 * labels) when no export is held or nothing is named so; "error" when the
 * name is ambiguous or too broad to list.
 */
export function registrarRequirementCourses(
  schedDb: Database.Database,
  term: string,
  program: string,
  year: string,
  name: string,
  subjects: readonly string[] = [],
): RegistrarLookup {
  const rules = loadDwRules(program, year);
  if (!rules) return { kind: "none", labels: [] };
  const matched = rulesNamed(rules, name);
  if (matched.length === 0)
    return { kind: "none", labels: [...new Set(rules.map((r) => r.label))] };
  const head = heading(matched);
  if (!head)
    return {
      kind: "error",
      message:
        `"${name}" names more than one Degree Works requirement: ` +
        `${[...new Set(matched.map((r) => r.label))].join("; ")}. Name one.`,
    };

  if (subjects.length === 0 && matched.every(isOpenRule))
    return {
      kind: "open",
      label: head,
      accepts: matched.map(describeOpen).join("; or "),
    };

  const offered = (
    schedDb
      .prepare(
        "SELECT DISTINCT subject_course AS c FROM sections WHERE term = ?",
      )
      .all(term) as { c: string }[]
  )
    .map((r) => /^([A-Z]{2,4})(\d{4}[A-Z]?)$/.exec(r.c))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => `${m[1]} ${m[2]}`)
    .filter((c) => subjects.length === 0 || subjects.includes(c.split(" ")[0]));
  const tags = courseTags(offered, term);
  const genEdLists = withDwAttributeLists(
    getGcRequirementFacts(year, program, []).genEdLists,
  );
  const yes: string[] = [];
  const maybe: { course: string; reason: string }[] = [];
  for (const course of offered) {
    const t = tags.get(course);
    const facts = t
      ? { tags: t.tags, tagSource: "banner" as const, genEdLists }
      : { tags: null, tagSource: null, genEdLists };
    let best: Verdict | null = null;
    for (const r of matched) {
      const v = matchCourse(r, course, facts);
      if (v?.verdict === "yes") {
        best = v;
        break;
      }
      if (v?.verdict === "maybe" && !best) best = v;
    }
    if (best?.verdict === "yes") yes.push(course);
    // A course whose tags are known and lack the attribute could count only
    // by substitution; counting those would report nearly every course
    // (final review, Important 2). Only real unknowns are counted.
    else if (best?.verdict === "maybe" && !t)
      maybe.push({ course, reason: best.reason });
  }
  const first = matched[0];
  return {
    kind: "found",
    courses: yes.sort(),
    info: {
      id:
        matched.length === 1
          ? first.id
          : (first.parent?.id ?? first.group?.id ?? first.id),
      label: head,
      need: matched.length === 1 ? first.need : null,
      unit: matched.length === 1 ? first.unit : null,
      shared: matched.some((r) => r.shared),
      maybe_count: maybe.length,
      maybe_examples: maybe.slice(0, 5),
    },
  };
}
