// The subject glossary (Chip, 2026-12-01): Clemson's subjects are known, so
// the advisor reads the code instead of guessing one, and a subject may be
// given by its name.
import assert from "node:assert/strict";
import test from "node:test";

import {
  resolveSubject,
  subjectName,
  subjectGlossaryText,
} from "../src/clemson-subjects.ts";

test("codes resolve to themselves, any case", () => {
  assert.equal(resolveSubject("MKT"), "MKT");
  assert.equal(resolveSubject(" gc "), "GC");
});

test("an exact name resolves to its code, ignoring case, punctuation and &/and", () => {
  assert.equal(resolveSubject("Marketing"), "MKT");
  assert.equal(resolveSubject("graphic communications"), "GC");
  assert.equal(resolveSubject("Design and the Built Environ"), "DBE");
  assert.equal(resolveSubject("Language & Int'l Business"), "LAIB");
});

test("a guess that is neither a code nor a name does not resolve", () => {
  assert.equal(resolveSubject("MKTG"), null);
  assert.equal(resolveSubject("Market"), null);
});

test("names by code", () => {
  assert.equal(subjectName("MKT"), "Marketing");
  assert.equal(subjectName("ZZZZ"), undefined);
});

test("the glossary text lists every code with its name", () => {
  const t = subjectGlossaryText();
  assert.match(t, /MKT Marketing/);
  assert.match(t, /GC Graphic Communications/);
  assert.match(t, /CPSC Computer Science/);
});
