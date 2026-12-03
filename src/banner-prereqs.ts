// Banner's prerequisites for a course (2026-12-02): the table Browse Course
// Catalog returns (courseSearchResults/getPrerequisites), one row per
// condition, and the rule it reads as. Kept beside the catalog's own wording,
// never in place of it (Chip, 2026-12-02): registration enforces Banner's,
// the catalog's is the original.
import Database from "better-sqlite3";

import type { Expr } from "./prereq-expr.js";

export interface BannerPrereqRow {
  andOr: "And" | "Or" | null;
  /** Count of "(" opening before this row. */
  open: number;
  test: string | null;
  score: string | null;
  /** Subject code only ("CPSC-Computer Science" → "CPSC"). */
  subject: string | null;
  number: string | null;
  level: string | null;
  grade: string | null;
  /** Count of ")" closing after this row. */
  close: number;
}

const decode = (s: string) =>
  s
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ")
    .trim();
const orNull = (s: string | undefined) => (s ? s : null);
const count = (s: string, ch: string) => [...s].filter((c) => c === ch).length;

/**
 * The rows of a prerequisites response; [] when Banner says there are none;
 * null when the response is not a prerequisites answer at all (a login page,
 * an error, an empty body) — a capture treats that as a failure.
 */
export function parseBannerPrereqHtml(html: string): BannerPrereqRow[] | null {
  if (!/Catalog Prerequisites/.test(html)) return null;
  const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(html);
  if (!body)
    return /No prerequisite information available/i.test(html) ? [] : null;
  const rows: BannerPrereqRow[] = [];
  for (const tr of body[1].match(/<tr[\s\S]*?<\/tr>/g) ?? []) {
    const c = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) =>
      decode(m[1]),
    );
    if (c.length !== 9) return null;
    const andOr = c[0] === "And" || c[0] === "Or" ? c[0] : null;
    if (c[0] && !andOr) return null;
    rows.push({
      andOr,
      open: count(c[1], "("),
      test: orNull(c[2]),
      score: orNull(c[3]),
      subject: orNull(c[4].split("-")[0].trim()),
      number: orNull(c[5]),
      level: orNull(c[6]),
      grade: orNull(c[7]),
      close: count(c[8], ")"),
    });
  }
  return rows;
}

function atom(r: BannerPrereqRow): Expr {
  if (r.subject && r.number)
    return {
      t: "course",
      code: `${r.subject} ${r.number}`,
      concurrent: false,
      ...(r.grade ? { minGrade: r.grade } : {}),
    };
  if (r.test)
    return {
      t: "cond",
      kind: "test",
      value: `${r.test} ${r.score ?? ""}`.trim(),
    };
  return { t: "unknown", text: JSON.stringify(r) };
}

const join = (t: "and" | "or", of: Expr[]): Expr =>
  of.length === 1
    ? of[0]
    : { t, of: of.flatMap((e) => (e.t === t ? e.of : [e])) };

/**
 * The rule the rows read as. Parentheses group; And binds tighter than Or
 * where Banner mixes them without parentheses, and `ambiguous` says it did.
 */
export function bannerRowsToExpr(rows: BannerPrereqRow[]): {
  expr: Expr | null;
  ambiguous: boolean;
  error?: string;
} {
  if (rows.length === 0) return { expr: null, ambiguous: false };
  type Tok = "(" | ")" | "And" | "Or" | Expr;
  const toks: Tok[] = [];
  rows.forEach((r, i) => {
    if (i > 0) toks.push(r.andOr ?? "And");
    for (let k = 0; k < r.open; k++) toks.push("(");
    toks.push(atom(r));
    for (let k = 0; k < r.close; k++) toks.push(")");
  });
  let i = 0;
  let ambiguous = false;
  const fail = () => {
    throw new Error("unbalanced parentheses");
  };
  function or(): Expr {
    const branches = [and()];
    while (toks[i] === "Or") {
      i++;
      branches.push(and());
    }
    // An And chain beside an Or at the same level, with no parentheses.
    if (branches.length > 1 && branches.some((b) => chained.has(b)))
      ambiguous = true;
    return join("or", branches);
  }
  const chained = new Set<Expr>();
  function and(): Expr {
    const parts = [primary()];
    while (toks[i] === "And") {
      i++;
      parts.push(primary());
    }
    const e = join("and", parts);
    if (parts.length > 1) chained.add(e);
    return e;
  }
  function primary(): Expr {
    const t = toks[i++];
    if (t === "(") {
      const e = or();
      if (toks[i++] !== ")") fail();
      chained.delete(e); // parenthesised: its reading is explicit
      return e;
    }
    if (t === undefined || typeof t === "string") fail();
    return t as Expr;
  }
  try {
    const expr = or();
    if (i !== toks.length) fail();
    return { expr, ambiguous };
  } catch (e) {
    return {
      expr: null,
      ambiguous: false,
      error: String((e as Error).message),
    };
  }
}

// --- capture -----------------------------------------------------------------

/** The store: Banner's rows per term and course, as fetched ("[]" = none). */
export function openBannerPrereqDb(file: string): Database.Database {
  const db = new Database(file);
  db.exec(`CREATE TABLE IF NOT EXISTS banner_prereq (
    term       TEXT NOT NULL,
    code       TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    rows_json  TEXT NOT NULL,
    PRIMARY KEY (term, code)
  )`);
  return db;
}

/**
 * Fetch and store each course's prerequisites for `term`, one request at a
 * time with `delayMs` between them. Courses already stored are skipped, so a
 * stopped run resumes. The first failure of any kind stops the run: Banner
 * shuts out clients that press on (Chip, 2026-10-30).
 */
export async function captureBannerPrereqs(opts: {
  db: Database.Database;
  term: string;
  courses: string[];
  fetchOne: (subject: string, number: string) => Promise<string>;
  delayMs: number;
  sleep: (ms: number) => Promise<void>;
  onProgress?: (done: number, total: number) => void;
}): Promise<{ stored: number; skipped: number; failed: string | null }> {
  const { db, term } = opts;
  const have = new Set(
    (
      db.prepare("SELECT code FROM banner_prereq WHERE term = ?").all(term) as {
        code: string;
      }[]
    ).map((r) => r.code),
  );
  const put = db.prepare(
    "INSERT INTO banner_prereq (term, code, fetched_at, rows_json) VALUES (?, ?, ?, ?)",
  );
  const todo = opts.courses.filter((c) => !have.has(c));
  let stored = 0;
  for (const code of todo) {
    if (stored > 0) await opts.sleep(opts.delayMs);
    const [subject, number] = code.split(" ");
    let rows: BannerPrereqRow[] | null;
    try {
      rows = parseBannerPrereqHtml(await opts.fetchOne(subject, number));
    } catch (e) {
      return { stored, skipped: have.size, failed: `${code}: ${String(e)}` };
    }
    if (!rows)
      return {
        stored,
        skipped: have.size,
        failed: `${code}: not a prerequisites response`,
      };
    put.run(term, code, new Date().toISOString(), JSON.stringify(rows));
    stored++;
    opts.onProgress?.(stored, todo.length);
  }
  return { stored, skipped: opts.courses.length - todo.length, failed: null };
}
