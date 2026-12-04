// Course profiles (Chip, 2026-12-02): a syllabus-derived best guess per
// course — what it is, outcomes, grading, how sections differ, a printed
// schedule, what to capture next. Chip supplies them as .md files; each is
// kept whole in state/course-profiles/ and served in parts, so a caller asks
// only for what it needs. Internal Clemson only: never committed (the repo is
// public), synthetic fixtures in tests.
import fs from "node:fs";
import path from "node:path";

import { STATE_DIR } from "./config-mcp.js";
import { redactContacts } from "./course-profile-quality.js";

export const COURSE_PROFILES_DIR = path.join(STATE_DIR, "course-profiles");

/** The basis line of a profile made from the GC curriculum tool's capture. */
const CAPTURE =
  /^Course profile from the GC curriculum tool(?:'s draft)? capture\b/m;

/** The parts a caller can ask for, in the order they are offered. */
export const PROFILE_PARTS = [
  "outcomes",
  "grading",
  "sections",
  "expectations",
  "advising",
  "topics",
  "catalog_text",
  "schedule",
  "capture",
  "other",
] as const;
export type ProfilePart = (typeof PROFILE_PARTS)[number];

// Headings vary between profiles ("Official catalog text" / "Course
// description", "Appendix: most detailed section" / "Appendix: Fall 2026
// section 001"), so a part claims a heading by keyword.
const CLAIMS: [RegExp, ProfilePart | "summary"][] = [
  [/what the course is/, "summary"],
  [/outcome/, "outcomes"],
  [/taught and graded|graded work|ungraded/, "grading"],
  [/sections differ|^sources/, "sections"],
  [/expected to bring/, "expectations"],
  // Term-planning cautions, prerequisites, seat pressure (curriculum
  // session's profiles, 2026-12-04).
  [/advising notes/, "advising"],
  [/^objectives|^topics/, "topics"],
  [/catalog text|course description/, "catalog_text"],
  [/^appendix/, "schedule"],
  [
    /work to collect|questions for the instructor|best section|cannot be settled/,
    "capture",
  ],
];
const partOf = (heading: string) =>
  CLAIMS.find(([re]) => re.test(heading.toLowerCase()))?.[1] ?? "other";

export interface ParsedProfile {
  code: string;
  title: string;
  parts: Partial<Record<ProfilePart | "summary", string>>;
}

/** Normalize "mkt3010" / "MKT 3010" to "MKT 3010"; null if not a code. */
function courseCode(s: string): string | null {
  const m = /^\s*([A-Za-z]{2,5})[\s-]*(\d{4}[A-Za-z]?)\s*$/.exec(s);
  return m ? `${m[1].toUpperCase()} ${m[2].toUpperCase()}` : null;
}

export function parseCourseProfile(md: string): ParsedProfile {
  const lines = md.split("\n");
  const h1 = /^# (.+?)(?::\s*(.*))?$/.exec(
    lines.find((l) => l.startsWith("# ")) ?? "",
  );
  const code = courseCode(h1?.[1] ?? "") ?? "";
  const title = h1?.[2]?.trim() ?? "";
  const parts: ParsedProfile["parts"] = {};
  let current: {
    part: ProfilePart | "summary";
    heading: string;
    body: string[];
  } | null = null;
  const flush = () => {
    if (!current) return;
    const body = current.body.join("\n").trim();
    // An empty section had nothing to fill it: leave it out.
    if (!body) return;
    const text =
      current.part === "summary" ? body : `### ${current.heading}\n\n${body}`;
    parts[current.part] = parts[current.part]
      ? `${parts[current.part]}\n\n${text}`
      : text;
  };
  let fenced = false;
  for (const line of lines) {
    if (line.startsWith("```")) fenced = !fenced;
    if (!fenced && line.startsWith("### ")) {
      flush();
      const heading = line.slice(4).trim();
      current = { part: partOf(heading), heading, body: [] };
    } else if (!fenced && /^#{1,2} /.test(line)) {
      flush();
      current = null;
    } else if (current) current.body.push(line);
  }
  flush();
  return { code, title, parts };
}

/** Special-project courses: each topic is its own course under one code,
 *  so each keeps its own profile, named by its title (Chip, 2026-12-04). */
export const TOPIC_COURSES: ReadonlySet<string> = new Set([
  "GC 1990",
  "GC 2990",
  "GC 3990",
  "GC 4900",
  "GC 4990",
  // Honors seminars: each section is its own seminar (Chip, 2026-12-04:
  // "these are like MKT 4950").
  "HON 1900",
  "HON 1910",
  "HON 1920",
  "HON 1950",
  "HON 1960",
  "HON 2030",
  "HON 2200",
  "HON 2210",
  "HON 2220",
  "HON 2230",
]);

/** A catalog title that marks a topics course: each section may be a
 *  different course under its own title (Chip, 2026-12-04: "treat MKT 4950
 *  like GC 4900 ... many sections will have alternative names"). */
export const TOPIC_TITLE =
  /selected topics|special topics|special projects|creative inquiry|topics in\b/i;

