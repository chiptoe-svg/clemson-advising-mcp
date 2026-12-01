// The repeat rule read from a course description (Cob_advisor 2026-12-01):
// the catalog prints it only as prose ("May be repeated for a maximum of six
// credits"), so the finder offered courses a student had already taken. A
// wording the reader does not know is "unknown", never "no".
import assert from "node:assert/strict";
import test from "node:test";

import { repeatRule, repeatRoom } from "../src/repeat-rule.ts";

const D = (s: string) => `Study of a topic in depth. ${s} Preq: GC 1010.`;

test("no repeat sentence in a real description is 'no'", () => {
  const r = repeatRule("Principles of marketing. Preq: Sophomore standing.");
  assert.equal(r.repeatable, "no");
  assert.equal(r.repeat_text, null);
});

test("no description is 'unknown'", () => {
  assert.equal(repeatRule(null).repeatable, "unknown");
  assert.equal(repeatRule("  ").repeatable, "unknown");
});

test("maximum credits, in words and digits", () => {
  const six = repeatRule(D("May be repeated for a maximum of six credits."));
  assert.equal(six.repeatable, "yes");
  assert.equal(six.repeat_max_credits, 6);
  assert.equal(six.repeat_max_times, null);
  assert.equal(six.repeat_different_topics, false);
  assert.equal(six.repeat_needs_consent, false);
  assert.equal(
    six.repeat_text,
    "May be repeated for a maximum of six credits.",
  );
  assert.equal(
    repeatRule(D("May be repeated for a maximum of 18 credits."))
      .repeat_max_credits,
    18,
  );
  assert.equal(
    repeatRule(D("May be repeated for maximum of two credits."))
      .repeat_max_credits,
    2,
  );
  assert.equal(
    repeatRule(
      D(
        "This course may be repeated for credit with a maximum of 4 hours ensemble credit allowable toward a degree.",
      ),
    ).repeat_max_credits,
    4,
  );
});

test("different topics, in its wordings", () => {
  for (const s of [
    "May be repeated for a maximum of six credits, but only if different topics are covered.",
    "May be repeated for a maximum of 6 credits, but only if different disciplines are covered.",
    "May be repeated for a maximum of six credits if topics vary.",
    "May be repeated for a maximum of six credits if the topic is different.",
    "May be repeated for a maximum of nine credits with different course topics.",
    "May be repeated for a maximum of nine credits if the content of subsequent offerings is meaningfully different from the previously taken version.",
  ]) {
    const r = repeatRule(D(s));
    assert.equal(r.repeatable, "yes", s);
    assert.equal(r.repeat_different_topics, true, s);
  }
});

test("times: once, twice, N times count total completions", () => {
  assert.equal(
    repeatRule(D("May be repeated once for credit.")).repeat_max_times,
    2,
  );
  assert.equal(repeatRule(D("May be repeated once.")).repeat_max_times, 2);
  assert.equal(
    repeatRule(D("May be repeated eight times.")).repeat_max_times,
    9,
  );
  assert.equal(
    repeatRule(D("May be repeated three times for credit.")).repeat_max_times,
    4,
  );
  const both = repeatRule(
    D(
      "May be repeated twice for a maximum of six credits, but only if different topics are covered.",
    ),
  );
  assert.equal(both.repeat_max_times, 3);
  assert.equal(both.repeat_max_credits, 6);
});

test("consent, approval and arrangement", () => {
  for (const s of [
    "May be repeated once for credit with departmental consent.",
    "With departmental consent, may be repeated once for credit.",
    "May be repeated for a maximum of six credits with advisor’s approval.",
    "May be repeated once for credit with consent of instructor.",
    "May be repeated by arrangement with the department.",
  ]) {
    const r = repeatRule(D(s));
    assert.equal(r.repeatable, "yes", s);
    assert.equal(r.repeat_needs_consent, true, s);
  }
});

test("bare 'May be repeated.' is yes with no cap", () => {
  const r = repeatRule(D("May be repeated."));
  assert.equal(r.repeatable, "yes");
  assert.equal(r.repeat_max_credits, null);
  assert.equal(r.repeat_max_times, null);
});

test("an unrecognized repeat wording is 'unknown', never 'no'", () => {
  const r = repeatRule(
    D(
      "Fall and spring semester versions of each course are distinctive in their content and each course should be repeated once toward the certificate.",
    ),
  );
  assert.equal(r.repeatable, "unknown");
  assert.match(r.repeat_text ?? "", /should be repeated once/);
});

test("'may not be repeated' is no", () => {
  assert.equal(
    repeatRule(D("May not be repeated for credit.")).repeatable,
    "no",
  );
});

// --- room for one more ------------------------------------------------------

const rule = (s: string) => repeatRule(D(s));

test("room: a non-repeatable course already taken is out", () => {
  const r = repeatRoom(repeatRule("Plain course."), "3", { times: 1 });
  assert.equal(r.verdict, "out");
  assert.match(r.reason, /not repeatable/);
});

