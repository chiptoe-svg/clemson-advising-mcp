// Course profile checks (Chip, 2026-12-04): emails and phone numbers are
// removed before a profile is filed; every new profile gets a quality report
// — missing sections, the newest term it cites, its title against the
// catalog's, and whether it reads like the catalog's course at all.
import assert from "node:assert/strict";
import test from "node:test";

import {
  qualityReport,
  redactContacts,
} from "../src/course-profile-quality.ts";

test("emails and phone numbers are removed; course numbers, dates and hours are not", () => {
  const md = [
    "Contact Dr. Smith at jsmith@clemson.edu or (864) 656-1234.",
    "Office: 864-656-4321; cell 864.555.0199; +1 864 555 0123.",
    "GC 3500 requires 600 work hours (Fall 2026, 8/24/2026); see room 1-101.",
  ].join("\n");
  const { text, removed } = redactContacts(md);
  assert.doesNotMatch(text, /jsmith|656-1234|656-4321|555\.0199|555 0123/);
  assert.match(text, /\[email removed\]/);
  assert.match(text, /\[phone removed\]/);
  assert.match(
    text,
    /GC 3500 requires 600 work hours \(Fall 2026, 8\/24\/2026\); see room 1-101\./,
  );
  assert.deepEqual(removed, { emails: 1, phones: 4 });
});

const PROFILE = `# GC 3500: Graphic Communications Internship

Course profile from the GC curriculum tool capture (2026-10-07).

## A. Best guess

### What the course is

Full-time supervised internship.

### Likely outcomes

1. **Executing** workplace tasks.

### How it is taught and graded

Reflections and an employer evaluation.

## C. Supporting detail

### Sources

Fall 2024 section 001; Spring 2025 section 002.
`;

test("a sound profile has no warnings", () => {
  const r = qualityReport(PROFILE, {
    title: "Graphic Communications Internship",
    similarity: 0.74,
    now: new Date("2026-12-04"),
  });
  assert.deepEqual(r.missing, ["topics"]);
  assert.equal(r.newest_term, "Spring 2025");
  assert.deepEqual(r.warnings, ["missing section: topics"]);
});

test("each kind of problem becomes a warning", () => {
  const r = qualityReport(
    PROFILE.replace("Spring 2025", "Spring 2021").replace(
      "Fall 2024",
      "Fall 2020",
    ),
    { title: "Digital Imaging", similarity: 0.31, now: new Date("2026-12-04") },
  );
  assert.ok(r.warnings.some((w) => /newest term cited is Spring 2021/.test(w)));
  assert.ok(
    r.warnings.some((w) =>
      /title .*Graphic Communications Internship.* catalog.*Digital Imaging/.test(
        w,
      ),
    ),
  );
  assert.ok(
    r.warnings.some((w) =>
      /reads unlike the catalog's course \(similarity 0\.31\)/.test(w),
    ),
  );
});

test("a similarity that could not be measured is said, not guessed", () => {
  const r = qualityReport(PROFILE, {
    title: "Graphic Communications Internship",
    similarity: null,
    now: new Date("2026-12-04"),
  });
  assert.ok(r.warnings.some((w) => /similarity not checked/.test(w)));
});

test("a special-project topic is not held to the catalog's generic title or text", () => {
  const r = qualityReport(
    PROFILE.replace(
      "# GC 3500: Graphic Communications Internship",
      "# GC 4900: Special Topics: Analog Photography",
    ),
    {
      title: "Graphic Communications Selected Topics",
      similarity: 0.5,
      topic: true,
      now: new Date("2026-12-04"),
    },
  );
  assert.ok(!r.warnings.some((w) => /title|reads unlike/.test(w)));
});

test("a generic heading ('Course profile') is no title, not a mismatch", () => {
  const r = qualityReport(
    PROFILE.replace(
      "# GC 3500: Graphic Communications Internship",
      "# GC 3720: Course profile",
    ),
    {
      title: "Digital Experience and Content Strategy",
      similarity: 0.7,
      now: new Date("2026-12-04"),
    },
  );
  assert.ok(!r.warnings.some((w) => /title/.test(w)));
});
