// What a course CAN count for in a program (Cob_advisor request, approved by
// Chip 2026-12-02; design docs/superpowers/specs/2026-12-02-check-course-
// requirements-design.md). Rules are Degree Works' own (What-If exports);
// gen-ed tags come from the caller's audit, else Banner's sections, else the
// newest catalog's gen-ed lists. Each answer carries a catalog link the chat
// shows as one word (Chip: "just a word with hyperlink").
import { readFileSync } from "node:fs";

import { courseTags } from "../clemson-schedule-db.js";
import {
  dwConcentrationsHeld,
  dwProgramsHeld,
  loadDwConcentration,
  loadDwRules,
  withDwAttributeLists,
  type DwRule,
} from "../dw-rules.js";
import {
  catalogRulesAsDw,
  catalogYearsFor,
  doubleCountingPolicy,
  getGcRequirementFacts,
} from "../gc-curriculum.js";
import { doubleCountingNote } from "../double-counting.js";
import { GEN_ED_AREAS } from "../gen-ed-areas.js";
import { parseTermCode } from "../term-resolve.js";
import { matchCourse, type CourseFacts } from "../requirement-match.js";
import { oneCopyEach } from "../registrar-sections.js";
import { assertMcpOperation } from "./permissions.js";
import { registerTools } from "./server.js";
import { err, okJson, permissionErr, type McpToolDefinition } from "./types.js";

const MAX_COURSES = 20;

let genEdPages: Record<string, string> | null = null;
/** The newest catalog year's General Education page. */
function genEdPage(): string | null {
  if (!genEdPages) {
    try {
      genEdPages = (
        JSON.parse(
          readFileSync(
            new URL("../../data/catalog-gen-ed-pages.json", import.meta.url),
            "utf8",
          ),
        ) as { pages: Record<string, string> }
      ).pages;
    } catch {
      genEdPages = {};
    }
  }
  const newest = Object.keys(genEdPages).sort().pop();
  return newest ? genEdPages[newest] : null;
}

function courseCode(raw: string): string | null {
  const m = /^\s*([A-Za-z]{2,4})\s*(\d{4}[A-Za-z]?)\s*$/.exec(raw);
  return m ? `${m[1].toUpperCase()} ${m[2].toUpperCase()}` : null;
}

/** Degree Works' "2.0" as the letter an advisor says. */
function letterGrade(g: string | null | undefined): string | null {
  if (!g) return null;
  const n = Number(g);
  if (!Number.isFinite(n)) return g;
  return n >= 4 ? "A" : n >= 3 ? "B" : n >= 2 ? "C" : n >= 1 ? "D" : g;
}

/** The rules to check against: Degree Works' own when held for the program
 *  and year, else the catalog's (Pre-Business; years before 2023-24 —
 *  logic review 2026-12-02). With a concentration, Degree Works' audit of
 *  the major with that emphasis chosen; there is no catalog fallback. */
function programRules(
  given: string,
  askedYear: string | undefined,
  concentration?: string,
):
  | {
      program: string;
      year: string;
      rules: DwRule[];
      from: "degree works" | "catalog";
      concentration?: { name: string; code: string };
      remark?: string;
    }
  | { error: string } {
  const held = resolveHeldProgram(given);
  if (!("error" in held)) {
    const years = dwProgramsHeld()
      .filter((h) => h.program === held.program)
      .map((h) => h.year)
      .sort();
    const year = askedYear ?? years[years.length - 1];
    if (concentration) {
      const c = loadDwConcentration(held.program, year, concentration);
      if ("error" in c) return c;
      return { program: held.program, year, from: "degree works", ...c };
    }
    const rules = loadDwRules(held.program, year);
    if (rules)
      return { program: held.program, year, rules, from: "degree works" };
  }
  if (concentration)
    return {
      error:
        `No concentration exports held for "${given}"` +
        (askedYear ? ` in ${askedYear}` : "") +
        ". " +
        ("error" in held ? held.error : ""),
    };
  const inCatalog = catalogYearsFor("error" in held ? given : held.program);
  const hit = askedYear
    ? inCatalog.find((c) => c.year === askedYear)
    : inCatalog[inCatalog.length - 1];
  const rules = hit ? catalogRulesAsDw(hit.year, hit.name) : null;
  if (hit && rules)
    return { program: hit.name, year: hit.year, rules, from: "catalog" };
  return {
    error:
      `No Degree Works rules held, and no catalog plan, for "${given}"` +
      (askedYear ? ` in ${askedYear}` : "") +
      ". " +
      ("error" in held ? held.error : "") +
      (inCatalog.length
        ? ` Catalog years held: ${inCatalog.map((c) => c.year).join(", ")}.`
        : ""),
  };
}

