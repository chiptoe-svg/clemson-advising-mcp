// Degree Works' own rules, read from What-If JSON exports (Chip, 2026-12-02).
// The earlier import parsed audit text and lost range upper bounds ("@
// 1000:2999" became "1000 and up"), per-option attribute/residency clauses and
// the NONEXCLUSIVE flag. The exports carry all three.
//
// Files: <dir>/source/<year>/<slug>.json (the export, gitignored state) and
// <dir>/<year>/<slug>.json (the earlier parsed copy, read only for its
// "program" name). Only blockArray is read: the record sections of an audit
// (classInformation and the rest) never reach a rule.
import fs from "node:fs";
import path from "node:path";

import { STATE_DIR } from "./config-mcp.js";
import { layerOf, type Layer } from "./double-counting.js";

export interface DwOption {
  /** "@" = any subject. */
  subject: string;
  /** "@" = any number; otherwise the range start. */
  number: string;
  /** Range end, or null for a single number. */
  numberEnd: string | null;
  /** The option's ATTRIBUTE values; any one satisfies. */
  attributes: string[];
  /** DWRESIDENT = Y: taken at Clemson. */
  resident: boolean;
  /** DWGRADE >= on this option ("2.0"), or null. */
  minGrade?: string | null;
}

export interface DwExcept {
  subject: string;
  number: string;
  numberEnd: string | null;
}

