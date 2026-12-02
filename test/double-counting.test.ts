// Double counting by layer (Chip, 2026-12-02): a course meets at most one
// requirement in each layer (gen-ed, major, concentration, minor); across
// layers it may count, as the catalog's Double-Counting of Coursework Policy
// for the student's catalog year allows — and never for more than two
// requirements in all.
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sharePolicy } from "../src/double-counting.ts";
import { loadDwRules } from "../src/dw-rules.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));

test("two requirements of one layer never share (2022-23 on)", () => {
  assert.equal(sharePolicy("gen-ed", "gen-ed", "2025-2026"), "no");
  assert.equal(sharePolicy("major", "major", "2026-2027"), "no");
  assert.equal(sharePolicy("minor", "minor", "2023-2024"), "no");
});

test("before 2022-23 two gen-ed requirements could share", () => {
  assert.equal(sharePolicy("gen-ed", "gen-ed", "2021-2022"), "yes");
});

test("gen-ed shares with a major or a minor in every year", () => {
  for (const y of ["2021-2022", "2024-2025", "2026-2027"]) {
    assert.equal(sharePolicy("gen-ed", "major", y), "yes");
    assert.equal(sharePolicy("minor", "gen-ed", y), "yes");
  }
});

test("major and minor: allowed from 2026-27, the department's call before", () => {
  assert.equal(sharePolicy("major", "minor", "2026-2027"), "yes");
  assert.equal(sharePolicy("major", "minor", "2025-2026"), "department");
});

test("a major and its concentration never share from 2026-27", () => {
  assert.equal(sharePolicy("major", "concentration", "2026-2027"), "no");
});

test("the REACH Act course may count in any part of the program", () => {
  assert.equal(sharePolicy("reach", "major", "2025-2026"), "yes");
  assert.equal(sharePolicy("gen-ed", "reach", "2026-2027"), "yes");
});

test("Degree Works rules carry their layer", () => {
  const rules = loadDwRules(
    "Graphic Communications, BS",
    "2025-2026",
    path.join(HERE, "fixtures", "dw-whatif"),
  )!;
  const layer = (id: string) => rules.find((r) => r.id === id)!.layer;
  assert.equal(layer("17"), "gen-ed"); // Arts and Humanities (Literature)
  assert.equal(layer("24-1"), "gen-ed"); // Oral Communication › AS Cluster
  assert.equal(layer("40"), "major"); // Marketing Elective
  assert.equal(layer("12-1"), "reach"); // SC REACH Act
});

test("a block's title decides its layer when its type is lost (PDF audits)", async () => {
  const { layerOf } = await import("../src/double-counting.ts");
  assert.equal(
    layerOf(["Minor in Business Administration", "Electives"], "OTHER"),
    "minor",
  );
  assert.equal(
    layerOf(["Concentration in Finance", "Core"], "OTHER"),
    "concentration",
  );
  assert.equal(
    layerOf(["Major in Marketing", "GENERAL EDUCATION - Oral"], "OTHER"),
    "gen-ed",
  );
  assert.equal(
    layerOf(["Major in Marketing", "Marketing Elective"], "OTHER"),
    "major",
  );
});

const rule = (id: string, label: string, layer: any, over: any = {}) => ({
  id,
  label,
  dwLabel: label,
  need: 3,
  unit: "credits" as const,
  options: [
    {
      subject: "MGT",
      number: "4500",
      numberEnd: null,
      attributes: [],
      resident: false,
    },
  ],
  except: [],
  shared: true,
  group: null,
  parent: null,
  branch: null,
  layer,
  ...over,
});
const facts = { tags: [], tagSource: "banner" as const, genEdLists: {} };

test("two major rules marked shareable by Degree Works still do not share", async () => {
  const { alsoCountsFor } = await import("../src/registrar-sections.ts");
  const a = rule("1", "Business Strategy", "major");
  const b = rule("2", "Management Elective", "major");
  assert.deepEqual(
    alsoCountsFor([a, b], [a], "MGT 4500", facts, "2025-2026"),
    [],
  );
});

test("a gen-ed and a major rule share; a DontShare rule never does", async () => {
  const { alsoCountsFor } = await import("../src/registrar-sections.ts");
  const ge = rule("1", "GENERAL EDUCATION - X", "gen-ed", { shared: false });
  const maj = rule("2", "Major Course", "major", { shared: false });
  const ds = rule("3", "Required Electives", "major", { dontShare: true });
  assert.deepEqual(
    alsoCountsFor([ge, maj, ds], [ge], "MGT 4500", facts, "2025-2026"),
    ["Major Course"],
  );
});

test("a major and a minor share only if the department allows, before 2026-27", async () => {
  const { alsoCountsFor } = await import("../src/registrar-sections.ts");
  const maj = rule("1", "Major Course", "major");
  const min = rule("2", "Minor Course", "minor");
  assert.deepEqual(
    alsoCountsFor([maj, min], [maj], "MGT 4500", facts, "2025-2026"),
    ["Minor Course (if the department allows)"],
  );
  assert.deepEqual(
    alsoCountsFor([maj, min], [maj], "MGT 4500", facts, "2026-2027"),
    ["Minor Course"],
  );
});

