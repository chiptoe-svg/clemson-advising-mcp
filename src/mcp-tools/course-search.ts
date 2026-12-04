// src/mcp-tools/course-search.ts
// search-courses (Chip, 2026-12-04): courses by topic, with three filters —
// the requirement a course must meet, the term it must be offered in, and
// open seats. "A course that meets my non-lit requirement and has a design
// element" is query "design OR architecture OR visual", requirement
// "Non-Literature", term "Spring 2027". The search is src/course-search.ts.

import { CATALOG_DB } from "../config-mcp.js";
import {
  genEdListsForAttributes,
  normalizeCourseCode,
  openCatalog,
} from "../catalog-read.js";
import { coursesTagged, openScheduleDb } from "../clemson-schedule-db.js";
import { LIST_WHOLE_POOL, searchCourses } from "../course-search.js";
import { semanticSearch } from "../course-semantic.js";
import { GEN_ED_AREAS, genEdAreaOf } from "../gen-ed-areas.js";
import { parseTermCode } from "../term-resolve.js";
import { assertMcpOperation } from "./permissions.js";
import { registerTools } from "./server.js";
import { err, okJson, permissionErr, type McpToolDefinition } from "./types.js";

export interface Offered {
  sections: number;
  open_sections: number;
  open_seats: number;
}

export interface SearchCoursesDeps {
  /** The courses that meet a gen-ed area, and where the list came from. */
  requirementPool: (
    area: string,
  ) => { courses: string[]; source: string } | null;
  /** Each course offered in a term, with its sections; null: no snapshot. */
  offered: (term: string) => Map<string, Offered> | null;
  /** kind vector / both. */
  semantic: (
    o: Parameters<typeof semanticSearch>[0],
  ) => ReturnType<typeof semanticSearch>;
}

/** The catalog's list for the area (newest year) together with the courses
 *  Banner tags for it now (Chip, 2026-12-02: the current tag counts). Banner
 *  tags only courses with sections in the term, so it adds to the catalog's
 *  list rather than replacing it. */
function requirementPoolLive(
  area: string,
): { courses: string[]; source: string } | null {
  const db = openCatalog(CATALOG_DB);
  let listed: string[];
  try {
    listed = genEdListsForAttributes(db)[area] ?? [];
  } finally {
    db.close();
  }
  const tagged = coursesTagged([area]);
  const now = tagged?.courses[area] ?? [];
  const courses = [...new Set([...listed, ...now])].sort();
  if (courses.length === 0) return null;
  return {
    courses,
    source:
      `the newest catalog's list (${listed.length})` +
      (tagged ? ` and Banner's tags for ${tagged.term} (${now.length})` : ""),
  };
}

function offeredLive(term: string): Map<string, Offered> | null {
  const db = openScheduleDb(term);
  if (!db) return null;
  try {
    const rows = db
      .prepare(
        `SELECT subject_course AS c, COUNT(*) AS n,
                SUM(seats_available > 0) AS open_n,
                SUM(MAX(seats_available, 0)) AS seats
           FROM sections WHERE term = ? GROUP BY subject_course`,
      )
      .all(term) as { c: string; n: number; open_n: number; seats: number }[];
    const out = new Map<string, Offered>();
    for (const r of rows) {
      const code = normalizeCourseCode(r.c);
      if (code)
        out.set(code, {
          sections: r.n,
          open_sections: r.open_n ?? 0,
          open_seats: r.seats ?? 0,
        });
    }
    return out;
  } finally {
    db.close();
  }
}

