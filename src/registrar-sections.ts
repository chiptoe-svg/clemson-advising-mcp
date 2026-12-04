// find-requirement-sections for a Degree Works requirement (2026-12-02):
// which of a term's courses can count for a named Degree Works rule, so the
// tool's existing per-course section search can fill it. Catalog slot names
// never reach here; they keep their own path.
import type Database from "better-sqlite3";

import { courseTags } from "./clemson-schedule-db.js";
import {
  dwConcentrationsHeld,
  loadDwConcentration,
  loadDwRules,
  withDwAttributeLists,
  type DwRule,
} from "./dw-rules.js";
import { catalogRulesAsDw, getGcRequirementFacts } from "./gc-curriculum.js";
import { sharePolicy, type Layer } from "./double-counting.js";
import { GEN_ED_AREAS, genEdAreaOf } from "./gen-ed-areas.js";
import { looseKey, wordsCover } from "./requirement-names.js";
import {
  matchCourse,
  type CourseFacts,
  type Verdict,
} from "./requirement-match.js";

const key = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

const ruleLabels = (r: DwRule) =>
  [r.label, r.dwLabel, r.parent?.label, r.group?.label].filter(
    (x): x is string => !!x,
  );

/** The rules a name means by id, by label, or as a run of a label's words
 *  ("technical communication" in "Technical Communication and Information
 *  Design") — never by words scattered through a label. */
export function rulesNamedExactly(rules: DwRule[], name: string): DwRule[] {
  const n = key(name);
  const byId = rules.filter((r) => key(r.id) === n);
  if (byId.length) return byId;
  const exact = rules.filter((r) => ruleLabels(r).map(key).includes(n));
  if (exact.length) return exact;
  const loose = looseKey(name);
  const same = rules.filter((r) =>
    ruleLabels(r).some((l) => looseKey(l) === loose),
  );
  if (same.length) return same;
  // The name's words as a run inside the label's — never "literature"
  // inside "Non-Literature".
  const phrase = ` ${loose} `;
  return rules.filter((r) =>
    ruleLabels(r).some((l) => ` ${looseKey(l)} `.includes(phrase)),
  );
}

/** The rules a name means: rulesNamedExactly; else rules whose label holds
 *  every word of the name. */
