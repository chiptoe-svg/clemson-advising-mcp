// Public GC curriculum tools — in-process reads over the built catalog
// database (see src/gc-curriculum.ts, src/catalog-read.ts). Read-only, public
// catalog data, no credentials.
import Database from "better-sqlite3";

import {
  listGcCourses,
  getGcProgramPlan,
  listGcCatalogYears,
  getGcRequirementRules,
  getGcRegistrarRequirements,
  getGcGenEd,
} from "../gc-curriculum.js";
import { CATALOG_DB } from "../config-mcp.js";
import { repeatRule } from "../repeat-rule.js";
import {
  dwConcentrationsHeld,
  loadDwConcentration,
  loadDwRules,
} from "../dw-rules.js";
import {
  getCourseEntry,
  listProgramOptions,
  normalizeCourseCode,
} from "../catalog-read.js";
import { coursesTagged, scheduleCourseFacts } from "../clemson-schedule-db.js";
import { describeDwOption } from "../dw-rules.js";
import { GEN_ED_AREAS } from "../gen-ed-areas.js";
import { checkCourses } from "./check-course-requirements.js";
import { assertMcpOperation } from "./permissions.js";
import { registerTools } from "./server.js";
import { err, okJson, permissionErr, type McpToolDefinition } from "./types.js";
import {
  CATALOG_YEAR_ARG_DESCRIPTION,
  NAME_ALIAS_DESCRIPTION,
  PROGRAM_ARG_DESCRIPTION,
  YEAR_ALIAS_DESCRIPTION,
  missingProgramMessage,
  resolveCatalogYearArg,
  resolveProgramArg,
} from "./program-args.js";

export { findCoreqs, type CoreqCourse } from "./gc-coreqs.js";
import { findCoreqs } from "./gc-coreqs.js";
import { prerequisiteFor } from "../course-dependents.js";
import { RULE_FIELDS_NOTE, prereqRules, ruleFields } from "../prereq-rule.js";

