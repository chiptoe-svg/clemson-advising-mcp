// src/course-search.ts
// Courses by topic (Chip, 2026-12-04: "a course that meets my non-lit
// requirement that has a design element"). Keyword search, ranked, over
// every course's title and catalog description, plus its profile where one
// is filed (state/course-profiles/). A special-project course's topics are
// searched one by one, under their own titles.
//
// The index is SQLite FTS5 in memory, built from the catalog and the
// profiles folder and rebuilt whenever either changes, so a newly absorbed
// profile is searchable on its next call, with no restart. Words match in
// any form (porter stemming: design, designs, designing).

import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import { CATALOG_DB } from "./config-mcp.js";
import {
  COURSE_PROFILES_DIR,
  PROFILE_PARTS,
  parseCourseProfile,
} from "./course-profiles.js";

export interface CourseHit {
  code: string;
  title: string | null;
  credits: string | null;
  /** A special-project course's topic, when the hit is that topic's profile. */
  topic?: string;
  has_profile: boolean;
  /** False for a pool course listed because the pool is small, not because
   *  it matched. */
  match: boolean;
  /** Where the words matched; for an unmatched pool course, its description. */
  snippet?: string;
}

/** A pool this small is listed whole, matches first (Chip's example: the 85
 *  Non-Literature courses), so a judgment the words miss can still be made. */
export const LIST_WHOLE_POOL = 100;

// Profile parts worth searching: what the course is, does and covers — not
// the printed schedule or the notes on what to capture next.
const SEARCHED: readonly string[] = [
  "summary",
  ...PROFILE_PARTS.filter((p) => !["schedule", "capture", "other"].includes(p)),
];

let cache: { key: string; db: Database.Database } | null = null;

function profileFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".md"))
      .sort();
  } catch {
    return [];
  }
}

export interface CourseDoc {
  /** "GC 1040", or "GC 4900|<topic title>" for a special-project topic. */
  key: string;
  code: string;
  topic: string | null;
  title: string;
  body: string;
}

export interface CourseRow {
  code: string;
  title: string | null;
  credits: string | null;
  description: string | null;
  profiled: boolean;
}

/** Every searchable document: each catalog course (title, description and
 *  its profile), and each special-project topic's profile on its own. Shared
 *  by the keyword index and the meaning-based vectors (course-semantic.ts). */
/** Changes whenever the catalog or any profile does: the cache key. */
export function docsVersion(catalogDb: string, profilesDir: string): string {
  return [
    `${catalogDb}@${fs.statSync(catalogDb).mtimeMs}`,
    ...profileFiles(profilesDir).map(
      (f) => `${f}@${fs.statSync(path.join(profilesDir, f)).mtimeMs}`,
    ),
  ].join("|");
}

export function courseDocs(
  catalogDb: string,
  profilesDir: string,
): { docs: CourseDoc[]; courses: CourseRow[] } {
  const files = profileFiles(profilesDir);
  const cat = new Database(catalogDb, { readonly: true });
  const rows = cat
    .prepare("SELECT code, title, credits, description FROM course")
    .all() as Omit<CourseRow, "profiled">[];
  cat.close();
  // Profile text by course; a topic profile is its own document.
  const byCourse = new Map<string, string>();
  const topics: CourseDoc[] = [];
  for (const f of files) {
    const p = parseCourseProfile(
      fs.readFileSync(path.join(profilesDir, f), "utf8"),
    );
    if (!p.code) continue;
    const body = SEARCHED.map(
      (k) => (p.parts as Record<string, string | undefined>)[k] ?? "",
    )
      .filter(Boolean)
      .join("\n\n");
    if (f.includes("--"))
      topics.push({
        key: `${p.code}|${p.title}`,
        code: p.code,
        topic: p.title,
        title: p.title,
        body,
      });
    else byCourse.set(p.code, body);
  }
  const topical = new Set(topics.map((t) => t.code));
  const courses = rows.map((r) => ({
    ...r,
    profiled: byCourse.has(r.code) || topical.has(r.code),
  }));
  const docs: CourseDoc[] = [
    ...rows.map((r) => ({
      key: r.code,
      code: r.code,
      topic: null,
      title: r.title ?? "",
      body: [r.description ?? "", byCourse.get(r.code) ?? ""]
        .join("\n\n")
        .trim(),
    })),
    ...topics,
  ];
  return { docs, courses };
}

