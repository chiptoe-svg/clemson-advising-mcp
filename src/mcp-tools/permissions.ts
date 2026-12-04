// MCP operation allow-list for the public/catalog registry.
//
// This is the operation registry for the two public-data servers this repo
// serves: advising-mcp-schedule (8766, the class schedule) and
// advising-mcp-catalog (8767, the curriculum catalog). The credentialed registry (mail,
// calendar, tasks, Sheets/Docs) moved to the mailcal repo with the 8765
// server; it is not present here.
//
// Tools in src/mcp-tools/ assert against this list before any backend call.
// An operation that has no entry here cannot be invoked. Adding a tool that
// reaches an external backend or any other side-effect surface requires both:
//   1. an entry in MCP_ALLOWED_OPERATIONS for the right backend tier, and
//   2. a policyActionId mapped to policy/action-policy.yaml with
//      approval=none, and
//   3. the corresponding tool file in src/mcp-tools/ that calls
//      assertMcpOperation(...) before the backend call.

import { getPolicyAction } from "../policy.js";
import type { PolicyAction } from "../policy.js";

export interface McpOperationSpec {
  /**
   * The backend that fulfills this operation. "external-http" = a public,
   * no-auth third-party HTTP API (e.g. Clemson's Banner Browse Classes).
   * "host-state" = local skill-doc reads, no external call.
   */
  backend: "host-state" | "external-http";
  /** The policy/action-policy.yaml action that gates this operation. */
  policyActionId: string;
}