/** A held program by exact name, else the one held program whose name
 *  starts with what was given ("graphic communications"). */
function resolveHeldProgram(
  given: string,
): { program: string } | { error: string } {
  const held = [...new Set(dwProgramsHeld().map((h) => h.program))];
  const want = given.trim().toLowerCase();
  const exact = held.find((p) => p.toLowerCase() === want);
  if (exact) return { program: exact };
  const prefix = held.filter((p) => p.toLowerCase().startsWith(want));
  if (prefix.length === 1) return { program: prefix[0] };
  return {
    error:
      `No Degree Works rules held for "${given}"` +
      (prefix.length > 1 ? ` (ambiguous: ${prefix.join(", ")})` : "") +
      `. Held: ${held.join("; ") || "none"}.`,
  };
}

export const checkCourseRequirements: McpToolDefinition = {
  operation: "clemson.check_course_requirements",
  category: "core",
  tool: {
    name: "check-course-requirements",
    description:
      "What each course CAN count for in a program, checked against the " +
      "registrar's own Degree Works rules (not the catalog plan): every " +
      "requirement it can count for, with need + unit (1 class vs 3 credits " +
      "are not the same), its layer (gen-ed, major, concentration, minor, " +
      "reach: a course fills one requirement per layer and at most two in " +
      "all, by the catalog year's double-counting policy — see " +
      "double_counting; double_counting_policy quotes that year's catalog " +
      "policy — when saying a course cannot count twice, cite its catalog " +
      "link as one word) and shared (false = Degree Works lets the course " +
      "count nowhere else). " +
      "verdict yes = it can count; maybe = the data cannot decide (the reason " +
      "says why); no = the rule excludes it by name. if_substituted names " +
      "gen-ed requirements the course lacks the tag for — only a program " +
      "substitution could make it count there; mention them only if asked. " +
      "Say 'can " +
      "count for': Degree Works places a class once per audit, and the " +
      "student's own audit is the final word. Cite each answer with its " +
      "sources.catalog link as one short word, e.g. [catalog](url) — never a " +
      "long printed URL. Without program: only the university-wide gen-ed " +
      "areas (LIT, NONL, NSWL, SOSC, GLCH) each course counts for, from " +
      "its Banner section tags — a program may still narrow them. Up to 20 " +
      "courses per call. Read-only, no login.",
    inputSchema: {
      type: "object" as const,
      properties: {
        courses: {
          type: "array",
          items: { type: "string" },
          description: 'Course codes, e.g. ["ENGL 2120", "GC 4400"] (1-20).',
        },
        program: {
          type: "string",
          description:
            'Program name as the catalog lists it, e.g. "Graphic Communications, BS". ' +
            "Optional: leave it out for a gen-ed-only answer.",
        },
        catalog_year: {
          type: "string",
          description:
            'e.g. "2025-2026". Default: the newest year held for the program.',
        },
        term: {
          type: "string",
          description:
            "Term code the course would be taken (e.g. 202701): gen-ed tags " +
            "are read from that term's sections when held. Optional.",
        },
        concentration: {
          type: "string",
          description:
            'The student\'s concentration or emphasis area, e.g. "Real Estate" ' +
            'or its code "E140": checks the major with that emphasis chosen ' +
            "(its requirements are layer concentration). Without it, " +
            "concentrations_held names those available for the program.",
        },
        attributes: {
          type: "object",
          additionalProperties: { type: "array", items: { type: "string" } },
          description:
            "Optional: a course's Degree Works attribute tags from the " +
            'student\'s audit, e.g. {"ENGL 2120": ["LIT", "CCA"]}. They win ' +
            "over Banner's tags; a course on the newest gen-ed list still " +
            "counts for that area.",
        },
      },
      required: ["courses"],
      additionalProperties: false,
    },
  },
  async handler(args) {
    try {
      assertMcpOperation("clemson.check_course_requirements");
    } catch (e) {
      return permissionErr(e);
    }
    const rawCourses = Array.isArray(args.courses) ? args.courses : [];
    if (rawCourses.length === 0)
      return err('courses is required, e.g. ["ENGL 2120"]');
    if (rawCourses.length > MAX_COURSES)
      return err(`at most ${MAX_COURSES} courses per call`);
    const codes: string[] = [];
    const bad: string[] = [];
    for (const c of rawCourses) {
      const code = typeof c === "string" ? courseCode(c) : null;
      if (code) codes.push(code);
      else bad.push(String(c));
    }
    if (bad.length)
      return err(
        `not course codes: ${bad.join(", ")} (expected e.g. "GC 4400")`,
      );
    // A term in words ("Spring 2027") is read as its code; one that cannot
    // be read is an error, never silently the newest term (review minor).
    let term: string | undefined;
    if (typeof args.term === "string" && args.term.trim()) {
      const t = parseTermCode(args.term);
      if ("error" in t) return err(t.error);
      term = t.term;
    }
    // Caller tags in any case: "lit" is LIT (review minor).
    const callerTags: Record<string, string[]> = {};
    if (args.attributes && typeof args.attributes === "object")
      for (const [k, v] of Object.entries(args.attributes as object)) {
        const code = courseCode(k);
        if (code && Array.isArray(v))
          callerTags[code] = v
            .filter((x): x is string => typeof x === "string")
            .map((x) => x.trim().toUpperCase());
      }
    if (typeof args.program !== "string" || !args.program.trim())
      return okJson(genEdOnly(codes, term, callerTags));
    const askedYear =
      typeof args.catalog_year === "string" && args.catalog_year.trim()
        ? args.catalog_year.trim()
        : undefined;
    const answer = checkCourses(
      codes,
      String(args.program),
      askedYear,
      term,
      callerTags,
      typeof args.concentration === "string" && args.concentration.trim()
        ? args.concentration.trim()
        : undefined,
    );
    if ("error" in answer) return err(String(answer.error));
    return okJson(answer);
  },
};

