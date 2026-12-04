// src/course-semantic.ts
// search-courses kind "vector" and "both" (Chip, 2026-12-04): meaning-based
// search with the campus qwen3-embedding-4b model, candidates reordered by
// the campus qwen3-rerank-4b reranker — the same service and model the
// curriculum tool uses. Keyword (course-search.ts) stays the default and the
// fallback: with the service down, "both" answers by keyword and says so.
//
// Course vectors live in state/course-embeddings.db, one per searchable
// document (course-search.ts courseDocs), keyed by a hash of its text, so a
// refresh embeds only what changed. The course-profiles job refreshes them
// every 10 minutes; only the query is embedded at search time.
//
// Queries and course text are content: never logged, never in errors.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import { CATALOG_DB, STATE_DIR } from "./config-mcp.js";
import { COURSE_PROFILES_DIR } from "./course-profiles.js";
import {
  courseDocs,
  LIST_WHOLE_POOL,
  searchCourses,
  type CourseDoc,
  type CourseHit,
} from "./course-search.js";

export const COURSE_VECTORS_DB = path.join(STATE_DIR, "course-embeddings.db");
const EMBED_MODEL = "qwen3-embedding-4b";
const RERANK_MODEL = "qwen3-rerank-4b";

export interface SemanticClient {
  /** One vector per text; `query` marks the student's words, which the
   *  model reads with a retrieval instruction. */
  embed(texts: string[], kind: "query" | "doc"): Promise<number[][]>;
  /** A score per document, any order. */
  rerank(
    query: string,
    docs: string[],
  ): Promise<{ index: number; score: number }[]>;
}

// --- the campus client ----------------------------------------------------

const QUERY_INSTRUCTION =
  "Instruct: Given a student's description of a course they want, retrieve Clemson course descriptions that match\nQuery: ";
// The reranker's template (curriculum_developer lib/ai/rerank.ts, which
// matches rag-core): the server does not apply it, and untemplated scores
// bunch together.
const RR_PREFIX =
  "<|im_start|>system\nJudge whether the Document meets the requirements based on the " +
  'Query and the Instruct provided. Note that the answer can only be "yes" or "no".' +
  "<|im_end|>\n<|im_start|>user\n";
const RR_SUFFIX = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n";
const neutralise = (t: string) =>
  t.replace(/<\|im_(?:start|end)\|>|<\/?think>/g, (m) =>
    m.replace(/[<>/|]/g, ""),
  );

function campus(): { url: string; key: string } {
  const url = process.env.COURSE_SEARCH_EMBED_URL?.trim();
  const key = process.env.COURSE_SEARCH_EMBED_KEY?.trim();
  if (!url || !key)
    throw new Error(
      "COURSE_SEARCH_EMBED_URL / COURSE_SEARCH_EMBED_KEY not set",
    );
  return { url: url.replace(/\/$/, ""), key };
}

async function post(
  endpoint: string,
  body: unknown,
  timeoutMs: number,
): Promise<unknown> {
  const { url, key } = campus();
  const res = await fetch(`${url}/${endpoint}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status !== 200)
    throw new Error(`${endpoint}: the campus service returned ${res.status}`);
  return res.json();
}

export const campusClient: SemanticClient = {
  async embed(texts, kind) {
    const input =
      kind === "query" ? texts.map((t) => QUERY_INSTRUCTION + t) : texts;
    const r = (await post(
      "embeddings",
      { model: EMBED_MODEL, input },
      kind === "query" ? 5_000 : 120_000,
    )) as { data?: { index: number; embedding: number[] }[] };
    const out: number[][] = new Array(texts.length);
    for (const d of r.data ?? []) out[d.index] = d.embedding;
    if (out.some((v) => !Array.isArray(v)) || out.length !== texts.length)
      throw new Error("embeddings: a malformed reply");
    return out;
  },
  async rerank(query, docs) {
    const r = (await post(
      "rerank",
      {
        model: RERANK_MODEL,
        query: `${RR_PREFIX}<Instruct>: Given a student's description of a course they want, retrieve the Clemson courses that match\n<Query>: ${neutralise(query)}\n`,
        documents: docs.map((d) => `<Document>: ${neutralise(d)}${RR_SUFFIX}`),
        top_n: docs.length,
      },
      10_000,
    )) as { results?: { index: unknown; relevance_score: unknown }[] };
    const res = r.results ?? [];
    if (res.length !== docs.length)
      throw new Error("rerank: a malformed reply");
    return res.map((x) => {
      if (typeof x.index !== "number" || x.index < 0 || x.index >= docs.length)
        throw new Error("rerank: a malformed reply");
      return { index: x.index, score: Number(x.relevance_score) };
    });
  },
};

