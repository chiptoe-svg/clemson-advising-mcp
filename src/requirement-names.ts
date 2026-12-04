// Loose requirement names (Chip, 2026-12-04): a model or a student says
// "specialty area", "the specialty-area box" or "lab science"; the catalog
// says "Specialty Area Requirement" and "Approved Laboratory Science
// Requirement". A name matches when every word of it is a word of the
// requirement, after dropping case, punctuation, filler words and plurals.

const FILLER = new Set([
  "the",
  "a",
  "an",
  "my",
  "her",
  "his",
  "their",
  "box",
  "requirement",
  "req",
  "slot",
]);
const SAME = new Map([["lab", "laboratory"]]);

function word(w: string): string {
  const one =
    w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w;
  return SAME.get(one) ?? one;
}

/** The words a name is compared by. */
export function looseWords(name: string): string[] {
  return (
    name
      .toLowerCase()
      .replace(/&/g, " and ")
      // "Non-Literature" is one word, never "non" + "literature".
      .replace(/\bnon[-\s]+(?=[a-z])/g, "non")
      .split(/[^a-z0-9]+/)
      .filter((w) => w && !FILLER.has(w))
      .map(word)
      .filter((w) => !FILLER.has(w))
  );
}

export function looseKey(name: string): string {
  return looseWords(name).join(" ");
}

/** Every word of `name` is a word of `label`. */
export function wordsCover(label: string, name: string): boolean {
  const have = new Set(looseWords(label));
  const want = looseWords(name);
  return want.length > 0 && want.every((w) => have.has(w));
}

/** The catalog slot a loose name means: the one slot, the several it fits
 *  (to ask which), or null. An exact name is matched before this. */
export function matchSlot(
  slots: readonly string[],
  name: string,
): { slot: string } | { ambiguous: string[] } | null {
  const key = looseKey(name);
  const same = slots.filter((s) => looseKey(s) === key);
  if (same.length === 1) return { slot: same[0] };
  // One word ("communication") is too little to pick a slot by its words
  // (review 2026-12-04): it may mean a Degree Works requirement instead.
  if (looseWords(name).length < 2) return null;
  const fits = slots.filter((s) => wordsCover(s, name));
  if (fits.length === 1) return { slot: fits[0] };
  if (fits.length > 1) return { ambiguous: fits };
  return null;
}
