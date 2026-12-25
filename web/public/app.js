import { createPasskey, getPasskey } from './auth-client.js';
import { actorScope, clearStatusCache, saveStatus, readStatus, needsServerLogout, setServerLogoutNeeded, broadcastLogout, broadcastScope, LOGOUT_EVENT, LOGOUT_REQUIRED, SCOPE_EVENT } from './status-cache.js';
import { createScheduleEditor, actionVerb, changeInProgress } from './schedule-editor.js';
import { createParentAlerts } from './parent-alerts.js';
import { createActivityPanel } from './activity.js';
import { createTimeRequests } from './time-requests.js';
import { createRewardTime } from './reward-time.js';
import { createFocusWindow } from './focus-window.js';
import { plainReason, routerRefusal } from './router-refusals.js';
import { createAuditLog } from './audit.js';
import { createContentFilter } from './content-filter.js';
import { createInstallReadiness } from './install-readiness.js';
import { createDigestPreview } from './digest-preview.js';
import { createCoverage } from './coverage.js';
import { createOsControls } from './os-controls.js';
import { createOnlineTime } from './online-time.js';
import { createPushSettings } from './push-settings.js';
import { createAccounts } from './accounts.js';
import { createTabs } from './tabs.js';
import { composeAbort, createUpdatePrompt, createSessionGrace } from './pwa-update.js';
import { createChildren, createBulk, createInventory, effectText } from './children.js';
import { replacedMacs } from './kids-model.js';
import { createAlertJournal, alertText, cacheAlertEvidence, ALERT_PREFIX, ALERT_ACTIVE } from './operational-alerts.js';

