// Server instructions — the "here is how to use me" document every client
// receives ONCE, automatically, in the MCP initialize response.
//
// WHY THIS EXISTS (2026-08-27, owner suggestion): these servers already ship
// skill documents behind list-skills / get-skill-docs, but that is opt-in
// discovery — an agent has to already suspect the docs exist and then spend two
// calls fetching them. Measured reality: 8 calls out of 366. Most clients never
// look, so the guidance may as well not be there.
//
// MCP's `instructions` field solves the delivery problem the skill tools cannot:
// it is part of InitializeResult, so it arrives at connection time whether or
// not the agent thinks to ask, and costs no tool call. The skill tools remain
// for depth; this is the part that must reach EVERY client.
//
// CONTENT RULE: this text is prepended to a model's context on every session
// with this server. It must earn its tokens. Put here only what a competent
// agent would otherwise get WRONG — not a tool listing (the client already has
// tools/list with full descriptions), and not prose about what Clemson is.
// Each line below traces to an observed failure.

import { subjectGlossaryText } from "../clemson-subjects.js";
import crypto from "crypto";

/**
 * A short, stable fingerprint of the exposed tool surface. Clients that cache
 * these instructions can compare it across connections and re-read only when it
 * changes — the "or when toolsets have changed" half of the one-time-fetch idea.
 * Derived from tool NAMES only, so a description edit does not churn the hash
 * while adding, removing, or renaming a tool does.
 */
export function toolsetVersion(toolNames: readonly string[]): string {
  return crypto
    .createHash("sha256")
    .update([...toolNames].sort().join("\n"), "utf-8")
    .digest("hex")
    .slice(0, 12);
}

const SHARED = `
These tools return published Clemson data. Every answer you give from them
should be traceable to what they returned — do not supplement from memory, and
do not infer a fact the tools did not state. Each response carries a \`_source\`.
`.trim();

const PUBLIC_GUIDANCE = `
This server serves the CLASS SCHEDULE (sections, meeting times, instructors,
seats) for a given term.

What agents get wrong here:

- SCHEDULE DATA IS A DATED SNAPSHOT, not live Banner. Seat counts and section
  lists were true when the snapshot was taken. Call \`get-schedule-freshness\`
  before making any claim about seat availability, and state the as-of time when
  you do. Never tell a student a seat is open without it.
- SECTIONS WITH NO MEETING TIME EXIST (online, asynchronous, arranged). Any
  day/time filter silently excludes them. If a student asks for "afternoon
  classes", untimed sections are not absent from the catalog — they are absent
  from your filter. Say so.
- TERMS ARE EXPLICIT. Pass the term the user named. If they named none, the
  tools default to the current registration term — say which term you used,
  since "fall" is ambiguous in August. \`list-clemson-terms\` is only for
  finding a term code you cannot otherwise determine.
- A CRN SOMEONE GAVE YOU IS A CLAIM, NOT A FACT. Verify CRNs with
  \`get-sections-by-crn\` before repeating them: its \`not_found\` is
  authoritative (the snapshot was read), which is exactly what catches a
  fabricated or mistyped CRN.
`.trim();

// Only for a consumer that can call get-instructor-classes (admin scope):
// naming a tool the reader cannot call costs it a step (2026-11-22).
const NOT_TEACHING_GUIDANCE = `
- "NOT TEACHING" IS NOT "FREE". \`get-instructor-classes\` answers what people
  teach (and, with a day/window filter, who has a teaching conflict). A person
  with no sections this term is reported \`not_teaching\` — the snapshot sees
  only teaching, so never present that as availability.
`.trim();

