// A gen-ed area a program's required courses already cover (Chip,
// 2026-12-04). GC requires ENSP 2000 and GC 4440, which carry Global
// Challenges; Packaging Science requires STAT 2300, which is on the
// Mathematics list. Listing "the courses that fill Global Challenges" for GC
// reads as "pick one of these two" — so the answer says the area is already
// covered, by how many of its credits, and that other courses also count.
import { GEN_ED_AREAS, areaNamed } from "./gen-ed-areas.js";
import { looseKey } from "./requirement-names.js";

export interface GenEdArea {
  /** "Mathematics", "Arts and Humanities (Literature)". */
  name: string;
  courses: ReadonlySet<string>;
  minCredits: number | null;
  /** What else counts, in words. */
  alsoCounts: string;
}

/** The gen-ed area a requirement label is, or null. Only a gen-ed label
 *  qualifies ("GENERAL EDUCATION - …", an area's own name or short form) —
 *  never a major slot that shares a word ("Graphic Communication Technical
 *  Requirement"). */
export function areaForLabel(
  label: string,
  areas: readonly GenEdArea[],
): GenEdArea | null {
  const code = areaNamed(label);
  if (code) return areas.find((a) => a.name === GEN_ED_AREAS[code]) ?? null;
  const k = looseKey(label);
  const own = areas.find((a) => looseKey(a.name) === k);
  if (own) return own;
  if (!/general education/i.test(label)) return null;
  const hits = areas.filter((a) => ` ${k} `.includes(` ${looseKey(a.name)} `));
  // The most specific: "Arts and Humanities (Literature)" over a shorter one.
  return hits.sort((a, b) => b.name.length - a.name.length)[0] ?? null;
}

export interface Coverage {
  covered_by_major: string[];
  coverage: "full" | "partial";
  also_counts: string;
  coverage_note: string;
}

/** How much of `area` the program's required courses already cover. */
export function coverage(
  area: GenEdArea,
  required: readonly { code: string; credits: number | null }[],
): Coverage | null {
  const hits = new Map<string, number>();
  for (const r of required)
    if (area.courses.has(r.code)) hits.set(r.code, r.credits ?? 0);
  if (hits.size === 0) return null;
  const codes = [...hits.keys()].sort();
  const credits = [...hits.values()].reduce((n, c) => n + c, 0);
  const of = area.minCredits;
  const full = of === null || credits >= of;
  const names =
    codes.length === 1
      ? codes[0]
      : `${codes.slice(0, -1).join(", ")} and ${codes.at(-1)}`;
  const course = codes.length === 1 ? "course" : "courses";
  const amount = of === null ? "" : ` (${credits} credits; ${of} needed)`;
  return {
    covered_by_major: codes,
    coverage: full ? "full" : "partial",
    also_counts: area.alsoCounts,
    coverage_note: full
      ? `${area.name} is covered by the required major ${course} ${names}${amount} — ` +
        `no separate course is needed; ${area.alsoCounts} also counts.`
      : `The required major ${course} ${names} cover${codes.length === 1 ? "s" : ""} ` +
        `${credits} of the ${of} credits of ${area.name}; the rest needs ` +
        `another course — ${area.alsoCounts} counts.`,
  };
}

/** The catalog year's gen-ed areas, Arts and Humanities as its two halves;
 *  a Banner-tagged area also takes the courses tagged this term. */
export function genEdAreas(
  year: string,
  categories: readonly {
    name: string;
    min_credits: number | null;
    allowed_courses: unknown[];
    subcategories?: unknown;
  }[],
  taggedThisTerm: (code: string) => readonly string[],
): GenEdArea[] {
  const codeOf = (name: string) =>
    Object.keys(GEN_ED_AREAS).find((c) => GEN_ED_AREAS[c] === name);
  const strings = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  const area = (name: string, min: number | null, list: unknown): GenEdArea => {
    const code = codeOf(name);
    return {
      name,
      courses: new Set([
        ...strings(list),
        ...(code ? taggedThisTerm(code) : []),
      ]),
      minCredits: min,
      alsoCounts: code
        ? `any course with Banner's ${code} tag`
        : `any course on the ${year} catalog's ${name} list`,
    };
  };
  const out: GenEdArea[] = [];
  for (const c of categories) {
    const subs = Array.isArray(c.subcategories)
      ? (c.subcategories as {
          name?: unknown;
          min_credits?: unknown;
          allowed_courses?: unknown;
        }[])
      : [];
    if (subs.length)
      for (const s of subs)
        out.push(
          area(
            `${c.name} (${String(s.name)})`,
            typeof s.min_credits === "number" ? s.min_credits : null,
            s.allowed_courses,
          ),
        );
    else out.push(area(c.name, c.min_credits, c.allowed_courses));
  }
  return out;
}