/** No program given (Chip, 2026-12-02): Banner's section tags are the best
 *  measure of a gen-ed in a vacuum, so answer the university-wide areas from
 *  them (then the newest gen-ed list). Only yes answers are listed: without a
 *  program every untagged area would be a substitution-only maybe. */
function genEdOnly(
  codes: string[],
  term: string | undefined,
  callerTags: Record<string, string[]>,
) {
  const banner = courseTags(codes, term);
  const catalogFacts = getGcRequirementFacts("", "", codes);
  const genEdLists = withDwAttributeLists(catalogFacts.genEdLists);
  const genEd = genEdPage();
  const courses = codes.map((code) => {
    const fromCaller = callerTags[code];
    const fromBanner = banner.get(code);
    const f: CourseFacts = fromCaller
      ? { tags: fromCaller, tagSource: "caller", genEdLists }
      : fromBanner
        ? { tags: fromBanner.tags, tagSource: "banner", genEdLists }
        : { tags: null, tagSource: null, genEdLists };
    const gen_ed = Object.entries(GEN_ED_AREAS).flatMap(([area, name]) => {
      const v = matchCourse(
        {
          options: [
            {
              subject: "@",
              number: "@",
              numberEnd: null,
              attributes: [area],
              resident: false,
            },
          ],
          except: [],
        },
        code,
        f,
      );
      return v?.verdict === "yes"
        ? [
            {
              area,
              name,
              verdict: v.verdict,
              reason: v.reason,
              sources: genEd ? { catalog: genEd } : {},
            },
          ]
        : [];
    });
    const known = !!catalogFacts.courseUrls[code] || !!fromBanner;
    return {
      course: code,
      ...(known
        ? {}
        : {
            known: false,
            note:
              `${code} is not in the catalog or any held term's schedule — ` +
              "check the code before relying on this answer",
          }),
      tags_from: fromCaller
        ? "caller"
        : fromBanner
          ? `banner ${fromBanner.term}`
          : "none held",
      ...(f.tags ? { tags: f.tags } : {}),
      ...(catalogFacts.courseUrls[code]
        ? { catalog: catalogFacts.courseUrls[code] }
        : {}),
      gen_ed,
    };
  });
  return {
    courses,
    _note:
      "No program given: university-wide gen-ed areas only, from the " +
      "course's Banner tags (else the newest gen-ed list). A program may " +
      "narrow which of these it accepts (e.g. a 3000-level Global " +
      "Challenges course); give program to check its own rules. Only yes " +
      "answers are listed: an area not listed is not shown by the course's " +
      "tags or the gen-ed list — a maybe (a substitution could allow it), " +
      "never a no.",
  };
}

/** What each course can count for in a program: Degree Works' rules where
 *  held, else the catalog's. Shared by check-course-requirements and
 *  find-course-in-program, so the two never disagree (logic review). */