test("room: credits earned plus one more against the cap", () => {
  const cap = rule("May be repeated for a maximum of six credits.");
  const ok = repeatRoom(cap, "3", { times: 1 });
  assert.equal(ok.verdict, "keep");
  assert.equal(ok.repeat_credits_left, 3);
  const full = repeatRoom(cap, "3", { times: 2 });
  assert.equal(full.verdict, "out");
  assert.equal(full.repeat_credits_left, 0);
  assert.match(full.reason, /6 of 6 repeat credits/);
});

test("room: completed_credits wins over counting, and variable credits use the smallest", () => {
  const cap = rule("May be repeated for a maximum of six credits.");
  // GC 4990, 1-6 credits: 5 earned leaves room for a 1-credit section.
  assert.equal(
    repeatRoom(cap, "1-6", { times: 1, credits: 5 }).verdict,
    "keep",
  );
  assert.equal(repeatRoom(cap, "1-6", { times: 1, credits: 6 }).verdict, "out");
  // Variable credits and no credits given: room cannot be confirmed.
  const unsure = repeatRoom(cap, "1-6", { times: 1 });
  assert.equal(unsure.verdict, "unconfirmed");
  assert.match(unsure.reason, /could not be confirmed/);
});

test("room: the times cap", () => {
  const once = rule("May be repeated once for credit.");
  assert.equal(repeatRoom(once, "3", { times: 1 }).verdict, "keep");
  const out = repeatRoom(once, "3", { times: 2 });
  assert.equal(out.verdict, "out");
  assert.match(out.reason, /taken 2 times; at most 2/);
});

test("room: different topics and consent keep the course, with a note", () => {
  const r = repeatRoom(
    rule(
      "May be repeated for a maximum of nine credits, but only if different topics are covered.",
    ),
    "3",
    { times: 1 },
  );
  assert.equal(r.verdict, "keep");
  assert.match(r.reason, /different topic/);
  const c = repeatRoom(
    rule("May be repeated once for credit with departmental consent."),
    "3",
    { times: 1 },
  );
  assert.equal(c.verdict, "keep");
  assert.match(c.reason, /consent/);
});

test("room: an unknown rule keeps the course, unconfirmed", () => {
  const r = repeatRoom(repeatRule(null), "3", { times: 1 });
  assert.equal(r.verdict, "unconfirmed");
});

test("odd spacing still reads the cap (BUS 2700 prints a double space)", () => {
  assert.equal(
    repeatRule(D("May be repeated for a maximum of  2 credits."))
      .repeat_max_credits,
    2,
  );
});

// --- review findings (fresh review, 2026-12-01) ------------------------------

test("'may be taken twice / N times' is yes, counting total completions", () => {
  // BE 1990-4990
  const be = repeatRule(D("May be taken twice for a maximum of six credits."));
  assert.equal(be.repeatable, "yes");
  assert.equal(be.repeat_max_times, 2);
  assert.equal(be.repeat_max_credits, 6);
  // HON 4000
  const hon = repeatRule(
    D(
      "May be taken three times, but only if in conjunction with different courses.",
    ),
  );
  assert.equal(hon.repeatable, "yes");
  assert.equal(hon.repeat_max_times, 3);
  // ECE 4920 stays no
  assert.equal(
    repeatRule(D("May be taken only once for credit.")).repeatable,
    "no",
  );
});

test("a credit maximum with no repeat sentence is unknown, never no", () => {
  for (const s of [
    "A maximum of six internship credits may be earned.", // AGRB 4910
    "Students may accumulate a maximum of six credits for participation in HORT 2710 and/or HORT 4710.", // HORT 2710
    "By invitation only for a maximum of three credits.", // MATH 4810
  ]) {
    const r = repeatRule(D(s));
    assert.equal(r.repeatable, "unknown", s);
    assert.match(r.repeat_text ?? "", /maximum/, s);
  }
});

test("a topics-vary course with no repeat sentence is unknown, never no", () => {
  for (const s of [
    "Topics vary.",
    "Topics covered vary depending on instructor.", // ENSP 3000
    "Topics may vary.", // PHIL 3140
  ]) {
    assert.equal(repeatRule(D(s)).repeatable, "unknown", s);
  }
});

test("ordinary wordings that are not repeat hints stay no", () => {
  for (const s of [
    "Selected topics from integral calculus are introduced.", // MATH 1110
    "Accelerated intermediate course that may be taken in lieu of SPAN 2010 and SPAN 2020.", // SPAN 2210
    "Students receive six credits, three of which may be taken in lieu of FR 2020.", // FR 3100
  ]) {
    assert.equal(repeatRule(D(s)).repeatable, "no", s);
  }
});

test("'once' outside the may-be-repeated sentence sets no times cap (BUS 3700)", () => {
  const r = repeatRule(
    D(
      "Each course should be repeated once toward the certificate. May be repeated for a maximum of four credits.",
    ),
  );
  assert.equal(r.repeatable, "yes");
  assert.equal(r.repeat_max_times, null);
  assert.equal(r.repeat_max_credits, 4);
});
