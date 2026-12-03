// Course profiles (Chip, 2026-12-02): a syllabus-derived best guess per
// course — what it is, outcomes, grading, how sections differ, a printed
// schedule, what to capture next. Chip supplies them as .md files; each is
// kept whole in state/course-profiles/ and served in parts, so a caller asks
// only for what it needs. Internal Clemson only: never committed (the repo is
// public), synthetic fixtures in tests.
import fs from "node:fs";
import path from "node:path";

import { STATE_DIR } from "./config-mcp.js";

export const COURSE_PROFILES_DIR = path.join(STATE_DIR, "course-profiles");

/** The parts a caller can ask for, in the order they are offered. */
export const PROFILE_PARTS = [
  "outcomes",
  "grading",
  "sections",
  "expectations",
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
  /** The line under the title: what the guess rests on. */
  basis: string | null;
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
  let basis: string | null = null;
  const parts: ParsedProfile["parts"] = {};
  let current: {
    part: ProfilePart | "summary";
    heading: string;
    body: string[];
  } | null = null;
  const flush = () => {
    if (!current) return;
    const body = current.body.join("\n").trim();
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
    else if (basis === null && line.trim() && h1) basis = line.trim();
  }
  flush();
  return { code, title, basis, parts };
}

const fileFor = (code: string) => `${code.replace(" ", "-")}.md`;

// --- quality check (Chip, 2026-12-02) ---------------------------------------

/** What the catalog says about a course, for the checks below. */
export interface CatalogEntry {
  title: string | null;
  description: string | null;
}

