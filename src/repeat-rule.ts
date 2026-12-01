// Whether a course may be taken again, read from its catalog description
// (Cob_advisor 2026-12-01). The catalog prints the rule only as prose — "May
// be repeated for a maximum of six credits, but only if different topics are
// covered." — and catalog rebuilds are off, so it is read here, when a course
// is read, rather than stored. Side-effect free apart from loadRepeatFacts.
//
// A wording this reader does not know is "unknown", never "no": a course
// wrongly called non-repeatable would vanish from a student's options. A
// description with no repeat sentence is "no" (the catalog's silence), unless
// it hints at one: "Topics vary.", "A maximum of six internship credits may
// be earned." Those are "unknown" too (fresh review, 2026-12-01).
import Database from "better-sqlite3";

import { CATALOG_DB } from "./config-mcp.js";

export interface RepeatRule {
  repeatable: "yes" | "no" | "unknown";
  repeat_max_credits: number | null;
  /** Total completions allowed: "once" is 2, "eight times" is 9. */
  repeat_max_times: number | null;
  repeat_different_topics: boolean;
  repeat_needs_consent: boolean;
  /** The sentence(s) as printed, or null when none. */
  repeat_text: string | null;
}

const WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  fifteen: 15,
  eighteen: 18,
  twenty: 20,
};
const num = (w: string): number | null =>
  /^\d+$/.test(w) ? Number(w) : (WORDS[w.toLowerCase()] ?? null);

const DIFFERENT_TOPICS =
  /different (?:course )?(?:topics?|disciplines?)|topics? (?:vary|is different)|meaningfully different|(?:differing|other) performance media/i;
const CONSENT = /consent|approval|by arrangement/i;
/** Wordings that say a course may be taken more than once. */
const MAY_REPEAT = /\bmay be (?:repeated|taken (?:once|twice|\w+ times))\b/i;
/** Hints of a repeat rule in a description with no repeat sentence: a
 *  credit maximum ("A maximum of six internship credits may be earned") or
 *  varying topics. Read as "unknown", never "no". */
const REPEAT_HINT =
  /maximum\s+(?:of\s+)?\w+\s+(?:\w+\s+)?(?:credits?|hours?)\b|\btopics?(?:\s+\w+){0,2}\s+vary\b|different topics/i;
/** A sentence about taking the course again ("may be taken twice"), not
 *  "may be taken in lieu of SPAN 2020". */
const ABOUT_REPEAT =
  /repeat|\bmay be taken (?:only )?(?:once|twice|\w+ times)\b/i;

export function repeatRule(description: string | null | undefined): RepeatRule {
  const base: RepeatRule = {
    repeatable: "unknown",
    repeat_max_credits: null,
    repeat_max_times: null,
    repeat_different_topics: false,
    repeat_needs_consent: false,
    repeat_text: null,
  };
  const d = (description ?? "").replace(/\uFEFF/g, "").trim();
  if (!d) return base;
  const all = d.split(/(?<=\.)\s+/).map((s) => s.trim());
  const sentences = all.filter((s) => ABOUT_REPEAT.test(s));
  if (sentences.length === 0) {
    const hints = all.filter((s) => REPEAT_HINT.test(s));
    return hints.length
      ? { ...base, repeat_text: hints.join(" ") }
      : { ...base, repeatable: "no" };
  }
  const text = sentences.join(" ");
  const out = { ...base, repeat_text: text };
  if (
    /\b(?:may|can) ?not be repeated|cannot be repeated|may be taken only once/i.test(
      text,
    )
  )
    return { ...out, repeatable: "no" };
  if (!MAY_REPEAT.test(text)) return out;

  // Times only from the sentences that grant the repeat: "should be repeated
  // once toward the certificate" is not a cap (BUS 3700). "Repeated once" is
  // two completions in all; "taken twice" is two.
  const grant = sentences.filter((s) => MAY_REPEAT.test(s)).join(" ");
  const taken = /\bmay be taken\b/i.test(grant) ? 0 : 1;
  const times = /\bonce\b/i.test(grant)
    ? 1 + taken
    : /\btwice\b/i.test(grant)
      ? 2 + taken
      : (() => {
          const m = /\b(\w+) times\b/i.exec(grant);
          const n = m ? num(m[1]) : null;
          return n === null ? null : n + taken;
        })();
  const credits =
    /maximum\s+(?:of\s+)?(\w+)\s+(?:\w+\s+)?(?:credits?|hours?)\b/i.exec(text);
  return {
    ...out,
    repeatable: "yes",
    repeat_max_credits: credits ? num(credits[1]) : null,
    repeat_max_times: times,
    repeat_different_topics: DIFFERENT_TOPICS.test(text),
    repeat_needs_consent: CONSENT.test(text),
  };
}

