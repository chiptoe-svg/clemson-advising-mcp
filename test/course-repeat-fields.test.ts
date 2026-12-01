// The repeat rule travels with course details on every course tool
// (Cob_advisor 2026-12-01): get-course, get-course-details, get-course-facts.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";

import { catalogFixtureDdl } from "./_catalog-fixture-ddl.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "advising-mcp-repeat-"));
process.env.STATE_DIR = TMP;
process.env.CATALOG_DB = path.join(TMP, "catalog.db");
{
  const cat = new Database(process.env.CATALOG_DB);
  cat.exec(catalogFixtureDdl("course"));
  const add = cat.prepare(
    "INSERT INTO course (code, subject, number, title, credits, description) VALUES (?,?,?,?,?,?)",
  );
  add.run(
    "GC 4900",
    "GC",
    "4900",
    "Special Topics",
    "3",
    "Special topics. May be repeated for a maximum of 18 credits, but only if different topics are covered.",
  );
  add.run("GC 3460", "GC", "3460", "Digital Imaging", "3", "Digital imaging.");
  cat.close();
}

const { getCourse } = await import("../src/mcp-tools/catalog.ts");
const { makeGetCourseDetails, makeGetCourseFacts } =
  await import("../src/mcp-tools/core-search.ts");
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const body = (res: CallToolResult) => {
  assert.equal(res.isError, undefined, JSON.stringify(res.content));
  return JSON.parse((res.content[0] as { text: string }).text);
};
const noDeps = {
  findCoreqs: () => [],
  getDependents: async () => ({ direct: [] }) as never,
};

function assertRepeat(b: Record<string, unknown>) {
  assert.equal(b.repeatable, "yes");
  assert.equal(b.repeat_max_credits, 18);
  assert.equal(b.repeat_max_times, null);
  assert.equal(b.repeat_different_topics, true);
  assert.equal(b.repeat_needs_consent, false);
  assert.match(String(b.repeat_text), /maximum of 18 credits/);
}

test("get-course carries the repeat fields", async () => {
  assertRepeat(body(await getCourse.handler({ course: "GC 4900" })));
  assert.equal(
    body(await getCourse.handler({ course: "GC 3460" })).repeatable,
    "no",
  );
});

test("get-course-details carries the repeat fields", async () => {
  assertRepeat(
    body(
      await makeGetCourseDetails(noDeps).handler({ course_code: "GC 4900" }),
    ),
  );
});

test("get-course-facts carries the repeat fields on each entry", async () => {
  const b = body(
    await makeGetCourseFacts({ findCoreqs: () => [] }).handler({
      courses: ["GC 4900", "GC 3460"],
    }),
  );
  assertRepeat(b.courses[0]);
  assert.equal(b.courses[1].repeatable, "no");
});
