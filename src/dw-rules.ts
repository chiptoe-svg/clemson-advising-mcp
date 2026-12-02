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
  /** Enclosing "Choose from N" group. */
  group: { id: string; label: string; needed: number } | null;
  /** Enclosing Subset (e.g. Global Challenges' two options). */
  parent: { id: string; label: string } | null;
  /** Degree Works if/else branch the rule sits in. */
  branch: "if" | "else" | null;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {};
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

function defaultDir(): string {
  return path.join(STATE_DIR, "registrar");
}

/** Program name for an export, from the parsed copy beside it. */
function programOf(dir: string, year: string, slug: string): string | null {
  try {
    const p = JSON.parse(
      fs.readFileSync(path.join(dir, year, `${slug}.json`), "utf8"),
    ) as { program?: unknown };
    return typeof p.program === "string" ? p.program : null;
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
  };
}

const sharedFlag = (r: Obj) =>
  list(obj(r.requirement).qualifierArray).some(
    (q) => text(q.name) === "NONEXCLUSIVE",
  );

function collect(dwRules: Obj[]): DwRule[] {
  const out: { rule: DwRule; tag: string }[] = [];
  const walk = (
    nodes: Obj[],
    ctx: Pick<DwRule, "group" | "parent" | "shared">,
  ) => {
    for (const r of nodes) {
      const type = text(r.ruleType);
      const req = obj(r.requirement);
      const id = text(r.ruleId);
      const label = text(r.label);
      if (type === "Group")
        walk(list(r.ruleArray), {
          ...ctx,
          shared: ctx.shared || sharedFlag(r),
          group: {
            id,
            label,
            needed: Number(text(req.numberOfGroups)) || 1,
          },
        });
      else if (type === "Subset")
        walk(list(r.ruleArray), {
          ...ctx,
          shared: ctx.shared || sharedFlag(r),
          parent: { id, label },
        });
      else if (type === "Course") {
        const credits = text(req.creditsBegin);
        const classes = text(req.classesBegin);
        const branch = text(r.ifElsePart);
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
            branch:
              branch === "IfPart"
                ? "if"
                : branch === "ElsePart"
                  ? "else"
                  : null,
          },
        });
      }
    }
  };
  for (const b of dwRules)
    walk(list(b.ruleArray), { group: null, parent: null, shared: false });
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
