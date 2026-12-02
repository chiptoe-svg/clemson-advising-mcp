---
name: clemson-schedule-advising
description: Use when answering Clemson class-schedule, section, conflict-check, or degree-advising questions with the Clemson advising MCP tools. Indexes the schedule and catalog tools by purpose, gives the standard multi-tool workflows, and records the known limitations. Per-tool parameters live in each tool's own schema — this doc is for which tool to use when, and how they chain.
---

# Clemson Schedule & Advising

Two MCP servers publish Clemson course data. Both are read-only, both serve
published Clemson data, and **both require a bearer token** — there is no
anonymous access. Whoever runs your client has issued it one.

| Server            | Port | Serves                                           |
| ----------------- | ---- | ------------------------------------------------ |
| schedule (`8766`) | 8766 | Banner class schedule: sections, times, seats    |
| catalog (`8767`)  | 8767 | Degree catalog: plans, requirement rules, gen-ed |

A client may be connected to one or both. If a tool below is "not found", your
client is not connected to that server — not a sign the data does not exist.

**Parameters and return shapes are NOT repeated here.** Every tool arrives with
its own input schema (names, types, descriptions) — read that for the exact
arguments; it is always current. This document covers what a schema can't: which
tool to reach for, the order to call them in, and where the data lies to you.

**Term is optional on every schedule tool, and every one accepts a name.**
`"Fall 2026"`, `"fall"`, and `202608` all resolve; omit `term` and you get the
current registration term. A term the tool cannot parse is an **error** naming
the accepted forms — it is never reported as a term with no data.

---

## Schedule tools (8766)