// --- the vector store -----------------------------------------------------

/** What is embedded for a document: its title and text, capped so one long
 *  profile cannot crowd out a batch. */
const embedText = (d: CourseDoc) => `${d.title}\n\n${d.body}`.slice(0, 6000);
const hash = (t: string) =>
  crypto.createHash("sha256").update(t).digest("hex").slice(0, 16);

function openVectors(file: string): Database.Database {
  const db = new Database(file);
  db.exec(
    "CREATE TABLE IF NOT EXISTS vec (key TEXT PRIMARY KEY, hash TEXT NOT NULL, v BLOB NOT NULL)",
  );
  return db;
}

/** Embed every document whose text is new or changed; drop vectors for
 *  documents that are gone. */
export async function refreshEmbeddings(opts: {
  client?: SemanticClient;
  catalogDb?: string;
  profilesDir?: string;
  vectorsDb?: string;
}): Promise<{ embedded: number; kept: number; removed: number }> {
  const client = opts.client ?? campusClient;
  const { docs } = courseDocs(
    opts.catalogDb ?? CATALOG_DB,
    opts.profilesDir ?? COURSE_PROFILES_DIR,
  );
  const db = openVectors(opts.vectorsDb ?? COURSE_VECTORS_DB);
  try {
    const have = new Map(
      (
        db.prepare("SELECT key, hash FROM vec").all() as {
          key: string;
          hash: string;
        }[]
      ).map((r) => [r.key, r.hash]),
    );
    const todo = docs
      .map((d) => ({ key: d.key, text: embedText(d) }))
      .map((d) => ({ ...d, h: hash(d.text) }))
      .filter((d) => have.get(d.key) !== d.h);
    const put = db.prepare(
      "INSERT OR REPLACE INTO vec (key, hash, v) VALUES (?,?,?)",
    );
    // Batches under the campus cap (32k tokens summed per request).
    for (let i = 0; i < todo.length;) {
      const batch: typeof todo = [];
      let chars = 0;
      while (
        i < todo.length &&
        batch.length < 64 &&
        chars + todo[i].text.length <= 30_000
      ) {
        chars += todo[i].text.length;
        batch.push(todo[i++]);
      }
      const vecs = await client.embed(
        batch.map((b) => b.text),
        "doc",
      );
      db.transaction(() => {
        batch.forEach((b, j) =>
          put.run(
            b.key,
            b.h,
            Buffer.from(new Float32Array(unit(vecs[j])).buffer),
          ),
        );
      })();
    }
    const live = new Set(docs.map((d) => d.key));
    const gone = [...have.keys()].filter((k) => !live.has(k));
    const del = db.prepare("DELETE FROM vec WHERE key = ?");
    db.transaction(() => gone.forEach((k) => del.run(k)))();
    return {
      embedded: todo.length,
      kept: docs.length - todo.length,
      removed: gone.length,
    };
  } finally {
    db.close();
  }
}

function unit(v: number[]): number[] {
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}

let loaded: {
  file: string;
  mtime: number;
  vecs: Map<string, Float32Array>;
} | null = null;

function vectors(file: string): Map<string, Float32Array> {
  let mtime: number;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    return new Map();
  }
  if (loaded?.file === file && loaded.mtime === mtime) return loaded.vecs;
  const db = new Database(file, { readonly: true });
  try {
    const vecs = new Map<string, Float32Array>();
    for (const r of db.prepare("SELECT key, v FROM vec").all() as {
      key: string;
      v: Buffer;
    }[])
      vecs.set(
        r.key,
        new Float32Array(
          r.v.buffer,
          r.v.byteOffset,
          r.v.byteLength / 4,
        ).slice(),
      );
    loaded = { file, mtime, vecs };
    return vecs;
  } finally {
    db.close();
  }
}

// --- the search -----------------------------------------------------------

export interface SemanticHit extends CourseHit {
  /** The reranker's score (higher is closer), when it ran. */
  score?: number;
  /** Which searches proposed it; empty for a course listed only because it
   *  is in a small filtered set. */
  via: ("keyword" | "vector")[];
}

const CANDIDATES = 50;

