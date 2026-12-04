# Overview: from Clemson's published data to an answer

This is the one document that follows the data end to end — where it comes
from, how it is collected, where it rests, and what each tool on the two MCP
servers does with it. It is the second thing to read after `security.md`.

Every tool description in Part 2 is the text the servers actually send to a
client. A test (`test/docs-tool-inventory.test.ts`) fails if a tool is added,
removed, or renamed without this page changing, so the inventory here cannot
drift from what is served.

---

## Part 1 — The data, source to answer

Two independent pipelines feed two independent servers. They never share a
process, and neither pipeline runs on a request.

```
 SOURCE (Clemson)              COLLECTION                        REST                       SERVING
 ───────────────               ──────────                        ────                       ───────
 Banner "Browse Classes"  ──▶  refresh job, daily 05:00     ──▶  state/clemson/<term>.db  ──▶  schedule server  (8766)
 regssb.sis.clemson.edu        scripts/clemson-refresh.ts        one SQLite file per term       11 tools
 public JSON endpoints         one sweep per live term           sections · meetings ·
                                                                 instructors · meta

 catalog.clemson.edu      ──▶  rebuild, about once a year   ──▶  core/db/catalog.db    ──▶  catalog server   (8767)
 (Acalog; a JS app)            core/scripts/rebuild_db.sh        one SQLite file                11 tools
                               Playwright render → parsers       programs · plans · rules ·
                               → LLM extraction (minors)         courses · gen-ed · footnotes

 CuSectionOverview report ──▶  exported by hand, once       ──▶  data/clemson-room-capacity.json  (read by both; not served today)
```

### 1a. The class schedule

**Source.** Banner's Student Registration Self-Service, at
`regssb.sis.clemson.edu/StudentRegistrationSsb/ssb` — the same public,
unauthenticated JSON endpoints the "Browse Classes" web page calls
(`classSearch/getTerms`, `term/search`, `searchResults/searchResults`, and the
per-section detail endpoints). No login, no student data.

**Collection.** `npm run clemson:refresh`, installed as a launchd job at 05:00
daily. It asks Banner for its term list, keeps every term Banner does not label
"View Only" plus any future term numbered above them (so a term that has been
published but not yet opened for registration is captured from day one), and
sweeps each: pages of 500 sections, capped at 40 pages, 200–400 ms between
requests, 1 s between terms, at most three attempts, `Connection: close` on
every request so Banner's load balancer pins the session correctly, and a
`User-Agent` naming this service and repository. Today that is the live terms
(currently six, about 20,000 sections) in under three minutes. A sweep that
does not complete is discarded; the previous snapshot stays in place and the
job reports `FAILED` for that term. Alongside the live terms, **34 term
snapshots are held in total — every fall, spring, and summer back to Spring
2016** (one-time backfill, 2026-09-06): past terms never change, so they are
never re-swept, and they feed `get-course-offerings`' history.

**Rest.** One SQLite file per term under `state/clemson/`, written atomically
(temp file, then rename) so a reader never sees a half-written snapshot. Four
tables: `sections` (CRN, course, section, title, credits, seats, enrolment),
`meetings` (day, start and end minute, building, room — one row per meeting
day), `instructors`, and `meta` (when it was fetched). ~3 MB per term.

**Serving.** The schedule server opens the term's file read-only per request.
Nine of its eleven tools read only the snapshot. Three reach Banner live:
`list-clemson-terms`, `get-course-details`, and `search-classes` when a caller
passes `refresh: true` for current seat counts. Every answer carries the
snapshot's `data as of` time.

### 1b. The curriculum catalog

**Source.** `catalog.clemson.edu`, Clemson's online catalog (Acalog). It is a
JavaScript application, so program pages do not exist as static HTML.

**Collection.** `core/scripts/rebuild_db.sh`, run by hand about once a year
when a new catalog year is published — never on the serving host. Eight steps:

1. The Graphic Communications BS across eight catalog years (page discovery and
   ingest).
2. Six more College of Business majors across four years — Accounting,
   Economics BA and BS, Financial Management, Management, Marketing.
3. Pre-Business.
4. The course catalog: 4,085 course pages, cached so only changed pages are
   re-fetched.