const DESCRIPTION =
  "Find courses by topic, for questions like 'a course that meets my " +
  "Non-Literature requirement and has a design element'. Keyword search, " +
  "ranked, over every course's title and catalog description, plus its " +
  "course profile where one is filed (has_profile: those have far more " +
  "text, so they match more often — not a sign of a better course). Words " +
  "match in any form (design, designing). Words are ANDed; write OR to " +
  "widen: 'design OR architecture OR visual OR studio' — a description " +
  "often does not use the word a student would, so widen before " +
  "concluding nothing fits. Filters: requirement (a gen-ed area: " +
  Object.values(GEN_ED_AREAS).join(", ") +
  "; for any other requirement pass its course list as courses), courses " +
  "(only these codes), term (only courses with a section that term; adds " +
  "offered: sections, open_sections, open_seats), open_seats_only (only " +
  `courses with an open section; implies term, default the current one). ` +
  `When the filters leave ${LIST_WHOLE_POOL} courses or fewer, the whole ` +
  "set is listed: matches first (match: true, snippet where the words " +
  "matched), then the rest (match: false, snippet = description's first " +
  "sentence) so you can judge what the words miss. A special-project " +
  "course's topics are searched under their own titles (topic). kind: " +
  "keyword (default) matches words; vector matches meaning; both does both " +
  "and reranks — use both when the want is fuzzy ('a design element', " +
  "'working with real clients'). If the meaning service is down, both " +
  "answers by keyword and says so in degraded. Use " +
  "get-course-details for a course's full profile and prerequisites, " +
  "search-classes for its sections.";

