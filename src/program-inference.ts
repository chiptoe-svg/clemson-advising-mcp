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
