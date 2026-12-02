// Release gate (2026-12-02): Degree Works' own placements are the answer key
// (Chip: Degree Works is the trusted arbiter of the rules). For every class
// a synthetic audit applies to a rule, the matcher must never answer "no" or
// fall silent; "maybe" is allowed only for an attribute option when the
// audit gave the class no tags. Fixtures are synthetic (CUassistant 3d033fb).
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { rulesFromAudit } from "../src/dw-rules.ts";
import { matchCourse } from "../src/requirement-match.ts";

const DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "dw-audit",
);
type Obj = Record<string, any>;

/** Every rule node carrying placements, with its classes. */
function placements(
  audit: Obj,
): { ruleId: string; course: string; classId: string }[] {
  const out: { ruleId: string; course: string; classId: string }[] = [];
  const walk = (o: unknown) => {
    if (Array.isArray(o)) return o.forEach(walk);
    if (!o || typeof o !== "object") return;
    const r = o as Obj;
    if (r.ruleType && r.classesAppliedToRule)
      for (const c of r.classesAppliedToRule.classArray ?? [])
        out.push({
          ruleId: String(r.ruleId),
          course: `${c.discipline} ${c.number}`,
          classId: String(c.id),
        });
    Object.values(r).forEach(walk);
  };
  walk(audit.blockArray);
  return out;
}

function tagsOf(audit: Obj, classId: string, course: string): string[] | null {
  const classes: Obj[] = audit.classInformation?.classArray ?? [];
  const c =
    classes.find((x) => String(x.id) === classId) ??
    classes.find((x) => `${x.discipline} ${x.number}` === course);
  const attrs: Obj[] | undefined = c?.attributeArray;
  return attrs
    ? attrs.filter((a) => a.code === "ATTRIBUTE").map((a) => String(a.value))
    : null;
}

for (const name of ["synthetic-gc-rich.json", "raw-synthetic.json"]) {
  test(`${name}: every Degree Works placement can count`, () => {
    const audit = JSON.parse(
      fs.readFileSync(path.join(DIR, name), "utf8"),
    ) as Obj;
    const rules = rulesFromAudit(audit);
    const placed = placements(audit);
    assert.ok(placed.length > 0, "fixture has placements");
    let checked = 0;
    for (const p of placed) {
      const rule = rules.find((r) => r.id === p.ruleId);
      if (!rule) continue; // a block/group header placement, not a course rule
      const tags = tagsOf(audit, p.classId, p.course);
      const v = matchCourse(rule, p.course, {
        tags,
        tagSource: tags ? "caller" : null,
        genEdLists: {},
      });
      const where = `${name} ${p.ruleId} ${p.course}`;
      assert.ok(v, `${where}: matcher fell silent`);
      assert.notEqual(v!.verdict, "no", `${where}: ${v!.reason}`);
      if (v!.verdict === "maybe")
        assert.ok(
          tags === null && rule.options.some((o) => o.attributes.length > 0),
          `${where}: maybe without cause: ${v!.reason}`,
        );
      checked++;
    }
    assert.ok(checked > 0, "at least one course-rule placement checked");
  });
}
