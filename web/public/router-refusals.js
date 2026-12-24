// Why a change was refused, in words for a parent. One text per code the service already reports, shared by every card, so no card has its
// own copy. A code that is not listed here gives null or a neutral line, never the raw code.
const REASONS = {
  shared_file_drift: 'A settings file on the router was changed outside Couvre-feu, so the router refuses this until someone has checked that file. Ask the person who runs Couvre-feu to follow docs/runbooks/shared-file-drift.md. Until that is done, the same request can be refused again.',
  incomplete_address_coverage: 'A managed device had no network address (it may be off or away). An admin can see which devices to check.',
};
REASONS.incomplete_transition_address_coverage = REASONS.incomplete_address_coverage;

/**
 * The reason and the next step for an operation the router refused before it wrote anything, else null. Only a `failed` operation has that
 * proof: an unknown outcome stays unknown, whatever code it carries. It says nothing about whether a child is blocked.
 */
export function routerRefusal(operation) {
  if (operation?.state !== 'failed' || !Object.hasOwn(REASONS, operation.error ?? '')) return null;
  return `The router refused this request. Nothing changed because of it. ${REASONS[operation.error]}`;
}

const ANSWERS = {
  revision_conflict: 'The status changed in the meantime. Check the current status, then choose again.',
  operation_in_progress: 'Another change is still in progress.',
  bulk_children_changed: 'The children you manage changed in the meantime. Check the list, then choose again.',
  router_runtime_unconfirmed: 'The router is not confirming its current state.',
  approved_router_observation_required: 'There is no fresh router status.',
  // The service sends no revision token in either case, so the code alone cannot say which one it was.
  router_status_unavailable: 'The router is not confirming its current state, or another change is still in progress.',
  request_not_pending: 'This request was already decided, or a decision is still being applied.',
};
/** What the service answered to a request, in plain words. It often sends the bare code as its message; that is never shown. */
export function plainReason(error) {
  if (Object.hasOwn(ANSWERS, error?.code ?? '')) return ANSWERS[error.code];
  const message = String(error?.message ?? '').trim();
  return /\s/.test(message) ? message : 'The service gave no reason.';
}
