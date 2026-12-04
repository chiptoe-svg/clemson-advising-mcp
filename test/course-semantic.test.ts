// search-courses kind vector / both (Chip, 2026-12-04): meaning-based search
// with the campus embedding model, reranked by the campus reranker; keyword
// stays the default and the fallback. A stand-in client: "design" and
// "architecture" share a meaning, "music" another.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import Database from "better-sqlite3";

import { catalogFixtureDdl } from "./_catalog-fixture-ddl.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "advising-mcp-sem-"));
process.env.STATE_DIR = TMP;
const CATALOG = path.join(TMP, "catalog.db");
const PROFILES = path.join(TMP, "course-profiles");
const VECTORS = path.join(TMP, "course-embeddings.db");
fs.mkdirSync(PROFILES);
{
  const cat = new Database(CATALOG);
  cat.exec(catalogFixtureDdl("course"));
  const add = cat.prepare(
    "INSERT INTO course (code, subject, number, title, credits, description) VALUES (?,?,?,?,?,?)",
  );
  add.run(
    "THEA 2790",
    "THEA",
    "2790",
    "Theatre Practicum",
    "1",
    "Scenic design and construction.",
  );
  add.run(
    "AAH 1010",
    "AAH",
    "1010",
    "Survey of Art and Architectural History I",
    "3",
    "Painting, sculpture and architecture to 1400.",
  );
  add.run(
    "MUSC 2100",
    "MUSC",
    "2100",
    "Music Appreciation",
    "3",
    "Listening to music.",
  );
  cat.close();
}

const MEANINGS = [/design|architect|scenic/i, /music|listen/i, /paint|sculpt/i];
const calls = { embed: 0, rerank: 0 };
const fake = {
  async embed(texts: string[]) {
    calls.embed++;
    return texts.map((t) => MEANINGS.map((re) => (re.test(t) ? 1 : 0.01)));
  },
  async rerank(query: string, docs: string[]) {
    calls.rerank++;
    // Best: the most meanings shared with the query.
    const q = MEANINGS.map((re) => re.test(query));
    return docs
      .map((d, index) => ({
        index,
        score:
          MEANINGS.filter((re, i) => q[i] && re.test(d)).length +
          (/scenic/i.test(d) ? 0.5 : 0),
      }))
      .sort((a, b) => b.score - a.score);
  },
};
const down = {
  async embed(): Promise<number[][]> {
    throw new Error("connect ECONNREFUSED");
  },
  async rerank(): Promise<{ index: number; score: number }[]> {
    throw new Error("connect ECONNREFUSED");
  },
};

const { refreshEmbeddings, semanticSearch } =
  await import("../src/course-semantic.ts");
const where = { catalogDb: CATALOG, profilesDir: PROFILES, vectorsDb: VECTORS };

test("vectors are built once, then only for what changed", async () => {
  const first = await refreshEmbeddings({ client: fake, ...where });
  assert.deepEqual(first, { embedded: 3, kept: 0, removed: 0 });
  const again = await refreshEmbeddings({ client: fake, ...where });
  assert.deepEqual(again, { embedded: 0, kept: 3, removed: 0 });
});

test("vector finds by meaning what the words miss; the reranker orders it", async () => {
  const r = await semanticSearch({
    query: "design",
    kind: "vector",
    client: fake,
    ...where,
  });
  // Nearest first; the weakest still comes back, last — ranked, not cut.
  assert.deepEqual(
    r.results.map((h) => h.code),
    ["THEA 2790", "AAH 1010", "MUSC 2100"],
  );
  assert.ok(r.results.every((h) => typeof h.score === "number"));
  assert.equal(r.degraded, undefined);
});

test("both: keyword and vector candidates together, reranked", async () => {
  const r = await semanticSearch({
    query: "design",
    kind: "both",
    client: fake,
    ...where,
  });
  assert.deepEqual(
    r.results.map((h) => h.code),
    ["THEA 2790", "AAH 1010", "MUSC 2100"],
  );
  assert.deepEqual(r.results[0].via, ["keyword", "vector"]);
  assert.deepEqual(r.results[1].via, ["vector"]);
});

test("a small pool is reranked whole", async () => {
  const r = await semanticSearch({
    query: "design",
    kind: "both",
    pool: ["MUSC 2100", "AAH 1010", "THEA 2790"],
    client: fake,
    ...where,
  });
  assert.deepEqual(
    r.results.map((h) => h.code),
    ["THEA 2790", "AAH 1010", "MUSC 2100"],
  );
});

test("embedding service down: both falls back to keyword and says so", async () => {
  const r = await semanticSearch({
    query: "design",
    kind: "both",
    client: down,
    ...where,
  });
  assert.deepEqual(
    r.results.map((h) => h.code),
    ["THEA 2790"],
  );
  assert.match(r.degraded!, /keyword only/);
});

test("embedding service down: vector is an error naming the outage", async () => {
  await assert.rejects(
    semanticSearch({ query: "design", kind: "vector", client: down, ...where }),
    /meaning-based search is unavailable/,
  );
});

test("reranker down: results still come back, in fused order, and say so", async () => {
  const half = { embed: fake.embed, rerank: down.rerank };
  const r = await semanticSearch({
    query: "design",
    kind: "both",
    client: half,
    ...where,
  });
  assert.deepEqual(
    r.results.map((h) => h.code),
    ["THEA 2790", "AAH 1010", "MUSC 2100"],
  );
  assert.match(r.degraded!, /not reranked/);
});

test("the reranker's scores decide the order, not the vector ranks", async () => {
  // A reranker that prefers what the vectors liked least.
  const contrary = {
    embed: fake.embed,
    async rerank(_q: string, docs: string[]) {
      return docs.map((_, index) => ({ index, score: index }));
    },
  };
  const r = await semanticSearch({
    query: "design",
    kind: "vector",
    client: contrary,
    ...where,
  });
  assert.deepEqual(
    r.results.map((h) => h.code),
    ["MUSC 2100", "AAH 1010", "THEA 2790"],
  );
  assert.deepEqual(
    r.results.map((h) => h.score),
    [2, 1, 0],
  );
});
