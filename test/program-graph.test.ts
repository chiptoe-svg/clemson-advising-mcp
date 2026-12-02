// The program graph, from hand-built inputs (no DB). A major x catalog year:
// requirement nodes, course nodes, prerequisite edges from reviewed
// expressions. Properties under test: chain bounds and the critical path; a
// stale expression is never used; status is eligible / conditional /
// not_eligible / undetermined with its reasons; grade minimums and standing;
// requirement fallback when Degree Works has no import; and the published-plan
// witness.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import {
  buildProgramGraph,
  planOrderViolations,
  type CourseFacts,
  type GraphInputs,
  type Standing,
  type StudentState,
} from "../src/program-graph.ts";

const hash = (s: string) =>
  crypto.createHash("sha256").update(s, "utf8").digest("hex");

function facts(code: string, expr: string | null = null): CourseFacts {
  return {
    code,
    title: `${code} title`,
    prereqText: expr,
    expr,
    exprHash: expr === null ? null : hash(expr),
    flatPrereq: [],
    coreqs: [],
    note: null,
  };
}

/** Keep prereqText, expr and exprHash consistent (not "stale"). */
function setExpr(inp: GraphInputs, code: string, expr: string, text = expr) {
  const f = inp.courses.get(code) ?? facts(code);
  f.expr = expr;
  f.prereqText = text;
  f.exprHash = hash(text);
  inp.courses.set(code, f);
}

const item = (over: Record<string, unknown>) => ({
  kind: "fixed_course",
  course_code: null,
  one_of: [],
  slot_type: null,
  credits: 3,
  footnote_refs: [],
  ...over,
});

function inputs(): GraphInputs {
  const courses = new Map<string, CourseFacts>();
  for (const f of [
    facts("GC 1020"),
    facts("GC 1040", "GC 1020"),
    facts("GC 1050"),
    facts("GC 3400", "GC 1020 & GC 1040"),
    facts("STAT 2300"),
    facts("STAT 3300", "(MATH 3020 | STAT 2300>=C)"),
    facts("MATH 3020"),
  ])
    courses.set(f.code, f);
  return {
    program: "Graphic Communications, BS",
    catalogYear: "2026-2027",
    registrar: { audit_date: null, requirements: [] },
    courses,
    plan: {
      name: "Graphic Communications, BS",
      total_credits: 120,
      description: null,
      source_url: null,
      footnotes: [],
      groups: [
        {
          label: "Freshman/Fall",
          kind: "term",
          credit_total: null,
          items: [item({ course_code: "GC 1020" })],
        },
        {
          label: "Freshman/Spring",
          kind: "term",
          credit_total: null,
          items: [
            item({ course_code: "GC 1040" }),
            item({ course_code: "GC 1050" }),
            item({ kind: "choice", one_of: ["STAT 2300", "STAT 3300"] }),
          ],
        },
        {
          label: "Sophomore/Fall",
          kind: "term",
          credit_total: null,
          items: [
            item({ course_code: "GC 3400" }),
            item({ kind: "slot", slot_type: "Elective" }),
          ],
        },
      ],
    } as GraphInputs["plan"],
  };
}

const student = (
  done: Record<string, string | null>,
  standing?: Standing,
): StudentState => ({
  completed: new Map(Object.entries(done)),
  ...(standing ? { standing } : {}),
});

const course = (g: ReturnType<typeof buildProgramGraph>, code: string) =>
  g.courses.find((x) => x.code === code)!;

test("chain, required_by / one_way_into and critical path", () => {
  const g = buildProgramGraph(inputs());
  assert.equal(course(g, "GC 3400").min_prior_terms, 2);
  assert.equal(course(g, "GC 1020").required_by, 2);
  assert.equal(course(g, "STAT 2300").required_by, 0);
  assert.equal(course(g, "STAT 2300").one_way_into, 1);
  assert.deepEqual(g.critical_path, ["GC 1020", "GC 1040", "GC 3400"]);
});