5. Minors and certificates: their requirements are prose, so a language model
   extracts them into structured rules. The extraction is cached by page
   content; a page Clemson has edited misses the cache and is re-extracted,
   which is why a rebuild needs an LLM endpoint even with a warm cache.
6. Requirement rules, General Education, and academic regulations for every
   year.
7. Corequisites and per-course source URLs.
8. Department "packs" — per-program overlay rules (which courses satisfy a
   Specialty Area slot, for instance) that the catalog states in prose or not
   at all.

Program pages are rendered with a headless browser (Playwright) and parsed;
every page fetched is kept under `core/data/raw/` and committed, so the
database can be rebuilt from this repository alone. `core/README.md` maps the
package.

**Rest.** One SQLite file, `core/db/catalog.db` (~5.7 MB), with tables for
catalog years, programs, plan items (the semester-by-semester plan), requirement
groups and rules, courses, gen-ed categories, footnotes, academic regulations,
and the source snapshot each row came from. Reference census: 997 programs (of
which 879 minors and 82 certificates), 4,085 courses, 1,057 effective rules.

**Serving.** The catalog server reads that file in-process, read-only. Nothing
spawns Python. Every catalog read is a SQLite query in Node; the Python that
built the database is checked against those reads by a differential test across
every program and catalog year.

### 1c. One hand-exported file

Banner's public feed carries no room capacity, so `data/clemson-room-capacity.json`
(435 rooms → seat count) was exported once from a report behind Clemson SSO.
`security.md` §1 names it as the one non-published input. It is loaded by both
servers, attached to meeting records internally, and — today — dropped before
anything is sent to a caller.

### 1d. What a client receives besides tool results

- A text preamble at `initialize`, describing the server.
- Skill documents — advising guidance for a model, served by `list-skills` /
  `get-skill-docs` (schedule) and `list-catalog-skills` / `get-catalog-skill-docs`
  (catalog). One document on the schedule server, two on the catalog server;
  anything else on disk is refused by name.
- A skills version in every result's `_meta`, so a client that caches those
  documents knows when to re-fetch.

---

## Part 2 — Every tool, as the servers describe it

Both servers require a bearer token, are read-only, and filter every listing
and every call by the caller's scope. "Snapshot" means the term's SQLite file;
"live" means a request to Banner at call time.

### Schedule server — `advising-mcp-schedule`, port 8766

Every tool that takes a `term` accepts a code (`202608`) or a name
(`"Fall 2026"`) and defaults to the current registration term. A term the
server cannot parse is an error; a valid term with no snapshot is reported as
`has_snapshot: false`, never as an error and never as "no such term".

#### `search-classes`

Search Clemson class sections by subject and/or course number, with optional
filters: instructor, building/room, days, earliest and latest meeting time,
open seats only. One of `subject` or `course_number` is required — an unscoped
whole-term search is refused. Large result sets return the top sections by open
seats plus a `needsNarrowing` summary. Reads the snapshot; `refresh: true`
forces a live Banner query for up-to-the-minute seats. `subject` also takes a
subject's name as listed ("Marketing"); a subject with no section in the term
is an error naming the close codes, not an empty result. Each section lists
its Banner tags in `attributes` (GLCH, NONL, LIT, HONR, …) with
`attribute_names` saying what they mean; `attribute: "GLCH"` keeps only
sections carrying that tag and needs no subject (not with `refresh`). A term
whose tags were never recorded answers an attribute search with an error.

#### `list-subjects`

Clemson's subject codes with their names (MKT Marketing, GC Graphic
Communications), from Banner's own list in `data/clemson-subjects.json`
(rebuilt by `scripts/clemson-fetch-subjects.ts`). With `term`, only the
subjects that have sections that term. A lookup, so the list is not loaded into
every session; the server instructions point at it.

#### `get-course-details`

Details for one course (`course_code`, e.g. `GC 3010`: description,
prerequisites, corequisites, restrictions, credits) or one section (`crn`).
Corequisites come from the catalog's structured field; a course with none
listed returns an empty list rather than an inferred one. Not a search. Live
(reads Banner). A course the catalog database lacks but Banner offers (the
catalog lags new courses) answers from the schedule — `in_catalog: false` and
`in_schedule` with term, title, credit hours, cross-list and tags.

#### `get-course-facts`