function index(catalogDb: string, profilesDir: string): Database.Database {
  const key = docsVersion(catalogDb, profilesDir);
  if (cache?.key === key) return cache.db;
  const { docs, courses } = courseDocs(catalogDb, profilesDir);

  const db = new Database(":memory:");
  db.exec(
    `CREATE VIRTUAL TABLE docs USING fts5(
       code UNINDEXED, topic UNINDEXED, title, body,
       tokenize = 'porter unicode61')`,
  );
  db.exec(
    `CREATE TABLE course (code TEXT PRIMARY KEY, title TEXT, credits TEXT,
       description TEXT, profiled INTEGER NOT NULL DEFAULT 0)`,
  );
  const addCourse = db.prepare(
    "INSERT OR IGNORE INTO course (code, title, credits, description, profiled) VALUES (?,?,?,?,?)",
  );
  const addDoc = db.prepare(
    "INSERT INTO docs (code, topic, title, body) VALUES (?,?,?,?)",
  );
  db.transaction(() => {
    for (const c of courses)
      addCourse.run(
        c.code,
        c.title,
        c.credits,
        c.description,
        c.profiled ? 1 : 0,
      );
    for (const d of docs) addDoc.run(d.code, d.topic, d.title, d.body);
  })();
  cache?.db.close();
  cache = { key, db };
  return db;
}

/** The user's words as an FTS5 query: each word quoted (punctuation can
 *  never be read as syntax), joined by AND unless the user wrote OR. Null
 *  when there are no words. */
export function ftsQuery(query: string): string | null {
  const out: string[] = [];
  let or = false;
  for (const tok of query.match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (tok === "OR") {
      or = out.length > 0;
      continue;
    }
    // "design's" leaves a lone "s"; one letter is never a search word.
    if (tok === "AND" || tok.length < 2) continue;
    if (out.length) out.push(or ? "OR" : "AND");
    out.push(`"${tok.toLowerCase()}"`);
    or = false;
  }
  return out.length ? out.join(" ") : null;
}

const firstSentence = (t: string | null) => {
  if (!t) return undefined;
  const s = /^.*?[.!?](?=\s|$)/.exec(t)?.[0] ?? t;
  return s.length > 200 ? `${s.slice(0, 199)}…` : s;
};

export function searchCourses(opts: {
  query?: string;
  /** Only these courses (a requirement's list, or courses offered). */
  pool?: readonly string[];
  limit?: number;
  catalogDb?: string;
  profilesDir?: string;
}): { results: CourseHit[]; total_matches: number; pool_size?: number } {
  const db = index(
    opts.catalogDb ?? CATALOG_DB,
    opts.profilesDir ?? COURSE_PROFILES_DIR,
  );
  const limit = Math.max(1, opts.limit ?? 25);
  const pool = opts.pool ? new Set(opts.pool) : null;
  const info = db.prepare(
    "SELECT title, credits, description, profiled FROM course WHERE code = ?",
  );
  const course = (code: string) =>
    info.get(code) as
      | {
          title: string | null;
          credits: string | null;
          description: string | null;
          profiled: number;
        }
      | undefined;

  const q = opts.query ? ftsQuery(opts.query) : null;
  const matches: CourseHit[] = [];
  if (q) {
    const rows = db
      .prepare(
        `SELECT code, topic, snippet(docs, 3, '', '', '…', 16) AS snip
           FROM docs WHERE docs MATCH ?
          ORDER BY bm25(docs, 0, 0, 5.0, 1.0)`,
      )
      .all(q) as { code: string; topic: string | null; snip: string }[];
    for (const r of rows) {
      if (pool && !pool.has(r.code)) continue;
      const c = course(r.code);
      matches.push({
        code: r.code,
        title: c?.title ?? null,
        credits: c?.credits ?? null,
        ...(r.topic ? { topic: r.topic } : {}),
        has_profile: !!c?.profiled,
        match: true,
        snippet: r.snip.replace(/\s+/g, " ").trim(),
      });
    }
  }
  const results = matches.slice(0, limit);
  // A small pool is listed whole: the rest after the matches, by code.
  if (pool && (pool.size <= LIST_WHOLE_POOL || !q)) {
    const seen = new Set(matches.map((m) => m.code));
    for (const code of [...pool].sort()) {
      if (seen.has(code)) continue;
      const c = course(code);
      if (!c) continue;
      results.push({
        code,
        title: c.title,
        credits: c.credits,
        has_profile: !!c.profiled,
        match: false,
        ...(firstSentence(c.description)
          ? { snippet: firstSentence(c.description) }
          : {}),
      });
    }
  }
  return {
    results,
    total_matches: matches.length,
    ...(pool ? { pool_size: pool.size } : {}),
  };
}
