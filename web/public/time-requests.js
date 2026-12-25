// Parent-side time requests and child request links. All dynamic text is rendered with textContent.
import { plainReason, routerRefusal } from './router-refusals.js';

const MESSAGES = {
  schedule_override_unsupported: 'Not supported yet: schedules cannot be overridden, so the schedule still blocks access.',
  grant_ended: 'approved, but access was paused, so the extra time has ended.',
};
// Parent-friendly reasons for a grant that could not be applied. Unknown codes get the generic text; the raw code stays in data-code.
const FAILURE_TEXT = {
  approval_not_applied: 'the router change did not take effect',
  grant_not_applied: 'the router did not accept the change',
  grant_not_in_force: 'the time ran out before the router applied it',
  apply_failed: 'the router change did not complete',
};
const GENERIC_FAILURE = 'the router did not confirm it';
const failureText = (code) => (Object.hasOwn(FAILURE_TEXT, code) ? FAILURE_TEXT[code] : GENERIC_FAILURE);
const LESS_MINUTES = [15, 30];
const HISTORY_CAP = 8;
const CAP_MINUTES = 60;
const POLL_MS = 5000;
const STALE_MS = 30000; // same age limit as the status view: an older list no longer says how many are waiting
const clock = (epoch) => new Date(epoch * 1000).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key.startsWith('data-') || key.startsWith('aria-')) node.setAttribute(key, value);
    else node[key] = value;
  }
  node.append(...children);
  return node;
}

