// src/course-profile-check.ts
// The quality report for filed course profiles (course-profile-quality.ts),
// with the similarity measured by the campus embedding model. Run by the
// course-profiles job for each profile it files, and by hand for all:
//
//   npm run course-profiles:quality
//
// Reports go to state/course-profile-quality.json (one entry per profile
// file, replaced as profiles are re-checked); warnings are also logged.

import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import { CATALOG_DB, STATE_DIR } from "./config-mcp.js";
import { qualityReport, type QualityReport } from "./course-profile-quality.js";
import {
  COURSE_PROFILES_DIR,
  parseCourseProfile,
  TOPIC_COURSES,
  TOPIC_TITLE,
} from "./course-profiles.js";
import { campusClient, type SemanticClient } from "./course-semantic.js";

export const QUALITY_FILE = path.join(STATE_DIR, "course-profile-quality.json");

const unit = (v: number[]) => {
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
};

export async function checkProfiles(opts: {
  /** Profile file names in the profiles folder; all of them when absent. */
  files?: string[];
  client?: SemanticClient;
  catalogDb?: string;
  profilesDir?: string;
  qualityFile?: string;
}): Promise<Record<string, QualityReport>> {
  const dir = opts.profilesDir ?? COURSE_PROFILES_DIR;
  const files =
    opts.files ??
    fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".md"))
      .sort();
  const cat = new Database(opts.catalogDb ?? CATALOG_DB, { readonly: true });
  const row = cat.prepare(
    "SELECT title, description FROM course WHERE code = ?",
  );
  const items = files.map((f) => {
    const md = fs.readFileSync(path.join(dir, f), "utf8");
    const p = parseCourseProfile(md);
    const c = row.get(p.code) as
      { title: string | null; description: string | null } | undefined;
    return {
      f,
      md,
      code: p.code,
      catalogTitle: c?.title ?? null,
      catalogText: `${c?.title ?? ""}. ${c?.description ?? ""}`,
      profileText: `${p.title}. ${p.parts.summary ?? ""}`,
    };
  });
  cat.close();

  let sims: (number | null)[] = items.map(() => null);
  if (items.length) {
    try {
      const client = opts.client ?? campusClient;
      const a = await client.embed(
        items.map((i) => i.catalogText),
        "doc",
      );
      const b = await client.embed(
        items.map((i) => i.profileText),
        "doc",
      );
      sims = items.map((_, i) => {
        const x = unit(a[i]);
        const y = unit(b[i]);
        return x.reduce((t, v, j) => t + v * y[j], 0);
      });
    } catch {
      // Reported per profile as "similarity not checked".
    }
  }
  const reports: Record<string, QualityReport> = {};
  items.forEach((it, i) => {
    reports[it.f] = qualityReport(it.md, {
      title: it.catalogTitle,
      similarity: sims[i],
      topic:
        it.f.includes("--") ||
        TOPIC_COURSES.has(it.code) ||
        TOPIC_TITLE.test(it.catalogTitle ?? ""),
    });
  });

  const file = opts.qualityFile ?? QUALITY_FILE;
  let all: Record<string, QualityReport> = {};
  try {
    all = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // first run
  }
  // Drop reports for profiles no longer filed.
  const live = new Set(fs.readdirSync(dir));
  for (const k of Object.keys(all)) if (!live.has(k)) delete all[k];
  Object.assign(all, reports);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(all, null, 1));
  fs.renameSync(`${file}.tmp`, file);
  return reports;
}