export const MCP_ALLOWED_OPERATIONS: Record<string, McpOperationSpec> = {
  // --- Host orchestration (CUassistant-only skill docs, no external call) ---
  "host.list_skills": {
    backend: "host-state",
    policyActionId: "host.list_skills",
  },
  "host.get_skill_docs": {
    backend: "host-state",
    policyActionId: "host.get_skill_docs",
  },

  // --- Clemson public class schedule (Banner Browse Classes — no auth) ---
  "clemson.list_terms": {
    backend: "external-http",
    policyActionId: "clemson.list_terms",
  },
  "clemson.search_classes": {
    backend: "external-http",
    policyActionId: "clemson.search_classes",
  },
  "clemson.list_subjects": {
    backend: "external-http",
    policyActionId: "clemson.list_subjects",
  },
  "clemson.find_alternatives": {
    backend: "external-http",
    policyActionId: "clemson.find_alternatives",
  },
  "clemson.check_conflicts": {
    backend: "external-http",
    policyActionId: "clemson.check_conflicts",
  },
  "clemson.course_details": {
    backend: "external-http",
    policyActionId: "clemson.course_details",
  },
  // Batch catalog facts (credits, prereq/coreq text + parse) for many courses
  // — the per-course get-course-details loop collapsed into one read so a
  // planner page build costs one call, not ~150 (2026-09-06).
  "clemson.course_facts": {
    backend: "external-http",
    policyActionId: "clemson.course_facts",
  },
  // Courses by topic, with requirement / term / open-seat filters (Chip,
  // 2026-12-04).
  "clemson.search_courses": {
    backend: "external-http",
    policyActionId: "clemson.search_courses",
  },
  // Authoritative section rows by CRN from the term snapshot. Added
  // 2026-08-28 so the advisor's host-side check that a model-proposed CRN is
  // real can run over MCP instead of opening state/clemson/<term>.db directly.
  // CRNs from course+section, for schedule data that carries no CRN (a Clemson
  // Navigator export). Companion to sections_by_crn; same snapshot, different key.
  "clemson.resolve_crns": {
    backend: "external-http",
    policyActionId: "clemson.resolve_crns",
  },
  // Teaching-conflict check across a list of instructors — snapshot-only.
  "clemson.instructor_classes": {
    backend: "external-http",
    policyActionId: "clemson.instructor_classes",
  },
  // Teaching-load rollup (weekly contact hours + credit hours), aggregated
  // server-side from the same published instructor/section fields.
  "clemson.teaching_load": {
    backend: "external-http",
    policyActionId: "clemson.teaching_load",
  },
  // Which terms each course actually ran, from the held snapshots.
  "clemson.course_offerings": {
    backend: "external-http",
    policyActionId: "clemson.course_offerings",
  },
  // Section-level enrollment/capacity across terms — the demand-planning
  // batch read; snapshots only, no Banner (2026-09-08).
  "clemson.enrollment_history": {
    backend: "external-http",
    policyActionId: "clemson.enrollment_history",
  },
  "clemson.sections_by_crn": {
    backend: "external-http",
    policyActionId: "clemson.sections_by_crn",
  },
  "clemson.find_section_combinations": {
    backend: "external-http",
    policyActionId: "clemson.find_section_combinations",
  },
  "clemson.admin_rollover": {
    backend: "external-http",
    policyActionId: "clemson.admin_rollover",
  },
  "clemson.admin_check_draft": {
    backend: "external-http",
    policyActionId: "clemson.admin_check_draft",
  },
  "clemson.admin_find_slots": {
    backend: "external-http",
    policyActionId: "clemson.admin_find_slots",
  },
  "clemson.admin_free_rooms": {
    backend: "external-http",
    policyActionId: "clemson.admin_free_rooms",
  },
  "clemson.admin_course_groups": {
    backend: "external-http",
    policyActionId: "clemson.admin_course_groups",
  },
  "clemson.admin_conflicts": {
    backend: "external-http",
    policyActionId: "clemson.admin_conflicts",
  },
  // A subject's prerequisite graph in one read, for the enrollment forecast
  // (Cob_advisor, 2026-10-31). Catalog data, read in-process.
  "clemson.admin_prerequisites": {
    backend: "external-http",
    policyActionId: "clemson.admin_prerequisites",
  },
  "clemson.find_requirement_sections": {
    backend: "external-http",
    policyActionId: "clemson.find_requirement_sections",
  },
  // --- Departmental layer (scope: clemson.department) ----------------------
  // Decisions recorded by departments, not published catalog data. Kept out
  // of clemson.catalog ON PURPOSE: a catalog-scoped consumer (student-facing)
  // must not even see these in tools/list.
  "clemson.department_rules": {
    backend: "host-state",
    policyActionId: "clemson.department_rules",
  },
  "clemson.department_docs": {
    backend: "host-state",
    policyActionId: "clemson.department_docs",
  },
  "clemson.gc_program_requirements": {
    backend: "external-http",
    policyActionId: "clemson.gc_program_requirements",
  },
  "clemson.schedule_freshness": {
    backend: "external-http",
    policyActionId: "clemson.schedule_freshness",
  },
  "clemson.gc_catalog_years": {
    backend: "external-http",
    policyActionId: "clemson.gc_catalog_years",
  },
  "clemson.gc_program_plan": {
    backend: "external-http",
    policyActionId: "clemson.gc_program_plan",
  },
  "clemson.gc_requirement_rules": {
    backend: "external-http",
    policyActionId: "clemson.gc_requirement_rules",
  },
  "clemson.gc_find_course_in_program": {
    backend: "external-http",
    policyActionId: "clemson.gc_find_course_in_program",
  },
  // The program list and one course's catalog entry. Added 2026-08-28 so the
  // advisor's Program selector and course hover card read them over MCP rather
  // than opening catalog.db across a shared filesystem.
  "clemson.gc_list_programs": {
    backend: "external-http",
    policyActionId: "clemson.gc_list_programs",
  },
  "clemson.gc_get_course": {
    backend: "external-http",
    policyActionId: "clemson.gc_get_course",
  },
  "clemson.gc_gen_ed": {
    backend: "external-http",
    policyActionId: "clemson.gc_gen_ed",
  },
  // Courses by subject / catalog-number range — resolves DegreeWorks-style
  // wildcards ("MGT @", "ACCT 3000:3999") to real codes.
  "clemson.list_courses": {
    backend: "external-http",
    policyActionId: "clemson.list_courses",
  },
  // Requirements as the REGISTRAR states them (Degree Works import) — a
  // provenance distinct from the catalog plan (2026-09-08).
  "clemson.registrar_requirements": {
    backend: "external-http",
    policyActionId: "clemson.registrar_requirements",
  },
  // What a course can count for, against Degree Works' own rules (2026-12-02).
  "clemson.check_course_requirements": {
    backend: "external-http",
    policyActionId: "clemson.check_course_requirements",
  },
  // One major x catalog year as a graph: requirements, reviewed prerequisite
  // rules, chain bounds, seasons, optional per-course status (2026-10-06).
  "clemson.program_graph": {
    backend: "external-http",
    policyActionId: "clemson.program_graph",
  },
  // "What happens to graduation if the plan changes?" computed from the
  // program graph (2026-10-20). Same data as program_graph; read-only.
  "clemson.plan_whatif": {
    backend: "external-http",
    policyActionId: "clemson.plan_whatif",
  },
};

export class McpPermissionDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpPermissionDeniedError";
  }
}

export interface McpOperationContext {
  input?: Record<string, unknown>;
}

/**
 * Only two constraints are declared in the pruned policy.yaml:
 * "public_data_only" (Clemson external reads) and "local_state_only" (host
 * skill-doc reads). Both are unconditional passes — there is no per-request
 * input to check for a read-only, no-auth public data surface. The
 * mail/calendar/task/Sheets/Docs constraint validators (destination
 * allow-lists, owned-file checks, shared-calendar rejection, etc.) moved to
 * mailcal with the operations they gated.
 */
