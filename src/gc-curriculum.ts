// GC curriculum data layer — in-process reads over the built catalog database
// (core/db/catalog.db) through catalog-read.ts. Read-only; public catalog
// data. Nothing here spawns a process: the Python under core/ BUILDS the
// database and serves as the oracle for test/catalog-read-differential.test.ts,
// but never runs on a request path.
import { prerequisiteFor, type DependentsResult } from "./course-dependents.js";
import { CATALOG_DB } from "./config-mcp.js";
import {
  getCourse as getCourseRow,
  listCourses as listCoursesRows,
  getGenEd as getGenEdRows,
  getProgramPlan as getProgramPlanRow,
  getRequirementRules as getRequirementRulesRows,
  getRegistrarRequirements as getRegistrarRequirementsRows,
  courseSourceUrls,
  genEdListsForAttributes,
  knownPrograms,
  listCatalogYears,
  openCatalog,
  programSourceUrl,
} from "./catalog-read.js";
import type { DwRule } from "./dw-rules.js";
import { areaRule, genEdAreaOf } from "./gen-ed-areas.js";
import { programUnlocks } from "./program-unlocks.js";
import { policyLink } from "./double-counting.js";

/**
 * A catalog lookup that named a program the catalog year does not have. Carries
 * the valid names so a caller can disambiguate ("Economics" → "Economics, BS").
 */
export class GcCatalogError extends Error {
  constructor(
    message: string,
    public readonly knownPrograms: string[] = [],
  ) {
    super(message);
    this.name = "GcCatalogError";
  }
}