export interface DwRule {
  /** Degree Works ruleId. */
  id: string;
  /** Readable and unique within the program: parent › label, plus the
   *  label tag where two rules print alike. */
  label: string;
  /** As Degree Works prints it. */
  dwLabel: string;
  need: number | null;
  unit: "classes" | "credits" | null;
  options: DwOption[];
  except: DwExcept[];
  /** NONEXCLUSIVE on the rule or an enclosing Subset: may count here and
   *  elsewhere. */
  shared: boolean;
  /** Enclosing "Choose from N" group: `needed` of its `of` options. */
  group: { id: string; label: string; needed: number; of: number } | null;
  /** Enclosing Subset (e.g. Global Challenges' two options). */
  parent: { id: string; label: string } | null;
  /** Degree Works if/else branch the rule sits in. */
  branch: "if" | "else" | null;
  /** MINGRADE on the rule ("2.0" = C), or null. */
  minGrade?: string | null;
  /** Which part of the degree the rule belongs to, for double counting
   *  (src/double-counting.ts). Absent = major. */
  layer?: Layer;
  /** DontShare (EXCLUSIVE) on the rule or an enclosing one: the course it
   *  takes counts nowhere else. */
  dontShare?: boolean;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {};
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

function defaultDir(): string {
  return path.join(STATE_DIR, "registrar");
}

const programCache = new Map<
  string,
  { mtimeMs: number; program: string | null }
>();

/** Program name for an export, from the parsed copy beside it. Cached by
 *  file and mtime: every call used to re-read all 32 parsed files (review
 *  minor), and a re-export still shows at once. */
function programOf(dir: string, year: string, slug: string): string | null {
  const file = path.join(dir, year, `${slug}.json`);
  try {
    const mtimeMs = fs.statSync(file).mtimeMs;
    const hit = programCache.get(file);
    if (hit && hit.mtimeMs === mtimeMs) return hit.program;
    const p = JSON.parse(fs.readFileSync(file, "utf8")) as {
      program?: unknown;
    };
    const program = typeof p.program === "string" ? p.program : null;
    programCache.set(file, { mtimeMs, program });
    return program;
  } catch {
    return null;
  }
}

function heldFiles(
  dir: string,
): { program: string; year: string; file: string }[] {
  const out: { program: string; year: string; file: string }[] = [];
  let years: string[];
  try {
    years = fs.readdirSync(path.join(dir, "source"));
  } catch {
    return out;
  }
  for (const year of years.filter((y) => /^\d{4}-\d{4}$/.test(y)).sort()) {
    for (const f of fs.readdirSync(path.join(dir, "source", year)).sort()) {
      if (!f.endsWith(".json")) continue;
      const program = programOf(dir, year, f.slice(0, -5));
      if (program)
        out.push({ program, year, file: path.join(dir, "source", year, f) });
    }
  }
  return out;
}

/** The program/years with an export held. */
export function dwProgramsHeld(
  dir = defaultDir(),
): { program: string; year: string }[] {
  return heldFiles(dir).map(({ program, year }) => ({ program, year }));
}

function option(c: Obj): DwOption {
  const withs = list(c.withArray);
  const values = (code: string) =>
    withs
      .filter((w) => text(w.code) === code)
      .flatMap((w) => (Array.isArray(w.valueList) ? w.valueList : []))
      .map((v) => String(v).trim())
      .filter(Boolean);
  return {
    subject: text(c.discipline),
    number: text(c.number),
    numberEnd: text(c.numberEnd) || null,
    attributes: values("ATTRIBUTE"),
    resident: values("DWRESIDENT").includes("Y"),
    minGrade: withs.find(
      (w) => text(w.code) === "DWGRADE" && text(w.operator) === ">=",
    )
      ? (values("DWGRADE")[0] ?? null)
      : null,
  };
}

const minGradeOf = (r: Obj): string | null => {
  const q = list(obj(r.requirement).qualifierArray).find(
    (x) => text(x.name) === "MINGRADE",
  );
  return q ? text(q.minGrade) || null : null;
};

const dontShareFlag = (r: Obj) =>
  [...list(r.qualifierArray), ...list(obj(r.requirement).qualifierArray)].some(
    (q) => text(q.name) === "EXCLUSIVE",
  );

const sharedFlag = (r: Obj) =>
  list(obj(r.requirement).qualifierArray).some(
    (q) => text(q.name) === "NONEXCLUSIVE",
  );

function collect(dwRules: Obj[]): DwRule[] {
  const out: { rule: DwRule; tag: string }[] = [];
  const walk = (
    nodes: Obj[],
    ctx: Pick<DwRule, "group" | "parent" | "shared" | "branch"> & {
      labels: string[];
      block: string;
      dontShare: boolean;
    },
  ) => {
    for (const r of nodes) {
      const type = text(r.ruleType);
      const req = obj(r.requirement);
      const id = text(r.ruleId);
      const label = text(r.label);
      // An if/else Subset or Group passes its branch to the rules inside.
      const own = text(r.ifElsePart);
      const branch: DwRule["branch"] =
        own === "IfPart" ? "if" : own === "ElsePart" ? "else" : ctx.branch;
      const inner = {
        labels: [...ctx.labels, label],
        dontShare: ctx.dontShare || dontShareFlag(r),
      };
      if (type === "Group")
        walk(list(r.ruleArray), {
          ...ctx,
          ...inner,
          branch,
          shared: ctx.shared || sharedFlag(r),
          group: {
            id,
            label,
            needed: Number(text(req.numberOfGroups)) || 1,
            of: list(r.ruleArray).length,
          },
        });
      else if (type === "Subset")
        walk(list(r.ruleArray), {
          ...ctx,
          ...inner,
          branch,
          shared: ctx.shared || sharedFlag(r),
          parent: { id, label },
        });
      else if (type === "Course") {
        const credits = text(req.creditsBegin);
        const classes = text(req.classesBegin);
        const enclosing = ctx.parent ?? ctx.group;
        out.push({
          tag: text(r.labelTag),
          rule: {
            id,
            label: enclosing ? `${enclosing.label} › ${label}` : label,
            dwLabel: label,
            need: credits ? Number(credits) : classes ? Number(classes) : null,
            unit: credits ? "credits" : classes ? "classes" : null,
            options: list(req.courseArray).map(option),
            except: list(obj(req.except).courseArray).map((c) => ({
              subject: text(c.discipline),
              number: text(c.number),
              numberEnd: text(c.numberEnd) || null,
            })),
            shared: ctx.shared || sharedFlag(r),
            group: ctx.group,
            parent: ctx.parent,
            branch,
            minGrade: minGradeOf(r),
            layer: layerOf(inner.labels, ctx.block),
            dontShare: inner.dontShare,
          },
        });
      }
    }
  };
  for (const b of dwRules) {
    const type = text(b.requirementType);
    walk(list(b.ruleArray), {
      group: null,
      parent: null,
      shared: false,
      branch: null,
      labels: [text(b.title)],
      block: text(b.requirementValue) === "REACHACT" ? "REACHACT" : type,
      dontShare: false,
    });
  }
  // Two rules printed alike (GC: the LIT and NONL Arts and Humanities rules
  // in some years) are told apart by Degree Works' label tag; where the tag
  // repeats too (REACH Act's if-branches), by tag and id.
  const count = (key: (x: { rule: DwRule; tag: string }) => string) => {
    const m = new Map<string, number>();
    for (const x of out) m.set(key(x), (m.get(key(x)) ?? 0) + 1);
    return m;
  };
  const byLabel = count((x) => x.rule.label);
  const byTag = count((x) => `${x.rule.label}\u0000${x.tag}`);
  return out.map(({ rule, tag }) => {
    if ((byLabel.get(rule.label) ?? 0) < 2) return rule;
    const suffix =
      tag && (byTag.get(`${rule.label}\u0000${tag}`) ?? 0) < 2
        ? tag
        : `${tag ? `${tag} ` : ""}${rule.id}`;
    return { ...rule, label: `${rule.label} [${suffix}]` };
  });
}

/** The course rules of one Degree Works audit (What-If or a student's),
 *  read from blockArray only. */
export function rulesFromAudit(audit: unknown): DwRule[] {
  return collect(list(obj(audit).blockArray));
}

/**
 * Degree Works' own gen-ed lists (Chip, 2026-12-02: the course list shown on
 * clicking an attribute in Degree Works), from the newest year held:
 * <dir>/source/attributes/<year>/<CODE>.txt, comma or line separated. They
 * add the cross-listed twins the catalog lists leave out.
 */
export function dwAttributeLists(dir = defaultDir()): Record<string, string[]> {
  const base = path.join(dir, "source", "attributes");
  let years: string[];
  try {
    years = fs.readdirSync(base).filter((y) => /^\d{4}-\d{4}$/.test(y));
  } catch {
    return {};
  }
  const newest = years.sort().pop();
  if (!newest) return {};
  const out: Record<string, string[]> = {};
  for (const f of fs.readdirSync(path.join(base, newest))) {
    const m = /^([A-Z]+)\.txt$/.exec(f);
    if (!m) continue;
    out[m[1]] = fs
      .readFileSync(path.join(base, newest, f), "utf8")
      .split(/[,\n]/)
      .map((x) => x.trim())
      .filter(Boolean);
  }
  return out;
}

/** Catalog gen-ed lists joined with Degree Works' own. */
export function withDwAttributeLists(
  catalog: Record<string, string[]>,
  dir = defaultDir(),
): Record<string, string[]> {
  const dw = dwAttributeLists(dir);
  const out: Record<string, string[]> = { ...catalog };
  for (const [k, v] of Object.entries(dw))
    out[k] = [...new Set([...(out[k] ?? []), ...v])];
  return out;
}

const cache = new Map<string, { mtimeMs: number; rules: DwRule[] }>();

/** Degree Works' course rules for a program and catalog year, or null when
 *  no export is held for it. */
export function loadDwRules(
  program: string,
  year: string,
  dir = defaultDir(),
): DwRule[] | null {
  const want = program.trim().toLowerCase();
  const hit = heldFiles(dir).find(
    (h) => h.year === year && h.program.toLowerCase() === want,
  );
  if (!hit) return null;
  const mtimeMs = fs.statSync(hit.file).mtimeMs;
  const cached = cache.get(hit.file);
  if (cached && cached.mtimeMs === mtimeMs) return cached.rules;
  const rules = rulesFromAudit(JSON.parse(fs.readFileSync(hit.file, "utf8")));
  cache.set(hit.file, { mtimeMs, rules });
  return rules;
}

/** One CSV line; a field may be quoted ("Emphasis in A, B"). */
function csvFields(line: string): string[] {
  return [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((m) =>
    m[1] !== undefined ? m[1].replace(/""/g, '"') : m[2],
  );
}

/** <dir>/source/concentrations/<year>/index.csv rows (Major, MajorCode,
 *  Concentration, Code, File) for the program's major: "Financial
 *  Management" is the major of "Financial Management, BS". */
function concentrationRows(
  program: string,
  year: string,
  dir: string,
): { name: string; code: string; file: string }[] {
  const base = path.join(dir, "source", "concentrations", year);
  let lines: string[];
  try {
    lines = fs
      .readFileSync(path.join(base, "index.csv"), "utf8")
      .split(/\r?\n/);
  } catch {
    return [];
  }
  const want = program.trim().toLowerCase();
  return lines
    .slice(1)
    .filter((l) => l.trim())
    .map(csvFields)
    .filter(([major]) => {
      const m = major.trim().toLowerCase();
      return want === m || want.startsWith(`${m},`);
    })
    .map(([, , name, code, file]) => ({
      name: name.trim(),
      code: code.trim(),
      file: path.join(base, file.trim()),
    }));
}

/** The concentrations (emphasis areas) held for a program and year: each a
 *  What-If export of the major with that emphasis chosen. */
export function dwConcentrationsHeld(
  program: string,
  year: string,
  dir = defaultDir(),
): { name: string; code: string }[] {
  return concentrationRows(program, year, dir).map(({ name, code }) => ({
    name,
    code,
  }));
}

const bare = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/^(emphasis|concentration)( area)? in\s+/, "");

/**
 * Degree Works' rules for a program with one concentration chosen: the
 * major's rules (the same as its own export) plus the concentration's, in
 * the concentration layer. Found by full name, code, or a part of the name
 * that only one holds. remark = Degree Works' note on the concentration
 * block (a retired emphasis: "changed to Digital Marketing beginning
 * 2026-2027").
 */
export function loadDwConcentration(
  program: string,
  year: string,
  concentration: string,
  dir = defaultDir(),
):
  | {
      rules: DwRule[];
      concentration: { name: string; code: string };
      remark?: string;
    }
  | { error: string } {
  const rows = concentrationRows(program, year, dir);
  if (rows.length === 0)
    return {
      error: `No concentration exports held for ${program} in ${year}.`,
    };
  const want = bare(concentration);
  const exact = rows.filter(
    (r) => bare(r.name) === want || r.code.toLowerCase() === want,
  );
  const part = exact.length
    ? exact
    : rows.filter((r) =>
        r.name.toLowerCase().includes(concentration.trim().toLowerCase()),
      );
  const names = rows.map((r) => r.name).join("; ");
  if (part.length !== 1)
    return {
      error:
        `"${concentration}" ` +
        (part.length
          ? `names more than one concentration of ${program} (${part.map((r) => r.name).join("; ")})`
          : `is not a concentration held for ${program} in ${year}`) +
        `. Held: ${names}.`,
    };
  const hit = part[0];
  const audit = JSON.parse(fs.readFileSync(hit.file, "utf8")) as unknown;
  const conc = list(obj(audit).blockArray).find(
    (b) => text(b.requirementType) === "CONC",
  );
  const remarkLines = obj(obj(obj(conc).header).remark).textList;
  const remark = Array.isArray(remarkLines)
    ? remarkLines.map(text).join(" ").replace(/\s+/g, " ").trim()
    : "";
  return {
    rules: rulesFromAudit(audit),
    concentration: { name: hit.name, code: hit.code },
    ...(remark ? { remark } : {}),
  };
}

/** One Degree Works option in words: "any GLCH course numbered 1000–2999". */
export function describeDwOption(o: DwOption): string {
  const tag = o.attributes.length ? `${o.attributes.join(" or ")} ` : "";
  const subj = o.subject === "@" ? "" : `${o.subject} `;
  const nums =
    o.number === "@"
      ? ""
      : o.numberEnd
        ? ` numbered ${o.number}–${o.numberEnd}`
        : ` ${o.number}`;
  return `any ${tag}${subj}course${nums}${o.resident ? ", taken at Clemson" : ""}`;
}