| Tool                          | Use it to…                                                                                                             | Watch out for                                                                                                                                                                                                                                                                                                          |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search-classes`              | Search by subject and/or course number, with instructor / building-room / days / time / open-seats filters             | **Must** scope by `subject` or `course_number` — an unscoped search is rejected. Snapshot-backed (refreshed ~05:00); pass `refresh: true` only for live seat counts, and only after scoping. **If the response carries `truncated`, the list is PARTIAL and biased** — it is the sections with the MOST OPEN SEATS, so the fullest are the ones missing. Never answer "what was offered", "how many", or any demand question from a truncated page: narrow (`course_number`, `days`, `instructor`) or page: `offset: 0` (`max` up to 500), then the next offset each page names, until you hold all `totalCount`. (A real miss: asked for Summer 2026's GC 4000-level courses, a model reported 2 of 18 from a truncated page.) Sections carry `partOfTerm` verbatim — `1` full term, `H1`/`H2` = Summer 1/Summer 2, `MMA`..`MMD` = mini-mesters; `null` means the snapshot predates the field, NOT that the course had no session. Instructor and room are filters here, not separate tools. Sections list their Banner tags in `attributes` (meanings in `attribute_names`); `attribute: "GLCH"` finds sections carrying a tag with no subject needed. |
| `list-subjects`               | Clemson's subject codes with their names (MKT Marketing); with `term`, only those offered that term | Look a code up here instead of guessing one: a guessed code ("MKTG") is an error naming the close codes, not an empty result. `search-classes` and `find-alternatives` also take a subject's name as listed ("Marketing"). Names are Banner's, some abbreviated. |
| `get-course-details`          | Full detail for one course (`course_code`) or one section (`crn`): description, prereqs, coreqs, credits, restrictions | `course_code` and `crn` are different lookups with different fields. No parsed textbook list — Banner exposes only a bookstore URL.                                                                                                                                                                                    |
| `get-course-facts`           | Catalog facts for MANY courses at once (<=200): credits, title, prereq text+parse, coreq parse, structured coreqs | Batch every course of a plan into ONE call instead of looping `get-course-details`. `found: false` = the catalog has no such course (an absence, not an outage; outages error the whole call). Course rows are the current inventory, not catalog-year-pinned. |
| `check-conflicts`             | Find time-overlapping pairs in a set of CRNs, or test `candidate_crns` against a fixed set                             | TBA/online sections (no meeting time) come back in `conflict_free` because there is no time to conflict — that is not a real compatibility guarantee.                                                                                                                                                                  |
| `find-alternatives`           | Which COURSES can be added around a schedule the student is keeping (`current_crns`), by `subject`, `courses`, or `replacing_crn` | Answers course by course: a lecture and its required lab are one course that fits only when a section of each fits (`options` = the CRN combinations, with credit hours); a lab never appears alone; zero-capacity placeholders are skipped; untimed courses are `arranged`; subject searches are undergraduate-only unless `include_graduate: true`. Relay `summary.text` ("N courses can be added") — never a count of sections. Candidates are checked against `current_crns`, not against each other — pair with `check-conflicts` or `find-section-combinations` when adding more than one. |
| `find-section-combinations`   | One section per course (`groups`) that fit together, around `fixed_crns` and `busy` blocks (work hours, a proposed meeting time) | Sections in one group are alternatives, never compared. Every conflict-free combination (count, 20 listed); a zero carries `blocking` — the reason. Any "can these fit / no combination works" answer, above all a NO, comes from this tool even when the sections are already in the conversation. `search_complete: false` means the count is a lower bound. Seats are not considered. |
| `get-sections-by-crn`         | Confirm CRNs you already have: authoritative rows and meetings straight from the snapshot                              | `not_found` is the load-bearing half — it means the snapshot was read and has no such CRN. `has_snapshot: false` means nothing was checked, and `not_found` is then empty rather than listing every CRN as fake.                                                                                                       |
| `resolve-crns`                | Get CRNs for course + section pairs, for schedule data that carries no CRNs                                            | Results align **by index** with the input. A null means no single match — none, or several. It never guesses between candidates.                                                                                                                                                                                       |
| `get-instructor-classes` (admin scope)      | Everything each listed instructor teaches; optional day/window filter for teaching conflicts                           | Statuses are explicit: `teaching`/`not_teaching` unfiltered, `busy`/`free` filtered. `not_teaching` is NOT free — the snapshot sees only teaching. Emails match exactly; ambiguous names return candidates.                                                                                                            |
| `get-teaching-load` (admin scope)           | Weekly contact hours + credit hours per instructor — by subject (e.g. `GC`), instructor list, or both                  | Two measures, never conflated. `untimed_sections` is reported separately — a contact-hour total never hides an online/arranged section. Co-taught sections attribute fully to each listed instructor; with a subject, load OUTSIDE that subject is not counted (the response's `scope` says so).                       |
| `get-course-offerings`        | Which terms each course ran (counts) + per-season evidence and `estimated_probability` with label — offering patterns | Read `observed_terms` FIRST: an unobserved term is UNKNOWN, never "not offered"; observed-but-absent means it did not run that term. Old course codes keep their history. Batch all of a plan's courses into one call. Quote `estimated_probability` to a student only as an estimate from history — the registrar has promised nothing. EXCEPTION: a season with `known_decision` (label `ruled out`/`confirmed`) is a recorded departmental decision and overrides the estimate — give THAT as the answer, citing its note/source.                                                                                    |
| `get-course-enrollment-history` (admin scope) | ENROLLMENT + capacity per course per term (<=200 courses, <=50 terms) — demand and capacity planning | Batch the whole question into ONE call; the sibling `get-course-offerings` has counts but no enrollment. CHECK each observed term's `status`: `pre_term` means the snapshot predates the term, so its numbers are registration-in-progress, NOT comparable demand — charting them beside `final` terms invents a cliff. `fill_rate` above 1.0 is real (labs run over cap). Unobserved term = unknown, never zero demand. |
| `get-schedule-freshness`      | How old the snapshot is for a term                                                                                     | Ask before trusting seat counts. `has_snapshot: false` means that term has not been ingested — it does not mean the term does not exist.                                                                                                                                                                               |
| `list-clemson-terms`          | Banner term codes                                                                                                      | Rarely needed — the search tools default their own term.                                                                                                                                                                                                                                                               |

## Catalog tools (8767)

| Tool                        | Use it to…                                                                                                                         | Notes                                                                                                                                                                                               |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list-programs`             | See which programs the catalog covers                                                                                              | Start here when a program name is uncertain; names are the registrar's ("Marketing, BS").                                                                                                           |
| `list-catalog-years`        | Get a valid `catalog_year`                                                                                                         | Students are pinned to their matriculation year — never mix years.                                                                                                                                  |
| `get-program-plan`          | Full semester-by-semester degree plan                                                                                              | Groups → items (`fixed_course` / `choice` / `slot`) → footnotes. Includes `source_url`; cite it.                                                                                                    |
| `get-requirement-rules`     | Named requirement slots: lab science, specialty area, technical                                                                    | The `slot_type` values here are what `find-requirement-sections` expects as `requirement`.                                                                                                          |
| `get-degree-requirements`   | Requirements as the REGISTRAR states them (Degree Works), for a program + catalog year                                             | A DIFFERENT PROVENANCE from `get-program-plan`: the catalog says what to take and when, this says what actually SATISFIES each requirement. Note `unit` — 3 credits and 1 class differ — and `conjunction` ('and' = take all). `alternatives` are whole routes: satisfy ONE. An empty list means no audit imported, NEVER a degree without requirements. |
| `get-gen-ed`                | Gen-Ed categories with minimum credits and allowed courses                                                                         | Apply the `rules` constraint sentences (e.g. Social Sciences "two different fields").                                                                                                               |
| `get-course`                | One course's catalog entry                                                                                                         | Catalog prose, not a section. An unreadable catalog is an ERROR here, never `found: false`.                                                                                                         |
| `list-courses`              | Courses by subject and/or catalog-number range — resolves DegreeWorks-style wildcards (`MGT @`, `ACCT 3000:3999`)     | Reads the CURRENT course inventory; rows are not catalog-year-pinned and the response says so. Requires at least one filter.  |
| `find-course-in-program`    | Whether a course appears anywhere in a program                                                                                     | Searches **both** requirement stores and says so, which is what makes its `found: false` trustworthy.                                                                                               |
| `get-program-requirements`  | Requirement rules for a minor or certificate                                                                                       | Partial or misspelled names return candidates.                                                                                                                                                      |
| `get-department-rules`      | A department's recorded decisions: slot allow/deny lists AND the official faculty roster (`faculty`, with `banner_name` join keys) | Departmental provenance, not published catalog. Scope-gated: absent from `tools/list` without the `clemson.department` grant — absence means your token lacks the scope, not that no roster exists. |
| `get-department-doc`        | A department's advising-policy document                                                                                            | Same provenance and scope gate. Omit `department` to list known ids.                                                                                                                                |
| `find-requirement-sections` | **The advising join** — sections that fill a named requirement slot AND are offered this term AND are prereq-eligible              | Also takes a Degree Works requirement name or id ("Arts and Humanities (Literature)"). An unknown name returns the valid names inline, so retry from that list. Prereq check is AND-logic only (see below).                                                                       |
| `get-program-graph`         | A whole degree as a graph: requirements, planned courses with structured prerequisite rules, chain bounds, seasons, critical path | One call for multi-semester planning. With `completed_courses` (grades optional, `"ACCT 2010:C"`) each course gets eligible / conditional / not_eligible / undetermined — prerequisite OR-logic and same-term rules are exact for plan courses. |
| `what-if-plan`              | "What happens if…": a course moved later/earlier, a term skipped — courses that move, verdict, caveat | Use instead of deriving it from the graph. `delay_terms` counts fall/spring terms ("the following fall" from a fall term = 2). For "can this wait?", `slack` on get-program-graph already answers. |

