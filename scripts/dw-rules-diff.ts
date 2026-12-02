// Report only: what changes when requirement answers move from the old
// text-parsed registrar rules (state/registrar/<year>/<slug>.json) to Degree
// Works' own What-If exports (state/registrar/source/...). 2026-12-02.
//
//   npx tsx scripts/dw-rules-diff.ts > report.txt
//
// Per program/year: requirements only in one (the old labels were cut off,
// so they are compared by prefix), ranges whose upper end is not 4999 (the
// old import stored every range as "N and up"), and rules that may also count
// elsewhere (NONEXCLUSIVE, which the old import never had).
import fs from "node:fs";
import path from "node:path";

import { STATE_DIR } from "../src/config-mcp.js";
import { dwProgramsHeld, loadDwRules } from "../src/dw-rules.js";

const DIR = path.join(STATE_DIR, "registrar");
const norm = (s: string) =>
  s.toLowerCase().replace(/[*#]/g, "").replace(/\s+/g, " ").trim();

let totals = { narrow: 0, shared: 0, oldOnly: 0, newOnly: 0 };
for (const { program, year } of dwProgramsHeld(DIR)) {
  const rules = loadDwRules(program, year, DIR) ?? [];
  const oldFile = fs
    .readdirSync(path.join(DIR, year))
    .map((f) => path.join(DIR, year, f))
    .find((f) => {
      try {
        return JSON.parse(fs.readFileSync(f, "utf8")).program === program;
      } catch {
        return false;
      }
    });
  const old: { display_name?: string }[] = oldFile
    ? (JSON.parse(fs.readFileSync(oldFile, "utf8")).requirements ?? [])
    : [];
  const oldNames = old.map((r) => norm(r.display_name ?? "")).filter(Boolean);
  // A group's or subset's own label counts: the old import kept groups as
  // one row ("MODERN LANGUAGE REQUIREMENT"), Degree Works lists each option.
  const newNames = rules.flatMap((r) =>
    [r.dwLabel, r.group?.label, r.parent?.label]
      .filter((x): x is string => !!x)
      .map(norm),
  );
  const matches = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);
  const oldOnly = oldNames.filter((o) => !newNames.some((n) => matches(n, o)));
  const newOnly = rules.filter(
    (r) =>
      !oldNames.some((o) =>
        [r.dwLabel, r.group?.label, r.parent?.label]
          .filter((x): x is string => !!x)
          .some((l) => matches(norm(l), o)),
      ),
  );
  const narrow = rules.flatMap((r) =>
    r.options
      .filter((o) => o.numberEnd && o.numberEnd !== "4999")
      .map((o) => `${r.label}: ${o.subject} ${o.number}:${o.numberEnd}`),
  );
  const shared = rules.filter((r) => r.shared).map((r) => r.label);
  totals = {
    narrow: totals.narrow + narrow.length,
    shared: totals.shared + shared.length,
    oldOnly: totals.oldOnly + oldOnly.length,
    newOnly: totals.newOnly + newOnly.length,
  };
  console.log(
    `\n## ${program} ${year}: ${rules.length} Degree Works rules, ${old.length} old`,
  );
  for (const n of narrow) console.log(`  range not ending 4999 — ${n}`);
  for (const s of shared) console.log(`  may also count elsewhere — ${s}`);
  for (const o of oldOnly) console.log(`  only in the old import — ${o}`);
  for (const r of newOnly) console.log(`  only in Degree Works — ${r.label}`);
}
console.log(
  `\nTotals: ${totals.narrow} ranges not ending 4999, ${totals.shared} shared rules, ` +
    `${totals.oldOnly} old-only, ${totals.newOnly} Degree-Works-only requirements.`,
);
