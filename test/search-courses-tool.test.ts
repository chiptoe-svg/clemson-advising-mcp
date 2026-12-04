// search-courses (Chip, 2026-12-04): topic, plus three filters — the
// requirement a course must meet, the term it must be offered in, and open
// seats. Synthetic catalog; the requirement list and the term's sections are
// injected.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import Database from "better-sqlite3";

import { catalogFixtureDdl } from "./_catalog-fixture-ddl.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "advising-mcp-sc-"));
process.env.STATE_DIR = TMP;
process.env.CATALOG_DB = path.join(TMP, "catalog.db");
{
  const cat = new Database(process.env.CATALOG_DB);
  cat.exec(catalogFixtureDdl("course"));
  const add = cat.prepare(
    "INSERT INTO course (code, subject, number, title, credits, description) VALUES (?,?,?,?,?,?)",
  );
  add.run(
    "LARC 1160",
    "LARC",
    "1160",
    "History of Landscape Architecture",
    "3",
    "Landscape design through history.",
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
    "MUSC 2100",
    "MUSC",
    "2100",
    "Music Appreciation",
    "3",
    "Listening to music.",
  );
  add.run(
    "CE 4840",
    "CE",
    "4840",
    "Structural Design",
    "3",
    "Design of steel structures.",
  );
  cat.close();
}

const { makeSearchCourses } = await import("../src/mcp-tools/course-search.ts");
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const semanticCalls: unknown[] = [];
const tool = makeSearchCourses({
  semantic: async (o) => {
    semanticCalls.push(o);
    return {
      results: [
        {
          code: "LARC 1160",
          title: "History of Landscape Architecture",
          credits: "3",
          has_profile: false,
          match: true,
          score: 0.9,
          via: ["vector"],
        },
      ],
      degraded: "not reranked (test)",
    };
  },
  requirementPool: (area) =>
    area === "NONL"
      ? {
          courses: ["LARC 1160", "THEA 2790", "MUSC 2100"],
          source: "test list",
        }
      : null,
  offered: (term) =>
    term === "202701"
      ? new Map([
          ["THEA 2790", { sections: 2, open_sections: 0, open_seats: 0 }],
          ["LARC 1160", { sections: 1, open_sections: 1, open_seats: 12 }],
          ["CE 4840", { sections: 1, open_sections: 1, open_seats: 3 }],
        ])
      : null,
});
const body = (res: CallToolResult) => {
  assert.equal(res.isError, undefined, JSON.stringify(res.content));
  return JSON.parse((res.content[0] as { text: string }).text);
};
const codes = (b: { results: { code: string; match: boolean }[] }) =>
  b.results
    .filter((r) => r.match)
    .map((r) => r.code)
    .sort();

test("topic alone searches the whole catalog", async () => {
  const b = body(await tool.handler({ query: "design" }));
  assert.deepEqual(codes(b), ["CE 4840", "LARC 1160", "THEA 2790"]);
});

test("a requirement limits it to the courses that meet it", async () => {
  const b = body(
    await tool.handler({
      query: "design",
      requirement: "Arts and Humanities (Non-Literature)",
    }),
  );
  assert.deepEqual(codes(b), ["LARC 1160", "THEA 2790"]);
  assert.equal(b.requirement.area, "NONL");
  // A small requirement list is listed whole, the matches first.
  assert.equal(b.results.length, 3);
  assert.deepEqual(b.results[2], {
    code: "MUSC 2100",
    title: "Music Appreciation",
    credits: "3",
    has_profile: false,
    match: false,
    snippet: "Listening to music.",
  });
});

test("a term keeps only courses offered then, with their sections", async () => {
  const b = body(
    await tool.handler({
      query: "design",
      requirement: "NONL",
      term: "202701",
    }),
  );
  assert.deepEqual(codes(b), ["LARC 1160", "THEA 2790"]);
  const larc = b.results.find((r: { code: string }) => r.code === "LARC 1160");
  assert.deepEqual(larc.offered, {
    sections: 1,
    open_sections: 1,
    open_seats: 12,
  });
  assert.equal(b.term, "202701");
});

test("open seats keeps only courses with an open section", async () => {
  const b = body(
    await tool.handler({
      query: "design",
      requirement: "NONL",
      term: "202701",
      open_seats_only: true,
    }),
  );
  assert.deepEqual(codes(b), ["LARC 1160"]);
});

test("a requirement it cannot read is an error naming the ones it can", async () => {
  const r = (await tool.handler({
    query: "design",
    requirement: "GC Technical Elective",
  })) as CallToolResult;
  assert.equal(r.isError, true);
  assert.match(
    (r.content[0] as { text: string }).text,
    /Non-Literature.*courses/s,
  );
});

test("nothing to search by is an error", async () => {
  const r = (await tool.handler({ term: "202701" })) as CallToolResult;
  assert.equal(r.isError, true);
});

test("kind vector/both goes to the meaning-based search, with the filters as its pool", async () => {
  const b = body(
    await tool.handler({
      query: "design",
      requirement: "NONL",
      term: "202701",
      kind: "both",
    }),
  );
  const call = semanticCalls.at(-1) as {
    kind: string;
    pool: string[];
    query: string;
  };
  assert.equal(call.kind, "both");
  assert.deepEqual([...call.pool].sort(), ["LARC 1160", "THEA 2790"]);
  assert.equal(b.kind, "both");
  assert.equal(b.degraded, "not reranked (test)");
  assert.deepEqual(b.results[0].offered, {
    sections: 1,
    open_sections: 1,
    open_seats: 12,
  });
});

test("kind keyword is the default and never calls the meaning-based search", async () => {
  const before = semanticCalls.length;
  const b = body(await tool.handler({ query: "design" }));
  assert.equal(semanticCalls.length, before);
  assert.equal(b.kind, "keyword");
});

test("kind vector needs a query", async () => {
  const r = (await tool.handler({
    requirement: "NONL",
    kind: "vector",
  })) as CallToolResult;
  assert.equal(r.isError, true);
});