test("a stale expression is not used", () => {
  const inp = inputs();
  inp.courses.get("GC 3400")!.prereqText =
    "GC 1020 and GC 1040 and junior standing";
  const c = course(buildProgramGraph(inp), "GC 3400");
  assert.equal(c.parse, "stale");
  assert.equal(c.prereq, null);
  assert.equal(c.prereq_text, "GC 1020 and GC 1040 and junior standing");
  assert.equal(c.min_prior_terms, 0);
});

test("status: eligible / not_eligible, completed courses carry none", () => {
  const g = buildProgramGraph(inputs(), student({ "GC 1020": null }));
  assert.equal(course(g, "GC 1040").status, "eligible");
  assert.equal(course(g, "GC 3400").status, "not_eligible");
  assert.equal(course(g, "GC 1020").status, undefined);
});

test("conditional: coursework met, a non-course condition remains", () => {
  const inp = inputs();
  setExpr(inp, "GC 3400", "GC 1020 & GC 1040 & [consent:instructor]");
  const c = course(
    buildProgramGraph(inp, student({ "GC 1020": null, "GC 1040": null })),
    "GC 3400",
  );
  assert.equal(c.status, "conditional");
  assert.deepEqual(c.unresolved, ["[consent:instructor]"]);
});

test("undetermined only when the rule itself cannot be read", () => {
  const inp = inputs();
  setExpr(inp, "GC 3400", 'GC 1020 & ?"six credits of 4000-level GC courses"');
  const c = course(
    buildProgramGraph(inp, student({ "GC 1020": null })),
    "GC 3400",
  );
  assert.equal(c.status, "undetermined");
  assert.deepEqual(c.unresolved, ['?"six credits of 4000-level GC courses"']);
});

test("same-term prerequisite: eligible with take_with, not undetermined", () => {
  const inp = inputs();
  setExpr(inp, "GC 3400", "GC 1020 & ~GC 1040");
  const c = course(
    buildProgramGraph(inp, student({ "GC 1020": null })),
    "GC 3400",
  );
  assert.equal(c.status, "eligible");
  assert.deepEqual(c.take_with, ["GC 1040"]);
});

test("grade minimums: a known low grade blocks, an unknown grade is an explicit assumption", () => {
  const inp = inputs();
  setExpr(inp, "GC 1040", "GC 1020>=C");
  const low = course(
    buildProgramGraph(inp, student({ "GC 1020": "D" })),
    "GC 1040",
  );
  assert.equal(low.status, "not_eligible");
  const unk = course(
    buildProgramGraph(inp, student({ "GC 1020": null })),
    "GC 1040",
  );
  assert.equal(unk.status, "eligible");
  assert.deepEqual(unk.assumes, ["C or better in GC 1020"]);
});

test("standing: resolved when given; a plan-relative floor, NOT folded into the chain bound", () => {
  // min_prior_terms is a true lower bound from the prerequisite chain only;
  // standing is credit-based, so its floor is reported as this plan's first
  // term that meets it (review finding 10).
  const inp = inputs();
  setExpr(inp, "GC 3400", "GC 1020 & [standing:sophomore]");
  const g0 = course(buildProgramGraph(inp), "GC 3400");
  assert.equal(g0.min_prior_terms, 1);
  assert.equal(g0.standing_floor, "Sophomore/Fall");
  const g1 = buildProgramGraph(inp, student({ "GC 1020": null }, "freshman"));
  assert.equal(course(g1, "GC 3400").status, "not_eligible");
  const g2 = buildProgramGraph(inp, student({ "GC 1020": null }));
  assert.equal(course(g2, "GC 3400").status, "conditional");
});

test("no Degree Works import falls back to plan slots and choices, and says so", () => {
  const g = buildProgramGraph(inputs());
  assert.equal(g.requirement_source, "catalog_plan");
  assert.ok(g.requirements.some((r) => r.name === "Elective"));
  assert.ok(g.requirements.some((r) => r.courses.includes("STAT 3300")));
  assert.ok(g.notes.some((n) => /No Degree Works import/.test(n)));
});

