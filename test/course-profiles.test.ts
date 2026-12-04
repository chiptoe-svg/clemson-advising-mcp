// Course profiles (Chip, 2026-12-02): a syllabus-derived .md per course,
// ingested whole and served in parts. Synthetic profiles only: real ones are
// internal and stay in state/.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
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

Exams 100%.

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
    known: new Set(["ZZZ 3010", "ZZZ 4000"]),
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
    known: new Set(["ZZZ 3010"]),
  });
  assert.deepEqual(r.filed, []);
  assert.deepEqual(r.waiting, ["ZZZ-3010-representative-syllabus.md"]);
});

test("a changed profile replaces the old one, which is archived; an unchanged one is skipped", () => {
  const { src, dest } = dirs();
  const known = new Set(["ZZZ 3010"]);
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

test("served: summary always, other parts on request", () => {
  const { src, dest } = dirs();
  put(src, "ZZZ-3010-representative-syllabus.md", PROFILE);
  ingestCourseProfiles({
    srcDir: src,
    destDir: dest,
    known: new Set(["ZZZ 3010"]),
  });

  const plain = courseProfile("ZZZ 3010", [], dest)!;
  assert.equal("basis" in plain, false);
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

test("an empty section is left out, not served empty", () => {
  const p = parseCourseProfile(PROFILE.replace("A calculator.", ""));
  assert.equal("expectations" in p.parts, false);
});

test("template leftovers are stripped from what is served, not from the schedule", () => {
  const { src, dest } = dirs();
  const messy = PROFILE.replace(
    "Exams mostly.",
    "Exams mostly [insert weights here]. TODO: confirm {{section}} totals.\nLorem ipsum dolor sit amet.",
  ).replace("Mon 8/24 Chapter 1", "Mon 8/24 Chapter 1; TODO list due");
  put(src, "ZZZ-3010-representative-syllabus.md", messy);
  ingestCourseProfiles({
    srcDir: src,
    destDir: dest,
    known: new Set(["ZZZ 3010"]),
  });
  const p = courseProfile("ZZZ 3010", ["grading", "schedule"], dest)!;
  assert.match(p.grading!, /Exams mostly\. confirm totals\./);
  assert.doesNotMatch(p.grading!, /insert|\{\{|TODO|Lorem/i);
  assert.match(p.schedule!, /TODO list due/);
  // The filed file is kept as written.
  assert.equal(fs.readFileSync(path.join(dest, "ZZZ-3010.md"), "utf8"), messy);
});

test("with doneDir, a syllabus is moved there once its profile is on file", () => {
  const { src, dest } = dirs();
  const done = path.join(src, "ingested");
  put(src, "ZZZ-3010-representative-syllabus.md", PROFILE);
  put(src, "ZZZ-4000-representative-syllabus.md", PROFILE); // rejected
  put(src, "ZZZ-5000-representative-syllabus.md", PROFILE, Date.now()); // waiting
  put(src, "collection-notes.md", "notes");
  const r = ingestCourseProfiles({
    srcDir: src,
    destDir: dest,
    doneDir: done,
    known: new Set(["ZZZ 3010", "ZZZ 4000", "ZZZ 5000"]),
  });
  assert.deepEqual(r.filed, ["ZZZ 3010"]);
  assert.deepEqual(r.moved, ["ZZZ-3010-representative-syllabus.md"]);
  assert.equal(
    fs.readFileSync(
      path.join(done, "ZZZ-3010-representative-syllabus.md"),
      "utf8",
    ),
    PROFILE,
  );
  assert.equal(
    fs.readFileSync(path.join(dest, "ZZZ-3010.md"), "utf8"),
    PROFILE,
  );
  // Rejected, still-being-written and unrelated files stay to be seen.
  assert.deepEqual(
    fs
      .readdirSync(src)
      .filter((f) => f.endsWith(".md"))
      .sort(),
    [
      "ZZZ-4000-representative-syllabus.md",
      "ZZZ-5000-representative-syllabus.md",
      "collection-notes.md",
    ],
  );
});

test("with doneDir, an already-filed unchanged syllabus is moved too", () => {
  const { src, dest } = dirs();
  const known = new Set(["ZZZ 3010"]);
  put(src, "ZZZ-3010-representative-syllabus.md", PROFILE);
  ingestCourseProfiles({ srcDir: src, destDir: dest, known });
  const r = ingestCourseProfiles({
    srcDir: src,
    destDir: dest,
    doneDir: path.join(src, "ingested"),
    known,
  });
  assert.deepEqual(r.unchanged, ["ZZZ 3010"]);
  assert.deepEqual(r.moved, ["ZZZ-3010-representative-syllabus.md"]);
});

test("doneDir never overwrites: a name already there keeps its file, the new one is stamped", () => {
  const { src, dest } = dirs();
  const done = path.join(src, "ingested");
  fs.mkdirSync(done);
  put(done, "ZZZ-3010-representative-syllabus.md", "an older version");
  put(src, "ZZZ-3010-representative-syllabus.md", PROFILE);
  ingestCourseProfiles({
    srcDir: src,
    destDir: dest,
    doneDir: done,
    known: new Set(["ZZZ 3010"]),
  });
  const files = fs.readdirSync(done).sort();
  assert.equal(files.length, 2);
  assert.equal(
    fs.readFileSync(
      path.join(done, "ZZZ-3010-representative-syllabus.md"),
      "utf8",
    ),
    "an older version",
  );
  const stamped = files.find(
    (f) => f !== "ZZZ-3010-representative-syllabus.md",
  )!;
  assert.match(stamped, /^ZZZ-3010-representative-syllabus\..+\.md$/);
  assert.equal(fs.readFileSync(path.join(done, stamped), "utf8"), PROFILE);
});

test("a move that fails leaves that syllabus where it is and the run goes on", () => {
  const { src, dest } = dirs();
  const done = path.join(src, "ingested");
  fs.writeFileSync(done, "not a folder");
  put(src, "ZZZ-3010-representative-syllabus.md", PROFILE);
  put(
    src,
    "ZZZ-4000-representative-syllabus.md",
    PROFILE.replace("ZZZ 3010", "ZZZ 4000"),
  );
  const r = ingestCourseProfiles({
    srcDir: src,
    destDir: dest,
    doneDir: done,
    known: new Set(["ZZZ 3010", "ZZZ 4000"]),
  });
  assert.deepEqual(r.filed, ["ZZZ 3010", "ZZZ 4000"]);
  assert.deepEqual(r.moved, []);
  assert.equal(r.notMoved.length, 2);
  assert.ok(
    fs.existsSync(path.join(src, "ZZZ-3010-representative-syllabus.md")),
  );
});

test("a syllabus saved again as it is moved stays, to be filed next run", () => {
  const { src, dest } = dirs();
  const done = path.join(src, "ingested");
  const file = path.join(src, "ZZZ-3010-representative-syllabus.md");
  put(src, "ZZZ-3010-representative-syllabus.md", PROFILE);
  const link = fs.linkSync;
  // An editor's save lands between the check and the link.
  fs.linkSync = ((a: fs.PathLike, b: fs.PathLike) => {
    fs.writeFileSync(`${file}.new`, "version 2");
    fs.renameSync(`${file}.new`, file);
    return link(a, b);
  }) as typeof fs.linkSync;
  try {
    ingestCourseProfiles({
      srcDir: src,
      destDir: dest,
      doneDir: done,
      known: new Set(["ZZZ 3010"]),
    });
  } finally {
    fs.linkSync = link;
  }
  assert.equal(fs.readFileSync(file, "utf8"), "version 2");
  assert.deepEqual(fs.existsSync(done) ? fs.readdirSync(done) : [], []);
});

const CAPTURED = PROFILE.replace(
  "Best guess from 3 section syllabi (Fall 2026), 2 distinct texts.",
  "Course profile from the GC curriculum tool capture (instructor, 2026-10-07).",
);

test("a curriculum-tool profile replaces a syllabus draft", () => {
  const { src, dest } = dirs();
  const known = new Set(["ZZZ 3010"]);
  put(src, "ZZZ-3010-representative-syllabus.md", PROFILE);
  ingestCourseProfiles({ srcDir: src, destDir: dest, known });
  put(src, "ZZZ-3010-curriculum-capture.md", CAPTURED);
  fs.rmSync(path.join(src, "ZZZ-3010-representative-syllabus.md"));
  const r = ingestCourseProfiles({ srcDir: src, destDir: dest, known });
  assert.deepEqual(r.filed, ["ZZZ 3010"]);
  assert.equal(
    fs.readFileSync(path.join(dest, "ZZZ-3010.md"), "utf8"),
    CAPTURED,
  );
});

test("a syllabus draft never replaces a curriculum-tool profile", () => {
  const { src, dest } = dirs();
  const known = new Set(["ZZZ 3010"]);
  put(src, "ZZZ-3010-curriculum-capture.md", CAPTURED);
  ingestCourseProfiles({ srcDir: src, destDir: dest, known });
  fs.rmSync(path.join(src, "ZZZ-3010-curriculum-capture.md"));
  put(src, "ZZZ-3010-representative-syllabus.md", PROFILE);
  const r = ingestCourseProfiles({ srcDir: src, destDir: dest, known });
  assert.deepEqual(r.filed, []);
  assert.match(
    r.rejected.join("\n"),
    /ZZZ-3010-representative-syllabus.md: a curriculum-tool profile is on file/,
  );
  assert.equal(
    fs.readFileSync(path.join(dest, "ZZZ-3010.md"), "utf8"),
    CAPTURED,
  );
});

// Special-project courses (GC 1990, 2990, 3990, 4900, 4990) are different
// courses under one code: each topic keeps its own profile, by title (Chip,
// 2026-12-04).
const topic = (title: string, what: string) =>
  PROFILE.replace("# ZZZ 3010: Test Course", `# GC 4900: ${title}`)
    .replace(
      "Best guess from 3 section syllabi (Fall 2026), 2 distinct texts.",
      "Course profile from the GC curriculum tool capture (2026-10-15).",
    )
    .replace("A made-up course for tests.", what);

test("each topic of a special-project course is filed and served on its own", () => {
  const { src, dest } = dirs();
  const known = new Set(["GC 4900"]);
  put(
    src,
    "GC-4900-analog-photography-curriculum-capture.md",
    topic("Special Topics: Analog Photography", "Film cameras."),
  );
  put(
    src,
    "GC-4900-outreach-curriculum-capture.md",
    topic("Outreach and Recruitment", "Recruiting events."),
  );
  const r = ingestCourseProfiles({ srcDir: src, destDir: dest, known });
  assert.deepEqual(r.filed, [
    "GC 4900: Special Topics: Analog Photography",
    "GC 4900: Outreach and Recruitment",
  ]);
  const all = courseProfile("GC 4900", [], dest)!;
  assert.deepEqual(
    all.by_topic!.map((t) => t.title),
    ["Outreach and Recruitment", "Special Topics: Analog Photography"],
  );
  assert.match(all.by_topic![1].summary!, /Film cameras/);
  assert.equal(all.summary, undefined);
  // A Banner section title picks its topic.
  const one = courseProfile("GC 4900", ["grading"], dest, {
    topic: "Analog Photography",
  })!;
  assert.deepEqual(
    one.by_topic!.map((t) => t.title),
    ["Special Topics: Analog Photography"],
  );
  assert.match(one.by_topic![0].grading!, /Exams mostly/);
  assert.equal(
    courseProfile("GC 4900", [], dest, { topic: "Underwater Basket Weaving" })!
      .by_topic!.length,
    0,
  );
});

test("a special-project profile without a topic title is the whole course's", () => {
  const { src, dest } = dirs();
  put(
    src,
    "GC-4900-x-curriculum-capture.md",
    topic("", "No title.").replace("# GC 4900: ", "# GC 4900"),
  );
  const r = ingestCourseProfiles({
    srcDir: src,
    destDir: dest,
    known: new Set(["GC 4900"]),
  });
  assert.deepEqual(r.filed, ["GC 4900"]);
  assert.ok(fs.existsSync(path.join(dest, "GC-4900.md")));
});

// Any topics course by its catalog title (Chip, 2026-12-04: "treat MKT 4950
// like GC 4900 ... many sections will have alternative names").
const TITLES = new Map([
  ["ZZZ 4950", "Selected Topics in Testing"],
  ["ZZZ 3010", "Test Course"],
]);
const titled = (head: string) =>
  PROFILE.replace("# ZZZ 3010: Test Course", head);

test("a topics course by its catalog title files each named topic on its own", () => {
  const { src, dest } = dirs();
  put(
    src,
    "ZZZ-4950-a-representative-syllabus.md",
    titled("# ZZZ 4950: Applied Selling II"),
  );
  put(
    src,
    "ZZZ-4950-b-representative-syllabus.md",
    titled("# ZZZ 4950: Proactive Selling"),
  );
  const r = ingestCourseProfiles({
    srcDir: src,
    destDir: dest,
    known: new Set(TITLES.keys()),
    titles: TITLES,
  });
  assert.deepEqual(r.filed, [
    "ZZZ 4950: Applied Selling II",
    "ZZZ 4950: Proactive Selling",
  ]);
  const p = courseProfile("ZZZ 4950", [], dest)!;
  assert.deepEqual(
    p.by_topic!.map((t) => t.title),
    ["Applied Selling II", "Proactive Selling"],
  );
  const one = courseProfile("ZZZ 4950", [], dest, {
    topic: "Proactive Selling",
  })!;
  assert.deepEqual(
    one.by_topic!.map((t) => t.title),
    ["Proactive Selling"],
  );
});

test("a topics course's profile titled only with the generic name is the whole course's", () => {
  const { src, dest } = dirs();
  put(
    src,
    "ZZZ-4950-representative-syllabus.md",
    titled("# ZZZ 4950: Selected Topics"),
  );
  const r = ingestCourseProfiles({
    srcDir: src,
    destDir: dest,
    known: new Set(TITLES.keys()),
    titles: TITLES,
  });
  assert.deepEqual(r.filed, ["ZZZ 4950"]);
  assert.ok(fs.existsSync(path.join(dest, "ZZZ-4950.md")));
});

test("a course with a whole-course profile and topic profiles serves both", () => {
  const { src, dest } = dirs();
  put(
    src,
    "ZZZ-4950-representative-syllabus.md",
    titled("# ZZZ 4950: Selected Topics"),
  );
  put(
    src,
    "ZZZ-4950-b-representative-syllabus.md",
    titled("# ZZZ 4950: Proactive Selling"),
  );
  ingestCourseProfiles({
    srcDir: src,
    destDir: dest,
    known: new Set(TITLES.keys()),
    titles: TITLES,
  });
  const p = courseProfile("ZZZ 4950", [], dest)!;
  assert.equal(typeof p.summary, "string");
  assert.deepEqual(
    p.by_topic!.map((t) => t.title),
    ["Proactive Selling"],
  );
});

test("emails and phone numbers are removed before a profile is filed; a re-run is still unchanged", () => {
  const { src, dest } = dirs();
  const known = new Set(["ZZZ 3010"]);
  put(
    src,
    "ZZZ-3010-representative-syllabus.md",
    PROFILE.replace(
      "A made-up course for tests.",
      "Email prof@clemson.edu or call 864-656-1234.",
    ),
  );
  const r = ingestCourseProfiles({ srcDir: src, destDir: dest, known });
  assert.deepEqual(r.redacted, ["ZZZ 3010: 1 email, 1 phone number"]);
  const filed = fs.readFileSync(path.join(dest, "ZZZ-3010.md"), "utf8");
  assert.match(filed, /Email \[email removed\] or call \[phone removed\]\./);
  const again = ingestCourseProfiles({ srcDir: src, destDir: dest, known });
  assert.deepEqual(again.unchanged, ["ZZZ 3010"]);
  assert.deepEqual(again.redacted, []);
});

test("an independent-study course takes no profile: it is different every term", () => {
  const { src, dest } = dirs();
  put(
    src,
    "GC-4510-curriculum-capture.md",
    PROFILE.replace(
      "# ZZZ 3010: Test Course",
      "# GC 4510: Luxury Automotive Experiential Marketing",
    ),
  );
  const r = ingestCourseProfiles({
    srcDir: src,
    destDir: dest,
    known: new Set(["GC 4510"]),
  });
  assert.deepEqual(r.filed, []);
  assert.match(r.rejected.join("\n"), /GC 4510 is an independent study/);
});

test("a draft capture from the curriculum tool counts as a capture too", () => {
  const { src, dest } = dirs();
  const known = new Set(["ZZZ 3010"]);
  put(
    src,
    "ZZZ-3010-curriculum-capture.md",
    PROFILE.replace(
      "Best guess from 3 section syllabi (Fall 2026), 2 distinct texts.",
      "Course profile from the GC curriculum tool's draft capture (AI-drafted 2026-06-03, not yet confirmed by the instructor).",
    ),
  );
  ingestCourseProfiles({ srcDir: src, destDir: dest, known });
  fs.rmSync(path.join(src, "ZZZ-3010-curriculum-capture.md"));
  put(src, "ZZZ-3010-representative-syllabus.md", PROFILE);
  const r = ingestCourseProfiles({ srcDir: src, destDir: dest, known });
  assert.deepEqual(r.filed, []);
  assert.match(r.rejected.join("\n"), /a curriculum-tool profile is on file/);
});

test("Advising notes are their own part", () => {
  const p = parseCourseProfile(
    PROFILE.replace(
      "### How it is taught and graded",
      "### Advising notes\n\n- Seats are tight.\n\n### How it is taught and graded",
    ),
  );
  assert.match(p.parts.advising!, /### Advising notes\n\n- Seats are tight\./);
  assert.doesNotMatch(p.parts.other ?? "", /Seats are tight/);
});

test("Honors seminars are topics courses: each seminar on its own, 'Honors Seminar' the whole course's", () => {
  const { src, dest } = dirs();
  const known = new Set(["HON 2210"]);
  const titles = new Map([["HON 2210", "Studies in Literature"]]);
  put(
    src,
    "HON-2210-a-representative-syllabus.md",
    titled("# HON 2210: Auschwitz and After"),
  );
  put(
    src,
    "HON-2210-b-representative-syllabus.md",
    titled("# HON 2210: Honors Seminar"),
  );
  const r = ingestCourseProfiles({ srcDir: src, destDir: dest, known, titles });
  assert.deepEqual(r.filed.sort(), [
    "HON 2210",
    "HON 2210: Auschwitz and After",
  ]);
  assert.ok(fs.existsSync(path.join(dest, "HON-2210--auschwitz-and-after.md")));
  assert.ok(fs.existsSync(path.join(dest, "HON-2210.md")));
});