const CATALOG_GUIDANCE = `
This server serves the DEGREE CATALOG (program plans, requirement rules, General
Education, prerequisites) for the College of Business programs.

What agents get wrong here — the first point is the one that has actually caused
a wrong answer to a real advisor:

- A PROGRAM'S REQUIREMENTS LIVE IN TWO SEPARATE STORES. The named requirement
  slots (lab science, specialty area, technical, REACH) come from
  \`get-requirement-rules\`. Everything else — most required courses, and all
  one-of choice slots — lives in the semester plan from \`get-program-plan\`.
  NEITHER tool sees the other's data.
  Therefore: a course absent from one of them is NOT absent from the degree.
  To answer "does this program require X" or "what is the X requirement", call
  \`find-course-in-program\`, which searches BOTH and whose not-found IS
  authoritative. For example, PCID 3040/3140 is a 3-credit choice slot in the
  plan that \`get-requirement-rules\` never mentions.
- PROGRAM AND CATALOG YEAR ARE REQUIRED and there is no default program. Eight
  programs exist; if you were not told which, ask rather than assuming. If the
  session supplied one by assumption rather than choice, say which you used.
- PREREQUISITE ELIGIBILITY IS THREE-VALUED, not yes/no. \`find-requirement-sections\`
  returns \`prereqEligible: "eligible" | "not_eligible" | "undetermined"\`.
  "undetermined" is the honest answer for a rule the structured data cannot
  decide — an OR ("ECON 2000 or ECON 2110 or ECON 2120"), a grade minimum, a
  standing or consent gate, or a text that did not parse. That is roughly a
  third of courses with prerequisites. NEVER report a student ineligible on an
  "undetermined": read \`prereqText\` and tell them what the rule says.
- AUDIT VERDICTS FOR NON-GC PROGRAMS ARE ADVISORY. Confirm against DegreeWorks.
- REQUIREMENTS ARE PER CATALOG YEAR. A student follows the catalog they entered
  under, which is often not the newest.
`.trim();

/**
 * The instructions document for one server. `name` is the server name passed to
 * buildServer ("advising-mcp-schedule" / "advising-mcp-catalog").
 */
export function serverInstructions(
  name: string,
  toolNames: readonly string[],
): string {
  const specific = name.includes("catalog")
    ? CATALOG_GUIDANCE
    : toolNames.includes("get-instructor-classes")
      ? `${PUBLIC_GUIDANCE}\n${NOT_TEACHING_GUIDANCE}`
      : PUBLIC_GUIDANCE;
  // Named from the VISIBLE tool list, never hardcoded: the catalog server
  // renames these tools, and a scoped consumer (e.g. clemson.schedule only)
  // cannot see them at all. Naming a tool the reader cannot call is the defect
  // this replaces.
  const listTool = toolNames.find((n) => /^list-(?:[a-z]+-)?skills$/.test(n));
  const docTool = toolNames.find((n) => /^get-(?:[a-z]+-)?skill-docs$/.test(n));
  const skillParagraph =
    listTool && docTool
      ? [
          "",
          `SKILL DOCUMENTS AND STALENESS. \`${listTool}\` / \`${docTool}\` carry longer`,
          "worked examples. Fetch them ONCE and reuse them — but every tool result",
          'carries `_meta["cuassistant/skillsVersion"]`, a digest of the skill',
          "documents' content. Record it when you fetch the docs; if a later result",
          "shows a different value, your copy is out of date — re-fetch it with the",
          'tool named in `_meta["cuassistant/skillsDocTool"]`. The version changes',
          "only when the documents' CONTENT changes, so it will not churn.",
        ]
      : [];
  // Clemson's subject codes, where the model reads them before its first
  // call (Chip, 2026-12-01: "MKTG" was guessed for MKT). Only on the
  // schedule server, and only when a tool that takes a subject is visible.
  const glossary =
    !name.includes("catalog") &&
    toolNames.some((n) => n === "search-classes" || n === "find-alternatives")
      ? subjectGlossaryText()
      : "";
  const glossaryParagraph = glossary
    ? [
        "",
        "SUBJECT CODES (use these; a subject's name as listed also works):",
        glossary,
      ]
    : [];
  // The glossary is part of what a client caches, so it is part of the
  // version: new subjects make a cached copy stale.
  const version = toolsetVersion(
    glossary ? [...toolNames, `subjects:${glossary}`] : toolNames,
  );
  return [
    specific,
    ...glossaryParagraph,
    "",
    SHARED,
    "",
    `Toolset version: ${version} (${toolNames.length} tools).`,
    "These instructions change only when the toolset does; cache them against",
    "that version and re-read when it differs.",
    ...skillParagraph,
  ].join("\n");
}