test("Degree Works requirements become nodes, and courses point at them", () => {
  const inp = inputs();
  inp.registrar = {
    audit_date: "2026-09-01",
    requirements: [
      {
        display_name: "Statistics",
        need: 1,
        unit: "classes",
        courses: ["STAT 2300", "STAT 3300"],
        wildcards: [],
        alternatives: [],
      },
    ],
  };
  const g = buildProgramGraph(inp);
  assert.equal(g.requirement_source, "degree_works");
  assert.deepEqual(course(g, "STAT 3300").requirements, ["Statistics"]);
});

test("a referenced course with no catalog row and a cycle neither crash", () => {
  const inp = inputs();
  setExpr(inp, "GC 1040", "GC 1020 & MKT 4200"); // MKT 4200: no course row
  setExpr(inp, "GC 1020", "GC 3400"); // cycle GC 1020 -> GC 3400 -> GC 1020
  const g = buildProgramGraph(inp);
  assert.ok(
    g.notes.some((n) => /MKT 4200 is not in the course catalog/.test(n)),
  );
  assert.ok(g.notes.some((n) => /cycle broken/.test(n)));
});

test("the witness finds an ordering violation; a same-term concurrent leaf is fine", () => {
  const before = inputs();
  setExpr(before, "GC 1020", "GC 1040"); // Fall needs a Spring course
  assert.equal(planOrderViolations(before, "parsed").length, 1);

  const same = inputs();
  setExpr(same, "GC 1050", "GC 1040"); // same term, not concurrent
  assert.equal(planOrderViolations(same, "parsed").length, 1);
  setExpr(same, "GC 1050", "~GC 1040"); // same term, may be taken alongside
  assert.equal(planOrderViolations(same, "parsed").length, 0);
});

test("the critical path is the longest prerequisite CHAIN, not a standing floor", () => {
  // Real case (GC 2026-27): GC 4800 needs only senior standing, so its floor
  // (the first Senior term) beat every real chain and the path was just
  // ["GC 4800"]. A floor is a timing bound, not a chain of courses.
  const inp = inputs();
  inp.plan.groups.push({
    label: "Senior/Fall",
    kind: "term",
    credit_total: null,
    items: [item({ course_code: "GC 4800" })],
  } as GraphInputs["plan"]["groups"][number]);
  setExpr(inp, "GC 4800", "[standing:senior]");
  const g = buildProgramGraph(inp);
  assert.equal(course(g, "GC 4800").min_prior_terms, 0);
  assert.equal(course(g, "GC 4800").standing_floor, "Senior/Fall");
  assert.deepEqual(g.critical_path, ["GC 1020", "GC 1040", "GC 3400"]);
});

// --- Hostile-review regressions (2026-10-06) --------------------------------

test("a same-term partner the student cannot take yet does not make the course eligible", () => {
  // Finding 1: PKSC 2010 was "eligible" for a freshman whose same-term
  // chemistry partner was itself not_eligible.
  const inp = inputs();
  setExpr(inp, "GC 1040", "STAT 2300"); // partner gated by a course not taken
  setExpr(inp, "GC 3400", "GC 1020 & ~GC 1040");
  const g = buildProgramGraph(inp, student({ "GC 1020": null }));
  assert.equal(course(g, "GC 1040").status, "not_eligible");
  assert.equal(course(g, "GC 3400").status, "not_eligible");
});

test("take_with keeps OR alternatives as ONE choice, and drops what is already covered", () => {
  // Finding 2: CH 1010 told a student to take all seven alternative MATH
  // courses; PKSC 2010 still listed an alternative already completed.
  const inp = inputs();
  setExpr(inp, "GC 3400", "GC 1020 & (~GC 1040 | ~GC 1050)");
  const g = buildProgramGraph(inp, student({ "GC 1020": null }));
  assert.equal(course(g, "GC 3400").status, "eligible");
  assert.deepEqual(course(g, "GC 3400").take_with, [
    "one of: GC 1040 | GC 1050",
  ]);
  const done = buildProgramGraph(
    inp,
    student({ "GC 1020": null, "GC 1040": null }),
  );
  assert.equal(course(done, "GC 3400").take_with, undefined);
});