const $ = (selector) => document.querySelector(selector);
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const now = () => Math.floor(Date.now() / 1000);
const time = (value) => value ? new Date(value * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' }) : 'Not yet observed';
const duration = (seconds) => seconds < 60 ? `${Math.max(0, seconds)}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
const FRESH_SECONDS = 30;
const WELCOME_SECONDS = 6;
let alertStorage;
try { alertStorage = localStorage; } catch { alertStorage = null; }
const alertJournal = createAlertJournal(alertStorage);
const parentAlerts = createParentAlerts({ escape, time, csrfToken: () => state.session?.csrfToken, personName: (id) => state.people?.people.find((person) => person.id === id)?.name });
const activityPanel = createActivityPanel({ container: $('#activity-panel'), api });
const timeRequests = createTimeRequests({ session: () => state.session, people: () => state.people?.people ?? [], observedAt: () => state.people?.observedAt, offline: () => state.offline,
  end: (personId, refuse, tap, first) => mutate(personId, 'pause', '900', undefined, refuse, tap, first), snapshot: () => state.people, beginTap: (people) => beginTap(people), held: (root) => held(root), pressed: () => pressed() });
const focusWindow = createFocusWindow({ session: () => state.session, people: () => state.people, send: (personId, minutes, tap) => mutate(personId, 'focus', undefined, minutes, undefined, tap), refresh: () => refresh({ quiet: true }), render: () => render(), escape });
const rewardTime = createRewardTime({ session: () => state.session, people: () => state.people, send: (personId, minutes, tap) => mutate(personId, 'reward', undefined, minutes, undefined, tap), refresh: () => refresh({ quiet: true }), render: () => render(), escape });
const contentFilter = createContentFilter({ session: () => state.session, people: () => state.people?.people ?? [] });
const auditLog = createAuditLog({ session: () => state.session, people: () => state.people });
const installReadiness = createInstallReadiness({ session: () => state.session, people: () => state.people, offline: () => state.offline });
const digestPreview = createDigestPreview({ session: () => state.session, offline: () => state.offline });
const coverage = createCoverage({ session: () => state.session, people: () => state.people, offline: () => state.offline, version: () => `${state.savedAt}:${state.people?.observedAt}:${state.people?.serviceDesiredRevision}`,
  stale: () => state.needsRefresh || age() > FRESH_SECONDS });
const osControls = createOsControls({ session: () => state.session, people: () => state.people, offline: () => state.offline, version: () => `${state.savedAt}:${state.people?.observedAt}:${state.people?.serviceDesiredRevision}` });
const onlineTime = createOnlineTime({ session: () => state.session, people: () => state.people, offline: () => state.offline, version: () => `${state.savedAt}:${state.people?.observedAt}:${state.people?.serviceDesiredRevision}` });
const pushSettings = createPushSettings({ session: () => state.session, offline: () => state.offline });
const accounts = createAccounts({ session: () => state.session, children: () => ({ list: state.peopleRead ? state.people.people : null, failed: !state.peopleRead && !state.refreshing }), held: (root) => held(root), pressed: () => pressed() });
const updatePrompt = createUpdatePrompt({ banner: $('#update-banner'), reloadButton: $('#update-reload') });
const sessionGrace = createSessionGrace({ root: $('#session-grace'), text: $('#session-grace-text'), dismiss: $('#session-grace-dismiss') });
const bulk = createBulk({ gate: () => controlBlock({ duringRefresh: true }), snapshot: () => state.people, beginTap: (people) => beginTap(people), settleTap: (tap) => settleTap(tap), held: (root) => held(root), pressed: () => pressed(), session: () => state.session, people: () => state.people?.people ?? [], revisionToken: () => state.people?.revisionToken ?? null, refresh: () => void refresh({ quiet: true }), version: () => state.people ? `${state.people.observedAt}:${state.people.serviceDesiredRevision}` : null });
const tabs = createTabs();
const children = createChildren({ session: () => state.session, revisionToken: () => state.people?.revisionToken ?? null, refresh: () => void refresh({ quiet: true }), version: () => state.people ? `${state.people.observedAt}:${state.people.serviceDesiredRevision}` : null,
  replaced: () => replacedMacs(inventory.devices()), wizard: { enabled: () => inventory.wizardEnabled(), open: (id, from) => inventory.openWizard(id, from) } }); // `inventory` is created just below; both are only called later
// The add form lives on the Kids tab: opening it from a Devices row must show that tab first, or the form could not take focus.
const childrenFromDevices = { ...children, startAdd: (id, values) => { tabs.show('kids'); return children.startAdd(id, values); }, showKids: () => tabs.show('kids') };
const inventory = createInventory({ session: () => state.session, gate: () => controlBlock(), offline: () => state.offline, time, children: childrenFromDevices,
  version: () => state.people ? `${state.people.observedAt}:${state.people.serviceDesiredRevision}` : null, onList: () => children.redraw() });
const isReal = () => document.documentElement.dataset.source === 'real-router-integration';
const state = {
  session: null, snapshotActor: null, snapshotExpiresAt: null, people: null, savedAt: null, offline: !navigator.onLine, serviceDown: null,
  busy: false, needsRefresh: true, refreshing: false, localUnknown: false, operation: null,
  generation: 0, renderKey: '', logoutRequired: needsServerLogout(), durations: new Map(),
  authController: null,
  scheduleClockBasis: null,
  peopleRead: false, // state.people came from the service in this session, not from the saved snapshot
  drawnPeople: null, tap: null, tapNote: null, // the status the Home cards were drawn from; the tap that waits for its status read; what a card says about its last tap
};

// The service did not answer in its own protocol: dead service, proxy error page, or a reply that is not Couvre-feu JSON.
class UnreachableError extends Error {
  constructor(status) { super('Couvre-feu is not responding.'); this.status = status; }
}

class APIError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

async function api(path, { method = 'GET', body, headers = {}, signal } = {}) {
  const abort = composeAbort(signal, 12000);
  try {
    const response = await fetch(path, {
      method, credentials: 'same-origin', cache: 'no-store', headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body), signal: abort.signal,
    });
    let result;
    try { result = await response.json(); } catch { throw new UnreachableError(response.status); }
    if (!response.ok) throw new APIError(response.status, result.error?.code ?? 'request_failed', result.error?.message ?? 'The request could not be completed.');
    return result;
  } finally { abort.release(); }
}

// Phone online but the service did not answer: remember when it first failed (retries keep the stamp).
function noteFailure(error) {
  const unreachable = navigator.onLine && !(error instanceof APIError);
  state.offline = !navigator.onLine || !(error instanceof APIError);
  state.serviceDown = unreachable ? { since: state.serviceDown?.since ?? Math.floor(Date.now() / 1000), status: error instanceof UnreachableError && error.status ? error.status : null } : null;
}

function announce(message, error = false) {
  $('#notice').textContent = message;
  $('#notice').hidden = !message;
  $('#notice').classList.toggle('error', error);
}

function actor() { return state.session?.actor ?? state.snapshotActor; }
function age() { return state.people?.observedAt ? Math.max(0, now() - state.people.observedAt) : Infinity; }
function scheduleLabel(person) {
  const basis = state.scheduleClockBasis, wall = Date.now() / 1000;
  const elapsed = basis ? Math.max(0, performance.now() / 1000 - basis.started) : 0;
  const expected = basis ? basis.wall + elapsed : wall;
  const clockValid = basis && Number.isSafeInteger(person.scheduleCheckedAt) && Math.abs(basis.wall - person.scheduleCheckedAt) <= 1 && Math.abs(wall - expected) <= 1;
  const deadlineValid = person.scheduleWitness === 'none' || person.scheduleWitness === 'owner-reviewed-clock' && clockValid && Number.isSafeInteger(person.scheduleValidUntil) && person.scheduleValidUntil > person.scheduleCheckedAt
    && person.scheduleValidUntil <= person.scheduleCheckedAt + FRESH_SECONDS + 1
    && person.scheduleValidUntil > Math.max(wall, expected, person.scheduleCheckedAt + elapsed);
  const blocked = isReal() && (state.offline || state.localUnknown || age() > FRESH_SECONDS || person.observationHealth !== 'healthy' || !deadlineValid) ? null : person.scheduleBlocked;
  return blocked === null ? 'Schedule state unknown' : blocked ? 'Schedule currently blocks access' : 'No active schedule block';
}
function deviceEvidenceLabel(device) {
  const evidence = device.evidence, source = isReal() ? 'Router' : 'Demo';
  const expectedSource = isReal() ? 'router-policy' : 'synthetic-policy';
  const epoch = value => Number.isSafeInteger(value) && value >= 1577836800;
  const basis = state.scheduleClockBasis, wall = Date.now() / 1000;
  const elapsed = basis ? Math.max(0, performance.now() / 1000 - basis.started) : 0;
  const expected = basis ? basis.wall + elapsed : wall;
  const clockValid = !basis || Math.abs(wall - expected) <= 1;
  const timestampValid = evidence && evidence.source === expectedSource && epoch(evidence.sourceObservedAt) && evidence.sourceObservedAt <= wall &&
    (isReal() ? epoch(evidence.serviceReceivedAt) && evidence.serviceReceivedAt <= wall : evidence.serviceReceivedAt === null);
  const deadline = timestampValid ? Math.min(evidence.sourceObservedAt, evidence.serviceReceivedAt ?? evidence.sourceObservedAt) + FRESH_SECONDS + 1 : null;
  const known = timestampValid && clockValid && evidence.freshUntil === deadline && ['fresh', 'stale'].includes(evidence.freshness) && ['included', 'not-included'].includes(evidence.enrollment);
  const historical = state.offline || evidence?.freshness === 'stale' || wall >= deadline || expected >= deadline;
  const enrollment = known ? `${historical ? 'Last observed' : 'Observed'} enrollment: ${evidence.enrollment === 'included' ? 'included' : 'not included'}${historical ? ' · historical' : ''}` : 'Enrollment unknown';
  const observed = timestampValid ? ` · observed ${time(evidence.sourceObservedAt)} · ${duration(Math.max(0, Math.floor(Math.max(wall, expected) - evidence.sourceObservedAt)))} ago` : '';
  return `${source} · ${enrollment}${observed} · Activity unavailable`;
}
function unsettled() { return state.localUnknown || state.operation && ['pending', 'unknown'].includes(state.operation.state) || state.people?.people.some((person) => ['pending', 'unknown'].includes(person.status)); }
// Why mutating controls are unavailable right now (null = available). One source for per-person controls and the bulk panel.
// duringRefresh: a status read under way does not block; for callers that wait for it and check again before they send.
function controlBlock({ duringRefresh = false } = {}) {
  if (state.offline) return state.serviceDown ? 'Couvre-feu is not responding' : 'Offline';
  if (state.busy || state.operation?.state === 'pending' || changeInProgress(state.people)) return 'A change is already in progress';
  if (unsettled()) return 'Status is not confirmed — refresh'; // an unknown status alone does not say that a change is under way
  const fresh = state.session && state.people && (duringRefresh || !state.refreshing) && !state.needsRefresh && age() <= FRESH_SECONDS && typeof state.people.revisionToken === 'string' && state.people.routerDesiredRevision !== null && state.session.expiresAt > now();
  return fresh ? null : 'Status is out of date — refresh';
}
function canControl() { return controlBlock() === null; }

function resetView() {
  state.generation++;
  state.authController?.abort(); state.authController = null;
  state.session = null; state.snapshotActor = null; state.snapshotExpiresAt = null; state.people = null; state.peopleRead = false; state.savedAt = null; state.scheduleClockBasis = null;
  state.operation = null; state.localUnknown = false; state.serviceDown = null; state.needsRefresh = true; state.renderKey = '';
  state.busy = false; state.refreshing = false; state.durations.clear();
  state.drawnPeople = null; state.tap = null; state.tapNote = null; tapRead = null;
  clearStatusCache();
  alertJournal.clear();
  render();
}

function showCachedStatus() {
  const snapshot = readStatus();
  if (!snapshot) { alertJournal.clear(); return false; }
  state.snapshotActor = snapshot.actor; state.people = snapshot.status; state.peopleRead = false; state.savedAt = snapshot.savedAt;
  state.scheduleClockBasis = {wall: Date.now() / 1000, started: performance.now() / 1000};
  state.snapshotExpiresAt = snapshot.sessionExpiresAt;
  state.session = null; state.needsRefresh = true;
  alertJournal.bind({source: snapshot.status.source, integrationScope: snapshot.status.integrationScope, actor: snapshot.actor, expiresAt: snapshot.sessionExpiresAt}, snapshot.status, now());
  render();
  return true;
}

function acceptSession(session) {
  const previous = actor() ?? readStatus()?.actor;
  if (session.source !== (isReal() ? 'real-router-integration' : 'synthetic-fake-router') || (session.integrationScope ?? null) !== (document.documentElement.dataset.integrationScope ?? null)) throw new APIError(401, 'installation_scope_changed', 'The source or installation changed. Reload and sign in again.');
  if (previous && actorScope(previous) !== actorScope(session.actor)) {
    clearStatusCache();
    alertJournal.clear();
    state.people = null; state.peopleRead = false; state.operation = null; state.localUnknown = false; state.renderKey = '';
  }
  if (state.session && state.session.expiresAt !== session.expiresAt) alertJournal.clear();
  state.session = session;
  updatePrompt.observe(session.version);
  sessionGrace.update(session);
  state.snapshotActor = null;
  state.snapshotExpiresAt = null;
  broadcastScope(actorScope(session.actor));
}

async function completePendingLogout() {
  if (!state.logoutRequired && !needsServerLogout()) return;
  try {
    const session = await api('/auth/session');
    await api('/auth/logout', { method: 'POST', body: {}, headers: { 'X-CSRF-Token': session.csrfToken } });
  } catch (error) { if (!(error instanceof APIError && error.status === 401)) throw error; }
  state.logoutRequired = false;
  setServerLogoutNeeded(false);
}

let refreshRead = Promise.resolve(false);
function refresh(options) {
  if (state.refreshing) return Promise.resolve(false);
  refreshRead = readServerStatus(options);
  return refreshRead;
}
async function readServerStatus({ quiet = false } = {}) {
  if (state.busy || state.logoutRequired && state.offline) return false;
  if (!navigator.onLine || state.offline && !state.serviceDown) { state.offline = true; state.serviceDown = null; state.needsRefresh = true; render(); return false; }
  const generation = state.generation;
  state.refreshing = true;
  renderConnection(); renderControlState(); renderAuthControls();
  try {
    await completePendingLogout();
    const session = await api('/auth/session');
    if (generation !== state.generation) return false;
    acceptSession(session);
    // Invalidate old permissions immediately, before receiving new status.
    render();
    const people = await api('/people');
    if (generation !== state.generation) return false;
    if (people.source !== session.source || (people.integrationScope ?? null) !== (session.integrationScope ?? null)) throw new APIError(401, 'installation_scope_changed', 'The installation changed. Reload and sign in again.');
    state.people = people; state.peopleRead = true; state.savedAt = now(); state.offline = false; state.serviceDown = null; state.needsRefresh = false;
    state.scheduleClockBasis = {wall: Date.now() / 1000, started: performance.now() / 1000};
    const latest = state.operation && people.people.find((person) => person.id === state.operation.personId)?.latestOperation;
    if (latest?.id === state.operation?.id) state.operation = latest;
    // An uncertain response is resolved only through a fresh server observation.
    state.localUnknown = people.people.some((person) => person.status === 'unknown');
    saveStatus(state.session, people);
    alertJournal.bind(state.session, people, now());
    alertJournal.ingest(people, now(), !state.offline);
    void parentAlerts.load();
    if (!quiet) announce('Status refreshed. Review the current manual pause and schedule before making a change.');
    return true;
  } catch (error) {
    state.needsRefresh = true;
    if (error instanceof APIError && [401, 403].includes(error.status)) {
      const hadStatus = Boolean(actor());
      resetView();
      if (hadStatus || !quiet) announce('Your session or permissions changed. Sign in again to see permitted status.', true);
    } else {
      noteFailure(error);
      if (!state.people && state.offline) showCachedStatus();
      if (state.serviceDown) announce('');
      else if (!quiet) announce('Status could not be refreshed. Controls are disabled; no changes are queued.', true);
    }
    return false;
  } finally {
    if (generation === state.generation) { state.refreshing = false; render(); }
  }
}

/** A status read that starts after any read already under way, for a tap made during that one. False when that one failed or the session ended. */
async function refreshNext(options) {
  const generation = state.generation;
  while (state.refreshing) {
    // The read may belong to an earlier tap, such as Pause on Home. That action awaited this same promise first, so it continues first and takes the lock.
    await refreshRead;
    if (generation !== state.generation || state.needsRefresh) return false;
  }
  return refresh(options);
}

// A tap that changes access: it waits for fresh status and is sent only if that still matches what the parent saw.
const TAP_SECONDS = 10; // after a longer wait the parent no longer expects the tap to act
const TAP_NOTE_SECONDS = 60; // how long a Home card says why a tap was not sent
let drops = 0; // how often the connection was lost
let tapRead = null; // the status read of the tap that is waiting
/**
 * The status read of one tap, after any read already under way. One tap at a time: a later one waits for the earlier one's read and gets
 * null, so it is not sent. False when the read failed, the session ended or the connection was lost meanwhile.
 * `first`, when given, is something else this tap has to read before the status: it runs only for the tap that goes first, and is part of its turn.
 */
async function readForTap(first) {
  if (tapRead) { await tapRead; return null; }
  const lost = drops, generation = state.generation;
  const readBoth = async () => { await first(); return generation === state.generation && refreshNext({ quiet: true }); };
  const read = tapRead = first ? readBoth() : refreshNext({ quiet: true });
  try { return await read && lost === drops; } finally { if (tapRead === read) tapRead = null; }
}
const sessionKey = () => state.session && JSON.stringify([actorScope(state.session.actor), state.session.csrfToken]);
/** `people` is the status the tapped control was drawn from, which can be older than the newest one while the control is held down. */
function beginTap(people) {
  return { people, session: sessionKey(), generation: state.generation, drops, wall: Date.now(), mono: performance.now() };
}
/** Resolves '' when the tap may be sent now, else why it is not, in words. */
async function settleTap(tap, first) {
  const ended = 'Your session changed. Nothing was sent.';
  if (tap.generation !== state.generation) return ended;
  const read = await readForTap(first);
  if (tap.generation !== state.generation) return ended;
  if (read === null) return 'Another change is being sent. Nothing was sent for this tap.';
  const block = controlBlock();
  if (block) return `${block}. Nothing was sent.`;
  if (!read || tap.drops !== drops) return 'The connection was lost after your tap. Nothing was sent. Review the status and choose the action again.';
  const ids = (people) => people.people.map((person) => person.id).sort().join();
  if (tap.people?.revisionToken !== state.people.revisionToken || tap.session !== sessionKey() || ids(tap.people) !== ids(state.people)) {
    return 'The revision or your permissions changed. Nothing was sent. Status has been refreshed; review it and choose the action again.';
  }
  // Both clocks: the wall clock can be set back, and the other one can stop while a phone sleeps.
  if (Math.max(Date.now() - tap.wall, performance.now() - tap.mono) > TAP_SECONDS * 1000) return 'Checking the status took too long. Nothing was sent. Review the status and choose the action again.';
  return '';
}

// A browser sends no click when the pressed button is replaced or moves away before the release. A panel that grows moves every panel below
// it, so all of them put their redraw off while anything is held down.
const PRESS_SECONDS = 5; // a longer hold is not a tap; the panels may then redraw
const MISSED = 'The page changed while you were pressing. Nothing was sent. Choose the action again.';
const NOT_PRESSED = 'The tap did not start on this button. Nothing was sent. Choose the action again.';
let press = null; // the last press, kept after its release until its click comes, however late
/**
 * True while a button in `root` is held down, however long. Its click can still come as long as the button is on screen, so until then a
 * panel keeps the status it was drawn from: a newer one that changes nothing visible has not been seen by the parent.
 */
function held(root) {
  if (!press || press.over || !root.contains(press.button)) return false;
  press.redraw = true;
  return true;
}
/** True while a redraw of any panel has to wait for the release. */
function pressed() {
  if (!press || press.over || Date.now() - press.at > PRESS_SECONDS * 1000) return false;
  press.redraw = true;
  return true;
}
/** Where the page says something about a button: its panel and child. */
function placeOf(button) {
  return { panel: button?.closest('#people, #time-requests, #bulk-panel, #schedule-editor')?.id, personId: button?.dataset.personId ?? button?.closest('[data-schedule-person]')?.dataset.schedulePerson };
}
function startPress(event) {
  const button = event.target.closest?.('button') ?? null;
  press = { button, ...placeOf(button), live: Boolean(button) && !button.disabled && !event.button, box: button?.getBoundingClientRect(), pointerId: event.pointerId,
    at: Date.now(), redraw: press?.redraw ?? false, over: false, missed: '', generation: state.generation };
}
/** At the release: the parent let go where the button was, but it is no longer there (or no longer takes a click). Sliding off a button is a way to cancel and is not reported. */
function noteMissed(event) {
  const { button, box, pointerId } = press;
  if (!press.live || !press.panel) return;
  const gone = !button.isConnected || button.disabled, { clientX: x, clientY: y } = event;
  const kept = x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
  if (pointerId === undefined ? gone : kept && (gone || !button.contains(document.elementFromPoint(x, y)))) press.missed = MISSED; // no pointer: the space bar
}
/** Says beside the control that its tap did not count; the page notice can be out of view. */
function sayMissed({ panel, personId, missed }) {
  if (panel === 'bulk-panel') bulk.say(missed);
  else if (panel === 'time-requests') timeRequests.say(missed);
  else if (panel === 'schedule-editor' && personId) scheduleEditor.say(personId, missed);
  else {
    if (panel === 'people') state.tapNote = { personId, text: missed, until: now() + TAP_NOTE_SECONDS };
    if (!state.offline && !state.serviceDown) announce(missed, true); // those say so themselves
    renderControlState();
  }
}
function endPress(ended) {
  ended.over = true;
  if (ended.redraw) { ended.redraw = false; render(); }
  if (ended.missed) { if (ended.generation === state.generation) sayMissed(ended); ended.missed = ''; }
}
/**
 * The one rule for every button on the page: a click counts only on the very button that was pressed. On a touch screen the browser picks
 * the target when the finger lifts, so after the page moved a tap on Resume can arrive as a click on Pause. No code gives a button on
 * screen another action, child or value, so the same element is the same control. A click from the keyboard, assistive technology or a
 * script has no pointer type and no click count, and is never dropped: the browser sends it to the control that has the focus or was named.
 */
function checkClick(event) {
  const ended = press, button = event.target.closest?.('button'), byPointer = Boolean(event.pointerType || event.detail);
  if (!ended || !byPointer && ended.pointerId !== undefined) return;
  press = null;
  if (button && button === ended.button) ended.missed = '';
  else if (button && byPointer) {
    ended.missed = ended.button ? MISSED : NOT_PRESSED;
    event.preventDefault(); event.stopImmediatePropagation();
    if (!ended.panel) Object.assign(ended, placeOf(button));
    endPress(ended);
    return;
  }
  // The control's own handler draws at once; whatever was put off is drawn after it.
  window.addEventListener('click', () => endPress(ended), { once: true });
}

async function authenticate(kind, token) {
  if (state.busy) return;
  clearStatusCache();
  alertJournal.clear();
  state.busy = true; renderAuthControls();
  announce(kind === 'register' ? 'Create a passkey with your browser. The token fixes the account and permissions.' : 'Confirm your passkey in the browser.');
  const generation = state.generation;
  const controller = new AbortController();
  state.authController = controller;
  try {
    await completePendingLogout();
    if (generation !== state.generation || controller.signal.aborted) return;
    const start = await api(`/auth/${kind}/options`, { method: 'POST', body: kind === 'register' ? { token } : {}, signal: controller.signal });
    token = undefined;
    if (generation !== state.generation || controller.signal.aborted) return;
    const response = kind === 'register' ? await createPasskey(start.options, controller.signal) : await getPasskey(start.options, controller.signal);
    if (generation !== state.generation || controller.signal.aborted) return;
    const session = await api(`/auth/${kind}/verify`, { method: 'POST', body: { challengeId: start.challengeId, response }, signal: controller.signal });
    if (generation !== state.generation) return;
    if (session.pending) {
      // An admin-issued add-device token: the passkey exists but signs in only after an admin approves this code.
      $('#pairing-code').textContent = session.pairingCode;
      $('#pairing').hidden = false;
      announce(`Passkey created and waiting for approval. Pairing code ${session.pairingCode}: ask an admin to approve it, then sign in with your passkey.`);
      return;
    }
    $('#pairing').hidden = true;
    acceptSession(session);
    state.busy = false;
    await refresh({ quiet: true });
    if (state.people) {
      const welcome = `Signed in as ${state.session.actor.displayName}. ${isReal() ? document.documentElement.dataset.automaticDispatch === 'true' ? 'Owner-enabled router dispatch is configured.' : 'Router dispatch requires an operator-approved invocation.' : 'All status is fictional.'}`;
      announce(welcome);
      // Said once, then out of the way: it would otherwise sit above every tab for the whole session.
      setTimeout(() => { if ($('#notice').textContent === welcome) announce(''); }, WELCOME_SECONDS * 1000);
    }
  } catch (error) {
    if (generation !== state.generation) return;
    const message = error.name === 'NotAllowedError' ? 'Passkey sign-in was cancelled or unavailable. No control action was sent.'
      // Unknown, used and expired tokens get one answer; a used one may mean someone else enrolled with it.
      : error.code === 'token_used_or_expired' ? 'This enrollment token is unknown, expired or has already been used. Ask your admin for a new token, and to check the pending devices and not approve any they do not recognise.'
      : error.message;
    announce(message || 'Passkey sign-in could not be completed.', true);
  } finally {
    token = undefined;
    if (state.authController === controller) state.authController = null;
    if (generation === state.generation) { state.busy = false; render(); }
  }
}

async function logout() {
  const csrfToken = state.session?.csrfToken;
  const offline = state.offline || !navigator.onLine;
  state.logoutRequired = true;
  setServerLogoutNeeded(true);
  broadcastLogout();
  resetView();
  announce('Local status cleared. Signing out of the server…');
  if (offline) {
    announce('Local status cleared. You are offline; server sign-out is still required and will run when the connection returns.');
    return;
  }
  try {
    if (csrfToken) await api('/auth/logout', { method: 'POST', body: {}, headers: { 'X-CSRF-Token': csrfToken } });
    else await completePendingLogout();
    state.logoutRequired = false; setServerLogoutNeeded(false);
    announce('Signed out. Local status has been cleared.');
  } catch {
    announce('Local status cleared. Server sign-out could not be confirmed; it will be completed before the next sign-in.', true);
  }
}

// The 5xx codes the service gives before it saves anything; any other 5xx does not say whether the request was accepted.
const UNSAVED_5XX = ['approved_router_observation_required', 'router_runtime_unconfirmed'];
// Resolves {sent, reason}: sent is true only once the service accepted the request (never a confirmation of the outcome).
// unknown is true when the request went out and no usable answer came back: the service may have accepted it, so never say it did not apply.
// refused is true when nothing went out because of what the page itself checked.
// refuse, when given, is asked after the status read of this click and answers why the action no longer applies (null = it does).
// tap is what the parent saw (beginTap), taken before anything was redrawn.
// first, when given, is read before the status, with the controls already locked (readForTap).
async function mutate(personId, action, presetSeconds, minutes, refuse, tap = beginTap(state.people), first) {
  const refused = (reason) => {
    if (tap.generation === state.generation && !state.offline && !state.serviceDown) announce(reason, true); // those say so themselves
    return { sent: false, refused: true, reason };
  };
  const block = controlBlock({ duringRefresh: true });
  if (block) return refused(`${block}. Nothing was sent.`);
  const beforeRevision = tap.people?.revisionToken;
  const requestedDuration = presetSeconds ?? state.durations.get(personId) ?? '0';
  const generation = state.generation;
  // Fresh reads are part of this click, never an automatic mutation retry.
  if (state.refreshing) announce('Tap received. The latest status is checked before anything is sent.');
  state.tap ??= tap;
  let refusal;
  try {
    const settled = settleTap(tap, first);
    renderControlState();
    refusal = await settled || refuse?.();
  } finally { if (state.tap === tap) state.tap = null; }
  // An expiry changes no revision: Resume is for the pause on the card, not for whatever holds now.
  const pauseIn = (people) => people?.people.find((person) => person.id === personId)?.effectiveManualPause?.until ?? null;
  if (!refusal && action === 'resume' && pauseIn(tap.people) !== pauseIn(state.people)) refusal = 'The pause on this card has ended or changed. Nothing was sent.';
  if (refusal) { if (generation === state.generation) renderControlState(); return refused(refusal); }
  let outcome = { sent: false, reason: 'Your session changed.' };
  state.busy = true;
  renderControlState();
  announce(`Sending ${({ resume: 'resume', reward: 'extra time', focus: 'focus window' })[action] ?? 'manual pause'} request. A request is not confirmation.`);
  try {
    const until = requestedDuration === '0' ? 0 : now() + Number(requestedDuration);
    const result = await api(`/people/${encodeURIComponent(personId)}/${action}`, {
      method: 'POST', body: action === 'pause' ? { until } : action === 'reward' || action === 'focus' ? { minutes } : {},
      headers: { 'If-Match': beforeRevision, 'Idempotency-Key': crypto.randomUUID(), 'X-CSRF-Token': state.session.csrfToken },
    });
    if (generation !== state.generation) return outcome;
    outcome = { sent: true, reason: null, operationId: result.operation.id };
    state.operation = result.operation;
    const person = state.people.people.find((entry) => entry.id === personId);
    if (person) { person.latestOperation = result.operation; person.status = result.operation.state; }
    announce(operationText(result.operation));
    state.busy = false;
    render();
    if (['pending', 'unknown'].includes(result.operation.state)) void followOperation(result.operation.id, generation);
    else await refresh({ quiet: true });
  } catch (error) {
    if (generation !== state.generation) return outcome;
    state.needsRefresh = true;
    if ((action === 'reward' || action === 'focus') && error instanceof APIError && ![401, 403].includes(error.status)) {
      // The Reward Time controls explain every refusal themselves from the code; a 404 means the feature is off for this viewer.
      outcome = { sent: false, reason: null, code: error.code, status: error.status };
      state.needsRefresh = error.code === 'revision_conflict'; // every other refusal changed nothing
      announce(''); // the per-child status line says what happened; drop the stale "Sending" notice
    } else if (error instanceof APIError && error.status === 409) {
      const busy = error.code === 'operation_in_progress';
      outcome = { sent: false, code: error.code, reason: busy ? 'Another change is in progress. Refresh status and try again.' : 'Revision conflict. Nothing was sent again; review the status and try again.' };
      announce(busy ? 'Another change is in progress. Nothing was changed. Refresh status, then choose the action again.' : 'Revision conflict. No retry was sent. Refresh status, review the change, then choose the action again.', true);
    } else if (error instanceof APIError && [401, 403].includes(error.status)) {
      outcome = { sent: false, reason: 'This action is not authorized.' };
      resetView();
      announce('This action is not authorized. Sign in again; local status has been cleared.', true);
    } else if (error instanceof APIError) {
      outcome = { sent: false, unknown: error.status >= 500 && !UNSAVED_5XX.includes(error.code), reason: plainReason(error) };
      announce(`The request failed: ${plainReason(error)} Refresh status before another action.`, true);
    } else {
      outcome = { sent: false, unknown: true, reason: 'The outcome is unknown; check the pause status before trying again.' };
      state.localUnknown = true;
      // Same banner as refresh/followOperation, with the unknown-outcome wording (localUnknown is set); only the offline flag differs:
      // a lost mutation response must not block the Refresh that resolves it.
      noteFailure(error); state.offline = !navigator.onLine;
      if (state.serviceDown) announce('');
      else announce(isReal() ? 'Outcome unknown. The intent may have been saved; no router invocation or retry is authorized by this response. Refresh the cached status.' : 'Outcome unknown. The response was lost; the action may have reached the fake router. No retry is queued. Reconnect and refresh status.', true);
    }
  } finally {
    if (generation === state.generation) { state.busy = false; render(); }
  }
  return outcome;
}

function operationText(operation) {
  const verb = actionVerb(operation.action);
  // A bulk change says what is in force right now (its `effect`), in every mode; the generic fake-router text below never describes it.
  const effect = effectText(operation, verb);
  if (effect) return effect;
  const refusal = isReal() ? routerRefusal(operation) : null;
  if (refusal) return `${verb}: ${refusal}`;
  if (isReal()) return ({
    pending: operation.dispatch === 'awaiting_automatic_dispatch' ? `${verb} pending. Waiting for automatic router confirmation.` : operation.dispatch === 'consumed' ? `${verb} pending. Waiting for the router receipt.` : `${verb} pending. Waiting for an exact operator-approved router invocation.`,
    confirmed: `${verb} confirmed by a fresh router receipt and current runtime observation. Packet behavior remains unmeasured.`,
    failed: `${verb} was not delivered. Review the operation details before another deliberate action.`,
    unknown: `${verb} outcome unknown. A historical receipt or local timeout cannot establish current enforcement. No retry is authorized.`,
    conflict: `${verb} conflict. The accepted router policy changed; review a separately approved fresh observation.`,
  })[operation.state] ?? 'Operation status unavailable.';
  return ({
    pending: `${verb} pending. Waiting for healthy fake-router confirmation.`,
    confirmed: `${verb} confirmed by the fake router. ${operation.action === 'resume' ? 'An active schedule can still block access.' : 'Real packet behavior remains unverified.'}`,
    failed: `${verb} failed. The fake router reported an explicit failure. Refresh status before another action.`,
    unknown: `${verb} outcome unknown. No sufficient confirmation was observed. The action may have applied; no automatic retry will run.`,
    conflict: `${verb} conflict. Refresh status and review the current revision before another action.`,
  })[operation.state] ?? 'Operation status unavailable.';
}

async function followOperation(id, generation) {
  // Read-only polling; mutations are never replayed. Unknown can reconcile later.
  // A refresh can settle this operation, and a later change replace it, during a wait here. The service then calls it a conflict, which
  // says nothing about the current change: it must not replace that one or hold the controls.
  const superseded = () => generation !== state.generation || state.operation?.id !== id;
  while (generation === state.generation && state.operation?.id === id && ['pending', 'unknown'].includes(state.operation.state)) {
    await new Promise((resolve) => setTimeout(resolve, 750));
    if (superseded() || state.offline || !navigator.onLine) return;
    try {
      const operation = await api(`/operations/${encodeURIComponent(id)}`);
      if (superseded()) return;
      state.operation = operation;
      const person = state.people?.people.find((entry) => entry.id === operation.personId);
      if (person) { person.latestOperation = operation; person.status = operation.state; }
      announce(operationText(operation), ['failed', 'unknown', 'conflict'].includes(operation.state));
      render();
      if (operation.state === 'unknown') { state.needsRefresh = true; renderControlState(); return; }
      if (operation.state !== 'pending') {
        state.needsRefresh = operation.state !== 'confirmed';
        await refresh({ quiet: true });
        return;
      }
    } catch (error) {
      if (superseded()) return;
      if (error instanceof APIError && [401, 403, 404].includes(error.status)) {
        resetView(); announce('Operation access changed. Sign in again to refresh permitted status.', true);
      } else {
        state.needsRefresh = true; state.localUnknown = true; noteFailure(error);
        if (state.serviceDown) announce('');
        else announce('Operation observation is unavailable. Outcome is unknown; refresh before another action.', true);
        render();
      }
      return;
    }
  }
}

function renderAuthControls() {
  for (const selector of ['#sign-in', '#enroll', '#enrollment-token']) $(selector).disabled = state.busy || state.refreshing || state.offline;
}

function renderControlState() {
  // A background status read does not disable these: a disabled button gets no click, and a tap waits for that read (settleTap).
  const enabled = !state.tap && controlBlock({ duringRefresh: true }) === null;
  for (const button of document.querySelectorAll('[data-control], [data-quick-pause], [data-reward-minutes]:not([data-reward-busy]), [data-focus-minutes]:not([data-focus-busy])')) button.disabled = !enabled;
  for (const field of document.querySelectorAll('[data-duration]')) field.disabled = !enabled;
  for (const line of document.querySelectorAll('[data-tap-note]')) {
    const own = state.tapNote, text = own?.personId === line.dataset.tapNote && !(own.until < now()) ? own.text : '';
    if (line.textContent !== text) line.textContent = text;
    line.hidden = !text;
  }
  bulk.update();
  for (const button of document.querySelectorAll('[data-refresh]')) button.disabled = state.busy || state.refreshing || state.offline;
  scheduleEditor.render();
}

function renderConnection() {
  if (!state.people) return;
  const stale = age() > FRESH_SECONDS || state.needsRefresh;
  const diagnosticsOpen = $('#connection details')?.open;
  const status = state.serviceDown ? 'Not responding · read-only snapshot' : state.offline ? 'Offline · read-only snapshot' : state.refreshing ? 'Refreshing session and status…' : stale ? 'Status needs refresh · controls disabled' : isReal() ? 'Connected · cached router observation' : 'Connected · current synthetic observation';
  $('#connection').className = `connection${state.offline ? ' offline' : stale ? ' stale' : ''}`;
  $('#connection').innerHTML = `<strong>${escape(status)}</strong>Observed ${escape(time(state.people.observedAt))} · <span data-age>${Number.isFinite(age()) ? escape(duration(age())) + ' ago' : 'age unavailable'}</span>${state.savedAt ? ` · cached ${escape(time(state.savedAt))}` : ''}<details class="diagnostics" ${diagnosticsOpen ? 'open' : ''}><summary>${isReal() ? 'Router observation details' : 'Advanced demo status'}</summary><p>Service desired ${escape(state.people.serviceDesiredRevision)} · router desired ${escape(state.people.routerDesiredRevision ?? 'unknown')} · router confirmed ${escape(state.people.routerConfirmedRevision ?? 'unconfirmed')}${state.people.errors.length ? `<br>Observation errors: ${escape(state.people.errors.join(', '))}` : ''}<br>Source: ${isReal() ? (document.documentElement.dataset.fictional === 'true' ? 'fictional demo router · nothing real is controlled' : 'real router integration · packet acceptance unmeasured') : 'synthetic fake router · target compatibility unverified'}</p></details>`;
}

function renderPeople() {
  const renderKey = JSON.stringify([state.people, state.offline, state.localUnknown, rewardTime.signature(), focusWindow.signature()]);
  if (renderKey !== state.renderKey && pressed()) return;
  state.drawnPeople = state.people;
  if (renderKey === state.renderKey) return;
  const focused = document.activeElement?.dataset?.focusKey;
  const openDetails = new Set([...document.querySelectorAll('[data-details-key][open]')].map((element) => element.dataset.detailsKey));
  state.renderKey = renderKey;
  $('#people').innerHTML = state.people.people.map((person) => {
    const id = escape(person.id);
    const label = escape(person.name);
    const manual = person.manualPause;
    const effectiveManual = person.effectiveManualPause;
    const operation = person.latestOperation;
    const personStatus = state.localUnknown || person.observationHealth !== 'healthy' && person.status === 'confirmed' ? 'unknown' : person.status;
    const choices = [['0', 'Until I resume'], ['60', isReal() ? '1 minute' : '1 minute · demo'], ['900', '15 minutes'], ['1800', '30 minutes'], ['3600', '1 hour']];
    const timedPause = effectiveManual && effectiveManual.until > 0;
    return `<article class="person" data-person="${id}" aria-labelledby="name-${id}">
      <div class="person-top"><div class="person-name"><span class="avatar" aria-hidden="true">${escape(person.name.slice(0, 1))}</span><div><h3 id="name-${id}">${label}</h3><p class="person-id">${person.kind === 'device_group' ? 'Device group' : isReal() ? 'Private pilot person' : 'Fictional person'} · ${person.devices.length} assigned ${person.devices.length === 1 ? 'device' : 'devices'}</p></div></div>${person.pauseLabel === 'focus' ? '<span class="badge focus">Focus</span>' : ''}<span class="badge ${escape(personStatus)}">${escape(personStatus === 'confirmed' ? isReal() ? 'Router confirmed' : 'Fake confirmed' : personStatus[0].toUpperCase() + personStatus.slice(1))}</span></div>
      <dl class="reasons"><div><dt>Manual pause</dt><dd>${effectiveManual ? effectiveManual.until === 0 ? 'Paused until you resume' : `${person.pauseLabel === 'focus' ? 'Focus' : 'Paused'} until ${escape(time(effectiveManual.until))}<span class="reason-detail" data-until="${effectiveManual.until}"></span>` : manual ? 'Expired in the latest observation' : 'No manual pause'}<span class="reason-detail">${effectiveManual ? 'Manual pause is separate from the schedule.' : 'A schedule may still block access.'}</span></dd></div><div><dt>Schedule</dt><dd><span data-schedule-state="${id}">${escape(scheduleLabel(person))}</span><span class="reason-detail">${escape(person.scheduleExplanation)}</span></dd></div></dl>
      <p class="devices-label">Assigned devices</p><ul class="devices" aria-label="${label} assigned devices">${person.devices.length ? person.devices.map((device) => `<li>${escape(device.label)}${device.change ? ` · ${device.change === 'adding' ? 'being added' : device.change === 'moving' ? 'being moved' : 'being removed'}` : ''}<span class="reason-detail" data-device-evidence="${escape(device.id)}">${escape(deviceEvidenceLabel(device))}</span></li>`).join('') : '<li>No assigned devices</li>'}</ul>
      <div class="quick-pauses" role="group" aria-label="Quick pause for ${label}">${[[900, '15'], [1800, '30'], [3600, '60']].map(([seconds, minutes]) => `<button class="button primary" type="button" data-quick-pause="${seconds}" data-person-id="${id}" data-focus-key="quick-${seconds}-${id}" aria-label="Pause ${label} for ${minutes} minutes">Pause ${minutes} min</button>`).join('')}</div>
      ${timedPause ? `<p class="remaining" role="timer" aria-label="Time remaining on ${label} timed pause">Time left: <strong data-remaining="${effectiveManual.until}"></strong></p>` : ''}
      ${rewardTime.offered() ? '' : isReal() && person.schedulesEditable === true && person.schedules?.length ? `<p class="extra-time" data-extra-time="${id}"><span class="reason-detail">While a schedule window is active, extra time for ${label} is under <a href="#more/schedules">Schedules on the More tab</a>.</span></p>` : `<p class="extra-time" data-extra-time="${id}"><button class="button secondary" type="button" disabled aria-describedby="extra-note-${id}">Extra time 15 / 30 / 60 min</button><span class="reason-detail" id="extra-note-${id}">Unavailable: extra time is not turned on for your account in this installation. Pausing and ending a pause work as shown.</span></p>`}
      <div class="person-controls"><div class="duration-field"><label for="duration-${id}">Pause duration for ${label}</label><select id="duration-${id}" data-duration="${id}" data-focus-key="duration-${id}">${choices.map(([value, text]) => `<option value="${value}" ${value === (state.durations.get(person.id) ?? '0') ? 'selected' : ''}>${text}</option>`).join('')}</select></div><button class="button primary" type="button" data-control="pause" data-person-id="${id}" data-focus-key="pause-${id}" aria-label="Pause ${label}">Pause</button><button class="button secondary" type="button" data-control="resume" data-person-id="${id}" data-focus-key="resume-${id}" aria-label="${timedPause ? `End ${label} timed pause now` : `Resume ${label} manual pause`}">${timedPause ? 'End now' : 'Resume'}</button></div>
      <p class="reason-detail" data-tap-note="${id}" hidden></p>
      ${rewardTime.markup(person)}
      ${focusWindow.markup(person)}
      ${operation ? `<div class="operation ${escape(operation.state)}" role="status"><strong>${escape(operationText(operation))}</strong><details class="diagnostics" data-details-key="${id}" ${openDetails.has(person.id) ? 'open' : ''}><summary>Operation details</summary><p>Operation ${escape(operation.id)} · revision ${escape(operation.revision)} · updated ${escape(time(operation.updatedAt))}${operation.error ? `<br>Detail: ${escape(operation.error)}` : ''}</p></details></div>` : ''}
      <p class="confirmation">Current observation: ${escape(person.observationHealth)}. Last healthy ${isReal() ? 'router' : 'synthetic'} confirmation: ${escape(time(state.people.lastSuccessfulConfirmationAt))}. Resume clears only manual pause.</p>
    </article>`;
  }).join('') || '<p>No people are assigned to this account.</p>';
  if (focused) document.querySelector(`[data-focus-key="${CSS.escape(focused)}"]`)?.focus();
  renderControlState();
  tick();
}

function renderAlerts() {
  const panel = $('#operational-alerts'), feed = $('#alert-feed');
  if (!state.people || !actor()) { feed.replaceChildren(); panel.hidden = true; $('#hide-recovery').checked = false; return; }
  const all = alertJournal.view(now(), true);
  const view = {...all, records: all.records.filter(record => !all.hideRecovery || record.recoveredAt === null)};
  const sameCondition = (record, condition) => record.code === condition.code && (record.operationId ?? null) === (condition.operationId ?? null) && (record.pauseUntil ?? null) === (condition.pauseUntil ?? null);
  const currentRows = state.offline || !alertJournal.isBound() ? '' : state.people.people.filter(person => actor().personIds.includes(person.id)).flatMap(person => {
    const evidence = cacheAlertEvidence(person.operationalAlerts, state.people.source);
    const witness = alertJournal.latestWitness(person.id);
    const recoveredEvaluation = Math.max(0, ...all.records.filter(record => record.personId === person.id).map(record => record.recoveryEvaluatedAt ?? 0));
    if (!evidence || evidence.evaluatedAt > now() || evidence.evaluatedAt < recoveredEvaluation) return [];
    return evidence.conditions.filter(condition => !(condition.code.startsWith('observation-') || condition.code === 'observed-drift') || evidence.evaluatedAt >= (witness?.healthyEvaluatedAt ?? 0))
      .filter(condition => condition.code !== 'observed-drift' || evidence.freshness === 'fresh' && evidence.freshUntil > now())
      .filter(condition => !['observation-stale', 'observed-drift'].includes(condition.code) || !witness || evidence.sourceObservedAt >= witness.sourceObservedAt &&
        (evidence.source === 'synthetic-policy' || evidence.serviceReceivedAt >= witness.serviceReceivedAt))
      .filter(condition => !all.records.some(record => record.personId === person.id && record.recoveredAt === null && sameCondition(record, condition)))
      .map(condition => `<li class="alert-row alert-current"><strong>${escape(person.name)} · Current response verification warning</strong><p>${escape(alertText(condition.code))}</p><small>Response evaluated ${escape(time(evidence.evaluatedAt))} · source observed ${escape(time(evidence.sourceObservedAt))}</small></li>`);
  }).join('');
  const rows = currentRows + view.records.map(record => {
    const person = state.people.people.find(person => person.id === record.personId);
    if (!person) return '';
    const current = !state.offline && (person.operationalAlerts?.conditions.some(condition => condition.code === record.code &&
      (condition.code !== 'observed-drift' || person.operationalAlerts.freshness === 'fresh' && person.operationalAlerts.freshUntil > now()) &&
      (condition.operationId ?? null) === (record.operationId ?? null) && (condition.pauseUntil ?? null) === (record.pauseUntil ?? null)) ||
      record.code === 'observation-stale' && person.operationalAlerts?.freshUntil !== null && person.operationalAlerts?.freshUntil <= now());
    const label = record.recoveredAt !== null ? 'Recovered with a newer router witness' : state.offline ? 'Historical warning · unresolved' : current ? 'Current verification warning' : 'Earlier warning · unresolved';
    return `<li class="alert-row${record.recoveredAt !== null ? ' recovered' : ''}"><strong>${escape(person.name)} · ${escape(label)}</strong><p>${escape(alertText(record.code))}</p><small>First noticed ${escape(time(record.firstNoticedAt))} · source observed ${escape(time(record.sourceObservedAt))}${record.recoveredAt !== null ? ` · recovered ${escape(time(record.recoveredAt))}` : ''}${record.operationId ? '<br>This warning concerns the earlier identified request; current controls use the latest status above.' : ''}</small></li>`;
  }).join('');
  const html = rows || '<li class="fine-print">No retained alerts for this permitted session.</li>';
  if (feed.innerHTML !== html) feed.innerHTML = html;
  $('#hide-recovery').checked = view.hideRecovery;
  panel.hidden = false;
}

function renderServiceDown() {
  const box = $('#service-down'), down = state.serviceDown;
  box.hidden = !down;
  if (!down) { delete box.dataset.since; return; }
  box.dataset.since = String(down.since);
  const at = new Date(down.since * 1000).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  $('#service-down-text').textContent = unsettled() ? `Couvre-feu is not responding (since ${at}). A change you just made may or may not have gone through. Check the status once it is back.` : `Couvre-feu is not responding (since ${at}). Nothing was changed. Check your connection, then tap Retry.`;
  $('#service-down-detail').textContent = down.status ? `The service answered with status ${down.status}.` : 'The service did not answer.';
  $('#service-retry').disabled = state.refreshing;
}

function render() {
  renderServiceDown();
  const hasStatus = Boolean(state.people && actor());
  $('#auth-view').hidden = hasStatus;
  $('#status-view').hidden = !hasStatus;
  const account = actor();
  const accountKey = account ? `${account.id}:${account.role}` : '';
  if ($('#account-actions').dataset.accountKey !== accountKey) {
    $('#account-actions').dataset.accountKey = accountKey;
    $('#account-actions').innerHTML = account ? `<div class="account-actions"><span class="account-name">${escape(account.displayName)} · ${escape(account.role)}</span><button id="logout" class="button secondary" type="button">Sign out</button></div>` : '';
    $('#logout')?.addEventListener('click', () => void logout());
  }
  const build = hasStatus && state.session?.version ? `${String(state.session.version).slice(0, 64)} · schema ${Number(state.session.schemaVersion)}` : '';
  $('#build-info').textContent = build;
  if (hasStatus) {
    $('#account-context').textContent = `${account.displayName} · ${account.role} · only your permitted ${isReal() ? 'private pilot person' : 'fictional people'}`;
    renderConnection(); renderPeople(); renderControlState(); rewardTime.afterRender(); focusWindow.afterRender();
    activityPanel.update(state.people.people, Boolean(state.session) && !state.offline);
  } else {
    activityPanel.clear();
    $('#people').replaceChildren();
    $('#connection').replaceChildren();
    $('#account-context').textContent = '';
    state.renderKey = '';
    scheduleEditor.render();
  }
  renderDohReview(hasStatus);
  tabs.update({ signedIn: hasStatus, infrastructure: hasStatus && isReal() && account.role === 'admin' });
  renderAuthControls();
  renderAlerts();
  parentAlerts.render(hasStatus && !state.offline, document.querySelectorAll('#alert-feed .alert-current').length);
  timeRequests.update();
  accounts.update();
  bulk.update();
  children.update();
  inventory.update();
  contentFilter.update();
  auditLog.update();
  installReadiness.update();
  coverage.update();
  osControls.update();
  onlineTime.update();
  digestPreview.update();
  pushSettings.update();
}

// The service sends dohListReview only to an admin once the hand re-check is due, and the status cache never keeps it.
function renderDohReview(hasStatus) {
  const review = hasStatus && actor().role === 'admin' ? state.people.dohListReview : null, date = /^\d{4}-\d{2}-\d{2}$/;
  const shown = Boolean(review) && date.test(review.verifiedOn) && date.test(review.dueOn);
  const panel = $('#doh-review-panel');
  panel.querySelector('p').textContent = shown ? `The DNS resolver block list was last checked on ${review.verifiedOn}. A quarterly re-check is due. See docs/dns-hardening.md.` : '';
  panel.hidden = !shown;
}

function tick() {
  const currentAge = age();
  for (const label of document.querySelectorAll('[data-schedule-state]')) {
    const person = state.people?.people.find(person => person.id === label.dataset.scheduleState);
    if (person) label.textContent = scheduleLabel(person);
  }
  for (const label of document.querySelectorAll('[data-device-evidence]')) {
    const person = state.people?.people.find(person => person.id === label.closest('[data-person]')?.dataset.person);
    const device = person?.devices.find(device => device.id === label.dataset.deviceEvidence);
    if (device) label.textContent = deviceEvidenceLabel(device);
  }
  for (const label of document.querySelectorAll('[data-age]')) label.textContent = Number.isFinite(currentAge) ? `${duration(currentAge)} ago` : 'age unavailable';
  for (const label of document.querySelectorAll('[data-remaining]')) {
    const remaining = Number(label.dataset.remaining) - now();
    label.textContent = remaining > 0 ? duration(remaining) : 'expiry time reached, awaiting router observation';
  }
  for (const label of document.querySelectorAll('[data-until]')) {
    const remaining = Number(label.dataset.until) - now();
    label.textContent = remaining > 0 ? `${duration(remaining)} until the expiry time; router observation remains authoritative.` : 'Expiry time reached. Waiting for a fresh router observation; this countdown cannot confirm expiry.';
  }
  if (state.people && currentAge > FRESH_SECONDS && !state.needsRefresh) { state.needsRefresh = true; renderConnection(); }
  coverage.update(); // a status that ages out stops the poll, so render() may not run again
  sessionGrace.update(state.session);
  if (state.session && state.session.expiresAt <= now()) { resetView(); announce('Your session expired. Sign in again; local status was cleared.', true); }
  if (state.snapshotExpiresAt && state.snapshotExpiresAt <= now()) { resetView(); announce('The cached session expired. Local status was cleared; reconnect and sign in again.', true); }
  if (state.people && actor()) { alertJournal.ingest(state.people, now(), false); renderAlerts(); }
  renderControlState();
}

const scheduleEditor = createScheduleEditor({
  root: $('#schedule-editor'), state, api, announce, canControl, canSubmit: () => controlBlock({ duringRefresh: true }) === null, refresh: refreshNext, readForTap, beginTap, held, pressed, render, operationText, followOperation,
  pause: (personId, seconds, refuse, tap) => mutate(personId, 'pause', String(seconds), undefined, refuse, tap),
  setBusy: (value) => { state.busy = value; renderControlState(); },
  unauthorized: () => { resetView(); announce('This action is not authorized. Sign in again; local status has been cleared.', true); },
});

$('#sign-in').addEventListener('click', () => void authenticate('login'));
$('#enroll-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const token = $('#enrollment-token').value.trim();
  $('#enrollment-token').value = '';
  if (token) void authenticate('register', token);
});
// One Refresh status button per tab heading (Home keeps #refresh), so the "refresh" advice on any tab has a button to act on.
document.addEventListener('click', (event) => { if (event.target.closest('[data-refresh]')) void refresh(); });
$('#hide-recovery').addEventListener('change', event => { alertJournal.setHideRecovery(event.target.checked, now()); renderAlerts(); });
$('#people').addEventListener('change', (event) => {
  if (event.target.matches('[data-duration]')) state.durations.set(event.target.dataset.duration, event.target.value);
});
/** Pause and Resume on a Home card. The card itself says what became of the tap: the page notice can be out of view. */
async function tapHome(button) {
  const { personId, focusKey, quickPause, control } = button.dataset, action = quickPause ? 'pause' : control, generation = state.generation;
  const say = (text, until = Infinity) => { state.tapNote = text && { personId, text, until }; renderControlState(); };
  const tap = beginTap(state.drawnPeople);
  say(`Tap received. The latest status is checked first, then the ${action} request is sent.`);
  const outcome = await mutate(personId, action, quickPause, undefined, undefined, tap);
  if (generation !== state.generation) return;
  say(outcome.refused ? outcome.reason : null, now() + TAP_NOTE_SECONDS);
  if (outcome.refused && document.activeElement === document.body) document.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`)?.focus({ preventScroll: true });
}
window.addEventListener('pointerdown', startPress, true);
// Only a space on a button presses it: one that is typed or scrolls the page must not count as the press of a later click.
window.addEventListener('keydown', (event) => { if (event.key === ' ' && !event.repeat && event.target.closest?.('button')) startPress(event); }, true);
window.addEventListener('pointercancel', (event) => { const ended = press; if (ended && ended.pointerId === event.pointerId) { press = null; endPress(ended); } }, true);
// The click follows the release. When none comes (released elsewhere), the redraw must not wait for the next press.
function release(event) {
  const ended = press;
  if (!ended || ended.pointerId !== event.pointerId) return;
  noteMissed(event);
  // The click of the space bar comes with its release, never later; a finger's click can come late, so that press is kept for it.
  setTimeout(() => { if (press === ended && ended.pointerId === undefined) press = null; endPress(ended); }, 400);
}
window.addEventListener('pointerup', release, true);
window.addEventListener('keyup', (event) => { if (event.key === ' ') release(event); }, true);
window.addEventListener('click', checkClick, true);
$('#people').addEventListener('click', (event) => {
  const focusButton = event.target.closest('[data-focus-minutes]');
  if (focusButton && !focusButton.disabled) { void focusWindow.tap(focusButton.dataset.personId, Number(focusButton.dataset.focusMinutes), beginTap(state.drawnPeople)); return; }
  const reward = event.target.closest('[data-reward-minutes]');
  if (reward && !reward.disabled) { void rewardTime.tap(reward.dataset.personId, Number(reward.dataset.rewardMinutes), beginTap(state.drawnPeople)); return; }
  const button = event.target.closest('[data-control], [data-quick-pause]');
  if (button && !button.disabled) void tapHome(button);
});
window.addEventListener('offline', () => { drops++; state.offline = true; state.serviceDown = null; state.needsRefresh = true; render(); announce('Offline. Last observed status is read-only; no control requests will be queued.'); });
window.addEventListener('online', async () => {
  state.offline = false; state.serviceDown = null; state.needsRefresh = true; render();
  if (state.logoutRequired || needsServerLogout()) {
    try { await completePendingLogout(); announce('Server sign-out completed. Sign in again to refresh permitted status.'); }
    catch { announce('Server sign-out is still unconfirmed. Local status remains cleared.', true); }
  } else await refresh();
});
window.addEventListener('storage', (event) => {
  if (event.key === ALERT_ACTIVE || event.key?.startsWith(ALERT_PREFIX)) {
    alertJournal.storageChanged(event.key, event.newValue);
    renderAlerts();
  }
  if (event.key === LOGOUT_EVENT) {
    state.logoutRequired = needsServerLogout(); resetView();
    announce('Signed out in another tab. Local status has been cleared.');
  } else if (event.key === SCOPE_EVENT && actor() && event.newValue !== actorScope(actor())) {
    resetView();
    announce('Account or permissions changed in another tab. Sign in again to refresh permitted status.');
  } else if (event.key === LOGOUT_REQUIRED && event.newValue === null) {
    state.logoutRequired = false;
  }
});
$('#service-retry').addEventListener('click', () => void refresh({ quiet: true }));
document.addEventListener('visibilitychange', () => { if (!document.hidden && state.session && !state.busy) void refresh({ quiet: true }); });
setInterval(tick, 1000);
setInterval(() => { if (state.session && !state.busy && !state.refreshing && (state.serviceDown || !state.offline && !state.needsRefresh)) void refresh({ quiet: true }); }, 10000);

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => { /* Online UI remains usable; offline installation is not claimed. */ });
render();
if (state.offline) {
  showCachedStatus();
  announce(state.people ? 'Offline read-only snapshot. Sign-in and control requests are unavailable.' : 'Offline. No permitted status snapshot is available.');
} else void refresh({ quiet: true });
