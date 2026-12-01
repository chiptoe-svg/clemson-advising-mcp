// Clemson's subject codes and names (data/clemson-subjects.json, rebuilt by
// scripts/clemson-fetch-subjects.ts from Banner's own list). Chip,
// 2026-12-01: the subjects are known, so the advisor reads the code instead
// of guessing one ("MKTG" for MKT), and a subject may be given by its name.
import { readFileSync } from "node:fs";

let cache: Record<string, string> | null = null;

/** Code → Banner's name. Empty when the file cannot be read: every lookup
 *  then falls back to codes alone, never an error. */
export function subjects(): Record<string, string> {
  if (cache) return cache;
  try {
    const raw = readFileSync(
      new URL("../data/clemson-subjects.json", import.meta.url),
      "utf8",
    );
    cache = (JSON.parse(raw) as { subjects: Record<string, string> }).subjects;
  } catch {
    cache = {};
  }
  return cache;
}

/** Lowercase words only, "&" read as "and": "Language & Int'l Business" and
 *  "language and intl business" compare equal. */
export function nameKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9 ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function subjectName(code: string): string | undefined {
  return subjects()[code.trim().toUpperCase()];
}

/** The subject code for a code or an exact name, else null. */
export function resolveSubject(input: string): string | null {
  const code = input.trim().toUpperCase();
  const all = subjects();
  if (all[code] !== undefined) return code;
  const key = nameKey(input);
  for (const [c, name] of Object.entries(all))
    if (nameKey(name) === key) return c;
  return null;
}

/** "AAH Art and Architectural Hist; ACCT Accounting; …" for the server
 *  instructions. */
export function subjectGlossaryText(): string {
  return Object.entries(subjects())
    .map(([c, n]) => `${c} ${n}`)
    .join("; ");
}
