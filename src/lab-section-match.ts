// Which lecture/lab corequisites must share a section number (Chip,
// 2026-12-05). THE REVIEWED LIST: a correction from the Math department is a
// one-line change here.
//
// The rule is the registrar's: "Some MATH and STAT courses and all foreign
// languages (including American Sign Language) must have matching section
// numbers for lecture and lab" (Clemson Registrar, Advising Students). Banner
// carries no link data for these sections (isSectionLinked false, probed
// 2026-12-04), so which MATH/STAT pairs comes from enrollment: across 34 terms
// (Spring 2016–Spring 2027, summers included), same-numbered sections that were
// partly filled carried identical enrollment — MATH 1020/1021 134 times
// against 1, STAT 3090/3091 91/1, MATH 2070/2071 80/2, MATH 1030/1031 27/2.
// STAT 2300/2301 (40/149) and MATH 1050/1051 (0/21) pool their labs: no rule.
// MATH 1980/1981 has two terms of data: no rule until Math confirms.

export type SectionMatch = "required" | "preferred";

const SOURCE =
  "Clemson Registrar, Advising Students (matching section numbers for some " +
  "MATH and STAT courses and all foreign languages, including ASL)";

/** MATH/STAT pairs, lecture code first. */
const PAIRS: Record<string, SectionMatch> = {
  "MATH 1020|MATH 1021": "required",
  "MATH 1030|MATH 1031": "required",
  "MATH 2070|MATH 2071": "required",
  "STAT 3090|STAT 3091": "required",
  // Matches wherever both numbers exist, but a lecture or lab number often
  // has no partner (69 times in 23 terms).
  "MATH 1990|MATH 1991": "preferred",
};

/** Foreign-language subjects (and ASL): every lecture/lab pair within one. */
const LANGUAGE_SUBJECTS = new Set([
  "ARAB",
  "ASL",
  "CHIN",
  "FR",
  "GER",
  "ITAL",
  "JAPN",
  "PORT",
  "RUSS",
  "SPAN",
]);

/** The section-matching rule for a corequisite pair, or null when none. */
export function sectionMatch(
  a: string,
  b: string,
): { section_match: SectionMatch; section_match_source: string } | null {
  const [x, y] = [a, b]
    .map((c) => c.trim().toUpperCase().replace(/\s+/, " "))
    .sort();
  const rule = PAIRS[`${x}|${y}`];
  if (rule) return { section_match: rule, section_match_source: SOURCE };
  const sx = x.split(" ")[0];
  if (sx === y.split(" ")[0] && LANGUAGE_SUBJECTS.has(sx))
    return { section_match: "required", section_match_source: SOURCE };
  return null;
}