/** The smallest credit value a catalog credits string allows ("3" → 3,
 *  "1-6" → 1), and whether it is fixed. */
function creditRange(
  credits: string | null,
): { min: number; fixed: boolean } | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(?:-\s*(\d+(?:\.\d+)?))?/.exec(
    credits ?? "",
  );
  if (!m) return null;
  return { min: Number(m[1]), fixed: m[2] === undefined };
}

export interface RepeatRoom {
  /** out: leave it out of what can be added. keep: room for one more.
   *  unconfirmed: keep it, but room could not be worked out. */
  verdict: "keep" | "out" | "unconfirmed";
  reason: string;
  repeat_credits_left?: number;
}

/** Room to take a course once more, given how often (and for how many
 *  credits, when known) the student has taken it. */
export function repeatRoom(
  rule: RepeatRule,
  credits: string | null,
  taken: { times: number; credits?: number },
): RepeatRoom {
  if (rule.repeatable === "no")
    return { verdict: "out", reason: "already taken; not repeatable" };
  if (rule.repeatable === "unknown")
    return {
      verdict: "unconfirmed",
      reason:
        "already taken; the repeat rule could not be read" +
        (rule.repeat_text ? ` ("${rule.repeat_text}")` : ""),
    };
  if (rule.repeat_max_times !== null && taken.times + 1 > rule.repeat_max_times)
    return {
      verdict: "out",
      reason: `taken ${taken.times} times; at most ${rule.repeat_max_times} times in all`,
    };
  let left: number | undefined;
  if (rule.repeat_max_credits !== null) {
    const max = rule.repeat_max_credits;
    const range = creditRange(credits);
    const earned =
      taken.credits ?? (range?.fixed ? taken.times * range.min : undefined);
    if (earned === undefined || range === null)
      return {
        verdict: "unconfirmed",
        reason:
          `already taken; room under the ${max}-credit repeat maximum could ` +
          "not be confirmed (variable credits: pass completed_credits)",
      };
    left = Math.max(0, max - earned);
    if (earned + range.min > max)
      return {
        verdict: "out",
        reason: `${earned} of ${max} repeat credits used`,
        repeat_credits_left: left,
      };
  }
  const notes = ["already taken; repeatable"];
  if (left !== undefined) notes.push(`${left} credits of repeat left`);
  if (rule.repeat_different_topics)
    notes.push("counts only with a different topic");
  if (rule.repeat_needs_consent)
    notes.push(`needs consent ("${rule.repeat_text}")`);
  return {
    verdict: "keep",
    reason: notes.join("; "),
    ...(left !== undefined ? { repeat_credits_left: left } : {}),
  };
}

/** Description and credits for `codes`, or null when the catalog cannot be
 *  read. A code the catalog lacks is absent from the map. */
export function loadRepeatFacts(
  codes: string[],
): Map<string, { description: string | null; credits: string | null }> | null {
  let db: Database.Database;
  try {
    db = new Database(CATALOG_DB, { readonly: true, fileMustExist: true });
  } catch {
    return null;
  }
  try {
    const one = db.prepare(
      "SELECT description, credits FROM course WHERE code = ? LIMIT 1",
    );
    const out = new Map<
      string,
      { description: string | null; credits: string | null }
    >();
    for (const code of codes) {
      const r = one.get(code) as
        { description: string | null; credits: string | null } | undefined;
      if (r) out.set(code, r);
    }
    return out;
  } catch {
    return null;
  } finally {
    db.close();
  }
}