Both servers also serve `list-skills` / `get-skill-docs` (catalog:
`list-catalog-skills` / `get-catalog-skill-docs`) — that is how you are reading this. The
catalog server's `gc-advisor` document is the advising playbook: degree-audit
logic, specialty-area approval, lab co-requisite pairs, transfer credit.

**Your host may add its own tools** — rendering a schedule, saving a document,
activating tool categories. Those are not from these servers, are not described
here, and their absence says nothing about the data.

---

## Standard workflows

**Open sections for a subject**
`search-classes { subject, open_seats_only }` → `get-course-details { crn }` for
any CRN needing full detail.

**Does a proposed schedule conflict?**
Collect CRNs (`search-classes` / `find-requirement-sections`) →
`check-conflicts { crns }`.

**Which sections of A and B (and C…) can be taken together? / What if X moved?**
`find-section-combinations { groups: [{course: "GC 4061"}, {course: "GC 4401"}], fixed_crns, busy }`
— one group per course; a hypothetical meeting or a work shift goes in `busy`
(`{days: "MW", start: "1415", end: "1700", label}`, R = Thursday). Never reason
the pairings out by hand, and never answer "no" without this tool's `blocking`.

**Verify a schedule someone gave you**
`get-sections-by-crn { term, crns }` — check `not_found` before believing any
CRN a person or a model produced. If the schedule names courses and sections but
no CRNs, `resolve-crns` first.

**Find eligible sections for a requirement slot**
`find-requirement-sections { requirement, completed_courses, …constraints }` —
an unknown `requirement` returns the valid slot list inline, so this is usually
one call, two at most. Then `check-conflicts` against anything already fixed.