function validateConstraint(
  constraint: string,
  _input: Record<string, unknown>,
): string | null {
  switch (constraint) {
    case "public_data_only":
    case "local_state_only":
      return null;
    default:
      return `no validator for policy constraint "${constraint}"`;
  }
}

function assertPolicyConstraints(
  operation: string,
  action: PolicyAction,
  context: McpOperationContext,
): void {
  const input = context.input ?? {};
  for (const constraint of action.constraints ?? []) {
    const failure = validateConstraint(constraint, input);
    if (failure) {
      throw new McpPermissionDeniedError(
        `MCP operation "${operation}" violates policy constraint ` +
          `"${constraint}": ${failure}.`,
      );
    }
  }
}

/**
 * Assert that an MCP operation is in the allow-list and its policy action is
 * exposed (approval: none). Throws McpPermissionDeniedError otherwise.
 *
 * Every tool calls this before any backend exec/fetch.
 */
export function assertMcpOperation(
  operation: string,
  context: McpOperationContext = {},
): McpOperationSpec {
  const spec = MCP_ALLOWED_OPERATIONS[operation];
  if (!spec) {
    throw new McpPermissionDeniedError(
      `MCP operation "${operation}" is not in the allow-list.`,
    );
  }
  const policyAction = getPolicyAction(spec.policyActionId);
  if (!policyAction) {
    throw new McpPermissionDeniedError(
      `MCP operation "${operation}" maps to a policy action ` +
        `"${spec.policyActionId}" that the policy does not declare.`,
    );
  }
  if (policyAction.approval !== "none") {
    throw new McpPermissionDeniedError(
      `MCP operation "${operation}" is blocked by policy action ` +
        `"${spec.policyActionId}" (approval=${policyAction.approval}).`,
    );
  }
  assertPolicyConstraints(operation, policyAction, context);
  return spec;
}

export function isMcpOperationExposed(operation: string): boolean {
  const spec = MCP_ALLOWED_OPERATIONS[operation];
  if (!spec) return false;
  const policyAction = getPolicyAction(spec.policyActionId);
  return policyAction?.approval === "none";
}

/**
 * Capability scope vocabulary. Each token maps to the MCP_ALLOWED_OPERATIONS
 * keys it grants. Only EXPOSED operations are reachable; this map never
 * widens beyond the exposed set (enforced by expandScopes). `clemson` and
 * `host` are the only scopes this repo declares — the mail/calendar/tasks/
 * sheets/docs scopes moved to mailcal with the operations they gated. `host`
 * stayed behind because the skill-doc tools (list-skills/get-skill-docs,
 * host.list_skills/host.get_skill_docs) are still registered here, on both
 * the public and catalog barrels — see test/mcp-registry-consistency.test.ts,
 * which fails if this map ever again omits an operation that
 * MCP_ALLOWED_OPERATIONS declares.
 */
// SCOPE VOCABULARY.
//
// `clemson` grants everything and is kept for compatibility with any token
// already carrying it. The two narrower tokens below exist because scoping was
// all-or-nothing until 2026-08-28: an agent that only needed class times had to
// be granted the degree catalog as well. They map to the
// two servers, which is the boundary consumers actually reason about — a
// schedule-only agent takes `clemson.schedule` and is structurally unable to
// call a catalog tool, on either server.
//
// Adding an operation to a tool WITHOUT adding it to one of these lists makes
// it reachable only by an unscoped (full-access) token;
// test/mcp-registry-consistency.test.ts fails on any operation missing from the
// union, so the omission is loud rather than silent.
const CLEMSON_SCHEDULE_OPS = [
  "clemson.list_terms",
  "clemson.search_classes",
  "clemson.list_subjects",
  "clemson.find_alternatives",
  "clemson.check_conflicts",
  "clemson.course_details",
  "clemson.course_facts",
  "clemson.search_courses",
  "clemson.find_section_combinations",
  "clemson.sections_by_crn",
  "clemson.resolve_crns",
  "clemson.course_offerings",
  "clemson.schedule_freshness",
];

// Department planning (2026-10-28): teaching load, instructor schedules,
// enrollment history — off the student advisor's surface, where a short
// tool list keeps small models accurate. course_offerings is asked by
// students AND planners, so it is the one operation in two scopes. Not part
// of the broad `clemson` scope, like clemson.department.
export const CLEMSON_ADMIN_OPS = [
  "clemson.teaching_load",
  "clemson.instructor_classes",
  "clemson.enrollment_history",
  "clemson.course_offerings",
  "clemson.admin_rollover",
  "clemson.admin_check_draft",
  "clemson.admin_find_slots",
  "clemson.admin_free_rooms",
  "clemson.admin_course_groups",
  "clemson.admin_conflicts",
  "clemson.admin_prerequisites",
];