export function checkCourses(
  codes: string[],
  program_: string,
  askedYear: string | undefined,
  term: string | undefined,
  callerTags: Record<string, string[]>,
  concentration?: string,
) {
  const source = programRules(program_, askedYear, concentration);
  if ("error" in source) return { error: source.error };
  const { program, year, rules, from } = source;
  const concentrationsHeld = source.concentration
    ? []
    : dwConcentrationsHeld(program, year).map((c) => c.name);

  const banner = courseTags(codes, term);
  const catalogFacts = getGcRequirementFacts(year, program, codes);
  const facts = {
    ...catalogFacts,
    genEdLists: withDwAttributeLists(catalogFacts.genEdLists),
  };
  const genEd = genEdPage();

  const courses = codes.map((code) => {
    const fromCaller = callerTags[code];
    const fromBanner = banner.get(code);
    const f: CourseFacts = fromCaller
      ? {
          tags: fromCaller,
          tagSource: "caller",
          genEdLists: facts.genEdLists,
        }
      : fromBanner
        ? {
            tags: fromBanner.tags,
            tagSource: "banner",
            genEdLists: facts.genEdLists,
          }
        : { tags: null, tagSource: null, genEdLists: facts.genEdLists };
    // A gen-ed "maybe" (the course lacks the tag; only a program
    // substitution could make it count) would otherwise sit on every
    // course for every gen-ed rule (smoke test 2026-12-02: 4,058 of 4,085
    // catalog courses for Literature). Kept, never "no" (Chip), but apart.
    const ifSubstituted: string[] = [];
    // A requirement Degree Works prints twice is listed once.
    const countsFor = oneCopyEach(rules).flatMap((r) => {
      const v = matchCourse(r, code, f);
      if (!v) return [];
      const opt = v.option === undefined ? undefined : r.options[v.option];
      // Only when the course's tags are known: with none at all the maybe
      // is a real unknown and stays in counts_for.
      if (v.verdict === "maybe" && opt?.attributes.length && f.tags !== null) {
        ifSubstituted.push(r.label);
        return [];
      }
      const catalog = opt?.attributes.length ? genEd : facts.programUrl;
      // A catalog plan slot with no course list: say so plainly.
      if (r.id.startsWith("catalog:slot:"))
        v.reason =
          `the catalog plan's "${r.label}" slot lists no courses here; ` +
          "check the catalog or the student's audit";
      const grade = letterGrade(opt?.minGrade ?? r.minGrade);
      return [
        {
          id: r.id,
          label: r.label,
          verdict: v.verdict,
          reason: grade ? `${v.reason} (minimum grade ${grade})` : v.reason,
          need: r.need,
          unit: r.unit,
          // Double counting goes by layer (Chip, 2026-12-02): shared = this
          // rule may share its course with another layer; false only for
          // Degree Works' DontShare.
          layer: r.layer ?? "major",
          shared: !r.dontShare,
          ...(r.group
            ? {
                choose: `${r.group.needed} of the ${r.group.of} options in "${r.group.label}" are needed`,
              }
            : {}),
          ...(grade ? { min_grade: grade } : {}),
          sources: catalog ? { catalog } : {},
        },
      ];
    });
    // In neither the catalog nor any held term: likely a typo. Say so
    // rather than answer as for a real course (final review, Important 3).
    const known = !!facts.courseUrls[code] || !!fromBanner;
    return {
      course: code,
      ...(known
        ? {}
        : {
            known: false,
            note:
              `${code} is not in the catalog or any held term's schedule — ` +
              "check the code before relying on this answer",
          }),
      tags_from: fromCaller
        ? "caller"
        : fromBanner
          ? `banner ${fromBanner.term}`
          : "none held",
      ...(facts.courseUrls[code] ? { catalog: facts.courseUrls[code] } : {}),
      counts_for: countsFor,
      ...(ifSubstituted.length ? { if_substituted: ifSubstituted } : {}),
    };
  });
  const policy = doubleCountingPolicy(year);
  return {
    program,
    ...(source.concentration ? { concentration: source.concentration } : {}),
    ...(source.remark ? { concentration_note: source.remark } : {}),
    ...(concentrationsHeld.length
      ? { concentrations_held: concentrationsHeld }
      : {}),
    catalog_year: year,
    rules_from: from,
    ...(term ? { term } : {}),
    double_counting: doubleCountingNote(year),
    ...(policy ? { double_counting_policy: policy } : {}),
    courses,
    _note:
      from === "catalog"
        ? `No Degree Works export is held for ${program} ${year}, so this ` +
          "is read from the catalog plan and its named requirements; gen-ed " +
          "slots go by the course's Banner tags. The student's audit is the " +
          "final word. An empty counts_for means no catalog requirement " +
          "names the course."
        : "can count for = Degree Works' rule admits the course; the student's " +
          "audit places it. An empty counts_for means no requirement of this " +
          "program admits it without a substitution.",
  };
}

registerTools([checkCourseRequirements]);
