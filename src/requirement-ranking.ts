// Ranking a large requirement answer (Chip, 2026-12-02): instead of refusing
// or listing everything, the top few courses come first and the rest page.
// Order: counts twice (Degree Works lets it count here and elsewhere), then
// prerequisites (eligible, undetermined, not eligible), then a fitting open
// seat, then the number of open seats. Pure.

export interface RankableCourse {
  course: string;
  alsoCountsFor: string[];
  prereq: "eligible" | "undetermined" | "not_eligible";
  openSeats: number;
  hasFittingOpenSeat: boolean;
}

const PREREQ_ORDER = { eligible: 0, undetermined: 1, not_eligible: 2 };

export function rankCourses<T extends RankableCourse>(courses: T[]): T[] {
  return [...courses].sort(
    (a, b) =>
      Number(b.alsoCountsFor.length > 0) - Number(a.alsoCountsFor.length > 0) ||
      PREREQ_ORDER[a.prereq] - PREREQ_ORDER[b.prereq] ||
      Number(b.hasFittingOpenSeat) - Number(a.hasFittingOpenSeat) ||
      b.openSeats - a.openSeats ||
      a.course.localeCompare(b.course),
  );
}

export function pageOf<T>(
  ranked: T[],
  offset: number,
  limit: number,
): { page: T[]; more: number } {
  const page = ranked.slice(offset, offset + limit);
  return { page, more: Math.max(0, ranked.length - offset - page.length) };
}

/** Courses per subject, largest first. */
export function bySubject(
  courses: { course: string }[],
): Record<string, number> {
  const m = new Map<string, number>();
  for (const { course } of courses) {
    const subj = course.split(/\s+/)[0] ?? "?";
    m.set(subj, (m.get(subj) ?? 0) + 1);
  }
  return Object.fromEntries([...m].sort((a, b) => b[1] - a[1]));
}
