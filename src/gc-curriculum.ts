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
