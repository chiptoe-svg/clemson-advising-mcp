// The quality report over filed profiles: similarity by the embedding model
// (a stand-in here), reports kept in one file, stale ones dropped.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import Database from "better-sqlite3";

import { catalogFixtureDdl } from "./_catalog-fixture-ddl.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "advising-mcp-qc-"));
process.env.STATE_DIR = TMP;
const CATALOG = path.join(TMP, "catalog.db");
const DIR = path.join(TMP, "course-profiles");
const OUT = path.join(TMP, "quality.json");
fs.mkdirSync(DIR);
{
  const cat = new Database(CATALOG);
  cat.exec(catalogFixtureDdl("course"));
  cat
    .prepare(
      "INSERT INTO course (code, subject, number, title, credits, description) VALUES (?,?,?,?,?,?)",
    )
    .run(
      "GC 3500",
      "GC",
      "3500",
      "Graphic Communications Internship",
      "1",
      "Full-time supervised employment.",
    );
  cat.close();
}
const profile = (what: string) =>
  `# GC 3500: Graphic Communications Internship\n\nFall 2026 section 001.\n\n## A. Best guess\n\n### What the course is\n\n${what}\n\n### Likely outcomes\n\n1. x\n\n### How it is taught and graded\n\nx\n\n### Topics\n\nx\n`;
fs.writeFileSync(
  path.join(DIR, "GC-3500.md"),
  profile("A supervised internship."),
);

const { checkProfiles } = await import("../src/course-profile-check.ts");
// Same meaning when both mention supervision.
const fake = {
  async embed(texts: string[]) {
    return texts.map((t) => (/supervised/i.test(t) ? [1, 0] : [0, 1]));
  },
  async rerank() {
    return [];
  },
};
const where = { catalogDb: CATALOG, profilesDir: DIR, qualityFile: OUT };

test("a profile that reads like its course passes; the report is saved", async () => {
  const r = await checkProfiles({ client: fake, ...where });
  assert.deepEqual(r["GC-3500.md"].warnings, []);
  assert.equal(r["GC-3500.md"].similarity, 1);
  assert.ok(JSON.parse(fs.readFileSync(OUT, "utf8"))["GC-3500.md"]);
});

test("a profile about something else is flagged", async () => {
  fs.writeFileSync(
    path.join(DIR, "GC-3500.md"),
    profile("Watercolor painting of landscapes."),
  );
  const r = await checkProfiles({ client: fake, ...where });
  assert.match(
    r["GC-3500.md"].warnings.join(),
    /reads unlike the catalog's course/,
  );
});

test("with the embedding service down, similarity is reported as not checked", async () => {
  const down = {
    ...fake,
    async embed(): Promise<number[][]> {
      throw new Error("down");
    },
  };
  const r = await checkProfiles({ client: down, ...where });
  assert.match(r["GC-3500.md"].warnings.join(), /similarity not checked/);
});

test("a report for a profile no longer filed is dropped", async () => {
  fs.writeFileSync(OUT, JSON.stringify({ "GONE-1000.md": { warnings: [] } }));
  await checkProfiles({ client: fake, ...where });
  assert.equal(
    "GONE-1000.md" in JSON.parse(fs.readFileSync(OUT, "utf8")),
    false,
  );
});
