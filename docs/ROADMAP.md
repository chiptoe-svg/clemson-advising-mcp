# Roadmap

Forward-looking list. Items move to the record (commit history, specs) when
they ship or are dropped with a reason.

## Parked

- **Schedule builder** (`build-schedule-draft`, admin). Proposes 1–3 complete
  department schedules from last year's same season, per-course section counts
  and sizes, instructor preferences, and course-group workability, and names
  every rule it had to break. Parked by Chip 2026-10-29: not a priority, since
  this cycle's schedule is already done by hand. Design:
  `docs/superpowers/specs/2026-10-29-schedule-builder-design.md` (settled
  decisions inside; no questions open).
- **Section-count forecasting.** For a later Fable session; brief in the
  "Later" section of
  `docs/superpowers/specs/2026-10-28-admin-scheduling-tools-design.md`.
- **Section tags for terms before 2019** (Summer 2016 – Spring 2019: 201605,
  201608, 201701, 201705, 201708, 201801, 201805, 201808, 201901). Not needed
  now (Chip, 2026-12-02); every term from Summer 2019 on is tagged, and the
  tools fall back to a course's most recent tagged term. The 2026-12-02 run
  stopped on its first request (Banner timed out) and wrote nothing. To do:
  `npm run clemson:backfill -- <terms>` in the evening, after the 17:00
  refresh, at the script's slow pace (it stops on the first failure).
