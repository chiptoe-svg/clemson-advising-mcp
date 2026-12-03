// Course profiles (Chip, 2026-12-02): a syllabus-derived .md per course,
// ingested whole and served in parts. Synthetic profiles only: real ones are
// internal and stay in state/.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  checkProfile,
  courseProfile,
  ingestCourseProfiles,
  parseCourseProfile,
} from "../src/course-profiles.ts";

const PROFILE = `# ZZZ 3010: Test Course

Best guess from 3 section syllabi (Fall 2026), 2 distinct texts.

## A. Best guess

### What the course is

A made-up course for tests.

### Likely outcomes

1. **Explaining things.** Dimension: Understand.

### How it is taught and graded

Exams mostly.

### Where sections differ

- Section 001 uses exams only.

### What students are expected to bring

A calculator.

## B. Capture focus

### Work to collect

| Outcome | Work |
| --- | --- |
| Explaining | Test 1 |

### Questions for the instructor

1. Why?

## C. Supporting detail

### Course description

> Official words.

### Sources

| Sections | Text |
| --- | --- |
| 001 | A |

### Objectives

- One objective.

### Topics

Topic list.

### Graded work

Exams 100%. ${"Three exams cover the chapters in order; each exam is multiple choice and short answer. ".repeat(20)}

### A heading nobody planned

Still kept.

### Appendix: Fall 2026 section 001

\`\`\`text
Mon 8/24 Chapter 1
\`\`\`
`;