export function rulesNamed(rules: DwRule[], name: string): DwRule[] {
  const named = rulesNamedExactly(rules, name);
  const fits = named.length
    ? named
    : rules.filter((r) => ruleLabels(r).some((l) => wordsCover(l, name)));
  const raw = ruleLabels;
  // A short name ("communication") that also fits a major course's label
  // means the gen-ed requirement (2026-12-04).
  const genEd = fits.filter((r) =>
    raw(r).some((l) => /general education/i.test(l)),
  );
  return fits.length > 1 && genEd.length > 0 ? genEd : fits;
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

/** The gen-ed area's own name when `name` is that area and every matched
 *  rule is a gen-ed rule of it — by its options' tag or a GENERAL EDUCATION
 *  label naming the area. Degree Works can keep one area's rules apart (GC's
 *  Global Challenges #1 and #2, 2026-12-04); asked by the area, they answer
 *  together rather than as "more than one requirement". */
export function areaHeading(matched: DwRule[], name: string): string | null {
  const area = genEdAreaOf(name);
  if (!area || matched.length === 0) return null;
  const ofArea = (r: DwRule) =>
    (r.options.length > 0 &&
      r.options.every((o) => o.attributes.includes(area))) ||
    (/general education/i.test(r.label) && genEdAreaOf(r.label) === area);
  return matched.every(ofArea) ? GEN_ED_AREAS[area] : null;
}

/** One requirement Degree Works prints in two places with the same name and
 *  the same courses (Financial Management's SC REACH ACT REQUIREMENT, top
 *  level and under ADDITIONAL COURSEWORK): its name, else null. */
export function sameRuleHeading(matched: DwRule[]): string | null {
  if (matched.length < 2) return null;
  const sig = (r: DwRule) =>
    JSON.stringify(
      r.options
        .map(
          (o) =>
            `${o.subject} ${o.number}-${o.numberEnd ?? ""} ${[...(o.attributes ?? [])].sort().join(",")}`,
        )
        .sort(),
    );
  const name = matched[0].dwLabel;
  const first = sig(matched[0]);
  return matched.every((r) => r.dwLabel === name && sig(r) === first)
    ? name
    : null;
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

// Final review: Management's Required Electives excludes 13 courses, so
// "any course" alone would be wrong. The exclusions are named.
const describeOpen = (rule: DwRule) =>
  rule.options
    .map((o) =>
      o.number === "@" ? "any course" : `any course ${o.number}–${o.numberEnd}`,
    )
    .join(", or ") +
  (rule.except.length
    ? ` — except ${rule.except
        .map(
          (e) =>
            `${e.subject} ${e.number}${e.numberEnd ? `–${e.numberEnd}` : ""}`,
        )
        .join(", ")}`
    : "");

/**
 * Other requirements of the program `course` can also count for while it
 * counts for `target` (Chip, 2026-12-02): double counting goes by layer —
 * one requirement per gen-ed / major / concentration / minor, across layers
 * as the catalog year's Double-Counting of Coursework Policy allows
 * (src/double-counting.ts), never more than two in all. A DontShare rule
 * never shares; open rules (they admit every course), the target itself and
 * rules of the same Choose-from-N group or Subset (alternatives, not a second
 * count) are left out. Where that year's catalog leaves the pairing to the
 * department, the label says so.
 */
export function alsoCountsFor(
  rules: DwRule[],
  target: DwRule[],
  course: string,
  facts: CourseFacts,
  catalogYear: string,
): string[] {
  const ids = new Set(target.map((r) => r.id));
  const groups = new Set(
    target.flatMap((r) => [r.group?.id, r.parent?.id]).filter(Boolean),
  );
  if (target.some((r) => r.dontShare)) return [];
  const targetLayers = new Set(target.map((r) => r.layer ?? "major"));
  // 2018-20 keep the major's own subject out of the minor; the major's
  // subject is the one its named courses use most.
  const major = majorSubject(rules);
  const inMajorSubject = major ? course.split(" ")[0] === major : undefined;
  const out: string[] = [];
  for (const r of oneCopyEach(rules)) {
    if (ids.has(r.id) || isOpenRule(r) || r.dontShare) continue;
    if (target.some((t) => sameRequirement(t, r))) continue;
    if (groups.has(r.group?.id) || groups.has(r.parent?.id)) continue;
    const shares = [...targetLayers].map((l) =>
      sharePolicy(l, r.layer ?? "major", catalogYear, { inMajorSubject }),
    );
    if (shares.includes("no")) continue;
    // Options of one Subset or group are one requirement: name it once.
    if (matchCourse(r, course, facts)?.verdict === "yes") {
      const name = r.parent?.label ?? r.group?.label ?? r.label;
      out.push(
        shares.includes("department")
          ? `${name} (if the department allows)`
          : name,
      );
    }
  }
  return [...new Set(out)];
}

/** Two Degree Works rules are one requirement printed twice when label,
 *  need, unit and courses all match (the REACH Act requirement sits in its
 *  own block and again inside the major block). */
function sameRequirement(a: DwRule, b: DwRule): boolean {
  return (
    a.dwLabel === b.dwLabel &&
    a.need === b.need &&
    a.unit === b.unit &&
    JSON.stringify([a.options, a.except]) ===
      JSON.stringify([b.options, b.except])
  );
}

/** Rules with each requirement's later copies left out. */
export function oneCopyEach(rules: DwRule[]): DwRule[] {
  const kept: DwRule[] = [];
  for (const r of rules)
    if (!kept.some((k) => sameRequirement(k, r))) kept.push(r);
  return kept;
}

/** The subject code the major layer's named courses use most, or null. */
function majorSubject(rules: DwRule[]): string | null {
  const n = new Map<string, number>();
  for (const r of rules)
    if ((r.layer ?? "major") === "major")
      for (const o of r.options)
        if (o.subject && o.subject !== "@" && !o.attributes.length)
          n.set(o.subject, (n.get(o.subject) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

export type RegistrarLookup =
  | {
      kind: "none";
      labels: string[];
      held: boolean;
      /** The program's concentrations held, when none was given: the name
       *  may be one of theirs. */
      concentrations: string[];
    }
  | { kind: "open"; label: string; accepts: string; hasExcept: boolean }
  | { kind: "error"; message: string }
  | {
      kind: "found";
      courses: string[];
      info: {
        id: string;
        label: string;
        need: number | null;
        unit: "classes" | "credits" | null;
        /** May share its course with another layer (false = DontShare). */
        shared: boolean;
        layer: Layer;
        /** Where the rule came from: Degree Works' export, or the area's
         *  Banner tag when no export is held. */
        rules_from: "degree works" | "banner tags";
        maybe_count: number;
        maybe_examples: { course: string; reason: string }[];
        /** The concentration whose audit was read, when one was given. */
        concentration?: { name: string; code: string };
      };
      /** course → other requirements it can also count for. */
      alsoCountsFor: Map<string, string[]>;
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
  concentration?: string,
): RegistrarLookup {
  // With a concentration: Degree Works' audit of the major with that
  // emphasis chosen (the major's rules plus the concentration's).
  const conc = concentration
    ? loadDwConcentration(program, year, concentration)
    : null;
  if (conc && "error" in conc) return { kind: "error", message: conc.error };
  const held = conc ? conc.rules : loadDwRules(program, year);
  const rules = held ?? [];
  let matched = rulesNamed(rules, name);
  // A catalog plan's gen-ed slot ("Global Challenges Requirement"): Degree
  // Works' own rules for that area where held — by attribute, else by the
  // area's words in their labels — and never wider (final review: business
  // majors list ANTH/PSYC/SOC 2010 by code, not by SOSC tag). With no export
  // held, any course carrying the area's tag, but only when the program's
  // plan has that gen-ed slot (logic review 2026-12-02).
  let fromTags = false;
  const area = matched.length === 0 ? genEdAreaOf(name) : null;
  if (area && held) {
    matched = rules.filter(
      (r) =>
        r.options.length > 0 &&
        r.options.every((o) => o.attributes.includes(area)),
    );
    if (matched.length === 0) matched = rulesNamed(rules, GEN_ED_AREAS[area]);
  } else if (area) {
    const slot = catalogRulesAsDw(year, program)?.find(
      (r) => r.id === `gen-ed:${area}`,
    );
    if (slot) {
      matched = [slot];
      fromTags = true;
    }
  }
  if (matched.length === 0)
    return {
      kind: "none",
      labels: [...new Set(rules.map((r) => r.label))],
      held: !!held,
      concentrations: conc
        ? []
        : dwConcentrationsHeld(program, year).map((c) => c.name),
    };
  const head =
    heading(matched) ?? areaHeading(matched, name) ?? sameRuleHeading(matched);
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
      hasExcept: matched.some((r) => r.except.length > 0),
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
  const also_ = new Map<string, string[]>();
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
    if (best?.verdict === "yes") {
      yes.push(course);
      const also = alsoCountsFor(rules, matched, course, facts, year);
      if (also.length) also_.set(course, also);
    }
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
    alsoCountsFor: also_,
    info: {
      id:
        matched.length === 1
          ? first.id
          : (first.parent?.id ?? first.group?.id ?? first.id),
      label: head,
      need: matched.length === 1 ? first.need : null,
      unit: matched.length === 1 ? first.unit : null,
      shared: !matched.some((r) => r.dontShare),
      layer: matched[0].layer ?? "major",
      rules_from: fromTags ? "banner tags" : "degree works",
      maybe_count: maybe.length,
      maybe_examples: maybe.slice(0, 5),
      ...(conc ? { concentration: conc.concentration } : {}),
    },
  };
}