export function createTimeRequests({ session, people, observedAt = () => undefined, offline = () => false, end = async () => ({ sent: false, reason: 'Not available.' }),
  snapshot = () => null, beginTap = () => undefined, held = () => false, pressed = () => false }) {
  const root = document.querySelector('#time-requests');
  let seen = null; // the status this card was last drawn with
  let loadedAt = 0, failed = false; // when the list on screen was last answered, and whether the last read failed
  let disabled = false, key = '', data = null, notice = '', readError = '', link = null, drawn = '', timer = null, wantFocus = '', homeOpen = false;
  const opened = new Set(); // request ids whose 'Other amounts' disclosure is open, so a poll redraw does not fold it
  const busy = new Map(); // request id or person id -> 'grant' | 'decline' | 'end'; a control is disabled while its entry exists
  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const sessionKey = () => { const current = session(); return current ? `${current.actor.id}:${current.csrfToken}` : ''; };
  const clearAll = () => { delete root.dataset.waiting; loadedAt = 0; failed = false; data = null; link = null; homeOpen = false; notice = ''; readError = ''; drawn = ''; wantFocus = ''; busy.clear(); opened.clear(); root.replaceChildren(); root.hidden = true; };

  const nameOf = (id) => people().find((person) => person.id === id)?.name ?? id;
  async function call(path, body) {
    const current = session();
    if (!current) throw new Error('You are signed out.');
    const response = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-CSRF-Token': current.csrfToken },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(12000),
    });
    const result = await response.json();
    if (!response.ok) { const error = new Error(result.error?.message ?? 'The request could not be completed.'); error.status = response.status; error.code = result.error?.code; throw error; }
    return result;
  }
  // "N waiting" counts only what GET /time-requests just answered: that route is a 404 for anyone who may not decide (the same rule that hides
  // their time_request_pending alerts), so they never get a count. Nothing is shown offline, after a failed read, or once the list is old.
  function publish() {
    const away = offline() || !navigator.onLine;
    if (away) loadedAt = 0; // after a gap the count returns with a new answer, not with the old list
    const age = Date.now() - loadedAt;
    const total = session() && data && !failed && !away && age >= 0 && age <= STALE_MS ? data.requests.filter((item) => item.state === 'pending').length : 0;
    if (!total) delete root.dataset.waiting; else root.dataset.waiting = String(total); // tabs.js reads this for the Home badge
    const line = root.querySelector('.waiting-count');
    if (line) { line.textContent = total ? `${total} waiting` : ''; line.hidden = !total; }
  }
  // Answers whether the list was read. A failed read is kept apart from `notice`, so it never replaces the outcome of an action.
  async function load() {
    if (!session() || !navigator.onLine) return;
    const asked = sessionKey(); // a response that arrives after the session changed belongs to someone else
    let result = null;
    try { result = await call('/time-requests'); }
    catch (error) {
      if (asked !== sessionKey()) return;
      // 404: this installation has time requests switched off. Stop polling and stay hidden.
      if (error.status === 404) { disabled = true; clearInterval(timer); timer = null; clearAll(); return; }
      readError = `The list could not be refreshed: ${plainReason(error)}`;
    }
    if (asked !== sessionKey()) return;
    failed = !result;
    if (result) readError = '';
    if (result) { data = result; loadedAt = Date.now(); }
    draw();
    publish();
    return Boolean(result);
  }
  // The card's own aria-live region announces results; nothing is written to the page-level status line.
  async function act(path, body, then, busyKey, kind, focus) {
    if (busy.has(busyKey)) return; // double-tap: the first request is still in flight
    const asked = sessionKey();
    notice = ''; wantFocus = focus;
    busy.set(busyKey, kind); draw(true);
    let result = null, failure = '';
    try { result = await call(path, body); }
    catch (error) { failure = error.status ? `The request failed: ${plainReason(error)}` : error.message; } // no status: no answer came, so nothing says that it failed
    if (asked !== sessionKey()) return; // the session changed in flight: touch neither the notice nor the one-time link
    if (failure) notice = failure; else then(result);
    await load(); // still busy: an app render meanwhile redraws the old list, which must not offer the decided action again
    if (asked !== sessionKey()) return;
    busy.delete(busyKey);
    draw(true);
    restoreFocus();
  }
  /**
   * Why End extra time is not offered, else ''. A pause replaces the one already there, so End is withheld over any recorded pause
   * and over one the service still owes back after the grant (it drops that on seeing a newer pause). The text never says whether
   * the child is blocked: a grant can lift a pause that stays recorded, and GET /people and GET /time-requests are read separately,
   * so neither proves it for the grant on screen. Nor does it advise a longer pause: the recorded one can be the one End just sent.
   */
  function pauseHeld(personId) {
    const person = people().find((entry) => entry.id === personId), who = nameOf(personId), at = observedAt() ?? nowSeconds();
    const live = (pause) => Boolean(pause) && (pause.until === 0 || pause.until > at);
    if (live(person?.effectiveManualPause) || live(person?.manualPause)) return `The last status read showed a pause for ${who}. A 15 minute pause would replace it, even a longer one, so End extra time is not offered. Use Home to change the pause.`;
    const owed = (data?.requests ?? []).some((item) => item.personId === personId && ['waiting', 'applying'].includes(item.repause));
    return owed ? `A pause is due to return for ${who} when this extra time ends. A 15 minute pause would cancel that, so End extra time is not offered. To end the extra time, pause until you resume on Home.` : '';
  }
  async function endGrant({ id, personId, allowanceUntil }) {
    if (busy.has(personId)) return;
    const tap = beginTap(seen);
    const asked = sessionKey(), who = nameOf(personId);
    busy.set(personId, 'end'); notice = ''; wantFocus = `end:${personId}`; draw(true);
    let result, refused = '', reread = false;
    // Runs on the status read just before sending: the grant may have ended, or a pause appeared, since the button was drawn.
    const refuse = () => {
      // Fail closed: the list on screen says nothing about now, so neither check below can be made from it.
      refused = !reread || failed ? `The latest time requests could not be read, so End extra time for ${who} was not checked. Nothing was sent.`
        : !data?.requests.some((item) => item.personId === personId && activeGrant(item))
        ? `Extra time for ${who} is no longer reported in force. Nothing was sent.`
        : !data.requests.some((item) => item.id === id && activeGrant(item) && item.allowanceUntil === allowanceUntil)
        ? `Extra time for ${who} changed after your tap. Nothing was sent. Review it and choose the action again.`
        : pauseHeld(personId) && `${pauseHeld(personId)} Nothing was sent.`;
      return refused || null;
    };
    // The list is read inside end(), which takes the page's one-tap turn first: a Home, bulk or schedule tap made during this read must not overtake this one. Grant and Decline do not take that turn.
    try { result = await end(personId, refuse, tap, async () => { reread = await load(); }); } catch (error) { result = { sent: false, reason: error.message }; }
    if (asked !== sessionKey()) return;
    notice = result?.sent ? `Pause requested for ${who}. Extra time is over only once this card says it ended.`
      : result?.unknown ? 'Outcome unknown. The pause may have been accepted, so extra time may or may not end. Refresh status before another action.'
      : refused || `Couldn't send the pause for ${who}. ${result?.reason ?? 'No reason was given.'} The extra time is still in force until this card says it ended.`;
    await load(); // still busy, as in act()
    if (asked !== sessionKey()) return;
    busy.delete(personId);
    draw(true);
    restoreFocus();
  }
  // After a tap redraws the card the tapped control is gone: put focus on the same request's next control, else the heading.
  function restoreFocus() {
    const wanted = wantFocus; wantFocus = '';
    const active = document.activeElement;
    if (!wanted || (active && active !== document.body && !root.contains(active))) return;
    const owner = wanted.slice(wanted.indexOf(':') + 1);
    const target = [...root.querySelectorAll('[data-focus]')].find((node) => node.dataset.focus === wanted && !node.disabled)
      ?? [...root.querySelectorAll('[data-request]')].find((node) => node.dataset.request === owner)?.querySelector('button:not(:disabled)')
      ?? root.querySelector('#time-requests-title');
    target?.focus();
  }
  function grantButton(item, who, minutes, primary, inFlight) {
    return el('button', { class: `button ${primary ? 'primary' : 'secondary'}`, type: 'button', disabled: Boolean(inFlight), 'data-focus': `grant:${item.id}`, 'aria-label': `Grant ${minutes} minutes for ${who}`,
      onclick: () => void act(`/time-requests/${item.id}/approve`, { minutes }, (result) => {
        notice = result.request.state === 'unsupported' ? MESSAGES.schedule_override_unsupported : '';
      }, item.id, 'grant', `grant:${item.id}`) }, `Grant ${minutes} min`);
  }
  // The minutes a parent last chose for this child, from the server's own history (grantedMinutes), so nothing is stored in the browser.
  // Never above what the child asked for or the cap, and only a known option; otherwise the requested amount stays the default.
  function defaultMinutes(item, asked) {
    const last = (data?.requests ?? []).filter((other) => other.personId === item.personId && other.id !== item.id && other.state === 'approved' && Number.isInteger(other.grantedMinutes) && other.grantedMinutes > 0)
      .sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0))[0]?.grantedMinutes;
    return last && last <= asked && [asked, ...LESS_MINUTES].includes(last) ? last : asked;
  }
  function requestCard(item) {
    const who = nameOf(item.personId), asked = Math.min(item.minutes, CAP_MINUTES), inFlight = busy.get(item.id), minutes = defaultMinutes(item, asked);
    const grant = grantButton(item, who, minutes, true, inFlight);
    const decline = el('button', { class: 'button secondary', type: 'button', disabled: Boolean(inFlight), 'data-focus': `decline:${item.id}`, 'aria-label': `Decline request from ${who}`,
      onclick: () => void act(`/time-requests/${item.id}/decline`, {}, () => { notice = 'Request declined.'; }, item.id, 'decline', `decline:${item.id}`) }, 'Decline');
    const other = [asked, ...LESS_MINUTES].filter((value) => value <= asked && value !== minutes).sort((a, b) => b - a);
    const lessGroup = other.length ? el('details', { class: 'grant-other', 'data-grant-less': item.id, open: opened.has(item.id), ontoggle: (event) => { if (event.target.open) opened.add(item.id); else opened.delete(item.id); } },
      el('summary', {}, 'Other amounts'),
      el('div', { class: 'person-controls', role: 'group', 'aria-label': `Other amounts of time for ${who}` }, ...other.map((value) => grantButton(item, who, value, false, inFlight)))) : null;
    return el('li', { class: 'time-request', 'data-request': item.id },
      el('strong', {}, `${who} asks for ${item.minutes} minutes`),
      el('span', { class: 'reason-detail' }, item.reason ? `“${item.reason}”` : 'No reason given'),
      el('span', { class: 'reason-detail' }, `Expires at ${clock(item.expiresAt)}`),
      ...(inFlight ? [el('span', { class: 'reason-detail' }, inFlight === 'grant' ? 'Applying…' : 'Declining…')] : []),
      el('div', { class: 'person-controls' }, grant, decline),
      ...(lessGroup ? [lessGroup] : []));
  }
  const activeGrant = (item) => item.state === 'approved' && !item.code && item.allowanceUntil !== null && item.allowanceUntil > nowSeconds();
  function resolvedText(item) {
    const who = nameOf(item.personId), by = item.decidedBy ? ` by ${item.decidedBy}` : '';
    if (item.state === 'approved' && item.code === 'grant_ended') return `${who}: ${MESSAGES.grant_ended}`;
    if (activeGrant(item)) return `${who}: Granted until ${clock(item.allowanceUntil)}${by}.`;
    if (item.state === 'approved') return `${who}: extra time ended at ${clock(item.allowanceUntil)}${by}.`;
    if (item.state === 'approving') return `${who}: Applying… waiting for the router to confirm. Not granted yet.`;
    const refusal = item.state === 'apply_failed' ? routerRefusal({ state: 'failed', error: item.refusal }) : null; // the router's own reason, when recorded
    if (refusal) return `${who}: Couldn't apply. ${refusal} No extra time was confirmed.`;
    if (item.state === 'apply_failed') return `${who}: Couldn't apply (${failureText(item.code)}). No extra time was confirmed.`;
    if (item.state === 'declined') return `${who}: declined${by}.`;
    if (item.state === 'expired') return `${who}: expired unanswered.`;
    if (item.state === 'cancelled') return `${who}: cancelled when the link was turned off.`;
    return `${who}: ${(Object.hasOwn(MESSAGES, item.code) ? MESSAGES[item.code] : null) ?? `could not be completed (${failureText(item.code)})`}.`;
  }
  function historyRow(item) {
    const props = item.code ? { 'data-code': item.code } : {};
    if (!activeGrant(item)) return el('li', props, resolvedText(item));
    const who = nameOf(item.personId), ending = busy.get(item.personId) === 'end', held = ending ? '' : pauseHeld(item.personId);
    if (held) return el('li', props, resolvedText(item), el('span', { class: 'reason-detail' }, held));
    const help = `end-help-${item.id}`;
    return el('li', props, resolvedText(item), el('span', { class: 'reason-detail', id: help }, `End extra time pauses ${who} for 15 minutes. After that the schedule applies again.`),
      el('button', { class: 'button secondary', type: 'button', disabled: busy.has(item.personId), 'data-focus': `end:${item.personId}`, 'aria-label': `End extra time for ${who}`, 'aria-describedby': help,
        onclick: () => void endGrant(item) }, ending ? 'Ending…' : 'End extra time'));
  }
  // The redraw below destroys the tapped button: keep focus on its replacement (the details open state is kept in homeOpen).
  async function copyLink(url, id) {
    const asked = sessionKey();
    try { await navigator.clipboard.writeText(url); notice = 'Link copied. It is not shown again after you leave this screen.'; }
    catch { notice = 'Could not copy. Press and hold the link above to select it.'; }
    if (asked !== sessionKey()) return;
    wantFocus = `link-copy:${id}`; draw(true); restoreFocus();
  }
  async function shareLink(url, who, id) {
    const asked = sessionKey();
    try { await navigator.share({ title: 'Ask for more time', text: `Link for ${who} to ask for more time`, url }); }
    catch (error) {
      if (error?.name === 'AbortError' || asked !== sessionKey()) return;
      notice = 'Could not open sharing. Copy the link instead.'; wantFocus = `link-share:${id}`; draw(true); restoreFocus();
    }
  }
  /** Shown once at issue time: copy and share only (no QR), plus manual add-to-home-screen steps. */
  function issuedLink(id) {
    const who = nameOf(id), url = link.url;
    const actions = [el('button', { class: 'button primary', type: 'button', 'data-link-copy': id, 'data-focus': `link-copy:${id}`, 'aria-label': `Copy request link for ${who}`, onclick: () => void copyLink(url, id) }, 'Copy link')];
    if (typeof navigator.share === 'function') actions.push(el('button', { class: 'button secondary', type: 'button', 'data-link-share': id, 'data-focus': `link-share:${id}`, 'aria-label': `Share request link for ${who}`, onclick: () => void shareLink(url, who, id) }, 'Share'));
    return el('div', { class: 'request-link-issued' },
      el('label', {}, 'Share this link with the child. It is shown once.', el('input', { type: 'text', readOnly: true, value: url, 'aria-label': `Request link for ${who}` })),
      el('div', { class: 'person-controls' }, ...actions),
      el('details', { class: 'link-home-screen', open: homeOpen, ontoggle: (event) => { homeOpen = event.currentTarget.open; } },
        el('summary', {}, 'Put it on the child\u2019s home screen'),
        el('p', { class: 'fine-print' }, 'This cannot be done automatically. On the child\u2019s device, open the link, then:'),
        el('ul', { class: 'fine-print' },
          el('li', {}, 'iPhone or iPad (Safari only): tap Share, then Add to Home Screen, then Add.'),
          el('li', {}, 'Android (Chrome): open the menu, then Add to Home screen.')),
        el('p', { class: 'fine-print' }, 'Anyone with the link can send requests for this child. Send it privately and use Turn off if it is shared by mistake.')));
  }
  function linkRow(entry) {
    const id = entry.personId, key = `link:${id}`, working = busy.has(key);
    const buttons = [el('button', { class: 'button secondary', type: 'button', disabled: working, 'data-focus': `link:${id}`, 'aria-label': `${entry.active ? 'Replace' : 'Create'} request link for ${nameOf(id)}`,
      onclick: () => void act(`/people/${id}/request-link`, {}, (result) => { link = { personId: id, url: `${location.origin}${result.path}` }; homeOpen = false; }, key, 'link', `link:${id}`) }, entry.active ? 'Replace link' : 'Create link')];
    if (entry.active) buttons.push(el('button', { class: 'button secondary', type: 'button', disabled: working, 'data-focus': `link-off:${id}`, 'aria-label': `Turn off request link for ${nameOf(id)}`,
      onclick: () => void act(`/people/${id}/request-link/revoke`, {}, () => { if (link?.personId === id) link = null; notice = 'Request link turned off.'; }, key, 'link', `link-off:${id}`) }, 'Turn off'));
    const row = el('li', { class: 'request-link', 'data-link': id }, el('span', {}, `${nameOf(id)}: ${entry.active ? 'link active' : 'no link'}`), ...buttons);
    if (link?.personId === id) row.append(issuedLink(id));
    return row;
  }
  function draw(force = false) {
    if (!session() || !data) { clearAll(); return; }
    // Grants still in force are pinned above the cap so newer rows can never hide their End button.
    const pending = data.requests.filter((item) => item.state === 'pending'), settled = data.requests.filter((item) => item.state !== 'pending');
    const pinned = settled.filter(activeGrant), others = settled.filter((item) => !activeGrant(item));
    const resolved = [...pinned, ...others.slice(0, Math.max(0, HISTORY_CAP - pinned.length))];
    const overdue = data.requests.filter((item) => item.repauseOverdue);
    const said = notice && readError ? `${notice} ${readError}` : notice || readError;
    const next = JSON.stringify([data, said, link, [...busy], people().map((person) => [person.id, person.name, pauseHeld(person.id)])]);
    const same = !force && next === drawn;
    if (!same && pressed()) return;
    if (!same || !held(root)) seen = snapshot();
    if (same) return;
    drawn = next;
    root.replaceChildren(
      el('h2', { id: 'time-requests-title', tabIndex: -1 }, 'Time requests'),
      el('p', { class: 'waiting-count', hidden: true }),
      el('p', { class: 'fine-print' }, 'Children ask through a private link. Approving ends a current pause for the time you choose, then restores it (if the service is down when time runs out, the child stays unblocked until it returns). Schedules cannot be overridden yet.'),
      ...overdue.map((item) => el('p', { class: 'notice error', role: 'alert' }, `${nameOf(item.personId)}: the approved time has ended but the pause is not restored yet${item.repauseError ? ` (${item.repauseError})` : ''}. The service keeps retrying; pause manually if needed.`)),
      el('p', { class: 'notice', role: 'status', 'aria-live': 'polite', hidden: !said }, said),
      el('p', { class: 'fine-print' }, 'Extra time is unverified on this router: it has not been proven on live hardware yet. A grant counts only once the router confirms it.'),
      pending.length ? el('ul', { class: 'time-request-list', 'aria-label': 'Pending time requests' }, ...pending.map(requestCard)) : el('p', {}, 'No pending requests. A notification may be about something else: ', el('a', { href: '#alerts' }, 'Open Alerts'), '.'),
      ...(resolved.length ? [el('ul', { class: 'time-request-history', 'aria-label': 'Recent requests' }, ...resolved.map(historyRow))] : []),
      el('h3', {}, 'Request links'),
      el('ul', { class: 'request-links' }, ...data.links.map(linkRow)),
    );
    root.hidden = false;
    publish();
  }
  function update() {
    const next = sessionKey();
    if (next !== key) { key = next; disabled = false; clearAll(); if (next) void load(); }
    if (next && data) draw(); // the list can arrive before the people do: names replace ids as soon as they load (draw skips no-op redraws)
    publish();
    if (next && !timer && !disabled) timer = setInterval(() => { publish(); if (!document.hidden && !root.contains(document.activeElement?.closest('input'))) void load(); }, POLL_MS);
    if (!next && timer) { clearInterval(timer); timer = null; }
  }
  return { update, say: (text) => { notice = text; draw(); } };
}
