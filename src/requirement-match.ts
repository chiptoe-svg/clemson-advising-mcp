// Can this course count for this Degree Works rule? (2026-12-02)
//
// PURE and SELF-CONTAINED: no imports, no I/O. CUassistant (Cob_advisor)
// copies this file verbatim and a drift test there fails when the copies
// differ, so every change here is announced to Cob_advisor the same turn.
//
// Chip's rulings: Degree Works is the trusted arbiter of the rules, so a
// course that matches its rule is a firm "yes". A gen-ed attribute that no
// source shows is "maybe" (a program's substitutions could still allow it),
// never "no". "no" only for a course the rule excepts by name or subject.
// The answer is "can count": Degree Works places a class once per audit
// (except on shared rules), and the student's own audit is the final word.

/** One course option of a Degree Works rule (requirement.courseArray). */
export interface MatchOption {
  /** "@" = any subject. */
  subject: string;
  /** "@" = any number; else the number, or the range start. */
  number: string;
  numberEnd: string | null;
  /** ATTRIBUTE values; any one satisfies. */
  attributes: string[];
  /** DWRESIDENT = Y. Where a course is taken; a planned Clemson course
   *  meets it, so it never decides. */
  resident: boolean;
}

export interface MatchRule {
  options: MatchOption[];
  except: { subject: string; number: string; numberEnd: string | null }[];
}

export interface CourseFacts {
  /** The course's attribute tags, or null when no source had them. */
  tags: string[] | null;
  /** Where tags came from: the caller (an audit) or Banner's sections. */
  tagSource: "caller" | "banner" | null;
  /** Catalog gen-ed list per attribute code (LIT → its courses), the
   *  fallback when tags are null. */
  genEdLists: Record<string, readonly string[]>;
}

export interface Verdict {
  verdict: "yes" | "maybe" | "no";
  reason: string;
  /** Index of the option that decided. */
  option?: number;
}

function parse(
  code: string,
): { subject: string; num: number; code: string } | null {
  const m = /^\s*([A-Za-z]{2,4})\s*(\d{4})([A-Za-z]?)\s*$/.exec(code);
  if (!m) return null;
  const subject = m[1].toUpperCase();
  return {
    subject,
    num: Number(m[2]),
    code: `${subject} ${m[2]}${m[3].toUpperCase()}`,
  };
}

type Where = "in" | "out" | "unknown";

/** Whether Degree Works' subject/number shape is one this file reads:
 *  "@", four digits, or four digits and a letter ("2030H"). Anything else
 *  ("4950.", "4150*", "@PSEUDO") is reported, never silently skipped. */
const SUBJECT = /^(@|[A-Za-z]{2,4})$/;
const NUMBER = /^(@|\d{4}[A-Za-z]?)$/;
function understood(o: {
  subject: string;
  number: string;
  numberEnd: string | null;
}): boolean {
  return (
    SUBJECT.test(o.subject) &&
    NUMBER.test(o.number) &&
    (o.numberEnd === null || /^\d{4}$/.test(o.numberEnd))
  );
}

function where(
  o: { subject: string; number: string; numberEnd: string | null },
  c: { subject: string; num: number; code: string },
): Where {
  if (!SUBJECT.test(o.subject)) return "unknown";
  if (o.subject !== "@" && o.subject.toUpperCase() !== c.subject) return "out";
  if (!understood(o)) return "unknown";
  if (o.number === "@") return "in";
  if (/[A-Za-z]$/.test(o.number))
    return `${c.subject} ${o.number.toUpperCase()}` === c.code ? "in" : "out";
  const lo = Number(o.number);
  const hi = o.numberEnd ? Number(o.numberEnd) : lo;
  return c.num >= lo && c.num <= hi ? "in" : "out";
}

/** "engl2120" and "ENGL 2120" alike, for list membership. */
function norm(code: string): string {
  return parse(code)?.code ?? code.trim().toUpperCase();
}

const show = (o: {
  subject: string;
  number: string;
  numberEnd: string | null;
}) => `${o.subject} ${o.number}${o.numberEnd ? `:${o.numberEnd}` : ""}`;

/** Whether `course` can count for `rule`, or null when it cannot and there is
 *  nothing to say about it. */
export function matchCourse(
  rule: MatchRule,
  course: string,
  facts: CourseFacts,
): Verdict | null {
  const c = parse(course);
  if (!c) return null;
  const code = c.code;

  const ex = rule.except.find((e) => where(e, c) === "in");
  if (ex)
    return {
      verdict: "no",
      reason: `${code} is excluded by name (except ${show(ex)})`,
    };

  if (rule.options.length === 0)
    return {
      verdict: "maybe",
      reason: "rule not understood (no course options); check the audit",
    };

  let best: Verdict | null = null;
  rule.options.forEach((o, i) => {
    if (best?.verdict === "yes") return;
    const w = where(o, c);
    if (w === "out") return;
    if (w === "unknown") {
      best = {
        verdict: "maybe",
        reason: `option ${show(o)} not understood; check the audit`,
        option: i,
      };
      return;
    }
    if (o.attributes.length === 0) {
      best = { verdict: "yes", reason: `${code} is in ${show(o)}`, option: i };
      return;
    }
    const want = o.attributes.join(" or ");
    const from =
      facts.tagSource === "caller" ? "per the audit" : "per Banner's sections";
    const hit = facts.tags
      ? o.attributes.find((a) => facts.tags!.includes(a))
      : undefined;
    if (hit) {
      best = {
        verdict: "yes",
        reason: `${code} carries ${hit} (${from})`,
        option: i,
      };
      return;
    }
    // A course on the newest gen-ed list counts even when the only tags held
    // come from a term before that category existed (Chip, 2026-12-02: new
    // gen-eds are OK to take; final review, Important 1).
    const listed = o.attributes.find((a) =>
      (facts.genEdLists[a] ?? []).some((x) => norm(x) === code),
    );
    if (listed) {
      best = {
        verdict: "yes",
        reason: `${code} is on the ${listed} gen-ed list`,
        option: i,
      };
      return;
    }
    best = facts.tags
      ? {
          verdict: "maybe",
          reason:
            `${code} does not carry ${want} (${from}; it carries ` +
            `${facts.tags.join(", ") || "none"}); a program substitution ` +
            "could still allow it",
          option: i,
        }
      : {
          verdict: "maybe",
          reason:
            `no tags held for ${code} and it is not on the ${want} gen-ed ` +
            "list; a program substitution could still allow it",
          option: i,
        };
  });
  return best;
}
