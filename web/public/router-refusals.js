// Why a change was refused, in words for a parent. One text per code the service already reports, shared by every card, so no card has its
// own copy. A code that is not listed here gives null or a neutral line, never the raw code.
const REASONS = {
  shared_file_drift: 'A settings file on the router was changed outside Couvre-feu, so the router refuses this until that file has been put right. Ask the person who runs Couvre-feu to follow docs/runbooks/shared-file-drift.md. Until that is done, the same request can be refused again.',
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

// This page's own controls cannot send such a request, unless the page and the service are different versions.
const MALFORMED = 'The service did not understand what this page sent. Reload the page, then try again.';
const ANSWERS = {
  revision_conflict: 'The status changed in the meantime. Check the current status, then choose again.',
  operation_in_progress: 'Another change is still in progress.',
  bulk_children_changed: 'The children you manage changed in the meantime. Check the list, then choose again.',
  router_runtime_unconfirmed: 'The router is not confirming its current state.',
  approved_router_observation_required: 'There is no fresh router status.',
  // The service sends no revision token in either case, so the code alone cannot say which one it was.
  router_status_unavailable: 'The router is not confirming its current state, or another change is still in progress.',
  request_not_pending: 'This request was already decided, or a decision is still being applied.',
  // Passkeys and parent accounts.
  invalid_person_scope: 'The children chosen for this account were not accepted. Check the list of children, then choose again.',
  invalid_display_name: 'This name cannot be used. Enter a name of 1 to 64 characters.',
  invalid_label: 'This name or label cannot be used. Enter a shorter one without special characters.',
  invalid_role: MALFORMED,
  invalid_action: MALFORMED,
  invalid_target: MALFORMED,
  invalid_active: MALFORMED,
  invalid_object: MALFORMED,
  invalid_fields: MALFORMED,
  invalid_token: MALFORMED,
  csrf_rejected: 'This page no longer matches your sign-in. Reload the page, then try again.',
  step_up_rate_limited: 'Too many passkey confirmations at once. Wait a minute, then try again.',
  step_up_unavailable: 'This account has no passkey that can confirm the change.',
  step_up_required: 'The change needs a passkey confirmation.',
  step_up_mismatch: 'The passkey confirmation was for something else. Choose the action again.',
  invalid_challenge: 'The passkey confirmation expired or was already used. Choose the action again.',
  passkey_verification_failed: 'The passkey could not be verified.',
  credential_not_bound: 'This passkey cannot be used here. It may be removed or still waiting for approval.',
  credential_account_mismatch: 'This passkey belongs to another account.',
  credential_changed: 'This passkey changed in the meantime. Choose the action again.',
  credential_revoked: 'The passkey you signed in with was removed.',
  authentication_required: 'You are signed out. Sign in again.',
  session_expired: 'Your session expired. Sign in again.',
  session_browser_mismatch: 'You are signed out. Sign in again.',
  permissions_changed: 'Your permissions changed. Sign in again.',
  account_disabled: 'The account is disabled.',
  account_not_found: 'This account no longer exists.',
  passkey_not_found: 'This passkey no longer exists.',
  passkey_not_pending: 'This passkey is no longer waiting for approval.',
  admin_required: 'Only an admin can do this.',
  outside_scope: 'This account can see children that you do not manage, so you cannot change it.',
  scope_all_required: 'Only an admin who manages every child can do this.',
  owner_account_protected: 'Only the owner can change the owner account.',
  owner_self_lockout: 'The owner account must stay an active admin with a working passkey.',
};
/** What the service answered to a request, in plain words. It often sends the bare code as its message; that is never shown. */
export function plainReason(error) {
  if (Object.hasOwn(ANSWERS, error?.code ?? '')) return ANSWERS[error.code];
  const message = String(error?.message ?? '').trim();
  return /\s/.test(message) ? message : 'The service gave no reason.';
}