Catalog facts for **many** courses in one call — credits, title, prerequisite
text and parse, corequisite parse, and the structured `coreqs` pairing — the
per-course `get-course-details` loop a degree audit used to need, collapsed
into one read (up to 200 codes, normalized and deduplicated). Three-state per
entry: `found: true` with the facts; `found: false` when the published catalog
has no such course — a data absence, never an outage, because an unavailable
catalog fails the whole call loudly. Current course inventory, not
catalog-year-pinned. Catalog database; no Banner load.

#### `search-courses`

Courses by topic — "a course that meets my Non-Literature requirement and has a
design element". Keyword search, ranked, over every course's title and catalog
description plus its course profile where one is filed (words match in any
form; OR widens). Filters: `requirement` (a gen-ed area: the newest catalog's
list together with Banner's current tags), `courses` (any other requirement's
list), `term` (only courses with a section then, with section and open-seat
counts) and `open_seats_only`. A filtered set of 100 or fewer is listed whole,
matches first, so a fit the words miss can still be judged. `kind`: `keyword`
(default) matches words; `vector` matches meaning (the campus
qwen3-embedding-4b model, vectors in `state/course-embeddings.db`, refreshed by
the course-profiles job); `both` combines the two — each reranked by the campus
qwen3-rerank-4b model. If that service is down, `both` answers by keyword and
says so. The index rebuilds
itself when the catalog or a profile changes. Catalog database and snapshots;
no Banner load.

#### `check-conflicts`

Which CRNs in a set have time conflicts, pair by pair. Optional
`candidate_crns` tests whether adding sections would conflict with the fixed
set. Deterministic, from the snapshot. Sections with no meeting time cannot
conflict and are reported as such — that is not a compatibility guarantee.

#### `find-alternatives`

Which **courses** can be added around a student's existing schedule
(`current_crns`), course by course — never a section count. Scope it with a
`subject`, a list of `courses` (up to 20), or `replacing_crn` for a swap;
optional credits, days, time-of-day, excluded-day and open-seats filters. A
course and its catalog corequisites (lecture + required lab) are one entry
that fits only when a section of each clears the kept CRNs and each other;
`options` lists the fitting CRN combinations with credit hours, and a course
that does not fit carries the `reason` (the kept CRNs blocking it, or its lab
that has no fitting section). A lab is never listed alone: a lab shared by
alternative lectures goes with either one, a lab the catalog lacks is paired
only when its title is the course's plus "Lab", and any other is set aside in
`summary.excluded.unpaired_labs`. A course part of which she already keeps
(the lecture, say) offers the rest (`adds`: the lab). Credit hours are the
choice's total, lab included, and the `credits` filter reads that total. Zero-capacity
placeholder sections are skipped; a course with no set meeting times fits as
`arranged`. A subject search lists undergraduate courses only unless
`include_graduate` is true (the graduate ones are counted in
`summary.excluded`). `summary.text` states how many courses can be added; a
course the student already keeps is marked `already_kept`. Snapshot.

#### `find-section-combinations`

One section per group (a course code, or a list of alternative CRNs) such that
nothing overlaps, around optional `fixed_crns` and `busy` blocks (work hours,
or a hypothetical meeting time). Sections of one group are never compared with
each other. Returns the combination count, up to 20 combinations, and, when
there are none, `blocking`: the course emptied by fixed/busy times, the pair
of courses with no compatible sections, or that no choice fits all at once.
Snapshot; seats are not considered.

#### `get-sections-by-crn`

What the snapshot records for one or more CRNs: course, section, title,
credits, and every meeting (day, start/end, building, room). For confirming
CRNs you already have. CRNs with no row come back in `not_found`, which is
authoritative: the snapshot was read and has no such CRN. A term with no
snapshot returns `has_snapshot: false` with `not_found` **empty** — nothing was
checked, so nothing is claimed. Snapshot.

#### `resolve-crns`

The CRN for each course + section pair, for schedule data that carries no CRNs
(a Navigator export, a typed-out schedule). Course codes match with or without
the space. Results align **by index** with the input; a `null` means no single
match — none, or several — and the tool never guesses between candidates.
Snapshot.

#### `get-instructor-classes`