function withCatalog<T>(fn: (db: ReturnType<typeof openCatalog>) => T): T {
  const db = openCatalog(CATALOG_DB);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/**
 * Turn a reader's "No program …" error into a GcCatalogError whose MESSAGE
 * carries the known-program list. The MCP tool handlers surface `e.message`
 * and nothing else, so a list only on the property would never reach the
 * model — and the disambiguation an advisor asking about "Economics" gets is
 * the whole point.
 */
function asCatalogError(err: unknown, year: string): never {
  const msg = err instanceof Error ? err.message : String(err);
  if (/^No program /.test(msg)) {
    const known = withCatalog((db) => knownPrograms(db, year));
    throw new GcCatalogError(
      known.length ? `${msg}. Known programs: ${known.join("; ")}` : msg,
      known,
    );
  }
  throw err;
}

export async function listGcCatalogYears(): Promise<string[]> {
  return withCatalog((db) => listCatalogYears(db));
}

export async function getGcProgramPlan(
  year: string,
  name: string,
): Promise<unknown> {
  try {
    return withCatalog((db) => getProgramPlanRow(db, year, name));
  } catch (e) {
    return asCatalogError(e, year);
  }
}

export async function getGcRequirementRules(
  year: string,
  name: string,
): Promise<unknown> {
  try {
    return withCatalog((db) => getRequirementRulesRows(db, year, name));
  } catch (e) {
    return asCatalogError(e, year);
  }
}

export async function getGcGenEd(year: string): Promise<unknown> {
  return withCatalog((db) => getGenEdRows(db, year));
}

export async function getGcCourse(code: string): Promise<unknown> {
  return withCatalog((db) => getCourseRow(db, code));
}

/** What needs this course — see src/course-dependents.ts. */
export async function getGcCourseDependents(
  code: string,
  opts: { chain?: boolean; subject?: string; limit?: number } = {},
): Promise<DependentsResult> {
  return withCatalog((db) => prerequisiteFor(db, code, opts));
}

export async function listGcCourses(
  subject: string | null,
  numberMin: number | null,
  numberMax: number | null,
): Promise<unknown[]> {
  return withCatalog((db) =>
    listCoursesRows(db, subject, numberMin, numberMax),
  );
}

export async function getGcRegistrarRequirements(
  year: string,
  name: string,
): Promise<unknown> {
  try {
    return withCatalog((db) => getRegistrarRequirementsRows(db, year, name));
  } catch (e) {
    return asCatalogError(e, year);
  }
}

/**
 * What check-course-requirements needs from the catalog (2026-12-02): the
 * newest year's gen-ed lists by attribute code (the fallback when no tags are
 * held), each course's catalog page and the program's page for citing. A
 * catalog that can't be read gives empty facts: answers then rest on Degree
 * Works' rules and Banner's tags alone, never on an error.
 */
export function getGcRequirementFacts(
  year: string,
  program: string,
  codes: readonly string[],
): {
  genEdLists: Record<string, string[]>;
  courseUrls: Record<string, string>;
  programUrl: string | null;
} {
  try {
    return withCatalog((db) => ({
      genEdLists: genEdListsForAttributes(db),
      courseUrls: courseSourceUrls(db, codes),
      programUrl: programSourceUrl(db, year, program),
    }));
  } catch {
    return { genEdLists: {}, courseUrls: {}, programUrl: null };
  }
}

/** Courses a catalog rule's own wording rules out: codes in a sentence that
 *  says "may not", "cannot", "not be used" or "does not count" (final
 *  review I1; shared with find-requirement-sections so the two agree). */
export function excludedByWording(rawText: unknown): Set<string> {
  return new Set(
    (typeof rawText === "string" ? rawText : "")
      .split(/(?<=[.;])\s+/)
      .filter((sentence) =>
        /\b(may not|cannot|can ?not|not be used|(does|do|will) not count)\b/i.test(
          sentence,
        ),
      )
      .flatMap((sentence) =>
        [...sentence.matchAll(/\b([A-Z]{2,4})\s?(\d{4})\b/g)].map(
          (m) => `${m[1]} ${m[2]}`,
        ),
      ),
  );
}

/**
 * A program's catalog requirements in Degree Works' rule shape, for programs
 * and years with no Degree Works export held (Pre-Business, catalog years
 * before 2023-24; logic review 2026-12-02). Named rules (requirement_rule,
 * advisor sets merged), the plan's fixed courses and one-of choices, and its
 * gen-ed slots, which take the area's Banner tag (Chip: tags are valid
 * regardless of catalog year). Null when the catalog lacks the program/year.
 */
export function catalogRulesAsDw(
  year: string,
  program: string,
): DwRule[] | null {
  try {
    return withCatalog((db) => {
      const plan = getProgramPlanRow(db, year, program);
      const named = getRequirementRulesRows(db, year, program);
      const out: DwRule[] = [];
      const course = (code: string) => {
        const m = /^([A-Z]{2,4})\s*(\d{4}[A-Z]?)$/.exec(code.trim());
        return m
          ? [
              {
                subject: m[1],
                number: m[2],
                numberEnd: null,
                attributes: [],
                resident: false,
                minGrade: null,
              },
            ]
          : [];
      };
      const rule = (
        id: string,
        label: string,
        options: DwRule["options"],
        need: number | null,
        except: DwRule["except"] = [],
      ): DwRule => ({
        id,
        label,
        dwLabel: label,
        need,
        unit: need ? "credits" : null,
        options,
        except,
        shared: false,
        group: null,
        parent: null,
        branch: null,
        minGrade: null,
      });
      const ruleNames = new Set(named.map((r) => r.slot_type));
      for (const r of named) {
        const x = r.rule as {
          total_credits?: unknown;
          explicit_courses?: unknown;
          advisor_courses?: unknown;
          advisor_denies?: unknown;
          raw_text?: unknown;
        };
        // A course the rule's own wording rules out ("ENSP 2000 may not be
        // used to fulfill …") is listed in explicit_courses too (final
        // review I1): it is an exception, not an option.
        const excluded = excludedByWording(x.raw_text);
        const codes = [
          ...(Array.isArray(x.explicit_courses) ? x.explicit_courses : []),
          ...(Array.isArray(x.advisor_courses) ? x.advisor_courses : []),
        ].filter((c): c is string => typeof c === "string");
        const denies = (
          Array.isArray(x.advisor_denies) ? x.advisor_denies : []
        ).filter((c): c is string => typeof c === "string");
        out.push(
          rule(
            `catalog:${r.slot_type}`,
            r.slot_type,
            [...new Set(codes)].filter((c) => !excluded.has(c)).flatMap(course),
            typeof x.total_credits === "number" && x.total_credits > 0
              ? x.total_credits
              : null,
            [...new Set([...denies, ...excluded])].flatMap(course),
          ),
        );
      }
      // A footnote may limit a plan course to one major ("Students planning
      // to major in Accounting should take STAT 2300"): the label says so.
      const footnote = new Map(plan.footnotes.map((f) => [f.number, f.text]));
      const onlyFor = (code: string, refs: unknown[]): string | null => {
        for (const n of refs) {
          const m =
            /students planning to major in ([^.]+?) should take ([A-Z]{2,4} \d{4})/i.exec(
              footnote.get(Number(n)) ?? "",
            );
          if (m && m[2] === code) return m[1].trim();
        }
        return null;
      };
      for (const g of plan.groups)
        for (const it of g.items) {
          if (it.kind === "fixed_course" && it.course_code) {
            const major = onlyFor(it.course_code, it.footnote_refs);
            out.push(
              rule(
                `catalog:course:${it.course_code}`,
                major
                  ? `Required course ${it.course_code} (for students planning to major in ${major})`
                  : `Required course ${it.course_code}`,
                course(it.course_code),
                it.credits,
              ),
            );
          } else if (it.kind === "choice" && it.one_of.length)
            out.push(
              rule(
                `catalog:choice:${it.one_of.join("/")}`,
                `One of ${it.one_of.join(", ")}`,
                it.one_of.flatMap(course),
                it.credits,
              ),
            );
          else if (
            it.kind === "slot" &&
            it.slot_type &&
            !ruleNames.has(it.slot_type)
          ) {
            const area = genEdAreaOf(it.slot_type);
            // A slot the catalog gives no course list for ("Natural Science
            // Requirement", "Elective") is a maybe for every course, never
            // silence (final review I2).
            out.push(
              area
                ? areaRule(area, it.slot_type)
                : rule(
                    `catalog:slot:${it.slot_type}`,
                    it.slot_type,
                    [],
                    it.credits,
                  ),
            );
          }
        }
      // Layers for double counting: a gen-ed slot or rule by its name, the
      // REACH Act, else the major.
      for (const r of out)
        r.layer ??=
          genEdAreaOf(r.label) ||
          /general education|oral communication|natural science|english composition/i.test(
            r.label,
          )
            ? "gen-ed"
            : /reach act/i.test(r.label)
              ? "reach"
              : "major";
      // One rule per label: a slot or course the plan repeats is one rule.
      return [...new Map(out.map((r) => [r.id, r])).values()];
    });
  } catch (e) {
    if (process.env.DEBUG_CATALOG_RULES) console.error(e);
    return null;
  }
}

/** That catalog year's Double-Counting policy in its own words, with a link
 *  to the Academic Regulations page that prints it; null when not held. */
export function doubleCountingPolicy(
  year: string,
): { section: string; text: string; catalog?: string } | null {
  try {
    const row = withCatalog(
      (db) =>
        db
          .prepare(
            `SELECT r.section AS section, r.text AS text
             FROM academic_regulation r
             JOIN catalog_year cy ON cy.id = r.catalog_year_id
             WHERE cy.label = ? AND r.section LIKE 'Double-Counting%'
             ORDER BY r.id LIMIT 1`,
          )
          .get(year) as { section: string; text: string } | undefined,
    );
    if (!row) return null;
    const catalog = policyLink(year);
    return { ...row, ...(catalog ? { catalog } : {}) };
  } catch {
    return null;
  }
}

/** Catalog years (oldest first) whose catalog lists `program` by exact name
 *  (case-insensitive), with the name as the catalog spells it. */
export function catalogYearsFor(
  program: string,
): { year: string; name: string }[] {
  try {
    return withCatalog(
      (db) =>
        db
          .prepare(
            `SELECT cy.label AS year, p.name AS name FROM program p
             JOIN catalog_year cy ON cy.id = p.catalog_year_id
             WHERE LOWER(p.name) = LOWER(?) ORDER BY cy.label`,
          )
          .all(program.trim()) as { year: string; name: string }[],
    );
  } catch {
    return [];
  }
}

/** A program/year's planned courses: its fixed courses and every option of
 *  its one-of choices (the courses whose prerequisites decide graduating on
 *  time). Empty when the catalog lacks the program/year. */
export function planCourses(year: string, program: string): string[] {
  try {
    return withCatalog((db) => {
      const plan = getProgramPlanRow(db, year, program);
      return [
        ...new Set(
          plan.groups.flatMap((g) =>
            g.items.flatMap((it) =>
              it.kind === "fixed_course" && it.course_code
                ? [it.course_code]
                : it.kind === "choice"
                  ? it.one_of
                  : [],
            ),
          ),
        ),
      ];
    });
  } catch {
    return [];
  }
}

/** prerequisite → the program's planned courses (not completed) it unlocks. */
export function programUnlocksFor(
  year: string,
  program: string,
  completed: ReadonlySet<string>,
): Map<string, string[]> {
  const planned = planCourses(year, program);
  if (planned.length === 0) return new Map();
  try {
    return withCatalog((db) => programUnlocks(db, planned, completed));
  } catch {
    return new Map();
  }
}
