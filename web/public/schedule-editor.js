import { actorScope } from './status-cache.js';
import { getPasskey } from './auth-client.js';
import { BANDS, PARTS, templatePart } from './schedule-templates.js';

// Client-side bounds mirror shared/src/router-schema.ts (the service re-validates authoritatively).
export const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const ID_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
export const CLOCK_PATTERN = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/;
export const MAX_SCHEDULES = 256;
export const MAX_EXPANDED_WINDOWS = 256;
// Mirrors MAX_WINDOWS_PER_CHILD in the integration schedule store.
const MAX_INTEGRATION_WINDOWS = 8;
const EXTRA_MINUTES = [15, 30, 60];
export const BAND_LABELS = { under10: 'Under 10', '10to12': '10 to 12', '13to15': '13 to 15', '16to17': '16 to 17' };
export const PART_LABELS = { schoolNight: 'school nights', weekend: 'weekends' };
const KIND_LABELS = { bedtime: 'Bedtime', focus: 'Focus' };
const validKind = (kind) => typeof kind === 'string' && Object.hasOwn(KIND_LABELS, kind);
// The exclusive observation deadline is FRESH_SECONDS + 1, as in the app's schedule label.
const MAX_SCHEDULE_CLAIM_SECONDS = 31;

const crossesMidnight = (start, stop) => start > stop && stop !== '00:00';
const minutes = (clock) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
const orderedDays = (weekdays) => DAYS.filter((day) => weekdays.includes(day));

/** Plain-language windows, one per selected day, e.g. "Mon 22:00 → Tue 06:30". */
export function previewWindows(weekdays, start, stop) {
  if (!CLOCK_PATTERN.test(start) || !CLOCK_PATTERN.test(stop) || start === stop) return [];
  return orderedDays(weekdays).map((day) => {
    const end = start < stop ? day : DAYS[(DAYS.indexOf(day) + 1) % 7];
    return `${day} ${start} → ${end} ${stop}`;
  });
}

function weeklyIntervals(window) {
  const length = window.start < window.stop ? minutes(window.stop) - minutes(window.start) : 1440 - minutes(window.start) + minutes(window.stop);
  return orderedDays(window.weekdays).flatMap((day) => {
    const begin = DAYS.indexOf(day) * 1440 + minutes(window.start), end = begin + length;
    return end > 10080 ? [[begin, 10080], [0, end - 10080]] : [[begin, end]];
  });
}
export function overlaps(a, b) {
  const right = weeklyIntervals(b);
  return weeklyIntervals(a).some(([from, to]) => right.some(([otherFrom, otherTo]) => from < otherTo && otherFrom < to));
}

export function expandedWindows(schedules, deviceCount) {
  return schedules.reduce((total, schedule) => total + deviceCount * (crossesMidnight(schedule.start, schedule.stop) ? 2 : 1), 0);
}

/** Returns field messages; an empty object means the draft is acceptable to submit. */
export function validateDraft(draft, { schedules, editingId = null, deviceCount, maxSchedules = MAX_SCHEDULES, kindEditable = false }) {
  const errors = {};
  if (kindEditable && !validKind(draft.kind)) errors.kind = 'Choose Bedtime or Focus.';
  if (!ID_PATTERN.test(draft.id)) errors.id = 'Use a lowercase letter first, then lowercase letters, digits or underscores (up to 32 characters).';
  else if (editingId === null && schedules.some((schedule) => schedule.id === draft.id)) errors.id = 'A schedule with this name already exists.';
  if (!Array.isArray(draft.weekdays) || draft.weekdays.length === 0 || draft.weekdays.some((day) => !DAYS.includes(day))) errors.weekdays = 'Choose at least one day.';
  if (!CLOCK_PATTERN.test(draft.start)) errors.start = 'Enter a start time (HH:MM, 24-hour).';
  if (!CLOCK_PATTERN.test(draft.stop)) errors.stop = 'Enter a stop time (HH:MM, 24-hour).';
  if (!errors.start && !errors.stop && draft.start === draft.stop) errors.form = 'Start and stop must differ; an empty window is not allowed.';
  if (!errors.start && !errors.stop && !errors.form) {
    const others = schedules.filter((schedule) => schedule.id !== editingId);
    if (others.length + 1 > maxSchedules) errors.form = `At most ${maxSchedules} schedules are allowed.`;
    else {
      const expanded = expandedWindows([...others, draft], deviceCount);
      if (expanded > MAX_EXPANDED_WINDOWS) errors.form = `This would need ${expanded} per-device router windows; the router allows at most ${MAX_EXPANDED_WINDOWS} (a window that crosses midnight counts twice per device). Remove or simplify a schedule.`;
    }
  }
  return errors;
}

export function actionVerb(action) {
  return ({ pause: 'Pause', resume: 'Resume', schedule_create: 'Schedule addition', schedule_update: 'Schedule change', schedule_delete: 'Schedule removal', enroll: 'Device addition', unenroll: 'Device removal', pause_all: 'Block all', resume_all: 'Unblock all', move: 'Move', allow: 'Extra time' })[action] ?? 'Change';
}

const NOT_CONFIRMED = 'Status is not confirmed. Refresh.';
const MAX_ALLOWANCE_SECONDS = 3600;
const END_PAUSE_SECONDS = 900;
/** A change that may still be on its way: pending, or sent with an outcome nobody knows. A confirmed one the router no longer vouches for is not. */
const unsettledChange = (operation) => operation?.state === 'pending' || operation?.state === 'unknown' && operation.confirmedAt === null;
/**
 * Positive evidence in GET /people that a change is in progress, else null. A null revisionToken alone is not evidence: an unconfirmed
 * router empties it too, but always leaves a visible child that is not healthy.
 */
export function changeInProgress(people) {
  const visible = people?.people ?? [], open = visible.map((entry) => entry.latestOperation).filter(unsettledChange);
  if (open.length) return { unknown: open.every((operation) => operation.state === 'unknown') };
  const hidden = people?.source === 'real-router-integration' && people.revisionToken === null && visible.length > 0 &&
    visible.every((entry) => entry.observationHealth === 'healthy') && !people.errors?.length;
  return hidden ? { unknown: false } : null;
}

/** An epoch in the router timezone, e.g. "21:15 on 2026-01-05 (America/New_York)"; UTC when that timezone is missing or unknown here. */
function zonedTime(epoch, timeZone) {
  const format = (zone) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(epoch * 1000)).map(({ type, value }) => [type, value]));
    return `${parts.hour}:${parts.minute} on ${parts.year}-${parts.month}-${parts.day} (${zone})`;
  };
  try { return format(timeZone || 'UTC'); } catch { return format('UTC'); }
}

const SERVER_FIELD = {
  invalid_id: 'id', schedule_id_exists: 'id', invalid_weekday: 'weekdays', empty_weekdays: 'weekdays', duplicate_value: 'weekdays', array_limit: 'weekdays',
  invalid_clock: 'start', empty_schedule: 'form', expanded_schedule_limit: 'form', invalid_schedule_kind: 'kind',
};
const PASSKEY_REFUSALS = new Set(['invalid_challenge', 'step_up_required', 'step_up_mismatch', 'credential_not_bound',
  'credential_account_mismatch', 'passkey_verification_failed', 'credential_changed']);