/** Words a topics course's generic name is made of: a profile titled only
 *  with these (and the catalog title's own words) names no topic. */
const GENERIC = new Set([
  "selected",
  "special",
  "topics",
  "topic",
  "projects",
  "project",
  "creative",
  "inquiry",
  "independent",
  "study",
  "course",
  "profile",
  "in",
  "of",
  "and",
  "honors",
  "seminar",
  "first",
  "year",
]);

/** The topic a profile's title names, or "" when it is only the course's
 *  generic name ("Special Topics", "Creative Inquiry", "Course profile"). */
export function namedTopic(title: string, catalogTitle = ""): string {
  const own = new Set(words(catalogTitle));
  return words(title).some((w) => !GENERIC.has(w) && !own.has(w))
    ? title.trim()
    : "";
}

/** Courses that take no profile: an independent study is a different course
 *  every term (Chip, 2026-12-04: GC 4510). */
export const NO_PROFILE: ReadonlySet<string> = new Set(["GC 4510"]);

const slug = (t: string) =>
  t
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

const fileFor = (code: string, topic = "") =>
  `${code.replace(" ", "-")}${topic ? `--${slug(topic)}` : ""}.md`;

const words = (t: string) =>
  t
    .toLowerCase()
    .replace(/&(?:amp;)?/g, " and ")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** A topic title matches a section title when every word of the section
 *  title starts a word of the topic's ("Brand Leadership and Exp" matches
 *  "Global Brand Leadership and Experience"; Banner shortens titles). */
function topicMatches(topic: string, wanted: string): boolean {
  const have = words(topic);
  const want = words(wanted);
  return (
    want.length > 0 && want.every((w) => have.some((h) => h.startsWith(w)))
  );
}

/**
 * Copy the profiles in `srcDir` named by course code
 * ("MKT-3010-representative-syllabus.md") into `destDir` as "MKT-3010.md".
 * Other files are ignored. A file touched in the last minute may still be
 * being written and waits for the next run. A title that names a different
 * course, or a course the catalog does not have, is rejected. A changed
 * profile replaces the filed one, which moves to archive/ first.
 */
export function ingestCourseProfiles(opts: {
  srcDir: string;
  destDir: string;
  known: Set<string>;
  /** Catalog titles, which mark a topics course (TOPIC_TITLE). */
  titles?: ReadonlyMap<string, string>;
  now?: number;
  /** Where a syllabus goes once its profile is on file (Chip, 2026-12-04:
   *  the hot folder keeps only what is still to be absorbed). */
  doneDir?: string;
}): {
  filed: string[];
  unchanged: string[];
  /** Syllabi moved to doneDir. */
  moved: string[];
  /** Syllabi filed but left in place, with the reason. */
  notMoved: string[];
  waiting: string[];
  ignored: string[];
  rejected: string[];
  /** Profiles that had emails or phone numbers removed before filing. */
  redacted: string[];
} {
  const now = opts.now ?? Date.now();
  const out = {
    filed: [] as string[],
    unchanged: [] as string[],
    moved: [] as string[],
    notMoved: [] as string[],
    waiting: [] as string[],
    ignored: [] as string[],
    rejected: [] as string[],
    redacted: [] as string[],
  };
  fs.mkdirSync(opts.destDir, { recursive: true });
  // Moved only while it still holds what was filed, and never over a file
  // already in doneDir: linkSync refuses an existing name, so a second
  // version of a syllabus gets a stamped name instead of replacing the first.
  const moveDone = (name: string, md: string) => {
    if (!opts.doneDir) return;
    const src = path.join(opts.srcDir, name);
    try {
      if (fs.readFileSync(src, "utf8") !== md) return;
      fs.mkdirSync(opts.doneDir, { recursive: true });
      const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
      for (const target of [name, `${name.slice(0, -3)}.${stamp}.md`]) {
        const to = path.join(opts.doneDir, target);
        try {
          fs.linkSync(src, to);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
          throw e;
        }
        // Saved again since it was read (review, 2026-12-04): the newer
        // version stays in the folder to be filed next run.
        if (fs.readFileSync(to, "utf8") !== md) {
          fs.unlinkSync(to);
          return;
        }
        fs.unlinkSync(src);
        out.moved.push(name);
        return;
      }
      out.notMoved.push(`${name}: its names in ingested/ are taken`);
    } catch (e) {
      // One syllabus that cannot move never stops the run.
      out.notMoved.push(`${name}: ${e instanceof Error ? e.message : e}`);
    }
  };
  for (const name of fs.readdirSync(opts.srcDir).sort()) {
    const m = /^([A-Z]{2,5})-(\d{4}[A-Z]?)-.*\.md$/.exec(name);
    if (!m) {
      out.ignored.push(name);
      continue;
    }
    const src = path.join(opts.srcDir, name);
    if (now - fs.statSync(src).mtimeMs < 60_000) {
      out.waiting.push(name);
      continue;
    }
    const code = `${m[1]} ${m[2]}`;
    const raw = fs.readFileSync(src, "utf8");
    // Contact details never reach the advisor (Chip, 2026-12-04).
    const { text: md, removed } = redactContacts(raw);
    const { code: titled, title } = parseCourseProfile(md);
    if (titled !== code) {
      out.rejected.push(`${name}: title names ${titled || "no course"}`);
      continue;
    }
    if (!opts.known.has(code)) {
      out.rejected.push(`${name}: ${code} is not in the catalog`);
      continue;
    }
    if (NO_PROFILE.has(code)) {
      out.rejected.push(
        `${name}: ${code} is an independent study, different every term: no profile`,
      );
      continue;
    }
    // A topics course files each named topic on its own; a profile titled
    // only with the generic name is the whole course's.
    const catalogTitle = opts.titles?.get(code) ?? "";
    const topic =
      TOPIC_COURSES.has(code) || TOPIC_TITLE.test(catalogTitle)
        ? namedTopic(title, catalogTitle)
        : "";
    const file = fileFor(code, topic);
    const label = topic ? `${code}: ${topic}` : code;
    const dest = path.join(opts.destDir, file);
    if (fs.existsSync(dest)) {
      const filed = fs.readFileSync(dest, "utf8");
      // An instructor's capture outranks a draft read from syllabi (Chip,
      // 2026-12-04): a capture replaces a draft, never the reverse.
      if (CAPTURE.test(filed) && !CAPTURE.test(md)) {
        out.rejected.push(`${name}: a curriculum-tool profile is on file`);
        continue;
      }
      if (filed === md) {
        out.unchanged.push(label);
        moveDone(name, raw);
        continue;
      }
      const archive = path.join(opts.destDir, "archive");
      fs.mkdirSync(archive, { recursive: true });
      const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
      fs.renameSync(
        dest,
        path.join(archive, `${file.slice(0, -3)}.${stamp}.md`),
      );
    }
    // Written beside the target and renamed, so a reader never sees half a file.
    if (removed.emails || removed.phones)
      out.redacted.push(
        `${label}: ${[
          removed.emails &&
            `${removed.emails} email${removed.emails > 1 ? "s" : ""}`,
          removed.phones &&
            `${removed.phones} phone number${removed.phones > 1 ? "s" : ""}`,
        ]
          .filter(Boolean)
          .join(", ")}`,
      );
    fs.writeFileSync(`${dest}.tmp`, md);
    fs.renameSync(`${dest}.tmp`, dest);
    out.filed.push(label);
    moveDone(name, raw);
  }
  return out;
}