Everything each listed instructor **teaches** in a term — sections with all
meetings — plus, with an optional day/time-window filter, the deterministic
answer to "who has a teaching conflict Friday 11–12?". Entries may be emails,
names, or `Name <email>`; an ambiguous name returns candidates rather than
guessing a person. Statuses are explicit: `teaching`/`not_teaching` unfiltered,
`busy`/`free` filtered — and `not_teaching` (no sections in the snapshot) is
**not** the same as free. Instructor names and emails are Banner's published
section fields. Cross-listed sections are grouped exactly as
`get-teaching-load` groups them (one entry, the others under `meets_with`), so
`sections_count` agrees between the two tools; `listings_count` counts every
CRN. Snapshot.

#### `get-teaching-load`

Weekly teaching load per instructor, computed server-side — the deterministic
answer to "how many contact hours does each GC faculty member have?". Select by
subject (every instructor on that subject's sections, counted over those
sections only) and/or by instructor. Two measures, never conflated:
`contact_hours_weekly` (timed meeting durations summed) and `credit_hours`
(section credit hours, once per section). Sections with no timed meetings are
reported in `untimed_sections`, **never** folded into the totals; co-taught
sections attribute fully to each listed instructor. A cross-listed group one
person teaches counts **once**, with the others under `meets_with`: Banner's
cross-list label (honors 002, 4xxx/6xxx, 1990–4990 seminars), or an unlabeled
4xxx/6xxx pair at the same times; `listings_count` beside `sections_count`
counts every CRN. Other sections at the same time count separately. Snapshot.

#### `get-course-offerings`

Which terms each given course actually **ran**, with section counts, from
every Banner term snapshot this deployment holds — the raw evidence behind
"is this a fall-only course?". `observed_terms` lists exactly what was
observed, so a term with no snapshot is **unknown**, never "not offered"; a
renamed course keeps its history under its old code. Each course carries a
`seasons` rollup per fall/spring/summer: the evidence (offered of observed,
recent window, consecutive misses, last offered term) plus
`estimated_probability` with a student-communicable label — an era-aware,
recency-weighted estimate for the next term of that season, clamped away from
0 and 1 and always shipped beside the numbers it came from. A **recorded
departmental decision** (a third provenance, kept outside both the snapshots
and the catalog) overrides the estimate where one exists: the season carries
`known_decision` and its label reads `ruled out` or `confirmed`. Served from a
consolidated cache that rebuilds itself whenever the snapshot set changes.
Batch-shaped. Snapshot.

#### `get-course-enrollment-history`

Section-level **enrollment and capacity** per course per term, from the held
snapshots — the demand and capacity-planning read, and the batch companion to
`get-course-offerings` (which carries section counts but no enrollment). Up to
200 courses across 50 terms in one call; omit `terms` for every observed term.
Each course-term gives section count, total enrollment, total capacity, seats
available, fill rate, full sections, and the largest section; with
`include_sections` it also returns the per-CRN rows.

Every observed term declares a **status**: `final` (the snapshot was taken
after the term ended, so its numbers are settled), `in_term`, or `pre_term`
(taken _before_ the term began, so its counts reflect registration in progress
and are **not** comparable demand). Comparing a `pre_term` figure with `final`
ones produces a cliff that is an artifact of when the snapshot was taken. Fill
rate can exceed 1.0 — labs run over their listed cap, and that is real.
Snapshot-backed; no Banner load.

#### `get-schedule-freshness`