test("a profile splits into parts by heading keyword", () => {
  const p = parseCourseProfile(PROFILE);
  assert.equal(p.code, "ZZZ 3010");
  assert.equal(p.title, "Test Course");
  assert.equal(
    p.basis,
    "Best guess from 3 section syllabi (Fall 2026), 2 distinct texts.",
  );
  assert.equal(p.parts.summary, "A made-up course for tests.");
  assert.match(
    p.parts.grading!,
    /### How it is taught and graded\n\nExams mostly\./,
  );
  assert.match(p.parts.grading!, /### Graded work\n\nExams 100%\./);
  assert.match(p.parts.sections!, /### Sources/);
  assert.match(
    p.parts.capture!,
    /### Work to collect[\s\S]*### Questions for the instructor/,
  );
  assert.match(p.parts.catalog_text!, /Official words/);
  assert.match(p.parts.schedule!, /Mon 8\/24 Chapter 1/);
  assert.match(p.parts.topics!, /### Objectives[\s\S]*### Topics/);
});

test("a heading no part claims is kept, under other", () => {
  const p = parseCourseProfile(PROFILE);
  assert.match(p.parts.other!, /### A heading nobody planned\n\nStill kept\./);
});

/** Catalog entries the ingest checks against. */
const catalog = (...codes: string[]) =>
  new Map(
    codes.map((c) => [
      c,
      { title: "Test Course", description: "Official words." },
    ]),
  );

const dirs = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cprof-"));
  const src = path.join(root, "src");
  const dest = path.join(root, "dest");
  fs.mkdirSync(src);
  return { src, dest };
};
const OLD = Date.now() - 10 * 60 * 1000;
const put = (dir: string, name: string, body: string, mtime = OLD) => {
  const f = path.join(dir, name);
  fs.writeFileSync(f, body);
  fs.utimesSync(f, mtime / 1000, mtime / 1000);
};

test("ingest takes only files named by course code, for catalog courses", () => {
  const { src, dest } = dirs();
  put(src, "ZZZ-3010-representative-syllabus.md", PROFILE);
  put(src, "collection-notes.md", "# notes");
  put(
    src,
    "QQQ-1000-representative-syllabus.md",
    PROFILE.replace("ZZZ 3010", "QQQ 1000"),
  );
  put(src, "ZZZ-4000-representative-syllabus.md", PROFILE); // title says 3010
  const r = ingestCourseProfiles({
    srcDir: src,
    destDir: dest,
    known: catalog("ZZZ 3010", "ZZZ 4000"),
  });
  assert.deepEqual(r.filed, ["ZZZ 3010"]);
  assert.deepEqual(r.ignored, ["collection-notes.md"]);
  assert.equal(r.rejected.length, 2);
  assert.match(r.rejected.join("\n"), /QQQ 1000.*not in the catalog/);
  assert.match(r.rejected.join("\n"), /ZZZ-4000.*title names ZZZ 3010/);
  assert.equal(
    fs.readFileSync(path.join(dest, "ZZZ-3010.md"), "utf8"),
    PROFILE,
  );
});

test("ingest leaves a file still being written for the next run", () => {
  const { src, dest } = dirs();
  put(src, "ZZZ-3010-representative-syllabus.md", PROFILE, Date.now());
  const r = ingestCourseProfiles({
    srcDir: src,
    destDir: dest,
    known: catalog("ZZZ 3010"),
  });
  assert.deepEqual(r.filed, []);
  assert.deepEqual(r.waiting, ["ZZZ-3010-representative-syllabus.md"]);
});

test("a changed profile replaces the old one, which is archived; an unchanged one is skipped", () => {
  const { src, dest } = dirs();
  const known = catalog("ZZZ 3010");
  put(src, "ZZZ-3010-representative-syllabus.md", PROFILE);
  ingestCourseProfiles({ srcDir: src, destDir: dest, known });
  const again = ingestCourseProfiles({ srcDir: src, destDir: dest, known });
  assert.deepEqual(again.unchanged, ["ZZZ 3010"]);

  const v2 = PROFILE.replace("A made-up course", "A revised course");
  put(src, "ZZZ-3010-representative-syllabus.md", v2);
  const r = ingestCourseProfiles({ srcDir: src, destDir: dest, known });
  assert.deepEqual(r.filed, ["ZZZ 3010"]);
  assert.equal(fs.readFileSync(path.join(dest, "ZZZ-3010.md"), "utf8"), v2);
  const archived = fs.readdirSync(path.join(dest, "archive"));
  assert.equal(archived.length, 1);
  assert.equal(
    fs.readFileSync(path.join(dest, "archive", archived[0]), "utf8"),
    PROFILE,
  );
});

test("served: basis and summary always, other parts on request", () => {
  const { src, dest } = dirs();
  put(src, "ZZZ-3010-representative-syllabus.md", PROFILE);
  ingestCourseProfiles({
    srcDir: src,
    destDir: dest,
    known: catalog("ZZZ 3010"),
  });

  const plain = courseProfile("ZZZ 3010", [], dest)!;
  assert.equal(
    plain.basis,
    "Best guess from 3 section syllabi (Fall 2026), 2 distinct texts.",
  );
  assert.equal(plain.summary, "A made-up course for tests.");
  assert.equal("grading" in plain, false);
  assert.deepEqual(plain.more, [
    "outcomes",
    "grading",
    "sections",
    "expectations",
    "topics",
    "catalog_text",
    "schedule",
    "capture",
    "other",
  ]);

  const some = courseProfile("zzz3010", ["grading", "schedule"], dest)!;
  assert.match(some.grading!, /Exams mostly/);
  assert.match(some.schedule!, /Chapter 1/);
  assert.equal("capture" in some, false);
  assert.deepEqual(some.more, [
    "outcomes",
    "sections",
    "expectations",
    "topics",
    "catalog_text",
    "capture",
    "other",
  ]);

  const all = courseProfile("ZZZ 3010", ["all"], dest)!;
  assert.ok(all.capture && all.other && all.outcomes);
  assert.equal("more" in all, false);

  assert.equal(courseProfile("ZZZ 9999", [], dest), null);
});

// --- quality check (Chip, 2026-12-02) -----------------------------------------
const ENTRY = { title: "Test Course", description: "Official words." };
const check = (md: string, others: string[] = []) =>
  checkProfile(md, ENTRY, others.map(parseCourseProfile));

test("a sound profile passes with nothing to report", () => {
  assert.deepEqual(check(PROFILE), { hold: [], warn: [] });
});

test("missing core parts hold the profile", () => {
  const noSummary = PROFILE.replace(
    /### What the course is\n\nA made-up course for tests\.\n/,
    "",
  );
  assert.match(check(noSummary).hold.join(), /summary/);
  const noOutcomes = PROFILE.replace(
    /### Likely outcomes[\s\S]*?(?=### How)/,
    "",
  );
  assert.match(check(noOutcomes).hold.join(), /outcomes/);
  const noBasis = PROFILE.replace(/Best guess from .*\n/, "");
  assert.match(check(noBasis).hold.join(), /basis/);
});

test("an empty section or an unclosed code block holds the profile", () => {
  assert.match(
    check(PROFILE.replace("A calculator.", "")).hold.join(),
    /empty section "What students are expected to bring"/,
  );
  const cut = PROFILE.slice(0, PROFILE.lastIndexOf("```"));
  assert.match(check(cut).hold.join(), /unclosed code block/);
});

test("template leftovers hold the profile, but TBD in a printed schedule is real content", () => {
  assert.match(
    check(
      PROFILE.replace("Exams mostly.", "Exams mostly. [insert weights]"),
    ).hold.join(),
    /template text/,
  );
  assert.deepEqual(
    check(PROFILE.replace("Mon 8/24 Chapter 1", "Mon 8/24 Readings TBD; TODO list due")).hold,
    [],
  );
});

test("a title with no word of the catalog's holds the profile", () => {
  const r = check(
    PROFILE.replace("# ZZZ 3010: Test Course", "# ZZZ 3010: Organic Chemistry"),
  );
  assert.match(r.hold.join(), /title "Organic Chemistry".*"Test Course"/);
});

test("a tiny file holds the profile", () => {
  assert.match(
    check("# ZZZ 3010: Test Course\n\nBest guess from 1.\n").hold.join(),
    /short/,
  );
});

test("catalog wording that differs is a warning, not a hold", () => {
  const r = checkProfile(
    PROFILE,
    { title: "Test Course", description: "Newer words entirely." },
    [],
  );
  assert.deepEqual(r.hold, []);
  assert.match(r.warn.join(), /catalog description/);
});

test("near-duplicate outcomes or schedule of another course are a warning naming it", () => {
  const twin = PROFILE.replace("# ZZZ 3010", "# ZZZ 4010");
  const r = check(PROFILE, [twin]);
  assert.deepEqual(r.hold, []);
  assert.match(r.warn.join(), /ZZZ 4010/);
});

test("a held profile is set aside with its reasons, and a filed good version keeps serving", () => {
  const { src, dest } = dirs();
  const known = catalog("ZZZ 3010");
  put(src, "ZZZ-3010-representative-syllabus.md", PROFILE);
  ingestCourseProfiles({ srcDir: src, destDir: dest, known });

  const broken = PROFILE.replace("A calculator.", "");
  put(src, "ZZZ-3010-representative-syllabus.md", broken);
  const r = ingestCourseProfiles({ srcDir: src, destDir: dest, known });
  assert.deepEqual(r.filed, []);
  assert.equal(r.held.length, 1);
  assert.match(r.held[0], /ZZZ 3010: .*empty section/);
  assert.equal(
    fs.readFileSync(path.join(dest, "ZZZ-3010.md"), "utf8"),
    PROFILE,
  );
  assert.equal(
    fs.readFileSync(path.join(dest, "held", "ZZZ-3010.md"), "utf8"),
    broken,
  );
  assert.match(
    fs.readFileSync(path.join(dest, "held", "ZZZ-3010.reasons.txt"), "utf8"),
    /empty section/,
  );

  // Fixed at the source: filed, and the held copy is cleared.
  put(
    src,
    "ZZZ-3010-representative-syllabus.md",
    PROFILE.replace("A calculator.", "A ruler."),
  );
  const fixed = ingestCourseProfiles({ srcDir: src, destDir: dest, known });
  assert.deepEqual(fixed.filed, ["ZZZ 3010"]);
  assert.equal(fs.existsSync(path.join(dest, "held", "ZZZ-3010.md")), false);
});

test("every run writes a report of each profile's status and warnings", () => {
  const { src, dest } = dirs();
  put(src, "ZZZ-3010-representative-syllabus.md", PROFILE);
  ingestCourseProfiles({
    srcDir: src,
    destDir: dest,
    known: new Map([
      ["ZZZ 3010", { title: "Test Course", description: "Newer words." }],
    ]),
  });
  const report = JSON.parse(
    fs.readFileSync(path.join(dest, "qc-report.json"), "utf8"),
  );
  assert.equal(report.profiles["ZZZ 3010"].status, "filed");
  assert.match(report.profiles["ZZZ 3010"].warn.join(), /catalog description/);
});
