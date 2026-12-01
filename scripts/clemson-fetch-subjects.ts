// Rebuild data/clemson-subjects.json: Banner's subject list (code → name) for
// the given terms, so the advisor reads the right code instead of guessing
// one ("MKTG" for MKT, 2026-12-01). One request per term, 4 s apart, and the
// first failure stops the run (Banner shuts out bursts). Names come from the
// latest term that lists the code.
//
//   npx tsx scripts/clemson-fetch-subjects.ts 202601 202605 202608 202701
import { writeFileSync } from "node:fs";

import { BANNER_USER_AGENT } from "../src/clemson-classes.js";

const SSB = "https://regssb.sis.clemson.edu/StudentRegistrationSsb/ssb";
const terms = process.argv.slice(2).filter((t) => /^\d{6}$/.test(t));
if (terms.length === 0) {
  console.error("usage: clemson-fetch-subjects.ts <term> [<term> ...]");
  process.exit(2);
}

const decode = (s: string) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"');

const subjects: Record<string, string> = {};
for (const [i, term] of [...terms].sort().entries()) {
  if (i > 0) await new Promise((r) => setTimeout(r, 4000));
  const res = await fetch(
    `${SSB}/classSearch/get_subject?searchTerm=&term=${term}&offset=1&max=500`,
    { headers: { "User-Agent": BANNER_USER_AGENT } },
  );
  if (!res.ok) {
    console.error(`term ${term}: HTTP ${res.status}; stopping`);
    process.exit(1);
  }
  const rows = (await res.json()) as { code: string; description: string }[];
  for (const { code, description } of rows)
    subjects[code] = decode(description).replace(`${code}-`, "").trim();
  console.log(`term ${term}: ${rows.length} subjects`);
}

const sorted = Object.fromEntries(
  Object.entries(subjects).sort(([a], [b]) => a.localeCompare(b)),
);
writeFileSync(
  new URL("../data/clemson-subjects.json", import.meta.url),
  JSON.stringify(
    {
      _source: `Banner class search get_subject, terms ${terms.join(", ")}, fetched ${new Date().toISOString().slice(0, 10)}`,
      _note: "Names are Banner's, which cuts some at 30 characters.",
      subjects: sorted,
    },
    null,
    1,
  ) + "\n",
);
console.log(`${Object.keys(sorted).length} subjects written`);