// 2018-19 and 2019-20 (Chip, 2026-12-02): "Only courses that are outside
// the major's subject code may be used to fulfill minor requirements in
// programs where a minor is required."
test("2018-20: a course in the major's subject code never shares with the minor", () => {
  for (const y of ["2018-2019", "2019-2020"]) {
    assert.equal(
      sharePolicy("major", "minor", y, { inMajorSubject: true }),
      "no",
    );
    assert.equal(
      sharePolicy("minor", "major", y, { inMajorSubject: true }),
      "no",
    );
    assert.equal(
      sharePolicy("major", "minor", y, { inMajorSubject: false }),
      "yes",
    );
  }
  // From 2020-21 the faculty decide, whatever the subject.
  assert.equal(
    sharePolicy("major", "minor", "2020-2021", { inMajorSubject: true }),
    "department",
  );
});

test("2018-20: alsoCountsFor keeps the major's own subject out of the minor", async () => {
  const { alsoCountsFor } = await import("../src/registrar-sections.ts");
  const opt = (subject: string, number: string) => ({
    subject,
    number,
    numberEnd: null,
    attributes: [],
    resident: false,
  });
  const maj = rule("1", "Major Course", "major", {
    options: [opt("GC", "4400"), opt("GC", "4410"), opt("MKT", "3010")],
  });
  const min = rule("2", "Minor Course", "minor", {
    options: [opt("GC", "4400"), opt("MKT", "3010")],
  });
  assert.deepEqual(
    alsoCountsFor([maj, min], [maj], "GC 4400", facts, "2019-2020"),
    [],
  );
  assert.deepEqual(
    alsoCountsFor([maj, min], [maj], "MKT 3010", facts, "2019-2020"),
    ["Minor Course"],
  );
});

test("the two-requirement cap is stated only from 2020-21, when the catalog says it", async () => {
  const { doubleCountingNote } = await import("../src/double-counting.ts");
  assert.doesNotMatch(doubleCountingNote("2019-2020"), /at most two/);
  assert.match(doubleCountingNote("2019-2020"), /major's subject code/);
  assert.match(doubleCountingNote("2020-2021"), /at most two/);
});

test("each held catalog year links its Academic Regulations page", async () => {
  const { policyLink } = await import("../src/double-counting.ts");
  assert.equal(
    policyLink("2018-2019"),
    "https://catalog.clemson.edu/content.php?catoid=18&navoid=536",
  );
  assert.equal(
    policyLink("2026-2027"),
    "https://catalog.clemson.edu/content.php?catoid=49&navoid=1982",
  );
  assert.equal(policyLink("2017-2018"), undefined);
});

// Degree Works prints the REACH Act requirement in its own block and again
// inside the major block (GC 2025-26: RANM 1-1-1-1-1-1-0 and
// 12-1-1-1-1-1-1-0, same courses). One requirement, not two (Cob_advisor's
// live check, 2026-12-02).
const reachCopy = (id: string) =>
  rule(id, `SC REACH ACT REQUIREMENT [RANM ${id}]`, "reach", {
    dwLabel: "SC REACH ACT REQUIREMENT",
    options: [
      {
        subject: "HIST",
        number: "1010",
        numberEnd: null,
        attributes: [],
        resident: false,
      },
    ],
  });
const histGenEd = rule("9", "GENERAL EDUCATION - Social Science", "gen-ed", {
  options: [
    {
      subject: "HIST",
      number: "1010",
      numberEnd: null,
      attributes: [],
      resident: false,
    },
  ],
});

test("a requirement's second Degree Works copy is not something it also counts for", async () => {
  const { alsoCountsFor } = await import("../src/registrar-sections.ts");
  const a = reachCopy("1-1"),
    b = reachCopy("12-1");
  assert.deepEqual(
    alsoCountsFor([a, b, histGenEd], [a], "HIST 1010", facts, "2025-2026"),
    ["GENERAL EDUCATION - Social Science"],
  );
});

test("two copies of one requirement are named once", async () => {
  const { alsoCountsFor } = await import("../src/registrar-sections.ts");
  const a = reachCopy("1-1"),
    b = reachCopy("12-1");
  assert.deepEqual(
    alsoCountsFor(
      [histGenEd, a, b],
      [histGenEd],
      "HIST 1010",
      facts,
      "2025-2026",
    ),
    ["SC REACH ACT REQUIREMENT [RANM 1-1]"],
  );
});

test("oneCopyEach keeps the first copy of each requirement", async () => {
  const { oneCopyEach } = await import("../src/registrar-sections.ts");
  const a = reachCopy("1-1"),
    b = reachCopy("12-1");
  assert.deepEqual(
    oneCopyEach([a, histGenEd, b]).map((r) => r.id),
    ["1-1", "9"],
  );
});
