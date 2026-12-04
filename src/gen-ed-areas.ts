// The university-wide gen-ed areas a Banner tag decides (2026-12-02), keyed by
// the Degree Works attribute code (catalog-read's genEdListsForAttributes
// keys). A catalog plan slot names an area in words ("Global Challenges
// Requirement"); genEdAreaOf reads it back to the code.
import type { DwRule } from "./dw-rules.js";
import { looseKey } from "./requirement-names.js";

export const GEN_ED_AREAS: Record<string, string> = {
  LIT: "Arts and Humanities (Literature)",
  NONL: "Arts and Humanities (Non-Literature)",
  NSWL: "Natural Sciences with Lab",
  SOSC: "Social Sciences",
  GLCH: "Global Challenges",
};

/** The area a requirement name means, or null. "Non-Literature" is tested
 *  before "Literature", which it contains. */
export function genEdAreaOf(name: string): string | null {
  const n = name.toLowerCase();
  if (/non-?\s?lit/.test(n)) return "NONL";
  if (/literature/.test(n)) return "LIT";
  if (/global challenge/.test(n)) return "GLCH";
  if (/social science/.test(n)) return "SOSC";
  // Only the gen-ed's own name: a program's "Natural Science Requirement"
  // slot is its own (and may be a rule gc_advisor flagged bogus).
  if (/natural sciences? with lab/.test(n)) return "NSWL";
  return null;
}

/** The area a requirement name IS (its own name or a short form:
 *  "Literature", "Global Challenges") — never a name that merely contains
 *  the area's word ("literature elective"; review 2026-12-04). */
export function areaNamed(name: string): string | null {
  const area = genEdAreaOf(name);
  if (!area) return null;
  const k = looseKey(name);
  const own = looseKey(GEN_ED_AREAS[area]);
  const short = looseKey(GEN_ED_AREAS[area].replace(/^.*\((.*)\)$/, "$1"));
  return k === own || k === short ? area : null;
}

/** A rule any course carrying the area's tag satisfies: what a catalog
 *  gen-ed slot means when Degree Works' own rule is not held. */
export function areaRule(area: string, label: string): DwRule {
  return {
    id: `gen-ed:${area}`,
    label,
    dwLabel: label,
    need: null,
    unit: null,
    options: [
      {
        subject: "@",
        number: "@",
        numberEnd: null,
        attributes: [area],
        resident: false,
        minGrade: null,
      },
    ],
    except: [],
    shared: false,
    group: null,
    parent: null,
    branch: null,
    minGrade: null,
    layer: "gen-ed",
  };
}