const CLEMSON_CATALOG_OPS = [
  "clemson.gc_catalog_years",
  "clemson.gc_program_plan",
  "clemson.gc_requirement_rules",
  "clemson.gc_find_course_in_program",
  "clemson.gc_list_programs",
  "clemson.gc_get_course",
  "clemson.gc_gen_ed",
  "clemson.find_requirement_sections",
  "clemson.gc_program_requirements",
  "clemson.list_courses",
  "clemson.registrar_requirements",
  "clemson.check_course_requirements",
  "clemson.program_graph",
  "clemson.plan_whatif",
];

export const SCOPE_OPERATIONS: Record<string, string[]> = {
  host: ["host.list_skills", "host.get_skill_docs"],
  "clemson.schedule": CLEMSON_SCHEDULE_OPS,
  "clemson.catalog": CLEMSON_CATALOG_OPS,
  // The departmental layer needs an explicit grant. Not part of
  // clemson.catalog (student-facing tokens carry that) nor of the legacy
  // broad `clemson` scope — only this token or an unscoped consumer sees it.
  "clemson.department": ["clemson.department_rules", "clemson.department_docs"],
  "clemson.admin": CLEMSON_ADMIN_OPS,
  clemson: [
    "clemson.list_terms",
    "clemson.search_classes",
    "clemson.list_subjects",
    "clemson.find_alternatives",
    "clemson.check_conflicts",
    "clemson.course_details",
    "clemson.course_facts",
    "clemson.search_courses",
    "clemson.find_section_combinations",
    "clemson.sections_by_crn",
    "clemson.resolve_crns",
    "clemson.course_offerings",
    "clemson.gc_catalog_years",
    "clemson.gc_program_plan",
    "clemson.gc_requirement_rules",
    "clemson.gc_find_course_in_program",
    "clemson.gc_list_programs",
    "clemson.gc_get_course",
    "clemson.gc_gen_ed",
    "clemson.find_requirement_sections",
    "clemson.gc_program_requirements",
    "clemson.list_courses",
    "clemson.registrar_requirements",
    "clemson.check_course_requirements",
    "clemson.program_graph",
    "clemson.plan_whatif",
    "clemson.schedule_freshness",
  ],
};

/** Whether `token` is a recognized scope token. */
export function isValidScopeToken(token: string): boolean {
  return Object.prototype.hasOwnProperty.call(SCOPE_OPERATIONS, token);
}

/** The set of all currently-exposed operation keys (the implicit full scope). */
export function allExposedOperations(): Set<string> {
  return new Set(
    Object.keys(MCP_ALLOWED_OPERATIONS).filter(isMcpOperationExposed),
  );
}

/**
 * Expand scope tokens to the operation keys they grant, intersected with the
 * exposed set. Undefined/empty tokens => full exposed set (default-allow).
 * Unknown tokens contribute nothing (the CLI rejects them at pair time).
 */
/**
 * Operations granted to EVERY consumer holding at least one recognized scope.
 *
 * The skill-document tools, and only those. They were reachable only through
 * `host` by inheritance, not decision — `host` is what was left when the
 * mail/calendar/tasks scopes moved to mailcal — so a clemson.schedule token
 * (the student roster default, and the owner's own Codex token) could not see
 * them, and a client asked to "get the skill from clemson_schedule" truthfully
 * reported the server had none (2026-09-25). There is nothing to gate: they
 * serve department-neutral advising guidance already public in this repo.
 * Department POLICY docs are a different surface (clemson.department) and
 * stay gated.
 *
 * Kept OUTSIDE the scope map on purpose. The narrow scopes partition the DATA
 * tools of `clemson` exactly — disjoint, and never granting more than the
 * broad scope (test/mcp-registry-consistency.test.ts). Shared guidance is not
 * data; putting it inside both narrow scopes broke both of those properties.
 *
 * Only with a RECOGNIZED scope: the shared registry contract with gc_alumni
 * (test/fixtures/registry-contract.json) says an unrecognized scope grants
 * nothing, so a token carrying only a misspelled scope must still see nothing.
 */
export const BASELINE_OPERATIONS: readonly string[] = [
  "host.list_skills",
  "host.get_skill_docs",
];

export function expandScopes(tokens: string[] | undefined): Set<string> {
  if (!tokens || tokens.length === 0) return allExposedOperations();
  const exposed = allExposedOperations();
  const out = new Set<string>();
  let recognized = false;
  for (const token of tokens) {
    if (isValidScopeToken(token)) recognized = true;
    for (const op of SCOPE_OPERATIONS[token] ?? []) {
      if (exposed.has(op)) out.add(op);
    }
  }
  if (recognized) {
    for (const op of BASELINE_OPERATIONS) if (exposed.has(op)) out.add(op);
  }
  return out;
}