export function makeSearchCourses(
  deps: Partial<SearchCoursesDeps> = {},
): McpToolDefinition {
  const requirementPool = deps.requirementPool ?? requirementPoolLive;
  const offered = deps.offered ?? offeredLive;
  const semantic = deps.semantic ?? semanticSearch;
  return {
    operation: "clemson.search_courses",
    category: "core",
    tool: {
      name: "search-courses",
      description: DESCRIPTION,
      inputSchema: {
        type: "object" as const,
        properties: {
          query: {
            type: "string",
            description:
              "Topic words, e.g. 'design OR architecture'. Words are ANDed unless joined by OR.",
          },
          requirement: {
            type: "string",
            description:
              "A gen-ed area by name or code, e.g. 'Arts and Humanities (Non-Literature)' or 'NONL'.",
          },
          courses: {
            type: "array",
            items: { type: "string" },
            description:
              "Only these course codes, e.g. a requirement's list from another tool. At most 1000.",
          },
          term: {
            type: "string",
            description:
              "Only courses offered this term, e.g. 'Spring 2027' or '202701'.",
          },
          open_seats_only: {
            type: "boolean",
            description:
              "Only courses with a section that has an open seat (in term, default the current one).",
          },
          kind: {
            type: "string",
            enum: ["keyword", "vector", "both"],
            description:
              "keyword (default): word matches only. vector: by meaning, " +
              "reranked. both: keyword and meaning candidates together, " +
              "reranked — best for a fuzzy want like 'a design element'.",
          },
          limit: {
            type: "integer",
            description: "Most matches to return (default 25, at most 100).",
          },
        },
        additionalProperties: false,
      },
    },
    async handler(args) {
      try {
        assertMcpOperation("clemson.search_courses");
      } catch (e) {
        return permissionErr(e);
      }
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const requirement =
        typeof args.requirement === "string" ? args.requirement.trim() : "";
      const courseArg = Array.isArray(args.courses)
        ? (args.courses as unknown[]).filter(
            (x): x is string => typeof x === "string",
          )
        : null;
      if (!query && !requirement && !courseArg)
        return err(
          "Give query (topic words), requirement or courses — at least one.",
        );
      const kind =
        args.kind === "vector" || args.kind === "both" ? args.kind : "keyword";
      if (kind !== "keyword" && !query)
        return err(
          `kind ${kind} needs query (what the course should be about).`,
        );
      if (courseArg && courseArg.length > 1000)
        return err("At most 1000 courses.");
      const limit = Math.min(
        100,
        Number.isInteger(args.limit) ? Math.max(1, args.limit as number) : 25,
      );

      let pool: Set<string> | null = null;
      const out: Record<string, unknown> = {};
      if (requirement) {
        const area =
          requirement.toUpperCase() in GEN_ED_AREAS
            ? requirement.toUpperCase()
            : genEdAreaOf(requirement);
        const list = area ? requirementPool(area) : null;
        if (!area || !list)
          return err(
            `Can't read "${requirement}" as a gen-ed area. requirement takes ` +
              `${Object.values(GEN_ED_AREAS).join(", ")}; for any other ` +
              "requirement, get its course list (e.g. from " +
              "find-requirement-sections or get-program-requirements) and " +
              "pass it as courses.",
          );
        pool = new Set(list.courses);
        out.requirement = {
          area,
          name: GEN_ED_AREAS[area],
          courses: list.courses.length,
          source: list.source,
        };
      }
      if (courseArg) {
        const given = new Set(
          courseArg.map(
            (c) => normalizeCourseCode(c) ?? c.trim().toUpperCase(),
          ),
        );
        pool = pool ? new Set([...pool].filter((c) => given.has(c))) : given;
      }
      let offeredMap: Map<string, Offered> | null = null;
      const wantTerm =
        typeof args.term === "string" || args.open_seats_only === true;
      if (wantTerm) {
        const resolved = parseTermCode(
          typeof args.term === "string" ? args.term : undefined,
        );
        if ("error" in resolved) return err(resolved.error);
        offeredMap = offered(resolved.term);
        if (!offeredMap)
          return err(
            `No Banner snapshot for term ${resolved.term}. Try again after the daily refresh.`,
          );
        out.term = resolved.term;
        const keep = (c: string) => {
          const o = offeredMap!.get(c);
          return !!o && (args.open_seats_only !== true || o.open_sections > 0);
        };
        pool = new Set([...(pool ?? offeredMap.keys())].filter(keep));
        if (args.open_seats_only === true) out.open_seats_only = true;
      }
      if (!query && pool && pool.size > LIST_WHOLE_POOL)
        return err(
          `The filters leave ${pool.size} courses; add query (topic words) to rank them.`,
        );
      const withOffered = <T extends { code: string }>(rows: T[]) =>
        offeredMap
          ? rows.map((h) => ({ ...h, offered: offeredMap!.get(h.code) }))
          : rows;
      if (kind !== "keyword") {
        try {
          const r = await semantic({
            query,
            kind,
            ...(pool ? { pool: [...pool] } : {}),
            limit,
          });
          return okJson({
            query,
            kind,
            ...out,
            ...(r.pool_size !== undefined ? { pool_size: r.pool_size } : {}),
            ...(r.degraded ? { degraded: r.degraded } : {}),
            results: withOffered(r.results),
            _note:
              "Ranked by meaning (score: the reranker's, higher is closer; " +
              "via: which searches proposed it). Results are ranked, not " +
              "cut: the last ones may be poor fits — read them. A filtered " +
              `set of ${LIST_WHOLE_POOL} or fewer is ranked whole.`,
          });
        } catch (e) {
          return err(e instanceof Error ? e.message : String(e));
        }
      }
      try {
        const r = searchCourses({
          ...(query ? { query } : {}),
          ...(pool ? { pool: [...pool] } : {}),
          limit,
        });
        const results = withOffered(r.results);
        return okJson({
          ...(query ? { query } : {}),
          kind,
          ...out,
          total_matches: r.total_matches,
          ...(r.pool_size !== undefined ? { pool_size: r.pool_size } : {}),
          results,
          _note:
            "Keyword matches, ranked. match: false rows are the rest of a " +
            "small filtered set, listed so a fit the words miss can still " +
            "be judged. has_profile courses carry more text and match more " +
            "often.",
        });
      } catch (e) {
        return err(
          `Course search failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    },
  };
}

export const searchCoursesTool: McpToolDefinition = makeSearchCourses();

registerTools([searchCoursesTool]);