**Who teaches a subject / who is teaching but NOT on the department's roster** (admin scope)
`get-teaching-load { subject }` lists EVERYONE on that subject's sections this
term (names, emails, load); `get-department-rules { department }` `.faculty` is
the official roster. The set difference is the answer. Two calls — never page
`search-classes` per course number for this.

**"What 3000/4000-level courses ran in <term>?" — do NOT reach for search-classes**
There is NO way to express a level range on `search-classes`: `course_number`
is an EXACT match, so `subject: GC` is the only option, and that truncates —
which is precisely how a model once answered "Summer 2026 had two GC 4000-level
offerings" when eighteen sections ran. Cross the two servers instead, in two
calls that cannot truncate:
`list-courses { subject: "GC", number_min: 4000, number_max: 4999 }` (catalog)
→ `get-course-enrollment-history { courses: <those codes>, terms: [<term>] }`
(schedule, admin scope; on an advising key, or if you only need whether it
ran, use `get-course-offerings`). The
first gives every catalogued course at that level, the second says which
actually ran, how many sections, and how full. The same shape answers "every
course in a subject" — never page `search-classes` for inventory questions.

**Full advising session**
`get-program-plan` (identify open slots) → `get-requirement-rules`
(explicit courses and slot names for those slots) → `find-requirement-sections`
per open slot → `check-conflicts` on the candidate set. For lab pairs, confirm
**both** halves have seats and do not conflict.

---

## Known limitations

- **Prereq eligibility is AND-logic.** `find-requirement-sections` marks
  `prereqEligible` true only when **every** parsed prereq code is in
  `completed_courses`. A real "GC 1010 **or** GC 2010" prereq can be reported
  `false` when the student has only one. Always show `prereqText` for OR-logic
  courses so the student can verify.
  For plan courses, `get-program-graph` evaluates the reviewed rule exactly
  (OR, same-term, grade minimums) — prefer its `status` when planning.
- **TBA / async sections have no meeting rows.** They appear in searches but
  carry no meetings, so `check-conflicts` returns them `conflict_free` (and
  `find-section-combinations` fits them anywhere, with a note) — not a
  guarantee of real compatibility.
- **Snapshot lag.** The schedule snapshot refreshes ~05:00; seat counts can be
  ~24h old. Fine for "what are the sections?"; for "is there a seat right now?"
  use `search-classes { refresh: true }` (scoped first). `find-requirement-sections`,
  `find-alternatives` and `find-section-combinations` have no live-refresh
  option — only `search-classes` does.
- **Day ordering is MTWRFSU.** Meeting days are always Monday-first: M T W R F S
  U (S = Saturday, U = Sunday). A MWF class is `"MWF"`, never `"FMW"`.
- **`find-requirement-sections` needs both data sets.** It joins the Banner
  snapshot to the catalog database, so a term with no snapshot yet (a newly
  opened term before the daily refresh) errors — retry after the next refresh.
  Besides the catalog's named slots it fills any Degree Works requirement of
  the programs whose rules are held ("Arts and Humanities (Literature)",
  "Global Challenges"); `check-course-requirements` says what one course can
  count for. Large answers are a ranked page (`more`, `offset`, `by_subject`),
  prerequisites met first, then courses that `unlocks` later planned courses —
  say what each unlocks, it is what keeps a student on time:
  ask the student for a subject or time preference instead of paging through
  everything; an `open_rule` answer needs `subjects` before it lists sections. For other programs, use `search-classes` with course codes from
  `get-program-plan` or `get-program-requirements`.
- **No standalone room tools on the advising surface.** Rooms are the
  `building_room` filter on `search-classes`. A room alone is enough
  (`building_room: "Godfrey 201"`, plus `days` if asked) to list what meets
  there; read the gaps off that list. Free-room and slot finding
  (`find-free-rooms`, `find-offering-slots`) and the double-booking report
  (`find-schedule-conflicts`) exist only for keys holding the admin scope —
  they are department-scheduling tools, not advising ones.
  (Instructor tools DO exist — `get-instructor-classes` and
  `get-teaching-load` above — but also only for admin-scope keys; on an
  advising key, `search-classes` with `instructor` answers "who teaches X".)

<!-- The stamp below pairs the Known-limitations section with the toolsets it
     was written against. When a tool is added, removed, or renamed, the
     skill-doc-limitations test fails until a person RE-READS the limitations
     for absence claims that stopped being true, then updates the stamp.
     (Origin: a bullet denying instructor tools outlived their arrival and
     sent live models paging search-classes instead.) -->
<!-- limitations-reviewed-against: schedule=17912f29ba6d catalog=bc27368494cf -->