/** Template leftovers stripped from what is served (Chip, 2026-12-02: "a
 *  representative syllabus of the class without garbage in it"). Exact
 *  patterns only, so the course content itself is never reworded. */
function stripLeftovers(text: string): string {
  return text
    .split("\n")
    .filter((l) => !/lorem ipsum/i.test(l))
    .join("\n")
    .replace(/\s*\[insert[^\]]*\]/gi, "")
    .replace(/\{\{[^}]*\}\}/g, "")
    .replace(/\bTODO\b:?\s*/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ +([.,;:])/g, "$1");
}

export type ServedProfile = {
  /** Absent for a special-project course, whose profiles are in by_topic. */
  summary?: string | null;
  /** Special-project courses: one profile per topic, by title. */
  by_topic?: (ServedProfile & { title: string })[];
  /** Parts this profile has that were not asked for. */
  more?: ProfilePart[];
} & Partial<Record<ProfilePart, string>>;

/** A course's profile: its summary always, `include` parts on request
 *  ("all" for every part). Null when no profile is filed. */
export function courseProfile(
  course: string,
  include: readonly string[],
  dir = COURSE_PROFILES_DIR,
  opts: { topic?: string } = {},
): ServedProfile | null {
  const code = courseCode(course);
  if (!code) return null;
  // Topic profiles are found by file name, so any course can have them.
  const prefix = fileFor(code).slice(0, -3) + "--";
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const topicFiles = files.filter(
    (f) => f.startsWith(prefix) && f.endsWith(".md"),
  );
  const whole = files.includes(fileFor(code))
    ? served(fs.readFileSync(path.join(dir, fileFor(code)), "utf8"), include)
    : null;
  if (topicFiles.length === 0) return whole;
  const topics = topicFiles
    .map((f) => {
      const md = fs.readFileSync(path.join(dir, f), "utf8");
      return { title: parseCourseProfile(md).title, ...served(md, include) };
    })
    .filter((t) => !opts.topic || topicMatches(t.title, opts.topic))
    .sort((a, b) => a.title.localeCompare(b.title));
  return { ...(whole ?? {}), by_topic: topics };
}

function served(md: string, include: readonly string[]): ServedProfile {
  const { parts } = parseCourseProfile(md);
  const all = include.includes("all");
  const out: ServedProfile = {
    summary: parts.summary ? stripLeftovers(parts.summary) : null,
  };
  const more: ProfilePart[] = [];
  for (const p of PROFILE_PARTS) {
    if (!parts[p]) continue;
    // The printed schedule is served as printed.
    if (all || include.includes(p))
      out[p] = p === "schedule" ? parts[p] : stripLeftovers(parts[p]!);
    else more.push(p);
  }
  if (more.length) out.more = more;
  return out;
}