test("a course missing from the catalog is unparsed and undetermined, never eligible", () => {
  // Finding 4: MGT 4230 / MKT 4200 (real) were parse "none", status eligible.
  const inp = inputs();
  setExpr(inp, "GC 1040", "GC 1020 & MKT 4200");
  const g = buildProgramGraph(inp, student({ "GC 1020": null }));
  const mkt = course(g, "MKT 4200");
  assert.equal(mkt.parse, "unparsed");
  assert.equal(mkt.status, "undetermined");
});

test("a reviewed rule whose catalog text went blank is stale, not 'no prerequisite'", () => {
  // Finding 5: a scrape failure blanking prereq_text made GC 4480 eligible.
  const inp = inputs();
  inp.courses.get("GC 3400")!.prereqText = null;
  const g = buildProgramGraph(inp, student({}));
  assert.equal(course(g, "GC 3400").parse, "stale");
  assert.equal(course(g, "GC 3400").status, "undetermined");
});

test("standing with qualifiers beyond the class word is a condition to confirm", () => {
  // Finding 6: "second semester senior standing" + standing:senior -> eligible.
  const inp = inputs();
  setExpr(inp, "GC 3400", "GC 1020 & [standing:second semester senior]");
  const c = course(
    buildProgramGraph(inp, student({ "GC 1020": null }, "senior")),
    "GC 3400",
  );
  assert.equal(c.status, "conditional");
  assert.deepEqual(c.unresolved, ["[standing:second semester senior]"]);
});

test("a reviewer's note (e.g. a correction to the catalog wording) is shown with the catalog text", () => {
  // Finding 9: Chip's overrides and "confirm" notes were never surfaced.
  const inp = inputs();
  inp.courses.get("GC 1040")!.note =
    "reviewed correction: GC 1050 is also required";
  const c = course(buildProgramGraph(inp), "GC 1040");
  assert.equal(c.review_note, "reviewed correction: GC 1050 is also required");
  assert.equal(c.prereq_text, "GC 1020");
});

test("a maintainer's interpretation note is NOT shown to students", () => {
  // Shown: corrections to the catalog wording and "confirm" flags. Hidden:
  // notes that only record how the author read the wording (they made every
  // same-term rule carry the same paragraph and pushed PKSC to 25 KB).
  const inp = inputs();
  inp.courses.get("GC 1040")!.note =
    "separate 'Preq or concurrent enrollment' sentence read as an additional AND requirement";
  const c = course(buildProgramGraph(inp), "GC 1040");
  assert.equal(c.review_note, undefined);
  assert.equal(c.prereq_text, undefined);
});

test("stale rules are named in notes, so a shortened chain is never silent", () => {
  // Minor 15, re-graded.
  const inp = inputs();
  inp.courses.get("GC 3400")!.prereqText = "changed wording";
  const g = buildProgramGraph(inp);
  assert.ok(g.notes.some((n) => /stale/.test(n) && /GC 3400/.test(n)));
});

test("critical path: among OR leaves tied on the bound, a course the plan names wins", () => {
  // Real case (Economics BA/BS 2026-27): ECON 2120 = AGRB 2020 | ECON 2110,
  // both bound 0; the path named AGRB 2020, which the major never plans.
  const inp = inputs();
  inp.courses.set("AGRB 2020", facts("AGRB 2020"));
  setExpr(inp, "GC 1040", "AGRB 2020 | GC 1020");
  const g = buildProgramGraph(inp);
  assert.deepEqual(g.critical_path, ["GC 1020", "GC 1040", "GC 3400"]);
});

