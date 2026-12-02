// Double counting by layer (Chip, 2026-12-02): a course meets at most one
// requirement in each layer — gen-ed, major, concentration, minor — and may
// count across layers as the catalog's "Double-Counting of Coursework Policy"
// for the student's catalog year allows, never for more than two
// requirements in all. Pure.
//
// The policy, by catalog year (core/db/catalog.db academic_regulation):
//   2026-27 on: gen-ed+major, gen-ed+minor, major+minor allowed "unless
//     prohibited by the curriculum"; never two gen-eds, two majors, major+
//     concentration, two minors, two concentrations; at most two requirements.
//   2022-23 to 2025-26: gen-ed may double-count with major/minor/
//     concentration but counts for one gen-ed only; major/minor/concentration
//     sharing "as determined by faculty"; no second minor; no triple counting.
//   2021-22 and before: gen-ed double counting allowed (two gen-eds too);
//     the rest "as determined by faculty".
// The REACH Act course "may count as a requirement in any part of the
// program of study" (every year held).

export type Layer = "gen-ed" | "major" | "concentration" | "minor" | "reach";

/**
 * A Degree Works rule's layer: gen-ed when it or an enclosing rule (block
 * title first in `labels`) is labelled GENERAL EDUCATION; reach for the SC
 * REACH Act; else the block's requirementType (MINOR, CONC; MAJOR or OTHER →
 * major). A block read from a PDF arrives as OTHER (Cob_advisor), so its
 * title decides then: "Minor in …", "Concentration"/"Emphasis".
 */
export function layerOf(labels: readonly string[], blockType: string): Layer {
  const all = labels.join(" ");
  if (/general education/i.test(all)) return "gen-ed";
  if (/reach act/i.test(all) || blockType === "REACHACT") return "reach";
  if (blockType === "MINOR") return "minor";
  if (blockType === "CONC") return "concentration";
  const title = labels[0] ?? "";
  if (/^\s*minor\b/i.test(title)) return "minor";
  if (/\b(concentration|emphasis)\b/i.test(title)) return "concentration";
  return "major";
}

/** yes = may count for both; department = only if the department allows
 *  it (that year's catalog leaves it to the faculty); no = never. */
export type Share = "yes" | "department" | "no";

/** The first year of a catalog year label ("2025-2026" → 2025). */
function startYear(catalogYear: string): number {
  const n = Number(/^(\d{4})/.exec(catalogYear)?.[1]);
  return Number.isFinite(n) ? n : 9999;
}

export function sharePolicy(a: Layer, b: Layer, catalogYear: string): Share {
  const y = startYear(catalogYear);
  if (a === "reach" || b === "reach") return "yes";
  if (a === b) return a === "gen-ed" && y < 2022 ? "yes" : "no";
  if (a === "gen-ed" || b === "gen-ed") return "yes";
  const pair = new Set([a, b]);
  if (y >= 2026) {
    if (pair.has("major") && pair.has("minor")) return "yes";
    if (pair.has("major") && pair.has("concentration")) return "no";
    return "department"; // concentration + minor: the policy names neither way
  }
  return "department";
}

/** The rule an answer states, for the student's catalog year. */
export function doubleCountingNote(catalogYear: string): string {
  const y = startYear(catalogYear);
  return (
    "Double counting (catalog " +
    catalogYear +
    "): a course fills at most one requirement in each of gen-ed, major, " +
    "concentration and minor" +
    (y < 2022 ? " (two gen-ed requirements may share before 2022-23)" : "") +
    ", and at most two requirements in all; its credits count once toward " +
    "the total hours. The student's audit places each class."
  );
}