const SESSION_REFUSALS = new Set(['authentication_required', 'session_expired', 'session_browser_mismatch', 'permissions_changed', 'credential_revoked', 'account_disabled']);
const WRITE_REFUSALS = {
  400: ['invalid_object', 'invalid_fields', 'invalid_id', 'invalid_clock', 'invalid_weekday', 'empty_weekdays', 'duplicate_value',
    'array_limit', 'empty_schedule', 'expanded_schedule_limit', 'idempotency_key_required', 'invalid_schedule_kind'],
  403: ['origin_rejected', 'schedule_editing_unavailable'],
  404: ['person_not_found'],
  409: ['schedule_id_exists', 'operation_in_progress', 'schedule_payload_inadmissible', 'person_has_no_enrolled_device',
    'recurring_focus_unavailable', 'idempotency_payload_conflict', 'revision_exhausted'],
  428: ['revision_precondition_required'],
  503: ['approved_router_observation_required', 'router_runtime_unconfirmed'],
};
const REFUSAL_TEXT = {
  operation_in_progress: 'Another router change is already in progress. Refresh status before saving again.',
  recurring_focus_unavailable: 'Recurring focus settings changed. Refresh status, then reopen the schedule form before saving again.',
  schedule_payload_inadmissible: 'These windows exceed the router’s limits. Review the draft before saving again.',
  person_has_no_enrolled_device: 'This child has no enrolled device. Refresh status before saving again.',
};
const ALLOWANCE_REFUSALS = {
  400: ['invalid_minutes'],
  404: ['route_not_found'],
  409: ['child_paused', 'schedule_clock_unverified', 'schedule_not_active', 'schedule_allowance_cap_exceeded', 'allowance_beyond_horizon'],
};
const ALLOWANCE_TEXT = {
  route_not_found: 'Schedule allowances are unavailable on this installation.',
  child_paused: 'This child is paused. The pause takes precedence over schedule extra time.',
  schedule_clock_unverified: 'The service could not verify the router clock for this allowance. Refresh status before trying again.',
  schedule_not_active: 'There is no active schedule window to cover. Refresh status before trying again.',
  schedule_allowance_cap_exceeded: 'Extra time cannot exceed 60 minutes from the router’s current time. Try a shorter extension.',
  allowance_beyond_horizon: 'The router’s time limit prevented this allowance.',
};
const NOT_ENDABLE = 'Extra time is no longer reported over an active window. Nothing was sent.';
const SCHEDULE_ACTION = { create: 'schedule_create', edit: 'schedule_update', delete: 'schedule_delete' };
const windowSnapshot = (window) => window && JSON.stringify([orderedDays(window.weekdays), window.start, window.stop, window.kind ?? null]);
const sessionKey = (session) => session && JSON.stringify([actorScope(session.actor), session.csrfToken, session.source, session.integrationScope]);
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const describe = (schedule) => `${orderedDays(schedule.weekdays).join(', ')} · ${schedule.start} → ${schedule.stop}${crossesMidnight(schedule.start, schedule.stop) ? ' (next day)' : ''}`;

/**
 * Parent-app schedule editor. All writes use the same If-Match / Idempotency-Key / CSRF protocol as pause and
 * resume. Only the server's pre-write passkey refusal permits a second POST, bound to the original change.
 */