export async function semanticSearch(opts: {
  query: string;
  kind: "vector" | "both";
  pool?: readonly string[];
  limit?: number;
  client?: SemanticClient;
  catalogDb?: string;
  profilesDir?: string;
  vectorsDb?: string;
}): Promise<{ results: SemanticHit[]; degraded?: string; pool_size?: number }> {
  const client = opts.client ?? campusClient;
  const catalogDb = opts.catalogDb ?? CATALOG_DB;
  const profilesDir = opts.profilesDir ?? COURSE_PROFILES_DIR;
  const limit = Math.max(1, opts.limit ?? 25);
  const pool = opts.pool ? new Set(opts.pool) : null;
  const small = !!pool && pool.size <= LIST_WHOLE_POOL;
  const notes: string[] = [];

  // Keyword candidates (and, for a small pool, the whole pool listed).
  const kw =
    opts.kind === "both"
      ? searchCourses({
          query: opts.query,
          ...(pool ? { pool: [...pool] } : {}),
          limit: CANDIDATES,
          catalogDb,
          profilesDir,
        })
      : null;

  // Vector candidates.
  const { docs, courses } = courseDocs(catalogDb, profilesDir);
  const byKey = new Map(docs.map((d) => [d.key, d]));
  const info = new Map(courses.map((c) => [c.code, c]));
  let vecRanked: string[] | null = null;
  try {
    const [q] = await client.embed([opts.query], "query");
    const qv = unit(q);
    const scored: { key: string; s: number }[] = [];
    for (const [key, v] of vectors(opts.vectorsDb ?? COURSE_VECTORS_DB)) {
      const d = byKey.get(key);
      if (!d || (pool && !pool.has(d.code))) continue;
      let s = 0;
      for (let i = 0; i < v.length; i++) s += v[i] * qv[i];
      scored.push({ key, s });
    }
    scored.sort((a, b) => b.s - a.s);
    vecRanked = scored
      .slice(0, small ? scored.length : CANDIDATES)
      .map((x) => x.key);
  } catch {
    if (opts.kind === "vector")
      throw new Error(
        "meaning-based search is unavailable (the campus embedding service did not answer); use kind keyword",
      );
    notes.push(
      "meaning-based search unavailable (campus embedding service did not answer): keyword only",
    );
  }

  // Candidates, with the searches that proposed each and fused ranks.
  const cand = new Map<
    string,
    { doc: CourseDoc; via: Set<"keyword" | "vector">; rrf: number }
  >();
  const add = (key: string, rank: number, via: "keyword" | "vector" | null) => {
    const doc = byKey.get(key);
    if (!doc) return;
    const c = cand.get(key) ?? { doc, via: new Set(), rrf: 0 };
    if (via) {
      c.via.add(via);
      c.rrf += 1 / (60 + rank);
    }
    cand.set(key, c);
  };
  kw?.results
    .filter((h) => h.match)
    .forEach((h, i) =>
      add(h.topic ? `${h.code}|${h.topic}` : h.code, i, "keyword"),
    );
  vecRanked?.forEach((k, i) => add(k, i, "vector"));
  // A small pool is judged whole: every course in it is a candidate.
  if (small)
    for (const code of pool!)
      if (byKey.has(code) && !cand.has(code)) add(code, CANDIDATES, null);

  let ordered = [...cand.values()].sort((a, b) => b.rrf - a.rrf);
  const scores = new Map<string, number>();
  if (ordered.length > 1) {
    try {
      const rr = await client.rerank(
        opts.query,
        ordered.map((c) => embedText(c.doc).slice(0, 2000)),
      );
      rr.forEach((r) => scores.set(ordered[r.index].doc.key, r.score));
      ordered = [...ordered].sort(
        (a, b) => (scores.get(b.doc.key) ?? 0) - (scores.get(a.doc.key) ?? 0),
      );
    } catch {
      notes.push("not reranked (campus reranker did not answer): fused order");
    }
  }

  const results = ordered
    .slice(0, small ? ordered.length : limit)
    .map((c): SemanticHit => {
      const row = info.get(c.doc.code);
      const desc = row?.description ?? "";
      return {
        code: c.doc.code,
        title: row?.title ?? null,
        credits: row?.credits ?? null,
        ...(c.doc.topic ? { topic: c.doc.topic } : {}),
        has_profile: !!row?.profiled,
        match: true,
        ...(desc
          ? { snippet: desc.length > 200 ? `${desc.slice(0, 199)}…` : desc }
          : {}),
        ...(scores.has(c.doc.key)
          ? { score: Number(scores.get(c.doc.key)!.toFixed(4)) }
          : {}),
        via: (["keyword", "vector"] as const).filter((v) => c.via.has(v)),
      };
    });
  return {
    results,
    ...(notes.length ? { degraded: notes.join("; ") } : {}),
    ...(pool ? { pool_size: pool.size } : {}),
  };
}
