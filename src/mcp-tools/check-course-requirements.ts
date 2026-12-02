// What a course CAN count for in a program (Cob_advisor request, approved by
// Chip 2026-12-02; design docs/superpowers/specs/2026-12-02-check-course-
// requirements-design.md). Rules are Degree Works' own (What-If exports);
// gen-ed tags come from the caller's audit, else Banner's sections, else the
// newest catalog's gen-ed lists. Each answer carries a catalog link the chat
// shows as one word (Chip: "just a word with hyperlink").
import { readFileSync } from "node:fs";

import { courseTags } from "../clemson-schedule-db.js";
import {
  dwProgramsHeld,
  loadDwRules,
  withDwAttributeLists,
} from "../dw-rules.js";
import { getGcRequirementFacts } from "../gc-curriculum.js";
import { matchCourse, type CourseFacts } from "../requirement-match.js";
import { assertMcpOperation } from "./permissions.js";
import { registerTools } from "./server.js";
import { err, okJson, permissionErr, type McpToolDefinition } from "./types.js";

const MAX_COURSES = 20;

/** The university-wide gen-ed areas a Banner tag decides (catalog-read's
 *  genEdListsForAttributes keys). */
const GEN_ED_AREAS: Record<string, string> = {
  LIT: "Arts and Humanities (Literature)",
  NONL: "Arts and Humanities (Non-Literature)",
  NSWL: "Natural Sciences with Lab",
  SOSC: "Social Sciences",
  GLCH: "Global Challenges",
};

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
      "are not the same) and whether it may also count elsewhere (shared). " +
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
        attributes: {
          type: "object",
          additionalProperties: { type: "array", items: { type: "string" } },
          description:
            "Optional: a course's Degree Works attribute tags from the " +
            'student\'s audit, e.g. {"ENGL 2120": ["LIT", "CCA"]}. These win.',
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
    const term = typeof args.term === "string" ? args.term.trim() : undefined;
    const callerTags: Record<string, string[]> = {};
    if (args.attributes && typeof args.attributes === "object")
      for (const [k, v] of Object.entries(args.attributes as object)) {
        const code = courseCode(k);
        if (code && Array.isArray(v))
          callerTags[code] = v.filter(
            (x): x is string => typeof x === "string",
          );
      }
    if (typeof args.program !== "string" || !args.program.trim())
      return okJson(genEdOnly(codes, term, callerTags));
    const resolved = resolveHeldProgram(args.program);
    if ("error" in resolved) return err(resolved.error);
    const program = resolved.program;
    const years = dwProgramsHeld()
      .filter((h) => h.program === program)
      .map((h) => h.year)
      .sort();
    const year =
      typeof args.catalog_year === "string" && args.catalog_year.trim()
        ? args.catalog_year.trim()
        : years[years.length - 1];
    const rules = loadDwRules(program, year);
    if (!rules)
      return err(
        `No Degree Works rules held for ${program} ${year}; held years: ` +
          `${years.join(", ")}. This says nothing about what the degree ` +
          "requires that year.",
      );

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
      const countsFor = rules.flatMap((r) => {
        const v = matchCourse(r, code, f);
        if (!v) return [];
        const opt = v.option === undefined ? undefined : r.options[v.option];
        // Only when the course's tags are known: with none at all the maybe
        // is a real unknown and stays in counts_for.
        if (
          v.verdict === "maybe" &&
          opt?.attributes.length &&
          f.tags !== null
        ) {
          ifSubstituted.push(r.label);
          return [];
        }
        const catalog = opt?.attributes.length ? genEd : facts.programUrl;
        return [
          {
            id: r.id,
            label: r.label,
            verdict: v.verdict,
            reason: v.reason,
            need: r.need,
            unit: r.unit,
            shared: r.shared,
            ...(r.group
              ? {
                  choose: `one of ${r.group.needed} needed in "${r.group.label}"`,
                }
              : {}),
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
            : "catalog list",
        ...(facts.courseUrls[code] ? { catalog: facts.courseUrls[code] } : {}),
        counts_for: countsFor,
        ...(ifSubstituted.length ? { if_substituted: ifSubstituted } : {}),
      };
    });
    return okJson({
      program,
      catalog_year: year,
      courses,
      _note:
        "can count for = Degree Works' rule admits the course; the student's " +
        "audit places it. An empty counts_for means no requirement of this " +
        "program admits it without a substitution.",
    });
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
          : "catalog list",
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

registerTools([checkCourseRequirements]);
