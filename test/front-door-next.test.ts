// The requirement tools point a model that detoured through them at the one
// tool that answers "which sections fill requirement X this term"
// (Chip, 2026-12-04): a `next` with ready-made arguments, and a line in each
// description.
import { test } from "node:test";
import assert from "node:assert/strict";

import { listGcCatalogYears } from "../src/gc-curriculum.ts";
import {
  requirementRules,
  genEd,
  registrarRequirements,
} from "../src/mcp-tools/catalog.ts";
import { SKIP_NO_CORE_DB, requireCoreArtifacts } from "./_artifacts.ts";

requireCoreArtifacts();

const PROGRAM = "Graphic Communications, BS";

function body(r: { content: unknown[] }) {
  return JSON.parse((r.content[0] as { text: string }).text);
}

test("each requirement tool's description sends section questions to find-requirement-sections", () => {
  for (const t of [requirementRules, genEd, registrarRequirements])
    assert.match(
      t.tool.description ?? "",
      /sections offered in a term, use find-requirement-sections/,
      t.tool.name,
    );
});

test(
  "get-requirement-rules, get-degree-requirements and get-gen-ed results carry a ready-made next call",
  { skip: SKIP_NO_CORE_DB },
  async () => {
    const year = (await listGcCatalogYears()).sort().at(-1)!;
    for (const [tool, args] of [
      [requirementRules, { program: PROGRAM, catalog_year: year }],
      [registrarRequirements, { program: PROGRAM, catalog_year: year }],
      [genEd, { catalog_year: year, program: PROGRAM }],
    ] as const) {
      const out = body(await tool.handler(args));
      assert.equal(out.next?.tool, "find-requirement-sections", tool.tool.name);
      assert.equal(out.next.arguments.program, PROGRAM, tool.tool.name);
      assert.equal(out.next.arguments.catalog_year, year, tool.tool.name);
      assert.ok(out.next.arguments.requirement, tool.tool.name);
    }
  },
);