export const catalogYears: McpToolDefinition = {
  operation: "clemson.gc_catalog_years",
  category: "curriculum-extras",
  tool: {
    name: "list-catalog-years",
    description:
      "Do NOT call this if a catalog year, term, or the student's plan is " +
      "already given; call the operation directly. Only for discovering a " +
      "valid catalog year when none is known. Read-only, no login.",
    inputSchema: {
      type: "object" as const,
      properties: {},
      additionalProperties: false,
    },
  },
  async handler() {
    try {
      assertMcpOperation("clemson.gc_catalog_years");
    } catch (e) {
      return permissionErr(e);
    }
    try {
      const years = await listGcCatalogYears();
      return okJson({
        years,
        _source: "Clemson University Online Catalog (gc_advisor)",
      });
    } catch (e) {
      return err(
        `GC catalog years unavailable: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  },
};

export const programPlan: McpToolDefinition = {
  operation: "clemson.gc_program_plan",
  category: "curriculum-extras",
  tool: {
    name: "get-program-plan",
    description:
      "Get the full semester-by-semester degree plan for a Clemson program " +
      "in a given catalog year: required courses, choice sets (one-of), " +
      "requirement slots, per-term and total credits, and footnotes. " +
      'A choice that also has a slot_type (e.g. one_of ["ACCT 3990"] with ' +
      'slot_type "Business Requirement") means that course OR any course ' +
      "meeting the slot — the course is one way, not the only way. " +
      "This is the bulk of the degree, but NOT all of it — the named " +
      "requirement slots (lab science, specialty area, technical, REACH) " +
      "carry their own rules in get-requirement-rules. To check whether " +
      "one specific course or subject is required, prefer " +
      "find-course-in-program, which searches both. " +
      "For multi-semester planning, 'what should I take next', or what " +
      "depends on what, call get-program-graph instead — one call with " +
      "prerequisite rules, chains and per-course eligibility, not this plan " +
      "plus a course-by-course get-course-details loop. " +
      "Read-only, no login. Takes program + catalog_year; get a valid year " +
      "from list-catalog-years. There is no default program.",
    inputSchema: {
      type: "object" as const,
      properties: {
        program: { type: "string", description: PROGRAM_ARG_DESCRIPTION },
        catalog_year: {
          type: "string",
          description: CATALOG_YEAR_ARG_DESCRIPTION,
        },
        name: { type: "string", description: NAME_ALIAS_DESCRIPTION },
        year: { type: "string", description: YEAR_ALIAS_DESCRIPTION },
      },
      additionalProperties: false,
    },
  },
  async handler(args) {
    try {
      assertMcpOperation("clemson.gc_program_plan");
    } catch (e) {
      return permissionErr(e);
    }
    const program = resolveProgramArg(args);
    if (!program) return err(missingProgramMessage());
    const year = resolveCatalogYearArg(args);
    if (!year) return err("catalog_year is required (see list-catalog-years)");
    try {
      const plan = await getGcProgramPlan(year, program);
      return okJson({
        ...(plan as object),
        program,
        catalog_year: year,
        _source: `Clemson University Online Catalog, ${year} edition (gc_advisor)`,
      });
    } catch (e) {
      return err(
        `GC program plan lookup failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  },
};

/**
 * The call that answers "which sections fill this requirement in a term"
 * (Chip, 2026-12-04): a model that reached a requirement list on the way to
 * that question recovers in one hop. `requirement` names the field of this
 * answer to copy it from.
 */
function sectionsNext(
  program: string | null,
  year: string,
  requirementFrom: string,
): { next: Record<string, unknown> } {
  return {
    next: {
      tool: "find-requirement-sections",
      when: "the question is which sections fill one of these in a term",
      arguments: {
        ...(program ? { program } : {}),
        catalog_year: year,
        requirement: `<${requirementFrom} of the requirement asked about>`,
      },
    },
  };
}

export const requirementRules: McpToolDefinition = {
  operation: "clemson.gc_requirement_rules",
  category: "curriculum-extras",
  tool: {
    name: "get-requirement-rules",
    description:
      "Get the NAMED requirement slots for a degree program in a given " +
      "catalog year: lab science, specialty area (minor or 15-credit course " +
      "set), technical requirement, REACH — with explicit course codes, " +
      "total credits, and raw footnote text. Read-only, no login. " +
      "IMPORTANT — this is only PART of a program's obligations: most " +
      "required courses live in the semester-by-semester plan " +
      "(get-program-plan), not here. A course absent from this response " +
      "is NOT absent from the degree; to answer whether a program requires " +
      "a given course or subject, use find-course-in-program, which searches " +
      "both stores. Does not include General Education (use get-gen-ed). " +
      "Takes program + catalog_year; there is no default program. " +
      "For sections offered in a term, use find-requirement-sections.",
    inputSchema: {
      type: "object" as const,
      properties: {
        program: { type: "string", description: PROGRAM_ARG_DESCRIPTION },
        catalog_year: {
          type: "string",
          description: CATALOG_YEAR_ARG_DESCRIPTION,
        },
        year: { type: "string", description: YEAR_ALIAS_DESCRIPTION },
      },
      additionalProperties: false,
    },
  },
  async handler(args) {
    try {
      assertMcpOperation("clemson.gc_requirement_rules");
    } catch (e) {
      return permissionErr(e);
    }
    const program = resolveProgramArg(args);
    if (!program) return err(missingProgramMessage());
    const year = resolveCatalogYearArg(args);
    if (!year) return err("catalog_year is required (see list-catalog-years)");
    try {
      const rules = await getGcRequirementRules(year, program);
      // `rules` is an ARRAY. Spreading it produced index-keyed properties —
      // {"0":{…},"1":{…},"program":…} — which was merely ugly while results
      // were text-only, but became actively harmful when okJson started
      // promoting the payload to typed `structuredContent` (2026-08-27): a
      // model is now handed that shape as structure. okJson's own contract says
      // list-shaped results belong under `items`. Found by adversarial review.
      return okJson({
        items: rules as unknown[],
        program,
        catalog_year: year,
        ...sectionsNext(program, year, "items[].slot_type"),
        _source: `Clemson University Online Catalog, ${year} edition (gc_advisor)`,
      });
    } catch (e) {
      return err(
        `GC requirement rules lookup failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  },
};

/** Each gen-ed area's courses Banner tags now that the year's list lacks
 *  (logic review 2026-12-02; Chip: the current tag counts regardless of
 *  catalog year). */
function taggedNow(cats: unknown): {
  tagged_now?: {
    term: string;
    areas: Record<
      string,
      { name: string; tagged: number; not_on_list: string[] }
    >;
  };
} {
  const list = Array.isArray(cats)
    ? (cats as {
        name?: unknown;
        allowed_courses?: unknown;
        subcategories?: unknown;
      }[])
    : [];
  const courses = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  const top = (name: string) =>
    courses(list.find((c) => c.name === name)?.allowed_courses);
  const sub = (re: RegExp) => {
    const subs = list.find(
      (c) => c.name === "Arts and Humanities",
    )?.subcategories;
    return courses(
      Array.isArray(subs)
        ? (subs as { name?: unknown; allowed_courses?: unknown }[]).find(
            (s) => typeof s.name === "string" && re.test(s.name),
          )?.allowed_courses
        : undefined,
    );
  };
  const yearList: Record<string, string[]> = {
    LIT: sub(/^literature$/i),
    NONL: sub(/^non-?lit/i),
    NSWL: top("Natural Sciences with Lab"),
    SOSC: top("Social Sciences"),
    GLCH: top("Global Challenges"),
  };
  const now = coursesTagged(Object.keys(GEN_ED_AREAS));
  if (!now) return {};
  const areas: Record<
    string,
    { name: string; tagged: number; not_on_list: string[] }
  > = {};
  for (const [area, name] of Object.entries(GEN_ED_AREAS)) {
    const on = new Set(yearList[area]);
    const tagged = now.courses[area] ?? [];
    areas[area] = {
      name,
      tagged: tagged.length,
      not_on_list: tagged.filter((c) => !on.has(c)),
    };
  }
  return { tagged_now: { term: now.term, areas } };
}

/** The program's Degree Works gen-ed rules for the year, when held. */
function programGenEdRules(
  program: string | null | undefined,
  year: string,
): {
  program_rules?: {
    label: string;
    need: number | null;
    unit: string | null;
    accepts: string[];
  }[];
} {
  if (!program) return {};
  const rules = loadDwRules(program, year);
  if (!rules) return {};
  const areaCodes = new Set(Object.keys(GEN_ED_AREAS));
  const genEdRules = rules.filter(
    (r) =>
      /general education/i.test(r.label) ||
      r.options.some((o) => o.attributes.some((a) => areaCodes.has(a))),
  );
  return {
    program_rules: genEdRules.map((r) => ({
      label: r.label,
      need: r.need,
      unit: r.unit,
      accepts: r.options.map(describeDwOption),
    })),
  };
}

export const genEd: McpToolDefinition = {
  operation: "clemson.gc_gen_ed",
  category: "curriculum-extras",
  tool: {
    name: "get-gen-ed",
    description:
      "Get Clemson's General Education requirements for a given catalog year: " +
      "6 categories (Communication, Mathematics, Natural Sciences with Lab, " +
      "Arts and Humanities, Social Sciences, Global Challenges) with minimum " +
      "credits, allowed course lists, constraint rules, and student learning outcomes. " +
      "Arts and Humanities also carries `subcategories` — the published " +
      "Literature / Non-Literature split, each with its own course list — " +
      "so LIT vs NONL questions need no guessing. " +
      "Read-only, no login. For major-specific requirements (lab science, " +
      "specialty area, technical) use get-requirement-rules instead. " +
      "tagged_now lists, per gen-ed area, the courses Banner tags with it in " +
      "the newest term that this year's list lacks — a course tagged when it " +
      "is taken counts regardless of catalog year. With `program`, " +
      "program_rules gives the program's own Degree Works gen-ed rules, " +
      "which may narrow an area (e.g. a 3000-level Global Challenges course). " +
      "For sections offered in a term, use find-requirement-sections.",
    inputSchema: {
      type: "object" as const,
      properties: {
        catalog_year: {
          type: "string",
          description: CATALOG_YEAR_ARG_DESCRIPTION,
        },
        program: {
          type: "string",
          description:
            "Optional: adds program_rules, the program's Degree Works " +
            "gen-ed rules (held programs only).",
        },
        year: { type: "string", description: YEAR_ALIAS_DESCRIPTION },
      },
      additionalProperties: false,
    },
  },
  async handler(args) {
    try {
      assertMcpOperation("clemson.gc_gen_ed");
    } catch (e) {
      return permissionErr(e);
    }
    const year = resolveCatalogYearArg(args);
    if (!year) return err("catalog_year is required (see list-catalog-years)");
    try {
      const cats = await getGcGenEd(year);
      const program = resolveProgramArg(args);
      // Same array-spread bug as get-requirement-rules; see the note there.
      return okJson({
        items: cats as unknown[],
        program,
        catalog_year: year,
        ...taggedNow(cats),
        ...programGenEdRules(program, year),
        ...sectionsNext(program, year, "items[].name"),
        _source: `Clemson University Online Catalog, ${year} edition (gc_advisor) + Banner section tags`,
      });
    } catch (e) {
      return err(
        `GC gen-ed lookup failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  },
};

/**
 * WHY THIS TOOL EXISTS (2026-08-27): a live advisor asked "what is the PCID
 * requirement for GC students" and the advisor answered that no such
 * requirement exists. It was wrong. The catalog splits a program's obligations
 * across TWO stores — `requirement_rule` (the named narrative slots, served by
 * get-requirement-rules) and `plan_item` (the semester-by-semester plan,
 * served by get-program-plan) — and PCID lives only in the second, as a
 * one-of choice. The model called the rules tool, got a successful response
 * that simply did not contain PCID, and inferred absence from one partial
 * source. Nothing signalled the miss, and the turn recorded outcome=complete.
 *
 * The general defect: nothing on the surface could answer "where does this
 * course appear in this program?" without knowing in advance which store holds
 * it. This tool searches BOTH and reports every hit, so a course question is
 * answerable directly instead of inferable.
 */
export const findCourseInProgram: McpToolDefinition = {
  operation: "clemson.gc_find_course_in_program",
  category: "curriculum-extras",
  tool: {
    name: "find-course-in-program",
    description:
      "Find every place a course or subject code appears in one program's " +
      "catalog year — searching BOTH the semester-by-semester plan " +
      "(fixed courses and one-of choice slots) AND the named requirement " +
      "rules. Use this whenever a question names a specific course or " +
      'subject prefix (e.g. "what is the PCID requirement", "do GC ' +
      'students take STAT 3090"): it is the only tool that covers both ' +
      "stores, so a not-found here is meaningful, whereas a not-found in " +
      "get-requirement-rules or get-program-plan alone is NOT — each " +
      'sees only half the program. Accepts a full code ("PCID 3040") or a ' +
      'bare subject ("PCID", which matches every course with that prefix). ' +
      "An appearance with both choose_one_of and slot_type means that course " +
      "OR any course meeting the slot — the course is one way, not required. " +
      "Read-only, no login. Takes program + optional catalog_year (defaults " +
      "to the program's newest).",
    inputSchema: {
      type: "object" as const,
      properties: {
        course: {
          type: "string",
          description:
            'A course code ("PCID 3040") or a bare subject prefix ("PCID"). ' +
            "Case- and spacing-insensitive.",
        },
        program: { type: "string", description: PROGRAM_ARG_DESCRIPTION },
        catalog_year: {
          type: "string",
          description: CATALOG_YEAR_ARG_DESCRIPTION,
        },
        year: { type: "string", description: YEAR_ALIAS_DESCRIPTION },
      },
      required: ["course"],
      additionalProperties: false,
    },
    // Declaring outputSchema tells the model what it will get BEFORE it calls —
    // which is tool-SELECTION information, and mis-selection is what produced
    // the PCID wrong answer. `found` as a typed boolean is also far harder to
    // misread than the same fact inside a JSON string.
    //
    // An outputSchema is a PROMISE: a response that does not conform is a
    // protocol violation, not merely surprising. test/mcp-output-schema.test.ts
    // holds this handler to it against the live catalog DB.
    outputSchema: {
      type: "object" as const,
      properties: {
        query: {
          type: "string",
          description:
            "The normalised course code or subject prefix that was searched.",
        },
        matched_as: {
          type: "string",
          enum: ["course_code", "subject_prefix"],
          description:
            "Whether the query resolved to one course or a whole subject prefix.",
        },
        program: { type: "string" },
        catalog_year: { type: "string" },
        found: {
          type: "boolean",
          description:
            "True if the course/subject appears anywhere in this program-year. " +
            "FALSE IS AUTHORITATIVE: both the semester plan and the requirement " +
            "rules were searched, so false means the program does not require it.",
        },
        plan_appearances: {
          type: "array",
          description: "Every appearance in the semester-by-semester plan.",
          items: {
            type: "object",
            properties: {
              where: {
                type: "string",
                description: "The plan group, e.g. 'Junior/Second Semester'.",
              },
              kind: {
                type: "string",
                description: "'fixed_course' or 'choice'.",
              },
              course: { type: "string" },
              choose_one_of: { type: "array", items: { type: "string" } },
              slot_type: { type: "string" },
              credits: { type: ["number", "null"] },
            },
            required: ["where", "kind"],
          },
        },
        requirement_rule_mentions: {
          type: "array",
          description:
            "Named requirement slots whose rule text mentions the query.",
          items: {
            type: "object",
            properties: {
              slot_type: { type: "string" },
              rule: { type: "string" },
            },
            required: ["slot_type", "rule"],
          },
        },
        _source: { type: "string" },
      },
      required: [
        "query",
        "matched_as",
        "program",
        "catalog_year",
        "found",
        "plan_appearances",
        "requirement_rule_mentions",
        "_source",
      ],
    },
  },
  async handler(args) {
    try {
      assertMcpOperation("clemson.gc_find_course_in_program");
    } catch (e) {
      return permissionErr(e);
    }
    const program = resolveProgramArg(args);
    if (!program) return err(missingProgramMessage());

    const raw =
      typeof (args as { course?: unknown }).course === "string"
        ? (args as { course: string }).course
        : "";
    // Normalise "pcid3040" / "PCID  3040" / " pcid 3040 " to "PCID 3040".
    const cleaned = raw.trim().toUpperCase().replace(/\s+/g, " ");
    const withSpace = cleaned.replace(/^([A-Z]+)\s*(\d.*)$/, "$1 $2");
    if (!/^[A-Z]{2,8}( \d[\w-]*)?$/.test(withSpace)) {
      return err(
        `"${raw}" is not a course code or subject prefix. Expected forms: "PCID 3040" or "PCID".`,
      );
    }
    const subjectOnly = !/\d/.test(withSpace);

    let db: InstanceType<typeof Database>;
    try {
      db = new Database(CATALOG_DB, { readonly: true });
    } catch {
      return err(
        "Could not open the Clemson catalog database (catalog.db). It may not be loaded yet.",
      );
    }
    try {
      // Resolve the year here rather than requiring it: the caller may not know
      // which years this program has, and the failure mode this tool exists to
      // fix is "gave up too early".
      const explicitYear = resolveCatalogYearArg(args);
      const year =
        explicitYear ??
        (
          db
            .prepare(
              `SELECT cy.label AS label FROM program p
               JOIN catalog_year cy ON cy.id = p.catalog_year_id
              WHERE p.name = ? ORDER BY cy.label DESC LIMIT 1`,
            )
            .get(program) as { label?: string } | undefined
        )?.label;
      if (!year)
        return err(
          `No catalog years found for "${program}" (see list-catalog-years).`,
        );

      // Match a full code exactly, or any course under a bare subject prefix.
      const exact = subjectOnly ? null : withSpace;
      const likeCode = subjectOnly ? `${withSpace} %` : withSpace;
      // one_of is a JSON array of code strings; substring match is sufficient
      // and avoids depending on the SQLite JSON extension being present.
      const likeOneOf = subjectOnly ? `%"${withSpace} %` : `%"${withSpace}"%`;

      const planRows = db
        .prepare(
          `SELECT rg.label AS group_label, pi.kind, pi.course_code, pi.one_of,
                  pi.slot_type, pi.credits
             FROM plan_item pi
             JOIN requirement_group rg ON rg.id = pi.group_id
             JOIN program p  ON p.id  = rg.program_id
             JOIN catalog_year cy ON cy.id = p.catalog_year_id
            WHERE p.name = ? AND cy.label = ?
              AND ( (? IS NOT NULL AND pi.course_code = ?)
                 OR pi.course_code LIKE ?
                 OR pi.one_of LIKE ? )
            ORDER BY rg.ordering, pi.ordering`,
        )
        .all(program, year, exact, exact, likeCode, likeOneOf) as Array<{
        group_label: string;
        kind: string;
        course_code: string | null;
        one_of: string | null;
        slot_type: string | null;
        credits: number | null;
      }>;

      // requirement_rule_effective, NEVER the raw table: the view drops rules
      // flagged bogus, which the advisor must not quote as fact.
      const ruleRows = db
        .prepare(
          `SELECT rr.slot_type, rr.rule
             FROM requirement_rule_effective rr
             JOIN program p ON p.id = rr.program_id
             JOIN catalog_year cy ON cy.id = p.catalog_year_id
            WHERE p.name = ? AND cy.label = ? AND rr.rule LIKE ?`,
        )
        .all(program, year, `%${withSpace}%`) as Array<{
        slot_type: string;
        rule: string;
      }>;

      const plan_appearances = planRows.map((r) => ({
        where: r.group_label,
        kind: r.kind,
        ...(r.course_code ? { course: r.course_code } : {}),
        ...(r.one_of ? { choose_one_of: safeJsonArray(r.one_of) } : {}),
        ...(r.slot_type ? { slot_type: r.slot_type } : {}),
        credits: r.credits,
      }));

      // What the program's rules admit, not only where the plan names the
      // course: a GLCH course is in no plan yet counts (logic review
      // 2026-12-02, HUM 3060). The same answer check-course-requirements gives.
      const admits = subjectOnly
        ? null
        : checkCourses([withSpace], program, year, undefined, {});
      const canCountFor =
        admits && !("error" in admits)
          ? (
              admits.courses[0]?.counts_for as {
                label: string;
                verdict: string;
                reason: string;
              }[]
            )
              .filter((x) => x.verdict !== "no")
              .map((x) => ({
                label: x.label,
                verdict: x.verdict,
                reason: x.reason,
              }))
          : [];
      const named = plan_appearances.length > 0 || ruleRows.length > 0;

      return okJson({
        query: withSpace,
        matched_as: subjectOnly ? "subject_prefix" : "course_code",
        program,
        catalog_year: year,
        found: named,
        plan_appearances,
        requirement_rule_mentions: ruleRows.map((r) => ({
          slot_type: r.slot_type,
          rule: r.rule,
        })),
        ...(admits && !("error" in admits)
          ? { can_count_for: canCountFor, rules_from: admits.rules_from }
          : {}),
        _note: named
          ? undefined
          : canCountFor.some((x) => x.verdict === "yes")
            ? `"${withSpace}" is not named in ${program}'s ${year} plan or requirement rules, but the program's rules admit it: see can_count_for (check-course-requirements gives the full answer).`
            : canCountFor.length > 0
              ? `"${withSpace}" is not named in ${program}'s ${year} plan or requirement rules, but it may count: see can_count_for (maybe = the data cannot decide; the student's audit can).`
              : `"${withSpace}" does not appear in ${program} for ${year}. This search covered BOTH the semester plan and the requirement rules` +
                (subjectOnly || !admits || "error" in admits
                  ? "."
                  : ", and no requirement of the program admits it without a substitution."),
        _source: `Clemson University Online Catalog, ${year} edition (gc_advisor)`,
      });
    } catch (e) {
      return err(
        `Course lookup failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      db.close();
    }
  },
};

/** one_of is stored as a JSON array; fall back to the raw string if it ever is not. */
function safeJsonArray(raw: string): string[] | string {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : raw;
  } catch {
    return raw;
  }
}

/**
 * The program + catalog-year list, as a tool.
 *
 * WHY IT EXISTS (2026-08-28): the advisor's own Program and Catalog-year
 * selectors were reading this straight off catalog.db with better-sqlite3,
 * which is fine while the servers and the advisor share a filesystem and is
 * exactly what stops being true when these servers move to their own box. This
 * is the MCP replacement for advisor-catalog.ts's listPrograms().
 *
 * It is also genuinely useful to a model: "which programs can you advise on"
 * previously had no answer except an error message from another tool, which
 * listed known programs only once you had already guessed wrong.
 */
export const listPrograms: McpToolDefinition = {
  operation: "clemson.gc_list_programs",
  category: "curriculum-extras",
  tool: {
    name: "list-programs",
    description:
      "List every program this catalog can advise on, with the catalog years " +
      "each one exists in. Use it to discover valid values for the `program` " +
      'argument other tools take, or to answer "which programs do you ' +
      'cover". Majors with a semester-by-semester plan, plus Pre-Business; ' +
      "minors and certificates are NOT here — look those up by name with " +
      "get-program-requirements. Read-only, no login.",
    inputSchema: {
      type: "object" as const,
      properties: {},
      additionalProperties: false,
    },
    outputSchema: {
      type: "object" as const,
      properties: {
        catalog_years: {
          type: "array",
          items: { type: "string" },
          description: "Every catalog year in the database, newest first.",
        },
        programs: {
          type: "array",
          description: "Programs a conversation can be about, by name.",
          items: {
            type: "object",
            properties: {
              name: {
                type: "string",
                description:
                  'Exact registrar name, e.g. "Accounting, BS". Every name contains a comma.',
              },
              years: {
                type: "array",
                items: { type: "string" },
                description:
                  "Catalog years this program exists in, newest first.",
              },
            },
            required: ["name", "years"],
          },
        },
      },
      required: ["catalog_years", "programs"],
    },
  },
  async handler() {
    try {
      assertMcpOperation("clemson.gc_list_programs");
    } catch (e) {
      return permissionErr(e);
    }
    let db: InstanceType<typeof Database>;
    try {
      db = new Database(CATALOG_DB, { readonly: true });
    } catch {
      // NOT an empty list. "I could not open the catalog" and "this catalog has
      // no programs" are different facts, and the caller — a model, or the
      // advisor's selector — cannot tell them apart from an empty array.
      return err(
        "Could not open the Clemson catalog database (catalog.db). It may not be loaded yet. This is NOT the same as there being no programs.",
      );
    }
    try {
      const { catalogYears, programs } = listProgramOptions(db);
      return okJson({
        catalog_years: catalogYears,
        programs,
        _source: "Clemson University Online Catalog (gc_advisor)",
      });
    } catch (e) {
      return err(
        `GC program list unavailable: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      db.close();
    }
  },
};

/**
 * One course's catalog entry by exact code.
 *
 * Distinct from find-course-in-program, which searches WITHIN one program, and
 * from the schedule server's get-course-details, which returns Banner section
 * data (times, seats, instructor) rather than the catalog entry.
 *
 * `found: false` means this catalog has no such course. A database that cannot
 * be opened is an ERROR, never `found: false` — the advisor's hover card
 * previously collapsed both into "no catalog entry", so a catalog that had not
 * finished loading rendered as every course simultaneously ceasing to exist.
 */
export const getCourse: McpToolDefinition = {
  operation: "clemson.gc_get_course",
  category: "curriculum-extras",
  tool: {
    name: "get-course",
    description:
      "Look up ONE course's catalog entry — title, credits, catalog " +
      "description, its prerequisite (prereq_rule, else prereq_text), its " +
      "corequisites, and " +
      "prerequisite_for: the courses whose prerequisite names this one " +
      '("what is GC 3460 a prerequisite for?"), each with its own wording to ' +
      'quote — by its exact code ("GC 4061", case- and ' +
      "spacing-insensitive). This is the CATALOG entry, not a class section: " +
      "for meeting times use the schedule server's get-sections-by-crn, and " +
      "for seats or instructors use search-classes. To find where a course " +
      "appears in a program's " +
      "requirements, use find-course-in-program. " +
      RULE_FIELDS_NOTE +
      " Read-only, no login.",
    inputSchema: {
      type: "object" as const,
      properties: {
        course: {
          type: "string",
          description: 'A course code, e.g. "GC 4061" or "gc4061".',
        },
        include_chain: {
          type: "boolean",
          description:
            "In prerequisite_for, also list courses further down the chain " +
            "(each with depth and the course it comes through). Default false.",
        },
        dependents_subject: {
          type: "string",
          description: "Limit prerequisite_for to one subject, e.g. 'GC'.",
        },
      },
      required: ["course"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object" as const,
      properties: {
        code: {
          type: "string",
          description: "The normalised code that was looked up.",
        },
        found: {
          type: "boolean",
          description:
            "True if this catalog has an entry for the course. False: the catalog " +
            "was read and has no entry — but the catalog lags new courses, so " +
            "check in_schedule: when present, Banner offers the course anyway. " +
            "A catalog that could not be read returns an ERROR instead, never false.",
        },
        in_schedule: {
          type: "object",
          description:
            "When found is false but Banner's schedule offers the course: " +
            "term, title, credit_hours, cross_list, tags (gen-ed and other " +
            "section tags), sections. Absent when no held term offers it.",
        },
        title: { type: ["string", "null"] },
        credits: { type: ["string", "null"] },
        description: { type: ["string", "null"] },
        prereq_rule: {
          type: "string",
          description:
            "The prerequisite to follow — Banner's for the current term, with " +
            'the catalog\'s same-term allowance and conditions; "None" when ' +
            "it has none. When present, prereq_text is absent.",
        },
        prereq_source: {
          type: "string",
          description:
            'Where prereq_rule comes from, e.g. "Banner, Spring 2027".',
        },
        prereq_differs: {
          type: "boolean",
          description: "True when the catalog's wording says something else.",
        },
        prereq_note: {
          type: "string",
          description:
            "What the catalog says instead. Do not raise it unprompted; say it " +
            "if the student asks or disputes the rule.",
        },
        prereq_text: {
          type: ["string", "null"],
          description:
            "The catalog's prerequisite wording, verbatim; null when none. " +
            "Absent when prereq_rule is served.",
        },
        review_note: {
          type: "string",
          description:
            "A reviewer's correction or judgment call on prereq_text; absent when none. Say it to the student.",
        },
        reviewed_prereq: {
          type: "string",
          description:
            "The reviewed rule (& all, | any, ~ same term) when review_note is present — use it over prereq_text.",
        },
        coreqs: {
          type: "array",
          description: "Courses to take in the same term; absent when none.",
        },
        prerequisite_for: {
          type: "object",
          description:
            "Courses whose prerequisite names this one: total, truncated, " +
            "dependents[{code, title, prereq_text, depth, via?}], basis.",
        },
      },
      required: ["code", "found"],
    },
  },
  async handler(args: Record<string, unknown>) {
    try {
      assertMcpOperation("clemson.gc_get_course");
    } catch (e) {
      return permissionErr(e);
    }
    const raw = typeof args.course === "string" ? args.course : "";
    const code = normalizeCourseCode(raw);
    if (!code) {
      return err(
        `"${raw}" is not a course code. Expected a form like "GC 4061".`,
      );
    }
    let db: InstanceType<typeof Database>;
    try {
      db = new Database(CATALOG_DB, { readonly: true });
    } catch {
      return err(
        "Could not open the Clemson catalog database (catalog.db). It may not be loaded yet. This is NOT the same as the course not existing.",
      );
    }
    try {
      const row = getCourseEntry(db, code);
      if (row) {
        const prereq = db
          .prepare("SELECT prereq_text FROM course WHERE code = ?")
          .get(code) as { prereq_text: string | null } | undefined;
        const coreqs = findCoreqs(code);
        return okJson({
          code,
          found: true,
          title: row.title,
          credits: row.credits,
          description: row.description,
          ...repeatRule(row.description),
          prereq_text: prereq?.prereq_text?.trim() || null,
          ...ruleFields(prereqRules(db), code),
          ...(coreqs.length > 0 ? { coreqs } : {}),
          prerequisite_for: prerequisiteFor(db, code, {
            chain: args.include_chain === true,
            subject:
              typeof args.dependents_subject === "string"
                ? args.dependents_subject
                : undefined,
          }),
          _source: "Clemson University Online Catalog (gc_advisor)",
        });
      }
      // The catalog lags Banner: a course it lacks may be on the schedule
      // (logic review 2026-12-02).
      const scheduled = scheduleCourseFacts(code);
      return okJson({
        code,
        found: false,
        title: null,
        credits: null,
        description: null,
        ...(scheduled
          ? {
              in_schedule: scheduled,
              _note:
                `Not in the catalog database, but Banner offers ${code} ` +
                `(${scheduled.term}): its title, credit hours and tags are in ` +
                "in_schedule. Its description and prerequisites are unknown here.",
            }
          : {}),
        _source: scheduled
          ? "Clemson University Online Catalog (gc_advisor) + Banner schedule"
          : "Clemson University Online Catalog (gc_advisor)",
      });
    } catch (e) {
      return err(
        `GC course lookup failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      db.close();
    }
  },
};

/**
 * list-courses: the deterministic half of a DegreeWorks-style wildcard row
 * ("MGT @", "ACCT 3000:3999 Except ACCT 4100"). The advisor resolves the
 * range here and applies Except-lists itself. Reads the CURRENT course
 * inventory — course rows are not catalog-year-pinned, and the response says
 * so rather than letting an echoed catalog_year imply otherwise.
 */
export const listCourses: McpToolDefinition = {
  operation: "clemson.list_courses",
  category: "curriculum-extras",
  tool: {
    name: "list-courses",
    description:
      "Courses by subject and/or catalog-number range — e.g. subject 'MGT' " +
      "with number_min 3000 / number_max 4999 lists every MGT 3000-4999 " +
      "course. The deterministic resolver for DegreeWorks-style wildcards " +
      "('MGT @', 'ACCT 3000:3999'); apply any 'Except' list on your side. " +
      "Reads the CURRENT course inventory: rows are not catalog-year-pinned " +
      "(catalog_year is accepted and echoed, but does not change the " +
      "result). At least one filter is required. Read-only, no login.",
    inputSchema: {
      type: "object" as const,
      properties: {
        subject: {
          type: "string",
          description: "Subject code, e.g. 'MGT'. Case-insensitive.",
        },
        number_min: {
          type: "integer",
          description: "Lowest catalog number to include, e.g. 3000.",
        },
        number_max: {
          type: "integer",
          description: "Highest catalog number to include, e.g. 4999.",
        },
        catalog_year: {
          type: "string",
          description:
            "Accepted and echoed for consistency; the course inventory is " +
            "current-only, so this does not change the result.",
        },
      },
      additionalProperties: false,
    },
  },
  async handler(args) {
    try {
      assertMcpOperation("clemson.list_courses");
    } catch (e) {
      return permissionErr(e);
    }
    const subject =
      typeof args.subject === "string" && args.subject.trim() !== ""
        ? args.subject.trim().toUpperCase()
        : null;
    if (subject && !/^[A-Z]{1,6}$/.test(subject))
      return err("subject must be 1-6 letters, e.g. 'MGT'.");
    const bound = (v: unknown, name: string): number | null => {
      if (v === undefined) return null;
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 9999)
        throw new Error(`${name} must be an integer 0-9999.`);
      return v;
    };
    let min: number | null, max: number | null;
    try {
      min = bound(args.number_min, "number_min");
      max = bound(args.number_max, "number_max");
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e));
    }
    if (min !== null && max !== null && min > max)
      return err("number_min must not exceed number_max.");
    if (!subject && min === null && max === null)
      return err(
        "Give at least one filter: subject and/or number_min/number_max.",
      );
    try {
      const rows = (await listGcCourses(subject, min, max)) as {
        code: string;
      }[];
      return okJson({
        count: rows.length,
        courses: rows,
        ...(typeof args.catalog_year === "string"
          ? { catalog_year: args.catalog_year }
          : {}),
        scope:
          "current course inventory — course rows are not catalog-year-pinned",
        _source: "Clemson University Online Catalog (gc_advisor)",
      });
    } catch (e) {
      return err(
        `course listing failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  },
};

/**
 * get-degree-requirements: the REGISTRAR's own statement of what satisfies a
 * degree, imported from Degree Works — a provenance distinct from the catalog
 * plan that get-program-plan serves.
 *
 * Kept as its own tool rather than folded into the plan because the two
 * sources are not interchangeable: the catalog says what to take and WHEN
 * (the semester sequence), while Degree Works states what actually SATISFIES
 * each requirement and is the gate a student is graded against. They agree on
 * every current-year major, and where they differ the difference is
 * vocabulary, not fact — but a caller must always know which one it is
 * holding.
 */
export const registrarRequirements: McpToolDefinition = {
  operation: "clemson.registrar_requirements",
  category: "curriculum-extras",
  tool: {
    name: "get-degree-requirements",
    description:
      "Degree requirements as the REGISTRAR states them (imported from " +
      "Degree Works), for one program and catalog year. This is the " +
      "authoritative gate a student is graded against, in the registrar's own " +
      "notation: each entry carries need + unit (3 credits vs 1 class — they " +
      "are NOT the same), the courses that satisfy it, conjunction ('and' " +
      "means every course is required, 'or' means pick from), plus " +
      "attribute rules (e.g. any course carrying LIT), level/subject " +
      "wildcards, exclusions, a residency flag, and alternatives (whole " +
      "alternate routes — satisfy ONE of them, not all). " +
      "Complements get-program-plan, which is the CATALOG's semester-by-" +
      "semester sequence; use that for what to take when, and this for what " +
      "actually counts. A program with nothing imported returns an empty " +
      "list and says so — that means no audit has been imported, NEVER that " +
      "the degree has no requirements. Read-only, no login. " +
      "For sections offered in a term, use find-requirement-sections.",
    inputSchema: {
      type: "object" as const,
      properties: {
        program: { type: "string", description: PROGRAM_ARG_DESCRIPTION },
        catalog_year: {
          type: "string",
          description: CATALOG_YEAR_ARG_DESCRIPTION,
        },
        name: { type: "string", description: NAME_ALIAS_DESCRIPTION },
        year: { type: "string", description: YEAR_ALIAS_DESCRIPTION },
        concentration: {
          type: "string",
          description:
            "Optional: a concentration or emphasis area of the program (e.g. " +
            '"Real Estate" or its code "E140"): dw_rules then include its ' +
            "requirements (layer concentration). Without it, " +
            "concentrations_held names those available.",
        },
      },
      additionalProperties: false,
    },
  },
  async handler(args) {
    try {
      assertMcpOperation("clemson.registrar_requirements");
    } catch (e) {
      return permissionErr(e);
    }
    const program = resolveProgramArg(args);
    if (!program) return err(missingProgramMessage());
    const year = resolveCatalogYearArg(args);
    if (!year) return err("catalog_year is required (see list-catalog-years)");
    try {
      const res = (await getGcRegistrarRequirements(year, program)) as {
        audit_date: string | null;
        requirements: unknown[];
      };
      const empty = res.requirements.length === 0;
      // Degree Works' own rules, exact (What-If exports, 2026-12-02): both
      // ends of every range, each option's conditions, the shared flag.
      // With a concentration: the major's audit with that emphasis chosen.
      const asked =
        typeof args.concentration === "string" && args.concentration.trim()
          ? args.concentration.trim()
          : null;
      const conc = asked ? loadDwConcentration(program, year, asked) : null;
      if (conc && "error" in conc) return err(conc.error);
      const dwRules = conc ? conc.rules : loadDwRules(program, year);
      const held = conc
        ? []
        : dwConcentrationsHeld(program, year).map((c) => c.name);
      return okJson({
        program,
        ...(conc ? { concentration: conc.concentration } : {}),
        ...(conc?.remark ? { concentration_note: conc.remark } : {}),
        ...(held.length ? { concentrations_held: held } : {}),
        catalog_year: year,
        audit_date: res.audit_date,
        requirements: res.requirements,
        ...(dwRules ? { dw_rules: dwRules } : {}),
        ...(empty
          ? {}
          : sectionsNext(program, year, "requirements[].display_name")),
        // The three-state discipline: an empty list here is ABSENCE OF AN
        // IMPORT, never a degree without requirements. Say which, always.
        ...(empty
          ? {
              _note:
                "No Degree Works audit has been imported for this program and " +
                "catalog year, so NOTHING is known here — this says nothing " +
                "about what the degree requires. Use get-program-plan for the " +
                "catalog's requirements.",
            }
          : {}),
        _source: empty
          ? "no registrar import for this program/year"
          : `Clemson Degree Works audit imported ${res.audit_date ?? "(date not recorded)"} — the registrar's statement, not the catalog`,
      });
    } catch (e) {
      return err(
        `registrar requirements lookup failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  },
};

registerTools([
  catalogYears,
  programPlan,
  requirementRules,
  genEd,
  findCourseInProgram,
  listPrograms,
  getCourse,
  listCourses,
  registrarRequirements,
]);