test("critical path: a choice counts only its shortest option", () => {
  // Real case (Economics 2026-27): "MATH 3020 or STAT 3090" — MATH 3020's
  // calculus chain is longer than any course the plan requires, but STAT 3090
  // satisfies the same slot. The path must not run through the option a
  // student can avoid.
  const inp = inputs();
  inp.plan.groups[1].items[2] = item({
    kind: "choice",
    one_of: ["MATH 3020", "STAT 2300"],
  }) as GraphInputs["plan"]["groups"][number]["items"][number];
  setExpr(inp, "MATH 3020", "MATH 2060");
  setExpr(inp, "MATH 2060", "MATH 1080");
  setExpr(inp, "MATH 1080", "MATH 1060");
  inp.courses.set("MATH 1060", facts("MATH 1060"));
  const g = buildProgramGraph(inp);
  assert.equal(course(g, "MATH 3020").min_prior_terms, 3);
  assert.deepEqual(g.critical_path, ["GC 1020", "GC 1040", "GC 3400"]);
});

test("critical courses: chains tied at the maximum are all critical", () => {
  // Real case (Financial Management 2026-27): ACCT 2010 > 3110 > 3120 ties
  // FIN 3120's chain. Both are required, so both chains are critical;
  // critical_path still names one of them.
  const inp = inputs();
  for (const c of ["GC 2500", "GC 3500"]) inp.courses.set(c, facts(c));
  setExpr(inp, "GC 2500", "GC 1050");
  setExpr(inp, "GC 3500", "GC 2500");
  inp.plan.groups[1].items.push(item({ course_code: "GC 2500" }) as never);
  inp.plan.groups[2].items.push(item({ course_code: "GC 3500" }) as never);
  const g = buildProgramGraph(inp);
  assert.deepEqual(g.critical_path, ["GC 1020", "GC 1040", "GC 3400"]);
  assert.deepEqual(g.critical_courses, [
    "GC 1020",
    "GC 1040",
    "GC 1050",
    "GC 2500",
    "GC 3400",
    "GC 3500",
  ]);
  assert.deepEqual(g.critical_paths, [
    ["GC 1020", "GC 1040", "GC 3400"],
    ["GC 1050", "GC 2500", "GC 3500"],
  ]);
});

test("critical courses: AND prerequisites tied on the bound are both critical", () => {
  const inp = inputs();
  inp.courses.set("GC 2500", facts("GC 2500"));
  setExpr(inp, "GC 2500", "GC 1050");
  setExpr(inp, "GC 3400", "GC 1040 & GC 2500");
  inp.plan.groups[1].items.push(item({ course_code: "GC 2500" }) as never);
  const g = buildProgramGraph(inp);
  assert.deepEqual(g.critical_courses, [
    "GC 1020",
    "GC 1040",
    "GC 1050",
    "GC 2500",
    "GC 3400",
  ]);
  assert.deepEqual(g.critical_paths, [
    ["GC 1020", "GC 1040", "GC 3400"],
    ["GC 1050", "GC 2500", "GC 3400"],
  ]);
});

test("critical courses: no tie means the one path, and slack courses stay out", () => {
  const g = buildProgramGraph(inputs());
  assert.deepEqual(g.critical_courses, ["GC 1020", "GC 1040", "GC 3400"]);
  assert.deepEqual(g.critical_paths, [g.critical_path]);
});

test("critical courses: an unplanned prerequisite on the chain is listed after the plan", () => {
  // Real case (Marketing 2026-27): MATH 1060 > STAT 3090 > MKT 3310; the
  // plan never names STAT 3090, but the student cannot skip it.
  const inp = inputs();
  inp.courses.set("GC 2600", facts("GC 2600"));
  setExpr(inp, "GC 2600", "GC 1020");
  setExpr(inp, "GC 3400", "GC 2600");
  const g = buildProgramGraph(inp);
  assert.deepEqual(g.critical_paths, [["GC 1020", "GC 2600", "GC 3400"]]);
  assert.deepEqual(g.critical_courses, ["GC 1020", "GC 3400", "GC 2600"]);
});

