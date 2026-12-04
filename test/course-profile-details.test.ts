// get-course-details serves a course's profile (Chip, 2026-12-02): its
// summary always, other parts by `include`. Synthetic profile only.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";

import { catalogFixtureDdl } from "./_catalog-fixture-ddl.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "advising-mcp-profile-"));
process.env.STATE_DIR = TMP;
process.env.CATALOG_DB = path.join(TMP, "catalog.db");
{
  const cat = new Database(process.env.CATALOG_DB);
  cat.exec(catalogFixtureDdl("course"));
  const add = cat.prepare(
    "INSERT INTO course (code, subject, number, title, credits, description) VALUES (?,?,?,?,?,?)",
  );
  add.run("GC 4900", "GC", "4900", "Special Topics", "3", "Special topics.");
  add.run("GC 3460", "GC", "3460", "Digital Imaging", "3", "Digital imaging.");
  add.run("GC 3400", "GC", "3400", "Screen Printing", "3", "Screen printing.");
  cat.close();
}
fs.mkdirSync(path.join(TMP, "course-profiles"));
fs.writeFileSync(
  path.join(TMP, "course-profiles", "GC-3400.md"),
  `# GC 3400: Screen Printing

Best guess from 2 section syllabi (Fall 2026), 1 distinct text.

## A. Best guess

### What the course is

A printing course.

### How it is taught and graded

Projects.

## B. Capture focus

### Work to collect

Project 1.
`,
);

// GC 4900 is a special-project course: one profile per topic.
for (const [slug, title] of [
  ["analog-photography", "Special Topics: Analog Photography"],
  ["outreach-and-recruitment", "Outreach and Recruitment"],
])
  fs.writeFileSync(
    path.join(TMP, "course-profiles", `GC-4900--${slug}.md`),
    `# GC 4900: ${title}\n\nCourse profile from the GC curriculum tool capture (2026-10-15).\n\n## A. Best guess\n\n### What the course is\n\nAbout ${title}.\n`,
  );

const { makeGetCourseDetails } =
  await import("../src/mcp-tools/core-search.ts");
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const tool = makeGetCourseDetails({
  findCoreqs: () => [],
  getDependents: async () => ({ direct: [] }) as never,
});
const body = (res: CallToolResult) => {
  assert.equal(res.isError, undefined, JSON.stringify(res.content));
  return JSON.parse((res.content[0] as { text: string }).text);
};

test("a course with a profile carries its summary by default", async () => {
  const b = body(await tool.handler({ course_code: "GC 3400" }));
  assert.equal(b.profile.summary, "A printing course.");
  assert.equal("basis" in b.profile, false);
  assert.equal("grading" in b.profile, false);
  assert.deepEqual(b.profile.more, ["grading", "capture"]);
});

test("include adds the parts asked for", async () => {
  const b = body(
    await tool.handler({ course_code: "GC 3400", include: ["capture"] }),
  );
  assert.match(b.profile.capture, /Project 1/);
  assert.equal("grading" in b.profile, false);
});

test("a course without a profile has no profile field", async () => {
  const b = body(await tool.handler({ course_code: "GC 3460" }));
  assert.equal("profile" in b, false);
});

test("an unknown include value is an error naming the parts", async () => {
  const r = (await tool.handler({
    course_code: "GC 4900",
    include: ["gradin"],
  })) as CallToolResult;
  assert.equal(r.isError, true);
  assert.match((r.content[0] as { text: string }).text, /outcomes, grading/);
});

test("a special-project course serves each topic's profile by title", async () => {
  const b = body(await tool.handler({ course_code: "GC 4900" }));
  assert.deepEqual(
    b.profile.by_topic.map((t: { title: string }) => t.title),
    ["Outreach and Recruitment", "Special Topics: Analog Photography"],
  );
  const one = body(
    await tool.handler({ course_code: "GC 4900", topic: "Analog Photography" }),
  );
  assert.equal(one.profile.by_topic.length, 1);
  assert.match(one.profile.by_topic[0].summary, /Analog Photography/);
});