When the snapshot for a term was last ingested — the `data as of` behind every
seat count. Reads only the snapshot's metadata; no Banner load. `has_snapshot:
false` for a term not yet ingested.

#### `list-clemson-terms`

Banner's term codes and names. Only for discovering a valid term when none is
known — every other tool defaults its own term. Live.

#### `list-skills` · `get-skill-docs`

List the skill documents this server serves (name and description), and fetch
one by name. This server serves exactly one: `clemson-schedule-advising`.

**Admin tools (scope `clemson.admin`).**

For building a department's semester schedule, not for advising students:
the student advisor's key does not carry them, which keeps its tool list
short. `get-teaching-load`, `get-instructor-classes` and
`get-course-enrollment-history` (above) are in this scope too, and
`get-course-offerings` is in both. Each answer names its base term — the
snapshot other departments' room use and instructors' teaching come from:
the target term's own when Banner has published it, else the same season a
year earlier, or whatever `base_term` says. "Free" means only that no class
is booked; Banner does not show events or exams.

#### `get-department-draft`

A department's whole schedule for one term as an editable draft — the
starting calendar when rolling last year's semester forward. Every section,
never truncated, with room capacity, instructors, seat cap, enrollment and
waitlist. Cross-listed sections that meet together (honors pairs, 4xxx/6xxx
pairs) are one entry with combined caps.

#### `check-schedule-draft`

Every admin tool's `subject` takes one code (default GC) or several,
comma-separated, for departments planned together (`"GC,PKSC"`): all listed
subjects are the draft's own, and every other section stays a fixed booking.

Problems in a proposed schedule, per draft section: a room booked twice,
a room another department uses then, an instructor booked twice (including
other-department teaching), a room smaller than the seat cap or than the
expected class size, and course groups with no workable combination of one
section each. Cross-listed sections that overlap — Banner's cross-list label,
or an unlabeled 4xxx/6xxx pair at the same times with the same instructor —
are reported as `meets_together` rather than as double bookings; any other
overlap of a room or an instructor is a double booking. Room capacities include department overrides from
`state/room-capacity-overrides.yaml` (e.g. `"Godfrey Hall 201": 64`), which
apply everywhere a capacity is shown. A group's courses
from other departments are taken from the base term. Each section's
`expected` size defaults (in the rollover) to its base-term enrollment plus
waitlist; a forecast can replace it. Instructor preferences from
`state/instructor-preferences.yaml` (days to avoid, not before, not after,
max sections) are reported as `instructor_preference`; per-course room needs
passed as `courses` (allowed rooms, minimum size) as `room_need`.

#### `find-offering-slots`

Standard meeting patterns (the base term's most common) where a course keeps
the courses students take with it workable, each with its free rooms
(preferred building first, default Godfrey Hall) and which given
instructors are free or busy. `exclude_ids` leaves draft sections out — the
section being moved — so its own room and instructor count as free. Slots keep
the length of the section being moved (or, with nothing excluded, of the
course's own sections): the same meetings per week and weekly minutes within
10% (a lecture may still switch between MWF and TR), so a 165-minute lab is never offered a 50-minute slot.

#### `find-free-rooms`

Rooms with no class booked in a window, with capacity, the preferred
building first.

#### `find-schedule-conflicts`

A published term's double bookings for one department: a room holding two
classes at once, an instructor teaching two at once, or another department's
class in the department's room — each clash once. Cross-listed sections
(Banner's cross-list label) are one class and never reported. An unlabeled
4xxx/6xxx pair at the same times with the same instructor counts as one class
too, and is listed under `unlabeled_cross_lists` so the label gets fixed in
Banner; a clash with identical meetings, room and instructor is marked
`likely_missing_label`.

#### `list-course-groups`

The courses students take together, one group per semester of a program's
catalog plan with corequisite labs added, plus department-saved groups from
`state/course-groups.yaml`, which override a generated group of the same name.

#### `get-prerequisites`

The prerequisite graph for one subject (or listed courses), in one call — the
feeder links an enrollment forecast reads. Per course: the codes to take
first, those allowed in the same term (`concurrent`), and other conditions
(standing, major, consent). A hand-reviewed rule wins where it is still valid
against the catalog text (`source: "expression"`, with the rule's and/or
structure); otherwise the catalog's own list of codes its wording names
(`source: "text"`, with the wording), which does not say required, optional
or same term. Courses whose wording names no course are listed in `unparsed`,
never read as having no prerequisite. Takes a single subject, not a list.
Catalog data.

### Catalog server — `advising-mcp-catalog`, port 8767

Program names are the registrar's, exactly as the catalog spells them
(`"Marketing, BS"`). There is no default program; `list-programs` gives the
valid names. `catalog_year` is a label like `2026-2027`; students are pinned to
their matriculation year.

#### `list-programs`

Every program this catalog can advise on, with the catalog years each exists
in. Majors with a semester-by-semester plan, plus Pre-Business. Minors and
certificates are not listed here — look those up by name with
`get-program-requirements`.

#### `list-catalog-years`

The valid catalog-year labels. Only for discovering one when none is known.

#### `get-program-plan`

The full semester-by-semester degree plan for a program in a catalog year:
required courses, one-of choice sets, requirement slots, per-term and total
credits, footnotes, and the catalog page it came from. This is the bulk of the
degree but not all of it — the named requirement slots carry their own rules in
`get-requirement-rules`.

#### `get-requirement-rules`

The named requirement slots for a program and year — lab science, specialty
area, technical requirement, REACH — with explicit course codes, credits, and
the footnote text they come from. Only part of a program's obligations: a
course absent here is **not** absent from the degree. Does not include General
Education.

#### `get-degree-requirements`

Degree requirements as the **registrar** states them, imported from Degree
Works — a provenance distinct from the catalog plan above. This is the gate a
student is actually graded against, in the registrar's own notation: each
entry carries how much is needed and in what unit (3 credits and 1 class are
different things), the courses that satisfy it, whether they are joined by
`and` (take them all) or `or` (pick from), plus attribute rules (any course
carrying `LIT`), subject/level wildcards, exclusions, a residency flag, and
alternatives — whole alternate routes where satisfying **one** is enough. Use
`get-program-plan` for what to take and when; use this for what actually
counts. A program with no audit imported returns an empty list **and says so**:
that is absence of an import, never a degree without requirements.

#### `check-course-requirements`

What each course **can count for** in a program, checked against the
registrar's own Degree Works rules (read from What-If exports): every
requirement it can count for, with need and unit, and its layer (gen-ed,
major, concentration, minor, REACH Act). Double counting goes by layer
(Chip, 2026-12-02; the catalog's Double-Counting of Coursework Policy for the
student's catalog year, `src/double-counting.ts`): a course fills at most one
requirement per layer and at most two in all, gen-ed shares with a major or
minor, major + minor is the department's call before 2026-27, and a Degree
Works DontShare rule shares with nothing (`shared: false`). Each answer
carries `double_counting`, the rule for its year. `yes` means the rule admits it; `maybe` means the data cannot
decide (a gen-ed tag no source shows — a program substitution could still
allow it); `no` only when the rule excludes the course by name. Gen-ed tags
come from the student's audit when passed, else Banner's section attributes
for the term, else the newest catalog's gen-ed lists. Each answer carries its
catalog page, cited as a one-word link. The student's own audit is the final
word. Without `program`, it answers only the university-wide gen-ed areas
(LIT, NONL, NSWL, SOSC, GLCH) each course counts for, from its Banner section
tags (the best measure in a vacuum) — a program may still narrow them. For a
program or year with no Degree Works export (Pre-Business; catalog years
before 2023-24) it answers from the catalog plan and named requirements
(`rules_from: catalog`), a gen-ed slot going by the course's tag. Minimum
grades are named (`min_grade`), and `term` may be given in words.

#### `get-program-graph`

One major and catalog year as a **graph**, in one call: every requirement
(from Degree Works when imported, else the catalog plan's slots and choices),
every planned course with its term and its prerequisite rule as a structured
expression, how many terms at least must precede it (prerequisite chain and
class standing), how many courses depend on it, which seasons it usually runs,
and the critical path — the longest prerequisite chain, to start early. Each planned course also carries its slack: how many terms it can slip before graduation does. Given a
student's completed courses (optionally with grades) it adds a status per
course: eligible (with any same-term partner), conditional (coursework done,
a listed condition such as consent remains), not eligible, or undetermined
(the rule's wording could not be structured — quoted verbatim). Prerequisite
rules come from hand-reviewed expressions for the plan courses; a rule whose
catalog text changed since review is reported, never used. It never decides
whether a requirement is satisfied — that is Degree Works.

#### `what-if-plan`

"What happens to graduation if the plan changes?" — computed, so the model
quotes an answer instead of deriving one. The changes are a short list: move a
course later or earlier (a retake is a move), or skip a term (a co-op, study
abroad, a term off). It keeps corequisites together, pushes every later course
whose prerequisites force it (skipping terms a course is not usually offered),
and reports any prerequisite an earlier move breaks. It returns whether
graduation slips, each course that moves (from, to, why) and a verdict
sentence. It is measured against the published plan's term order: it does not
check course load, offerings are history rather than a promise, and Degree
Works still decides what counts.

#### `get-gen-ed`

Clemson's General Education requirements for a catalog year: six categories
(Communication, Mathematics, Natural Sciences with Lab, Arts and Humanities,
Social Sciences, Global Challenges) with minimum credits, allowed courses,
constraint rules, and learning outcomes. `tagged_now` lists, per area, the
courses Banner tags in the newest term that the year's list lacks — a course
tagged when taken counts regardless of catalog year. With `program`,
`program_rules` gives the program's own Degree Works gen-ed rules, which may
narrow an area.

#### `list-courses`

Courses by subject and/or catalog-number range (`MGT`, 3000–4999) from the
**current course inventory** — the deterministic half of a DegreeWorks-style
wildcard (`MGT @`, `ACCT 3000:3999`). Course rows are not catalog-year-pinned,
and the response says so. `get-gen-ed` relatedly serves the published
Literature / Non-Literature split inside Arts and Humanities as
`subcategories`.

#### `find-course-in-program`

Every place a course code or subject prefix appears in one program's catalog
year — searching **both** the semester plan and the named requirement rules.
The only tool that covers both stores, which is what makes its `found: false`
meaningful; a not-found from either of the two tools above alone is not
evidence of absence. This tool exists because an advisor once asked what the
PCID requirement was and was told, wrongly, that there wasn't one. For a
course code it also gives `can_count_for` — what the program's rules admit
(the same check as `check-course-requirements`) — so a gen-ed course no plan
names is not reported absent.

#### `get-course`

One course's catalog entry — title, credits, description — by code. The
catalog entry, not a class section; for meeting times or seats use the
schedule server. An unreadable catalog is an error here, never `found: false`.
A course the catalog lacks but Banner offers keeps `found: false` and adds
`in_schedule` (term, title, credit hours, cross-list, tags).

#### `get-program-requirements`

What a minor or certificate requires: total credits, required courses,
elective rules. Partial or misspelled names return candidates to choose from.

#### `find-requirement-sections`

The advising join: sections offered this term that fill a named requirement
slot **and** that the student is eligible for, with the same scheduling filters
as the schedule tools. Prerequisite eligibility is **three-valued** —
`eligible`, `not_eligible`, or `undetermined`. Undetermined means the stated
rule cannot be decided from structured data (it contains an OR, a grade
minimum, a standing or consent gate, or did not parse), and the caller is told
to read `prereqText` rather than report the student ineligible. Roughly a third
of Clemson courses with prerequisites fall in that class. Besides the catalog's
slots it fills any Degree Works requirement by name or id. Answers list whole
courses, ranked — prerequisites met first, then courses that unlock more of the
program's later planned courses (`unlocks`; Chip: what matters most for
graduating on time), then open seats, with counting twice (`also_counts_for`:
another layer's requirement the course also fills, per the double-counting
policy) only a tie-breaker —
a page at a time (`limit`, `offset`) with
a by-subject breakdown of the rest; a busy course shows its most open sections;
a requirement that admits any course answers in one line until `subjects`
narrows it. An unknown requirement name returns the valid names. `completed_courses` is the one
student-shaped input: course codes only, used for gating, never stored. Reads
both the catalog and the term snapshot.

#### `get-department-rules`

A department's **recorded decisions** about requirement slots — faculty-approved
additions and denials, e.g. GC's specialty-area standard list. Departmental
provenance, stated in `_source` on every response: this is what departments
decided, not what the registrar published, which is why it is a separate tool
from `get-requirement-rules`. Gated by the `clemson.department` scope, so a
consumer without that grant (a student-facing agent) never sees the tool at
all. A known department with nothing recorded says so explicitly. Feeds
`find-requirement-sections` via its `extra_courses` parameter.

#### `get-department-doc`

A department's advising-policy **document** (internships, approval workflows,
scheduling lore) — same departmental provenance and the same scope gate. Thin
documents say they are thin.

#### `list-catalog-skills` · `get-catalog-skill-docs`

List and fetch this server's shared skill document, `advising-method` (the
neutral method, including catalog usage and the shared Pre-Business year).
`gc-curriculum-lookup` and `pre-business-advising` are retired stubs pointing at
it, kept until clients stop fetching them. Department policy
documents are deliberately NOT here: they live in the departmental layer and
are served by `get-department-doc` under the `clemson.department` scope.

---

## What is deliberately not a tool

- **Anything that writes.** There is no write path to any Clemson system.
- **A degree audit.** The engine exists under `core/` and is CLI-reachable, but
  it is not exposed over MCP; that is an open decision, not a gap.
- **Anything that takes a student's identity.** No tool has a field for one.