const MIN_CHARS = 2000;
// Leftovers of a template or a draft. "TBD" is not one: instructors print
// "Readings TBD" in real schedules, and the schedule is never checked.
const TEMPLATE = /\[insert|\{\{|lorem ipsum|\bTODO\b|\bXXX\b/i;
const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[“”"'’‘]/g, "")
    .replace(/\s+/g, " ")
    .trim();
const words = (s: string) => new Set(norm(s).match(/[a-z]{4,}/g) ?? []);
/** Lines specific enough to mean copied text (not table rules or headers). */
const contentLines = (s: string | undefined) =>
  new Set(
    (s ?? "")
      .split("\n")
      .map((l) => l.trim())
      .filter(
        (l) => l.length > 20 && !/^\|[\s|:-]+\|$/.test(l) && !l.startsWith("#"),
      ),
  );

/**
 * Problems that set a profile aside (`hold`: not served) and ones worth a
 * look that still file it (`warn`). `others` are the other courses'
 * profiles, for near-duplicates.
 */
export function checkProfile(
  md: string,
  entry: CatalogEntry,
  others: ParsedProfile[],
): { hold: string[]; warn: string[] } {
  const hold: string[] = [];
  const warn: string[] = [];
  const p = parseCourseProfile(md);
  if (md.length < MIN_CHARS)
    hold.push(`only ${md.length} characters: too short to be a whole profile`);
  if (!p.basis || !/^best guess from/i.test(p.basis))
    hold.push('no basis line ("Best guess from …") under the title');
  if (!p.parts.summary) hold.push('no summary ("What the course is")');
  if (!p.parts.outcomes) hold.push("no outcomes section");
  if ((md.match(/^```/gm) ?? []).length % 2)
    hold.push("unclosed code block: the file may be cut off");

  let fenced = false;
  let open: string | null = null;
  let filled = false;
  const empties: string[] = [];
  for (const line of [...md.split("\n"), "### <end>"]) {
    if (line.startsWith("```")) fenced = !fenced;
    if (!fenced && /^#{1,3} /.test(line)) {
      if (open && !filled) empties.push(open);
      open = line.startsWith("### ") ? line.slice(4).trim() : null;
      filled = false;
    } else if (line.trim()) filled = true;
  }
  for (const e of empties) hold.push(`empty section "${e}"`);

  const checked = [
    p.basis ?? "",
    ...Object.entries(p.parts)
      .filter(([k]) => k !== "schedule")
      .map(([, v]) => v ?? ""),
  ].join("\n");
  const leftover = TEMPLATE.exec(checked);
  if (leftover) hold.push(`template text left in: "${leftover[0]}"`);

  if (entry.title) {
    const want = words(entry.title);
    if (!p.title) hold.push("no title after the course code");
    else if (want.size && ![...words(p.title)].some((w) => want.has(w)))
      hold.push(
        `title "${p.title}" shares no word with the catalog's "${entry.title}"`,
      );
  }

  if (entry.description) {
    const head = norm(entry.description).slice(0, 60);
    if (!norm(p.parts.catalog_text ?? "").includes(head))
      warn.push(
        "the profile's course description differs from the catalog " +
          "description (the syllabus may word it its own way; check it is " +
          "the same course)",
      );
  }

  for (const o of others) {
    if (o.code === p.code) continue;
    for (const part of ["outcomes", "schedule"] as const) {
      const a = contentLines(p.parts[part]);
      const b = contentLines(o.parts[part]);
      if (!a.size || !b.size) continue;
      const shared = [...a].filter((l) => b.has(l)).length;
      if (shared / Math.min(a.size, b.size) >= 0.7)
        warn.push(
          `${part} nearly match ${o.code}'s (${shared} of ${a.size} lines): ` +
            "taught together, or the wrong syllabus?",
        );
    }
  }
  return { hold, warn };
}

/**
 * Copy the profiles in `srcDir` named by course code
 * ("MKT-3010-representative-syllabus.md") into `destDir` as "MKT-3010.md".
 * Other files are ignored. A file touched in the last minute may still be
 * being written and waits for the next run. A title naming a different
 * course, or a course the catalog does not have, is rejected. A profile that
 * fails checkProfile is set aside in held/ with its reasons, and any good
 * version already filed keeps serving. A changed profile replaces the filed
 * one, which moves to archive/ first. Every run rewrites qc-report.json.
 */
export function ingestCourseProfiles(opts: {
  srcDir: string;
  destDir: string;
  known: Map<string, CatalogEntry>;
  now?: number;
}): {
  filed: string[];
  unchanged: string[];
  held: string[];
  waiting: string[];
  ignored: string[];
  rejected: string[];
} {
  const now = opts.now ?? Date.now();
  const out = {
    filed: [] as string[],
    unchanged: [] as string[],
    held: [] as string[],
    waiting: [] as string[],
    ignored: [] as string[],
    rejected: [] as string[],
  };
  const report: Record<
    string,
    { status: string; source: string; hold?: string[]; warn: string[] }
  > = {};
  fs.mkdirSync(opts.destDir, { recursive: true });
  const heldDir = path.join(opts.destDir, "held");

  const candidates: { name: string; code: string; md: string }[] = [];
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
    const md = fs.readFileSync(src, "utf8");
    const titled = parseCourseProfile(md).code;
    if (titled !== code) {
      out.rejected.push(`${name}: title names ${titled || "no course"}`);
      continue;
    }
    if (!opts.known.has(code)) {
      out.rejected.push(`${name}: ${code} is not in the catalog`);
      continue;
    }
    candidates.push({ name, code, md });
  }
  const parsed = candidates.map((c) => parseCourseProfile(c.md));

  for (const { name, code, md } of candidates) {
    const base = fileFor(code).slice(0, -3);
    const dest = path.join(opts.destDir, fileFor(code));
    const { hold, warn } = checkProfile(md, opts.known.get(code)!, parsed);
    if (hold.length) {
      fs.mkdirSync(heldDir, { recursive: true });
      fs.writeFileSync(path.join(heldDir, `${base}.md`), md);
      fs.writeFileSync(
        path.join(heldDir, `${base}.reasons.txt`),
        hold.map((h) => `- ${h}`).join("\n") + "\n",
      );
      out.held.push(`${code}: ${hold.join("; ")}`);
      report[code] = {
        status: fs.existsSync(dest)
          ? "held (earlier version still served)"
          : "held",
        source: name,
        hold,
        warn,
      };
      continue;
    }
    for (const ext of [".md", ".reasons.txt"])
      fs.rmSync(path.join(heldDir, base + ext), { force: true });
    report[code] = { status: "filed", source: name, warn };
    if (fs.existsSync(dest)) {
      if (fs.readFileSync(dest, "utf8") === md) {
        out.unchanged.push(code);
        continue;
      }
      const archive = path.join(opts.destDir, "archive");
      fs.mkdirSync(archive, { recursive: true });
      const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
      fs.renameSync(dest, path.join(archive, `${base}.${stamp}.md`));
    }
    // Written beside the target and renamed, so a reader never sees half a file.
    fs.writeFileSync(`${dest}.tmp`, md);
    fs.renameSync(`${dest}.tmp`, dest);
    out.filed.push(code);
  }

  fs.writeFileSync(
    path.join(opts.destDir, "qc-report.json"),
    JSON.stringify(
      {
        checked_at: new Date(now).toISOString(),
        profiles: report,
        rejected: out.rejected,
        waiting: out.waiting,
      },
      null,
      1,
    ),
  );
  return out;
}

export type ServedProfile = {
  basis: string | null;
  summary: string | null;
  /** Parts this profile has that were not asked for. */
  more?: ProfilePart[];
} & Partial<Record<ProfilePart, string>>;

/** A course's profile: basis and summary always, `include` parts on request
 *  ("all" for every part). Null when no profile is filed. */
export function courseProfile(
  course: string,
  include: readonly string[],
  dir = COURSE_PROFILES_DIR,
): ServedProfile | null {
  const code = courseCode(course);
  if (!code) return null;
  let md: string;
  try {
    md = fs.readFileSync(path.join(dir, fileFor(code)), "utf8");
  } catch {
    return null;
  }
  const { basis, parts } = parseCourseProfile(md);
  const all = include.includes("all");
  const out: ServedProfile = { basis, summary: parts.summary ?? null };
  const more: ProfilePart[] = [];
  for (const p of PROFILE_PARTS) {
    if (!parts[p]) continue;
    if (all || include.includes(p)) out[p] = parts[p];
    else more.push(p);
  }
  if (more.length) out.more = more;
  return out;
}