test("critical courses: OR alternatives tied on the bound are all critical when the plan requires each", () => {
  // Real case (GC 2026-27): GC 4500 = GC 3500 & (GC 4060 | GC 4400); both
  // are required and tied, and GC 4060 won only by being written first.
  const inp = inputs();
  inp.courses.set("GC 2500", facts("GC 2500"));
  setExpr(inp, "GC 2500", "GC 1050");
  setExpr(inp, "GC 3400", "GC 1040 | GC 2500");
  inp.plan.groups[1].items.push(item({ course_code: "GC 2500" }) as never);
  const g = buildProgramGraph(inp);
  assert.deepEqual(g.critical_path, ["GC 1020", "GC 1040", "GC 3400"]);
  assert.deepEqual(g.critical_courses, [
    "GC 1020",
    "GC 1040",
    "GC 1050",
    "GC 2500",
    "GC 3400",
  ]);
  assert.deepEqual(g.critical_paths, [
    ["GC 1020", "GC 1040", "GC 3400"],
    ["GC 1050", "GC 2500", "GC 3400"],
  ]);
  assert.equal(g.critical_paths_total, 2);
});

test("critical courses: a tied OR alternative the plan does not require stays out", () => {
  const inp = inputs();
  inp.courses.set("GC 2500", facts("GC 2500"));
  setExpr(inp, "GC 2500", "GC 1050");
  setExpr(inp, "GC 3400", "GC 1040 | GC 2500");
  const g = buildProgramGraph(inp);
  assert.deepEqual(g.critical_courses, ["GC 1020", "GC 1040", "GC 3400"]);
  assert.equal(g.critical_paths_total, 1);
});

test("critical paths: capped at 20, with the full count alongside", () => {
  const inp = inputs();
  const ands: string[] = [];
  for (let i = 0; i < 25; i++) {
    const a = `XY ${1000 + i}`;
    const b = `XY ${2000 + i}`;
    inp.courses.set(a, facts(a));
    inp.courses.set(b, facts(b));
    setExpr(inp, b, a);
    ands.push(b);
  }
  setExpr(inp, "GC 3400", ands.join(" & "));
  const g = buildProgramGraph(inp);
  assert.equal(g.critical_paths.length, 20);
  assert.equal(g.critical_paths_total, 25);
  assert.equal(g.critical_courses.length, 51); // GC 3400 + 50 unplanned
});

test("review: mutual same-term prerequisites do not hang the critical chains", () => {
  const inp = inputs();
  inp.courses.set("GC 4000", facts("GC 4000"));
  setExpr(inp, "GC 1040", "GC 1020 & ~GC 3400");
  setExpr(inp, "GC 3400", "GC 1020 & ~GC 1040");
  setExpr(inp, "GC 4000", "GC 3400");
  inp.plan.groups[2].items.push(item({ course_code: "GC 4000" }) as never);
  const g = buildProgramGraph(inp);
  assert.ok(g.critical_paths.length >= 1);
  assert.ok(g.critical_paths_total >= 1);
});

test("review: a tied OR alternative planned AFTER the course is not on its chain", () => {
  // Real case (Packaging Science 2026-27): CH 1010 (Freshman fall) takes
  // ~MATH 1060 | ... | ~STAT 2300; STAT 2300 is planned years later.
  const inp = inputs();
  inp.courses.set("GC 2500", facts("GC 2500"));
  setExpr(inp, "GC 2500", "GC 1050");
  setExpr(inp, "GC 3400", "GC 1040 | GC 2500");
  inp.plan.groups.push({
    label: "Sophomore/Second Semester",
    kind: "term",
    credit_total: null,
    items: [item({ course_code: "GC 2500" })],
  } as never);
  const g = buildProgramGraph(inp);
  assert.deepEqual(g.critical_courses, ["GC 1020", "GC 1040", "GC 3400"]);
  assert.equal(g.critical_paths_total, 1);
});

// A choice that also names a slot (Accounting 2023-27, senior spring: "ACCT
// 3990 or Business Requirement") reads "this course, or any course that meets
// the slot". The course is one way, never a must.
function slotChoiceInputs() {
  const inp = inputs();
  inp.plan.groups[1].items[2] = item({
    kind: "choice",
    one_of: ["MATH 3020"],
    slot_type: "Business Requirement",
  }) as GraphInputs["plan"]["groups"][number]["items"][number];
  setExpr(inp, "MATH 3020", "MATH 2060");
  setExpr(inp, "MATH 2060", "MATH 1080");
  setExpr(inp, "MATH 1080", "MATH 1060");
  inp.courses.set("MATH 1060", facts("MATH 1060"));
  return inp;
}