export function createScheduleEditor(deps) {
  const { root, state } = deps;
  let view = { open: null, confirm: null, submitted: false, serverErrors: {} };
  let skeleton = '';
  let active = null, ending = false;
  let seen = null; // the status the cards were last drawn from
  let behind = false; // a part still shows older status, because something on the page is held down
  // Where focus goes once the control that had it is gone or disabled: { person, keys, reveal, quiet }.
  let returnTo = null;
  let forms = 0;
  const painted = new WeakMap();
  const notes = new Map(); // person id -> what this page last said about an action on that child
  const watched = new Map(); // person id -> the operation seen unsettled here, so its result is reported and older ones are not

  const editable = () => (state.people?.people ?? []).filter((person) => person.schedulesEditable === true && Array.isArray(person.schedules));
  const integration = () => state.people?.source === 'real-router-integration';
  const kindEditable = (entry) => integration() && entry?.recurringFocusEditable === true;
  const maxSchedules = () => integration() ? MAX_INTEGRATION_WINDOWS : MAX_SCHEDULES;
  const person = (id) => editable().find((entry) => entry.id === id);
  const keyed = (key) => root.querySelector(`[data-focus-key="${CSS.escape(key)}"]`);
  const cardOf = (id) => root.querySelector(`[data-schedule-person="${CSS.escape(id)}"]`);
  const reset = () => { view = { open: null, confirm: null, submitted: false, serverErrors: {} }; };
  const context = () => {
    const entry = person(view.open.person);
    return { schedules: entry.schedules, editingId: view.open.mode === 'edit' ? view.open.originalId : null, deviceCount: entry.devices.length, maxSchedules: maxSchedules(), kindEditable: view.open.kindEditable };
  };
  const errorsNow = () => ({ ...(view.submitted ? validateDraft(view.open.draft, context()) : {}), ...view.serverErrors });

  function nextId(entry) {
    for (let index = 1; index <= MAX_SCHEDULES + 1; index++) if (!entry.schedules.some((schedule) => schedule.id === `window_${index}`)) return `window_${index}`;
    return '';
  }

  function formMarkup(entry) {
    const { mode, draft } = view.open, key = escape(entry.id), title = mode === 'edit' ? `Edit ${escape(view.open.originalId)}` : `Add a schedule for ${escape(entry.name)}`;
    const chooser = mode === 'create' ? `<div class="schedule-field">
        <label for="sched-template-${key}">Age band (optional)</label>
        <select id="sched-template-${key}" data-template data-focus-key="template" aria-describedby="sched-template-help-${key}">
          <option value="">Choose a starting point</option>
          ${BANDS.flatMap((band) => PARTS.map((part) => `<option value="${band}:${part}" ${view.open.template === `${band}:${part}` ? 'selected' : ''}>${BAND_LABELS[band]}, ${PART_LABELS[part]}</option>`)).join('')}
        </select>
        <p class="field-help" id="sched-template-help-${key}">Starting point: edit before saving. Unverified on this router.</p>
        <p class="field-help" data-template-note aria-live="polite"></p>
      </div>` : '';
    const day = (name) => `<label class="day-choice"><input type="checkbox" data-field="day" value="${name}" ${draft.weekdays.includes(name) ? 'checked' : ''} data-focus-key="day-${name}" aria-describedby="sched-days-error-${key}"> ${name}</label>`;
    return `<form class="schedule-form" data-schedule-form novalidate aria-labelledby="sched-form-title-${key}">
      <h4 id="sched-form-title-${key}">${title}</h4>
      ${chooser}
      <div class="schedule-field"><label for="sched-id-${key}">Name</label><input id="sched-id-${key}" data-field="id" data-focus-key="id" value="${escape(draft.id)}" maxlength="32" autocomplete="off" autocapitalize="none" spellcheck="false" ${mode === 'edit' ? 'readonly' : ''} aria-describedby="sched-id-help-${key} sched-id-error-${key}">
        <p class="field-help" id="sched-id-help-${key}">Lowercase letters, digits and underscores; starts with a letter.</p><p class="field-error" data-error="id" id="sched-id-error-${key}"></p></div>
      ${view.open.kindEditable && kindEditable(entry) ? `<div class="schedule-field">
        <label for="sched-kind-${key}">Schedule type</label>
        <select id="sched-kind-${key}" data-field="kind" data-focus-key="kind" aria-describedby="sched-kind-error-${key}">
          ${Object.entries(KIND_LABELS).map(([kind, label]) => `<option value="${kind}" ${kind === draft.kind ? 'selected' : ''}>${label}</option>`).join('')}
        </select>
        <p class="field-error" data-error="kind" id="sched-kind-error-${key}"></p>
      </div>` : ''}
      <fieldset class="schedule-days"><legend>Days</legend><div class="day-row">${DAYS.map(day).join('')}</div><p class="field-error" data-error="weekdays" id="sched-days-error-${key}"></p></fieldset>
      <div class="time-row">
        <div class="schedule-field"><label for="sched-start-${key}">Start</label><input id="sched-start-${key}" type="time" step="60" data-field="start" data-focus-key="start" value="${escape(draft.start)}" required aria-describedby="sched-start-error-${key}"><p class="field-error" data-error="start" id="sched-start-error-${key}"></p></div>
        <div class="schedule-field"><label for="sched-stop-${key}">Stop</label><input id="sched-stop-${key}" type="time" step="60" data-field="stop" data-focus-key="stop" value="${escape(draft.stop)}" required aria-describedby="sched-stop-error-${key}"><p class="field-error" data-error="stop" id="sched-stop-error-${key}"></p></div>
      </div>
      <div class="schedule-preview" data-preview aria-live="polite"></div>
      <p class="field-error form-error" data-error="form" role="alert"></p>
      <div class="schedule-buttons"><button class="button primary" type="submit" data-sched-submit data-focus-key="submit">Save schedule</button><button class="button secondary" type="button" data-sched-action="cancel" data-focus-key="cancel">Cancel</button></div>
    </form>`;
  }

  function allowanceStatus(entry) {
    const status = { current: false, available: false, skipAvailable: false, until: null };
    const basis = state.scheduleClockBasis, observedAt = state.people?.observedAt;
    if (!integration() || !basis || !entry.schedules.length || state.offline || state.localUnknown || state.needsRefresh ||
        entry.observationHealth !== 'healthy' || !Number.isSafeInteger(observedAt)) return status;
    const wall = Date.now() / 1000, elapsed = Math.max(0, performance.now() / 1000 - basis.started);
    const expected = basis.wall + elapsed, current = Math.max(wall, expected, observedAt + elapsed);
    if (Math.abs(wall - expected) > 1 || observedAt + MAX_SCHEDULE_CLAIM_SECONDS <= current) return status;
    const checkedAt = entry.scheduleCheckedAt, validUntil = entry.scheduleValidUntil;
    const claimNow = Math.max(current, checkedAt + elapsed);
    if (entry.scheduleWitness !== 'owner-reviewed-clock' || !Number.isSafeInteger(checkedAt) || !Number.isSafeInteger(validUntil) ||
        Math.abs(basis.wall - checkedAt) > 1 || validUntil <= claimNow ||
        validUntil > checkedAt + MAX_SCHEDULE_CLAIM_SECONDS) return status;
    status.current = true;
    const until = entry.allowance?.until;
    if (Number.isSafeInteger(until) && until > claimNow && until * 1000 <= 8.64e15) status.until = until;
    const allowanceDeadline = entry.scheduleAllowanceValidUntil;
    status.available = Number.isSafeInteger(allowanceDeadline) && allowanceDeadline > claimNow;
    status.skipAvailable = status.available && entry.scheduleSkipTonightAvailable === true;
    return status;
  }

  function allowanceAvailable(entry, mode) {
    const status = allowanceStatus(entry);
    return mode === 'skip' ? status.skipAvailable : status.available;
  }

  /** The End control is offered only for a live allowance over an active window with no manual pause underneath: a pause replaces an existing one. */
  function endOffered(entry) {
    const { until, available } = allowanceStatus(entry);
    return until !== null && available;
  }

  /** What holds back a change right now, said only on evidence in the last status; '' when nothing does. */
  function holdReason(entry) {
    if (state.offline) return NOT_CONFIRMED;
    const progress = changeInProgress(state.people);
    if (progress) return `${unsettledChange(entry?.latestOperation) ? 'A' : 'Another'} change is in progress${progress.unknown ? ', outcome unknown' : ''}.`;
    return state.needsRefresh || state.localUnknown || typeof state.people?.revisionToken !== 'string' ? NOT_CONFIRMED : '';
  }

  /** One line on why Extra time or Extra 60 min is unavailable. An unconfirmed router empties the fields read here, so that is ruled out first. */
  function allowanceReason(entry, status) {
    if (active || ending) return '';
    const hold = holdReason(entry);
    if (hold) return hold === NOT_CONFIRMED ? hold : `${hold} Extra time and Extra 60 min wait until it settles.`;
    if (entry.observationHealth !== 'healthy') return NOT_CONFIRMED;
    const pause = entry.manualPause;
    if (pause && (pause.until === 0 || pause.until > state.people.observedAt)) return 'This child is paused, so Extra time and Extra 60 min are unavailable. The pause can be ended on Home.';
    if (!entry.devices.length) return 'This child has no device, so Extra time and Extra 60 min are unavailable.';
    if (entry.scheduleWitness === 'unverified') return 'The router clock is not verified, so Extra time and Extra 60 min are unavailable.';
    if (!status.current) return NOT_CONFIRMED;
    if (!status.available) {
      return entry.scheduleAllowanceValidUntil === null && entry.scheduleBlocked === false
        ? 'No schedule window is active now, so there is nothing for Extra time or Extra 60 min to lift.' : NOT_CONFIRMED;
    }
    if (view.open || view.confirm) return 'Close the open form or confirmation to use Extra time or Extra 60 min.';
    if (!status.skipAvailable) {
      return status.until !== null && status.until > state.people.observedAt + MAX_ALLOWANCE_SECONDS + 60
        ? 'Extra 60 min is unavailable: the 60 minute limit is already reached.' : 'Extra 60 min is unavailable right now.';
    }
    return '';
  }

  function say(personId, text, { error = false, live = false, progress = false, quiet = false } = {}) {
    if (!quiet) deps.announce(text, error);
    // A text about the present state holds only for the status it was read from; any other until a newer change or action for this child.
    notes.set(personId, { text, error, progress, people: live || state.needsRefresh ? state.people : null, operation: person(personId)?.latestOperation?.id ?? null });
  }

  /** Editing the draft answers a refusal of the values it held. */
  const dropRefusal = (personId) => { if (notes.get(personId)?.people === null) notes.delete(personId); };

  function operationStatus(entry) {
    const operation = entry.latestOperation;
    if (!operation) return '';
    if (unsettledChange(operation)) {
      watched.set(entry.id, operation.id);
      return state.offline ? NOT_CONFIRMED : deps.operationText(operation);
    }
    if (watched.get(entry.id) !== operation.id) return '';
    // Once confirmed, a change can stop being vouched for (unknown) or be followed by a newer revision (conflict): neither is its result.
    if (operation.confirmedAt !== null && operation.state !== 'confirmed') return operation.state === 'unknown' ? NOT_CONFIRMED : '';
    if (operation.state === 'confirmed' && (state.offline || state.needsRefresh || state.localUnknown)) return NOT_CONFIRMED;
    return deps.operationText(operation);
  }

  function cardStatus(entry) {
    const note = notes.get(entry.id);
    if (note && (note.people === null || note.people === state.people) && note.operation === (entry.latestOperation?.id ?? null)) return note;
    notes.delete(entry.id);
    const own = operationStatus(entry);
    const hold = view.open?.person === entry.id && !active && !unsettledChange(entry.latestOperation) ? holdReason(entry) : '';
    const text = [own, hold && hold !== own ? `${hold} Save waits; you can keep editing.` : ''].filter(Boolean).join(' ');
    return { text, error: !state.offline && ['failed', 'unknown', 'conflict'].includes(entry.latestOperation?.state) && Boolean(own) };
  }

  function allowanceMarkup(entry) {
    const key = escape(entry.id);
    // Extra 60 min sits on its own row with its own words: the 60 minute Add button does not stop at the window's end.
    return `<div role="group" aria-label="Schedule allowances for ${escape(entry.name)}" aria-describedby="sched-why-${key}">
      <div class="schedule-buttons">${EXTRA_MINUTES.map(minutes => `<button class="button secondary" type="button" data-sched-action="extra" data-person-id="${key}" data-minutes="${minutes}" data-focus-key="extra-${key}-${minutes}">Add ${minutes} minutes of extra time</button>`).join('')}</div>
      <div class="schedule-buttons"><button class="button secondary" type="button" data-sched-action="skip" data-person-id="${key}" data-focus-key="skip-${key}" aria-label="Extra 60 min, up to the window’s end" aria-describedby="sched-extra60-${key}">Extra 60 min</button></div>
      <p class="fine-print" id="sched-extra60-${key}">Extra 60 min ends when the active window ends or after 60 minutes, whichever is sooner, so the schedule may block again before the window is over. Extra time already running longer is kept. “Add 60 minutes of extra time” is different: it runs the full 60 minutes, even past the window’s end.</p>
    </div>
    <p class="fine-print" id="sched-why-${key}" data-allowance-reason></p>`;
  }

  function runningMarkup(entry, { until, available }) {
    if (until === null) return '';
    const key = escape(entry.id), name = escape(entry.name);
    return `<p class="fine-print">Router reported extra time until <time datetime="${new Date(until * 1000).toISOString()}">${escape(zonedTime(until, entry.scheduleTimezone))}</time>.</p>
      ${available ? `<p class="fine-print" id="sched-end-help-${key}">End extra time pauses ${name} for 15 minutes, even if the window ends sooner. After that the schedule applies again.</p>
      <div class="schedule-buttons"><button class="button secondary" type="button" data-sched-action="end" data-person-id="${key}" data-focus-key="end-${key}" aria-label="End extra time for ${name}" aria-describedby="sched-end-help-${key}">End extra time</button></div>` : ''}`;
  }

  function clockMarkup(entry) {
    const clock = integration() && entry.schedules.length ? [
      entry.scheduleTimezone && `Configured router timezone: ${escape(entry.scheduleTimezone)}.`,
      entry.scheduleWitness === 'unverified' && 'Router clock unverified.',
    ].filter(Boolean).join(' ') : '';
    return clock ? `<p class="fine-print">${clock}</p>` : '';
  }

  function listMarkup(entry) {
    const key = escape(entry.id), name = escape(entry.name);
    const items = entry.schedules.map((schedule) => {
      const id = escape(schedule.id);
      const label = kindEditable(entry) && validKind(schedule.kind)
        ? `<span data-schedule-kind="${schedule.kind}">${KIND_LABELS[schedule.kind]}</span>` : '';
      return `<li class="schedule-item" data-schedule-id="${id}"><div class="schedule-summary"><strong>${id}</strong>${label}<span>${escape(describe(schedule))}</span>
        <details data-windows="${id}"><summary data-focus-key="windows-${key}-${id}">Each window</summary><ul class="window-list">${previewWindows(schedule.weekdays, schedule.start, schedule.stop).map((line) => `<li>${escape(line)}</li>`).join('')}</ul></details></div>
        <div class="schedule-actions"><button class="button secondary" type="button" data-sched-action="edit" data-person-id="${key}" data-schedule="${id}" data-focus-key="edit-${key}-${id}" aria-label="Edit schedule ${id} for ${name}">Edit</button>
        <button class="button secondary" type="button" data-sched-action="delete" data-person-id="${key}" data-schedule="${id}" data-focus-key="delete-${key}-${id}" aria-label="Delete schedule ${id} for ${name}">Delete</button></div></li>`;
    }).join('');
    return entry.schedules.length ? `<ul class="schedule-list" aria-label="Schedules for ${name}">${items}</ul>` : '<p class="fine-print">No weekly schedule windows.</p>';
  }

  function confirmMarkup(entry) {
    return `<div class="schedule-confirm" role="group" aria-label="Confirm deletion"><p>Delete schedule <strong>${escape(view.confirm.id)}</strong> for ${escape(entry.name)}? Access stays blocked only by the windows that remain.</p>
      <div class="schedule-buttons"><button class="button primary" type="button" data-sched-action="confirm-delete" data-focus-key="confirm-delete">Confirm delete ${escape(view.confirm.id)}</button><button class="button secondary" type="button" data-sched-action="cancel-delete" data-focus-key="cancel-delete">Keep it</button></div></div>`;
  }

  /** The parts of a card are drawn separately, so new status text or a new window never replaces an open form. */
  function cardMarkup(entry) {
    const key = escape(entry.id);
    return `<article class="schedule-card" data-schedule-person="${key}" aria-labelledby="sched-title-${key}">
      <h3 id="sched-title-${key}" tabindex="-1">Schedules for ${escape(entry.name)}</h3>
      ${['clock', 'list', 'allowance', 'running', 'confirm', 'form'].map((part) => `<div data-part="${part}"></div>`).join('')}
      <p class="schedule-status" role="status" aria-live="polite" data-sched-status></p>
      <div data-part="limit"></div>
    </article>`;
  }

  /** Draws a part only when its key changed; the key is the markup itself unless one is given. */
  function paint(node, markup, key = markup) {
    if (painted.get(node) === key) return;
    if (painted.has(node) && deps.pressed()) { behind = true; return; } // a held button is not replaced or moved before its click
    painted.set(node, key);
    const opened = [...node.querySelectorAll('details[data-windows][open]')].map((element) => element.dataset.windows);
    node.innerHTML = markup;
    for (const element of node.querySelectorAll('details[data-windows]')) element.open = opened.includes(element.dataset.windows);
  }
  const setText = (node, text) => { if (node && node.textContent !== text) node.textContent = text; }; // an unchanged live region is not announced again

  function paintCard(entry, enabled) {
    const card = cardOf(entry.id), part = (name) => card.querySelector(`:scope > [data-part="${name}"]`);
    const open = view.open?.person === entry.id, confirming = view.confirm?.person === entry.id;
    const allowances = integration() && entry.schedules.length > 0, status = allowanceStatus(entry);
    const atLimit = entry.schedules.length >= maxSchedules(), key = escape(entry.id);
    paint(part('clock'), clockMarkup(entry));
    paint(part('list'), listMarkup(entry));
    paint(part('allowance'), allowances ? allowanceMarkup(entry) : '');
    paint(part('running'), allowances ? runningMarkup(entry, status) : '');
    paint(part('confirm'), confirming ? confirmMarkup(entry) : '');
    if (open) paint(part('form'), formMarkup(entry), JSON.stringify(['form', view.open.form, kindEditable(entry)]));
    else paint(part('form'), `<button class="button secondary" type="button" data-sched-action="add" data-person-id="${key}" data-focus-key="add-${key}">Add a schedule for ${escape(entry.name)}</button>`);
    paint(part('limit'), integration() && atLimit ? `<p class="fine-print">This child has the maximum of ${MAX_INTEGRATION_WINDOWS} schedule windows.</p>` : '');
    if (allowances) setText(card.querySelector('[data-allowance-reason]'), allowanceReason(entry, status));

    const idle = enabled && !view.open && !view.confirm;
    // Opening and filling a form sends nothing, so only Save has to wait for a change in progress.
    const allowed = { edit: enabled, delete: enabled, 'confirm-delete': enabled, extra: idle && status.available, skip: idle && status.skipAvailable, end: idle,
      add: !active && Boolean(state.session) && !state.offline && !(integration() && atLimit), cancel: !active?.posting, 'cancel-delete': !active?.posting };
    for (const button of card.querySelectorAll('[data-sched-action]')) button.disabled = !allowed[button.dataset.schedAction];
    for (const button of card.querySelectorAll('[data-sched-submit]')) button.disabled = !enabled;
    for (const field of card.querySelectorAll('[data-field]')) field.disabled = Boolean(active);
    for (const field of card.querySelectorAll('[data-template]')) field.disabled = Boolean(active) || atLimit;
  }

  function paintStatus(entry) {
    const node = cardOf(entry.id)?.querySelector('[data-sched-status]');
    if (!node) return;
    const { text, error } = cardStatus(entry);
    node.classList.toggle('error', Boolean(error));
    setText(node, text);
  }

  /** Puts lost focus back on its control when that can take it, else on the card heading. Focus that is somewhere else is left alone. */
  function settleFocus() {
    if (!returnTo || active || ending) return;
    const current = document.activeElement;
    if (current && current !== document.body && !current.disabled) { returnTo = null; return; }
    let target = returnTo.keys.map(keyed).find((element) => element && !element.disabled);
    if (!target && (state.refreshing || state.busy)) return; // it may be back in a moment
    const { person: personId, reveal, quiet = false } = returnTo, card = cardOf(personId);
    returnTo = null;
    if (target) target.focus({ preventScroll: quiet });
    else card?.querySelector('h3').focus({ preventScroll: true });
    if (reveal) card?.querySelector('[data-sched-status]').scrollIntoView({ block: 'nearest' });
  }

  function updateLive() {
    const form = root.querySelector('[data-schedule-form]');
    if (!form || !view.open) return;
    const { draft } = view.open, errors = errorsNow();
    for (const element of form.querySelectorAll('[data-error]')) setText(element, errors[element.dataset.error] ?? '');
    for (const input of form.querySelectorAll('[data-field]')) {
      if (errors[input.dataset.field === 'day' ? 'weekdays' : input.dataset.field]) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    }
    const lines = previewWindows(draft.weekdays, draft.start, draft.stop), entry = person(view.open.person);
    const clash = entry && lines.length ? entry.schedules.filter((schedule) => schedule.id !== view.open.originalId && overlaps(draft, schedule)).map((schedule) => schedule.id) : [];
    paint(form.querySelector('[data-preview]'), lines.length
      ? `<strong>Blocks access:</strong><ul class="window-list">${lines.map((line) => `<li>${escape(line)}</li>`).join('')}</ul>${clash.length ? `<p class="fine-print">Overlaps ${escape(clash.join(', '))}. Overlaps are allowed; access is blocked whenever any window is active.</p>` : ''}`
      : '<span class="fine-print">Choose days and two different times to preview the window.</span>');
    const note = form.querySelector('[data-template-note]');
    if (!note) return;
    const [band, part] = (view.open.template ?? '').split(':');
    const template = templatePart(band, part);
    // The chosen band stays selected after hand edits, so the note is shown only while the form still holds what that band filled in.
    const matches = template && orderedDays(template.weekdays).join() === draft.weekdays.join() && template.start === draft.start &&
      template.stop === draft.stop && (!view.open.kindEditable || draft.kind === 'bedtime');
    const text = matches ? `Filled from ${BAND_LABELS[band]}, ${PART_LABELS[part]}. Nothing is saved until you press Save.` : '';
    setText(note, text);
  }

  function render() {
    if (active && active.generation !== state.generation) {
      active.controller.abort();
      active = null;
    }
    const people = editable();
    if (!state.people || people.length === 0) {
      if (!root.hidden || skeleton) { root.hidden = true; root.replaceChildren(); skeleton = ''; reset(); notes.clear(); watched.clear(); returnTo = null; }
      return;
    }
    if ((view.open && !person(view.open.person)) || (view.confirm && !person(view.confirm.person))) reset();
    behind = false;
    // The background refresh runs every few seconds and must not disable a button under a tap: submit() and the pause behind End wait for it and check again.
    const enabled = !active && !ending && deps.canSubmit();
    // What held the last attempt back is over: Save works again, so its reason would be out of date.
    if (enabled && view.held) { view.held = false; view.serverErrors = {}; }
    renameDraft();
    const focused = root.contains(document.activeElement) ? document.activeElement : null;
    const owner = focused?.closest('[data-schedule-person]')?.dataset.schedulePerson ?? ''; // read first: drawing may detach it
    const frame = JSON.stringify([integration(), people.map((entry) => [entry.id, entry.name])]);
    if (frame !== skeleton) {
      skeleton = frame;
      root.hidden = false;
      root.innerHTML = `<h2 id="schedules-title">Weekly schedules</h2>
        <p class="field-help">Each window blocks access on the chosen days between start and stop. A stop earlier than the start ends the next morning (for example Mon 22:00 → Tue 06:30). Times use the router clock${integration() ? '' : ' (UTC in this demo)'}. Windows may overlap; access is blocked whenever any window is active. Changes are requests until the router confirms them.</p>
        ${people.map(cardMarkup).join('')}`;
    }
    for (const entry of people) { paintCard(entry, enabled); paintStatus(entry); }
    updateLive();
    if (!seen || !behind && !deps.held(root)) seen = state.people;
    if (focused && (!focused.isConnected || focused.disabled) && !returnTo) {
      returnTo = { person: owner, keys: [focused.dataset.focusKey].filter(Boolean), quiet: true };
    }
    settleFocus();
  }

  /** An offered name follows the windows that exist, so a draft opened while window_1 was pending does not repeat it. A typed name is kept, and so is one a create may already have used. */
  function renameDraft() {
    if (view.open?.mode !== 'create' || view.open.named || active) return;
    const { draft } = view.open, id = nextId(person(view.open.person));
    if (draft.id === id) return;
    draft.id = id;
    delete view.serverErrors.id;
    const input = root.querySelector('[data-field="id"]');
    if (input) input.value = id;
  }

  function open(personId, mode, schedule) {
    const entry = person(personId);
    if (!entry) return;
    const kinds = kindEditable(entry);
    if (kinds && schedule && !validKind(schedule.kind)) {
      deps.announce('The schedule type is unavailable. Refresh status before editing this window.', true);
      return;
    }
    const draft = schedule ? { id: schedule.id, weekdays: [...schedule.weekdays], start: schedule.start, stop: schedule.stop }
      : { id: nextId(entry), weekdays: [], start: '', stop: '' };
    if (kinds) draft.kind = schedule?.kind ?? 'bedtime';
    notes.delete(personId);
    view = { open: { form: ++forms, named: Boolean(schedule), person: personId, mode, originalId: schedule?.id ?? null, snapshot: windowSnapshot(schedule), kindEditable: kinds, draft },
      confirm: null, submitted: false, serverErrors: {} };
    returnTo = null;
    render();
    // Add starts at the age band, which fills the rest; the name is already filled in and would only open the phone keyboard.
    root.querySelector(mode === 'edit' ? '[data-field="day"]' : '[data-template]')?.focus();
  }

  function applyTemplate(value) {
    const [band, part] = String(value).split(':'), template = templatePart(band, part), entry = view.open && person(view.open.person);
    if (!entry || view.open.mode !== 'create' || active || entry.schedules.length >= maxSchedules()) return;
    if (!template) {
      view = { ...view, open: { ...view.open, template: '' } };
      updateLive();
      return;
    }
    const draft = { id: view.open.draft.id || nextId(entry), weekdays: orderedDays(template.weekdays), start: template.start, stop: template.stop };
    // Every template is a bedtime window, whatever type the draft had.
    if (view.open.kindEditable) draft.kind = 'bedtime';
    view = { ...view, open: { ...view.open, draft, template: value, named: view.open.named && view.open.draft.id !== '' }, submitted: false, serverErrors: {} };
    dropRefusal(entry.id);
    // Filled in place, not re-rendered: the note's live region must already exist to be announced.
    const form = root.querySelector('[data-schedule-form]');
    for (const input of form.querySelectorAll('[data-field]')) {
      if (input.dataset.field === 'day') input.checked = draft.weekdays.includes(input.value);
      else input.value = draft[input.dataset.field];
    }
    updateLive();
    paintStatus(entry);
  }

  /** The control that opened the current form or confirmation. */
  function originKey() {
    if (view.confirm) return `delete-${view.confirm.person}-${view.confirm.id}`;
    return view.open.mode === 'edit' ? `edit-${view.open.person}-${view.open.originalId}` : `add-${view.open.person}`;
  }

  function close() {
    if (active?.posting) return;
    const personId = (view.open ?? view.confirm)?.person;
    if (!personId) return;
    if (active) {
      active.controller.abort();
      say(personId, 'Schedule change cancelled before it was queued.');
    }
    returnTo = { person: personId, keys: [originKey()] };
    reset(); render();
  }

  function fail(code, message, held = false) {
    const field = SERVER_FIELD[code];
    view.serverErrors = { [field ?? 'form']: message };
    view.held = held;
    render();
  }

  async function submit({ personId, mode, scheduleId, draft, minutes }) {
    if (active) return;
    const allowance = mode === 'extra' || mode === 'skip';
    const generation = state.generation, beforeRevision = seen.revisionToken, beforeSession = sessionKey(state.session);
    const attempt = { generation, controller: new AbortController(), posting: false }, intentView = view;
    const opened = mode === 'delete' ? view.confirm : view.open;
    const originalWindow = opened?.snapshot, beforeKindEditable = opened?.kindEditable;
    const scheduleAction = SCHEDULE_ACTION[mode], origin = allowance ? '' : originKey();
    const isIntegration = integration();
    const operationAction = allowance ? 'allow' : isIntegration ? 'schedule_update' : scheduleAction;
    const sameIntent = () => active === attempt && generation === state.generation && intentView === view;
    const sameSession = () => generation === state.generation && beforeSession === sessionKey(state.session);
    const headers = { 'If-Match': beforeRevision, 'Idempotency-Key': crypto.randomUUID(), 'X-CSRF-Token': state.session.csrfToken };
    const parent = `/people/${encodeURIComponent(personId)}`, base = `${parent}/schedules`;
    const window = draft && { weekdays: [...draft.weekdays], start: draft.start, stop: draft.stop,
      ...(beforeKindEditable ? { kind: draft.kind } : {}) };
    const [path, body] = mode === 'extra' ? [`${parent}/schedule-extra-time`, { minutes }]
      : mode === 'skip' ? [`${parent}/schedule-skip-tonight`, {}]
        : mode === 'create' ? [base, { id: draft.id, ...window }]
          : mode === 'edit' ? [`${base}/${encodeURIComponent(scheduleId)}`, window]
            : [`${base}/${encodeURIComponent(scheduleId)}/delete`, {}];
    async function send(content) {
      attempt.posting = true;
      render();
      try {
        return await deps.api(path, { method: 'POST', body: content, headers });
      } finally {
        attempt.posting = false;
        render();
      }
    }
    const notice = (message, live = false) => {
      if (!sameIntent()) return;
      say(personId, message, { error: true, live });
      if (draft) fail(null, message, live);
    };
    // The service may hold this name now. Following the windows would offer the same draft a new one and add the window twice.
    const keepName = () => { if (mode === 'create') opened.named = true; };
    function writeSessionCurrent() {
      if (sameSession()) return true;
      keepName();
      // Keep old-session operation details out of the new scope, but require observation before another write.
      if (generation === state.generation) {
        state.needsRefresh = true;
        state.localUnknown = true;
        say(personId, 'Outcome unknown. The session changed while the schedule request was pending. Refresh status before another action.', { error: true });
      }
      return false;
    }
    async function refreshIntent() {
      const refreshed = await deps.readForTap();
      if (!sameIntent()) return false;
      if (!refreshed) {
        // This editor holds no lock here, so a busy app means that another tap went first.
        if (refreshed === null || state.busy) notice(`Another change is being sent. Nothing was sent${draft ? ' and your draft is kept' : ''}.`, true);
        else notice('Could not refresh status. No schedule change was queued.');
        return false;
      }
      const hold = sameSession() && state.people?.revisionToken === null ? holdReason(person(personId)) : '';
      if (hold) {
        notice(`${hold} Nothing was sent${draft ? ' and your draft is kept' : ''}.`, true);
        return false;
      }
      if (!sameSession() || beforeRevision !== state.people?.revisionToken) {
        notice('Schedules changed elsewhere or permissions changed. Review the current schedules and save again.');
        return false;
      }
      const entry = person(personId);
      if (!allowance && entry && beforeKindEditable !== kindEditable(entry)) {
        notice('Schedule type settings changed. Close this draft or confirmation and open it again. No change was queued.');
        return false;
      }
      if (scheduleId && originalWindow !== windowSnapshot(entry?.schedules.find((schedule) => schedule.id === scheduleId))) {
        notice('The window changed since you opened it. Close this draft or confirmation and open the current window before trying again.');
        return false;
      }
      if (!deps.canControl() || !entry) {
        notice('Schedule controls are unavailable after refreshing status. No change was queued.');
        return false;
      }
      if (allowance && !allowanceAvailable(entry, mode)) {
        const label = mode === 'skip' ? 'Extra 60 min' : 'Schedule extra time';
        notice(`${label} is unavailable after refreshing status. No change was queued.`, true);
        return false;
      }
      return true;
    }
    active = attempt;
    returnTo = { person: personId, keys: [allowance ? mode === 'skip' ? `skip-${personId}` : `extra-${personId}-${minutes}` : draft ? 'submit' : 'confirm-delete'], reveal: true };
    render();
    let phase = 'status', busy = false;
    try {
      if (!await refreshIntent()) return;
      deps.setBusy(true); busy = true;
      const request = allowance ? 'schedule allowance' : mode === 'delete' ? 'schedule removal' : 'schedule';
      say(personId, `Sending ${request} request. A request is not confirmation.`, { progress: true });
      phase = 'request';
      let result;
      try {
        result = await send(body);
      } catch (error) {
        if (allowance || !isIntegration || error?.status !== 403 || error?.code !== 'step_up_required') throw error;
        if (!writeSessionCurrent() || !sameIntent()) return;
        say(personId, 'Confirm with your passkey to continue.', { progress: true });
        phase = 'options';
        const requestedAt = performance.now();
        const { options, challengeId } = await deps.api('/step-up/options', { method: 'POST', signal: attempt.controller.signal,
          headers: { 'X-CSRF-Token': headers['X-CSRF-Token'] },
          body: { action: 'schedule_change', person: personId, scheduleAction, precondition: beforeRevision, change: body, ...(scheduleId ? { scheduleId } : {}) } });
        if (!sameIntent() || !sameSession()) return;
        const timeout = options?.timeout;
        if (!Number.isFinite(timeout) || timeout <= 0) {
          notice('The service did not provide a valid passkey timeout. No schedule change was queued.');
          return;
        }
        if (performance.now() - requestedAt >= timeout) {
          notice('Passkey confirmation expired. Review the schedule and save again.');
          return;
        }
        phase = 'prompt';
        const response = await getPasskey(options, attempt.controller.signal);
        if (!sameIntent() || !sameSession()) return;
        // Refresh takes the app's control lock synchronously, before this turn yields to other input.
        // The editor keeps its own lock across refresh and proof submission.
        deps.setBusy(false); busy = false;
        phase = 'status';
        if (!await refreshIntent()) return;
        if (performance.now() - requestedAt >= timeout) {
          notice('Passkey confirmation expired. Review the schedule and save again.');
          return;
        }
        deps.setBusy(true); busy = true;
        phase = 'proof';
        result = await send({ ...body, stepUp: { challengeId, response } });
      }
      if (!writeSessionCurrent()) return;
      const operation = result?.operation;
      if (typeof operation?.id !== 'string' || !operation.id || operation.personId !== personId || operation.action !== operationAction ||
          !['pending', 'unknown', 'confirmed', 'failed', 'conflict'].includes(operation.state)) {
        throw new Error('Unrecognized schedule operation');
      }
      state.operation = operation;
      const entry = state.people.people.find((candidate) => candidate.id === personId);
      if (entry) { entry.latestOperation = operation; entry.status = operation.state; }
      deps.announce(deps.operationText(operation));
      notes.delete(personId); watched.set(personId, operation.id);
      if (!allowance) returnTo = { person: personId, keys: [origin], reveal: true };
      reset();
      deps.setBusy(false); busy = false;
      if (['pending', 'unknown'].includes(operation.state)) void deps.followOperation(operation.id, generation);
      else await deps.refresh({ quiet: true });
    } catch (error) {
      const write = phase === 'request' || phase === 'proof';
      if (write ? !writeSessionCurrent() : !sameSession()) return;
      const status = error?.status, code = error?.code;
      // Demo routes retain their existing HTTP refusal semantics. Integration requires a known pre-write code.
      const demoRefusal = !isIntegration && write && typeof status === 'number';
      if (phase === 'prompt') {
        notice(['NotAllowedError', 'AbortError'].includes(error?.name)
          ? 'Passkey confirmation was cancelled. No schedule change was queued.'
          : 'The passkey could not be read. No schedule change was queued.');
      } else if (phase === 'proof' && [401, 403].includes(status) && PASSKEY_REFUSALS.has(code)) {
        notice('The service refused the passkey confirmation. Review the schedule and save again.');
      } else if ((demoRefusal && [401, 403].includes(status)) ||
          (status === 401 && SESSION_REFUSALS.has(code)) || (status === 403 && code === 'csrf_rejected')) {
        deps.unauthorized();
      } else if (phase === 'options' || phase === 'status') {
        notice('Could not complete schedule confirmation. No change was queued.');
      } else if ((status === 409 && (code === 'revision_conflict' || demoRefusal && code !== 'schedule_id_exists')) ||
          (status === 404 && code === 'schedule_not_found')) {
        state.needsRefresh = true;
        deps.setBusy(false); busy = false;
        const refreshed = await deps.refresh({ quiet: true });
        if (!sameSession()) return;
        const reason = status === 409 ? 'Revision conflict. Schedules changed elsewhere.' : 'That schedule no longer exists.';
        notice(`${reason} ${refreshed ? 'Review the current schedules before trying again.' : 'Refresh status before trying again.'}`);
        if (demoRefusal && (status === 404 || mode === 'delete') && sameIntent()) reset();
      } else if (demoRefusal || WRITE_REFUSALS[status]?.includes(code) || (allowance && ALLOWANCE_REFUSALS[status]?.includes(code))) {
        if (demoRefusal || ['operation_in_progress', 'person_has_no_enrolled_device', 'approved_router_observation_required', 'router_runtime_unconfirmed',
          'child_paused', 'schedule_clock_unverified', 'schedule_not_active'].includes(code)) {
          state.needsRefresh = true;
        }
        const refusal = code === 'recurring_focus_unavailable' && mode === 'edit' && !beforeKindEditable
          ? 'Recurring focus is unavailable. You can delete this window or edit its type after recurring focus is re-enabled.'
          : (allowance ? ALLOWANCE_TEXT[code] : undefined) ?? REFUSAL_TEXT[code];
        const message = demoRefusal ? error.message : refusal ?? error.message;
        say(personId, demoRefusal ? `The schedule request failed: ${message} Nothing was changed.`
          : refusal ?? `The service refused the schedule change. ${message}`, { error: true });
        if (draft) fail(code, message, code === 'operation_in_progress');
      } else {
        state.needsRefresh = true;
        state.localUnknown = true;
        state.offline = !navigator.onLine;
        keepName();
        notice('Outcome unknown. The change may have reached the router. No retry is queued. Refresh status before another action.');
      }
    } finally {
      if (notes.get(personId)?.progress) notes.delete(personId);
      if (active === attempt) {
        active = null;
        if (generation === state.generation) { if (busy) deps.setBusy(false); deps.render(); }
      }
    }
  }

  /** Ends extra time with the existing timed pause (a pause removes the allowance); the schedule applies again when that pause runs out. */
  async function endAllowance(entry) {
    const tap = deps.beginTap(seen); // before the redraw below
    const personId = entry.id, generation = state.generation;
    ending = true;
    returnTo = { person: personId, keys: [`end-${personId}`], reveal: true };
    say(personId, 'Tap received. The latest status is checked first, then a 15 minute pause is sent to end extra time.', { quiet: true });
    render();
    let result;
    try {
      // Checked again on the status read just before sending: extra time or the window may have ended since the button was drawn.
      result = await deps.pause(personId, END_PAUSE_SECONDS, () => {
        const latest = person(personId);
        return latest && endOffered(latest) ? null : NOT_ENDABLE;
      }, tap);
    } finally {
      ending = false;
      if (generation === state.generation) {
        if (result?.sent) { notes.delete(personId); const id = person(personId)?.latestOperation?.id; if (id === result.operationId) watched.set(personId, id); }
        else if (result?.unknown) say(personId, 'Outcome unknown. The pause may have been accepted, so extra time may or may not end. Refresh status before another action.', { error: true, quiet: true });
        else say(personId, result?.code === 'operation_in_progress' ? 'Another change is in progress. Extra time was not ended.' : `Extra time was not ended. ${result?.reason ?? 'Refresh status and try again.'}`, { error: true, quiet: true });
        deps.render();
      }
    }
  }

  /** Status can go out of date just before a tap, while the button still looks enabled: say so instead of dropping the tap. */
  function refuseTap(personId, reason) {
    const hold = holdReason(person(personId));
    say(personId, reason ?? (hold && hold !== NOT_CONFIRMED ? `${hold} Nothing was sent.` : 'Controls are unavailable until status is refreshed. Nothing was sent.'), { error: true, live: true });
    render();
  }

  async function save() {
    if (!view.open || active) return;
    view.submitted = true; view.serverErrors = {};
    renameDraft();
    const errors = validateDraft(view.open.draft, context());
    if (Object.keys(errors).length) {
      updateLive();
      const first = ['id', 'kind', 'weekdays', 'start', 'stop'].find((field) => errors[field]);
      root.querySelector(first === 'weekdays' ? '[data-field="day"]' : first ? `[data-field="${first}"]` : '[data-sched-submit]')?.focus();
      return;
    }
    if (!deps.canSubmit()) {
      const hold = holdReason(person(view.open.person));
      fail(null, hold && hold !== NOT_CONFIRMED ? `${hold} Nothing was sent and your draft is kept.` : 'Controls are unavailable until status is refreshed. Nothing was sent.', true);
      return;
    }
    const { person: personId, mode, originalId, draft } = view.open;
    await submit({ personId, mode, scheduleId: originalId, draft });
  }

  root.addEventListener('input', (event) => {
    const field = event.target.dataset?.field;
    if (!field || !view.open || active) return;
    const { draft } = view.open;
    if (field === 'day') {
      const days = new Set(draft.weekdays);
      if (event.target.checked) days.add(event.target.value); else days.delete(event.target.value);
      draft.weekdays = DAYS.filter((day) => days.has(day));
    } else draft[field] = event.target.value;
    if (field === 'id') view.open.named = true;
    view.serverErrors = {};
    dropRefusal(view.open.person);
    updateLive();
    paintStatus(person(view.open.person));
  });
  root.addEventListener('change', (event) => { if (event.target.dataset?.template !== undefined) applyTemplate(event.target.value); });
  root.addEventListener('submit', (event) => { event.preventDefault(); void save(); });
  root.addEventListener('click', (event) => {
    const button = event.target.closest('[data-sched-action]');
    if (!button || button.disabled) return;
    const action = button.dataset.schedAction, entry = person(button.dataset.personId ?? view.open?.person ?? view.confirm?.person);
    const window = entry?.schedules.find((schedule) => schedule.id === button.dataset.schedule);
    if (action === 'add') open(button.dataset.personId, 'create');
    else if (action === 'edit' && window) open(button.dataset.personId, 'edit', window);
    else if (action === 'cancel') close();
    else if (action === 'delete' && window) {
      view = { open: null, confirm: { person: entry.id, id: window.id, snapshot: windowSnapshot(window), kindEditable: kindEditable(entry) }, submitted: false, serverErrors: {} };
      notes.delete(entry.id); returnTo = null;
      render(); keyed('confirm-delete')?.focus();
    }
    else if (action === 'cancel-delete') close();
    else if (action === 'confirm-delete' && view.confirm) {
      const { person: personId, id } = view.confirm;
      if (deps.canSubmit()) void submit({ personId, mode: 'delete', scheduleId: id });
      else if (!active) refuseTap(personId);
    } else if (action === 'end' && entry && !view.open && !view.confirm && !active && !ending) {
      if (!deps.canSubmit()) refuseTap(entry.id);
      else if (!endOffered(entry)) refuseTap(entry.id, NOT_ENDABLE);
      else void endAllowance(entry);
    } else if ((action === 'extra' || action === 'skip') && entry && !view.open && !view.confirm && !active && !ending) {
      const minutes = Number(button.dataset.minutes);
      if (!deps.canSubmit()) refuseTap(entry.id);
      else if (!allowanceAvailable(entry, action)) refuseTap(entry.id, `${action === 'skip' ? 'Extra 60 min' : 'Schedule extra time'} is no longer available. Nothing was sent.`);
      else if (action === 'skip' || EXTRA_MINUTES.includes(minutes)) void submit({ personId: entry.id, mode: action, minutes });
    }
  });

  /** A tap on this child's card did not count, for a reason the page found. */
  const sayFor = (personId, text) => { if (active || ending) return; say(personId, text, { error: true, quiet: true }); render(); };

  return { render, say: sayFor };
}
