/**
 * Ticket lifecycle for the Service Desk vertical slice
 * (docs/business/DATA_MODEL.md §5, workflow minimum for milestone 1).
 *
 *   new ──► triaged ──► in_progress ──► pending_approval ──► resolved ──► closed
 *                          ▲                    │               │
 *                          └────── rejected ────┘               └──► in_progress (reopen)
 *
 * Rules:
 * - Entering `pending_approval` and leaving it happen ONLY through
 *   the approval flow (POST approvals / approvals/:id/decide), never
 *   through the generic transitions endpoint.
 * - `resolved -> closed` and `resolved -> in_progress` are the
 *   reporter-side transitions (RBAC_MATRIX.md: Member transition is
 *   limited to applicant-side transitions).
 */

export const TICKET_STATUSES = [
  "new",
  "triaged",
  "in_progress",
  "pending_approval",
  "resolved",
  "closed",
  "cancelled",
] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

/** Transitions allowed through the generic transitions endpoint. */
export const DIRECT_TRANSITIONS: Record<TicketStatus, TicketStatus[]> = {
  new: ["triaged", "in_progress", "cancelled"],
  triaged: ["in_progress", "cancelled"],
  // Direct resolution is allowed: not every ticket needs approval.
  // The approval flow is used when sign-off is required.
  in_progress: ["resolved", "cancelled"],
  pending_approval: [], // approval flow only
  resolved: ["closed", "in_progress"],
  closed: [],
  cancelled: [],
};

/** Transitions a reporter (scope `own`) may perform. */
export const REPORTER_TRANSITIONS: Record<TicketStatus, TicketStatus[]> = {
  new: ["cancelled"],
  triaged: ["cancelled"],
  in_progress: [],
  pending_approval: [],
  resolved: ["closed", "in_progress"],
  closed: [],
  cancelled: [],
};

export function isTicketStatus(v: string): v is TicketStatus {
  return (TICKET_STATUSES as readonly string[]).includes(v);
}