test("critical path: a choice with a slot alternative forces nothing", () => {
  const g = buildProgramGraph(slotChoiceInputs());
  assert.equal(course(g, "MATH 3020").min_prior_terms, 3);
  assert.deepEqual(g.critical_path, ["GC 1020", "GC 1040", "GC 3400"]);
});

test("choices: a slot alternative is named alongside the course options", () => {
  const g = buildProgramGraph(slotChoiceInputs());
  const c = g.choices.find((x) => x.options.some((o) => o.code === "MATH 3020"))!;
  assert.equal(c.or_slot, "Business Requirement");
  assert.deepEqual(c.options.map((o) => o.code), ["MATH 3020"]);
  const plain = g.choices.find((x) => x.options.some((o) => o.code === "STAT 2300"));
  assert.equal(plain, undefined); // replaced in this fixture
});

test("no Degree Works import: a slot choice is the slot, with its course as one way", () => {
  const g = buildProgramGraph(slotChoiceInputs());
  const r = g.requirements.find((x) => x.name === "Business Requirement")!;
  assert.deepEqual(r.courses, ["MATH 3020"]);
  assert.equal(r.unit, "credits");
  assert.equal(r.need, 3);
  assert.ok(!g.requirements.some((x) => x.name.startsWith("Choice: MATH 3020")));
});

// Logic review (2026-12-02): "#1 - Any Global Challenges course" read as two
// alternatives, "any course at 1000-level or above" OR "any course with
// attribute GLCH" — i.e. any course counts. It is one condition: both.
test("a level wildcard with an attribute is one condition, not two ways", () => {
  const inp = inputs();
  inp.registrar = {
    audit_date: "2026-09-01",
    requirements: [
      {
        display_name: "#1 - Any Global Challenges course",
        need: 3,
        unit: "credits",
        courses: [],
        wildcards: [{ type: "level_min", min: 1000 }],
        attribute: "GLCH",
        alternatives: [],
      },
    ],
  };
  const g = buildProgramGraph(inp);
  assert.deepEqual(g.requirements[0].other_ways, [
    "any GLCH course at 1000-level or above",
  ]);
});

test("Degree Works' own rules name requirements as check-course-requirements does", () => {
  const inp = inputs();
  inp.dwRules = [
    {
      id: "21-1",
      label: "GENERAL EDUCATION - Global Challenges (6 Cr) › #1 - Any Global Challenges course",
      dwLabel: "#1 - Any Global Challenges course",
      need: 3,
      unit: "credits",
      options: [
        { subject: "@", number: "1000", numberEnd: "2999", attributes: ["GLCH"], resident: false },
        { subject: "@", number: "3000", numberEnd: "4999", attributes: ["GLCH"], resident: true },
      ],
      except: [],
      shared: true,
      group: null,
      parent: { id: "21", label: "GENERAL EDUCATION - Global Challenges (6 Cr)" },
      branch: null,
    },
    {
      id: "9",
      label: "Introduction to Environmental Science (3 Cr)",
      dwLabel: "Introduction to Environmental Science (3 Cr)",
      need: 1,
      unit: "classes",
      options: [{ subject: "ENSP", number: "2000", numberEnd: null, attributes: [], resident: false }],
      except: [],
      shared: false,
      group: null,
      parent: null,
      branch: null,
    },
  ];
  const g = buildProgramGraph(inp);
  assert.equal(g.requirement_source, "degree_works");
  const glch = g.requirements.find((r) => /Any Global Challenges/.test(r.name))!;
  assert.match(glch.name, /^GENERAL EDUCATION - Global Challenges \(6 Cr\) › /);
  assert.deepEqual(glch.other_ways, [
    "any GLCH course numbered 1000–2999",
    "any GLCH course numbered 3000–4999, taken at Clemson",
  ]);
  const ensp = g.requirements.find((r) => /Environmental/.test(r.name))!;
  assert.deepEqual(ensp.courses, ["ENSP 2000"]);
});
