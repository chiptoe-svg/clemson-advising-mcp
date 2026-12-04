// Which programs have a requirement of this name (Chip, 2026-12-04). When a
// requirement-in-term question comes without a program, one program having
// the requirement is inferred (and said so); several are asked about.
import type Database from "better-sqlite3";

import { loadDwRules, type DwRule } from "./dw-rules.js";
import { rulesNamedExactly } from "./registrar-sections.js";
import { looseWords, matchSlot } from "./requirement-names.js";

/** Programs (sorted) whose catalog slots or Degree Works rules answer to
 *  `name`. */
export function programsWithRequirement(
  name: string,
  slotsByProgram: ReadonlyMap<string, readonly string[]>,
  dwByProgram: ReadonlyMap<string, readonly DwRule[]>,
): string[] {
  const lower = name.trim().toLowerCase();
  // Guessing a student's program takes a name that says enough: the slot's
  // own name, or two words or more (review 2026-12-04: "minor" inferred
  // Economics, BA).
  const enough = looseWords(name).length >= 2;
  const found = new Set<string>();
  for (const [program, slots] of slotsByProgram)
    if (
      slots.some((s) => s.toLowerCase() === lower) ||
      (enough && matchSlot(slots, name) !== null)
    )
      found.add(program);
  if (enough)
    for (const [program, rules] of dwByProgram)
      if (rulesNamedExactly([...rules], name).length > 0) found.add(program);
  return [...found].sort();
}

/** Each program's latest catalog year, slots and Degree Works rules, read
 *  through a schedule DB with the catalog attached as `catalog`. */
export function requirementIndex(db: Database.Database): {
  slots: Map<string, string[]>;
  dw: Map<string, DwRule[]>;
} {
  const rows = db
    .prepare(
      `WITH latest AS (
         SELECT p.id, p.name, cy.label,
                ROW_NUMBER() OVER (PARTITION BY p.name ORDER BY cy.label DESC) AS rn
         FROM program p JOIN catalog_year cy ON p.catalog_year_id = cy.id)
       SELECT l.name, l.label, r.slot_type
       FROM latest l LEFT JOIN requirement_rule_effective r ON r.program_id = l.id
       WHERE l.rn = 1`,
    )
    .all() as { name: string; label: string; slot_type: string | null }[];
  const slots = new Map<string, string[]>();
  const years = new Map<string, string>();
  for (const r of rows) {
    years.set(r.name, r.label);
    const list = slots.get(r.name) ?? [];
    if (r.slot_type) list.push(r.slot_type);
    slots.set(r.name, list);
  }
  const dw = new Map<string, DwRule[]>();
  for (const [program, year] of years) {
    const rules = loadDwRules(program, year);
    if (rules) dw.set(program, rules);
  }
  return { slots, dw };
}

// Loose program names (2026-12-04): "Financial Management", "Econ BS", "FM".
const PROGRAM_ALIASES: Record<string, string> = {
  econ: "economics",
  fm: "financial management",
  gc: "graphic communications",
  mgt: "management",
  mgmt: "management",
  mkt: "marketing",
  acct: "accounting",
  pksc: "packaging science",
};

interface ProgramName {
  base: string;
  degree: string | null;
  kind: "major" | "minor" | "certificate";
}

function parseProgramName(name: string): ProgramName {
  let s = name
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\bbachelor of science\b/g, " bs ")
    .replace(/\bbachelor of arts\b/g, " ba ")
    .replace(/\bb\.?\s?([sa])\.?(?=\s|$|,)/g, " b$1 ")
    .replace(/[^a-z0-9 ]+/g, " ");
  let words = s.split(/\s+/).filter(Boolean);
  const degree = words.find((w) => w === "bs" || w === "ba") ?? null;
  const kind = words.includes("minor")
    ? "minor"
    : words.includes("certificate")
      ? "certificate"
      : "major";
  words = words.filter(
    (w) =>
      !["bs", "ba", "minor", "certificate", "major", "in", "the"].includes(w),
  );
  s = words.map((w) => PROGRAM_ALIASES[w] ?? w).join(" ");
  return { base: s, degree, kind };
}

/** The program a loose name means — a major unless "minor" or
 *  "certificate" is said; the degree only when given — or the several it
 *  could be (to ask which), or null. */
export function matchProgram(
  name: string,
  programs: readonly string[],
): { program: string } | { ambiguous: string[] } | null {
  const q = parseProgramName(name);
  if (!q.base) return null;
  const all = programs.map((p) => ({ p, n: parseProgramName(p) }));
  const ofKind = all.filter(
    ({ n }) =>
      n.kind === q.kind &&
      (q.kind !== "major" || n.degree !== null) &&
      (!q.degree || n.degree === q.degree),
  );
  let hits = ofKind.filter(({ n }) => n.base === q.base);
  // "packaging" → "packaging science": the name's words begin the program's.
  if (!hits.length)
    hits = ofKind.filter(({ n }) => `${n.base} `.startsWith(`${q.base} `));
  const names = [...new Set(hits.map(({ p }) => p))].sort();
  if (names.length === 1) return { program: names[0] };
  if (names.length > 1) return { ambiguous: names };
  return null;
}

/** The retry calls for a "which program?" answer: the caller's own
 *  arguments with each candidate program filled in (Cob, 2026-12-04). The
 *  first three are written out; more are counted. */
export function retryWithProgram(
  args: Record<string, unknown>,
  programs: readonly string[],
): string {
  const rest = Object.fromEntries(
    Object.entries(args).filter(([k]) => k !== "program" && k !== "name"),
  );
  const shown = programs.slice(0, 3);
  const calls = shown.map(
    (program) =>
      `find-requirement-sections ${JSON.stringify({ ...rest, program })}`,
  );
  const more =
    programs.length > shown.length
      ? ` (${programs.length - shown.length} more: the same with their names)`
      : "";
  return ` Retry with the student's program: ${calls.join(" | ")}${more}.`;
}
