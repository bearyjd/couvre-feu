// Passkeys and parent accounts. Every change asks for a fresh passkey confirmation (step-up) bound to that exact change.
// All dynamic text is rendered with textContent.
import { getPasskey } from './auth-client.js';
import { plainReason } from './router-refusals.js';

const when = (epoch) => epoch ? new Date(epoch * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never';

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key.startsWith('data-') || key.startsWith('aria-') || key === 'for') node.setAttribute(key, value);
    else node[key] = value;
  }
  node.append(...children);
  return node;
}

const LOST = 'No usable answer came back. The change may have been made: check the list below before you try again.';
const NOTES = {
  loading: 'Loading the list of children. An account can be created once it is here.',
  failed: 'The list of children could not be loaded, so no account can be created now. Refresh the status to try again.',
  empty: 'There are no children yet. Every account needs at least one, so add a child first.',
  unticked: 'Tick at least one child first. Nothing was sent.',
};

/**
 * The Add a parent form. It stays in the page for the whole session and is changed in place, so a status read never drops what was typed or
 * chosen. When the viewer's own children change, app.js hides every panel until the new list is here, and the browser drops the focus: the
 * form gives it back with the list, unless it has gone elsewhere. Keys pressed while the form is hidden are lost.
 * `show` takes the list of children as last read: {list: [{id, name}] | null, failed}. Rule for the ticks: the first list a form gets is
 * ticked; a child that joins later is added unticked and named, so nobody is granted a child the parent has not ticked.
 */
function createParentForm(submit) {
  const rows = new Map(); // child id -> {label, input, text, added}
  let state = 'loading', first = true, refused = false, sending = false;
  let hiddenFocus = null; // the field, box or button that had the focus when the form was hidden
  const note = el('p', { id: 'new-account-scope-note', class: 'fine-print', 'data-scope-note': '', 'aria-live': 'polite' });
  const choices = el('div');
  const button = el('button', { class: 'button primary', type: 'submit', 'aria-describedby': note.id }, 'Create account');
  const name = el('input', { id: 'new-account-name', name: 'displayName', required: true, maxLength: 64, autocomplete: 'off' });
  const role = el('select', { id: 'new-account-role', name: 'role' }, el('option', { value: 'parent' }, 'Parent'), el('option', { value: 'admin' }, 'Admin'));
  const form = el('form', { class: 'account-form' },
    el('label', { for: name.id }, 'New parent name'), name, el('label', { for: role.id }, 'Role'), role,
    el('fieldset', {}, el('legend', {}, 'People this account may see'), choices, note), button);
  const ticked = () => [...rows].filter(([, row]) => row.input.checked).map(([id]) => id).sort();

  function say() {
    const added = [...rows.values()].filter((row) => row.added).map((row) => row.text.textContent);
    const text = NOTES[state] ?? (refused ? NOTES.unticked : added.length ? `New in this list and not ticked: ${added.join(', ')}. Tick a name if this account may see it.` : '');
    if (note.textContent !== text) note.textContent = text;
    // Not `disabled`: that would drop the keyboard focus. The submit handler checks the same thing.
    button.setAttribute('aria-disabled', String(sending || state !== 'ready'));
  }
  function add({ id, name: child }) {
    const input = el('input', { type: 'checkbox', name: 'person', value: id, checked: first }), text = el('span', {}, child);
    const row = { label: el('label', { class: 'alert-preference' }, input, text), input, text, added: !first };
    input.addEventListener('change', () => { row.added = false; refused = false; say(); });
    rows.set(id, row); choices.append(row.label);
  }
  function drop(id) {
    const { label, input } = rows.get(id), focused = input === document.activeElement;
    rows.delete(id); label.remove();
    const next = choices.querySelector('input') ?? name;
    if (input === hiddenFocus) hiddenFocus = next;
    if (focused) next.focus({ preventScroll: true });
  }
  /** Called in the same step in which app.js hides or shows the panels: the browser drops the focus of a hidden field only a moment later. */
  function keepFocus(known) {
    const active = document.activeElement, visible = form.getClientRects().length > 0;
    if (!known) { if (!visible && form.contains(active)) hiddenFocus = active; return; }
    if (hiddenFocus && visible && active === document.body) hiddenFocus.focus(); // scrolls to it: the page went back to its top meanwhile
    hiddenFocus = null;
  }
  function show({ list, failed }) {
    // No list: the choices already there stay on screen but cannot be sent.
    state = !list ? failed ? 'failed' : 'loading' : list.length ? 'ready' : 'empty';
    if (list) {
      const ids = new Set(list.map((child) => child.id));
      for (const id of [...rows.keys()]) if (!ids.has(id)) drop(id);
      for (const child of list) {
        const row = rows.get(child.id);
        if (!row) add(child);
        else if (row.text.textContent !== child.name) row.text.textContent = child.name;
      }
      first = false;
    }
    say();
    keepFocus(Boolean(list));
  }
  /** After an account was created: an empty form with every child ticked again, as a new one starts. */
  function clear() {
    name.value = ''; role.value = 'parent'; refused = false;
    for (const row of rows.values()) { row.input.checked = true; row.added = false; }
    say();
  }
  // The browser sends `submit` after the click has gone through the whole page, and a list that waited for the release is drawn in between
  // (endPress in app.js). So the choices are read at the click, which Enter in a field gives too.
  const chosen = () => ({ ready: !sending && state === 'ready', displayName: name.value.trim(), role: role.value, personIds: ticked() });
  let tap = null;
  button.addEventListener('click', () => { tap = chosen(); });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const { ready, ...params } = tap ?? chosen();
    tap = null;
    if (!ready) return; // the note or the panel's notice says why
    refused = !params.personIds.length; say();
    if (!refused) submit(params); // the passkey and the change both use exactly this
  });
  say();
  return { form, show, clear, sending(value) { sending = value; say(); } };
}

export function createAccounts({ session, children, held, pressed }) {
  const root = document.querySelector('#accounts-panel');
  let key = '', mine = null, accounts = null, notice = '', token = null, busy = false;
  let adder = null, stale = false; // the Add a parent form; a redraw that had to wait

  async function call(path, body) {
    let response, result;
    try {
      response = await fetch(path, {
        method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-CSRF-Token': session().csrfToken },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(130000),
      });
      result = await response.json();
    } catch { throw Object.assign(new Error('Couvre-feu did not answer.'), { lost: true }); }
    if (!response.ok) throw Object.assign(new Error(result.error?.message ?? 'The request could not be completed.'), { status: response.status, code: result.error?.code });
    return result;
  }
  async function load() {
    if (!session()) return;
    try {
      mine = (await call('/account/passkeys')).passkeys;
      accounts = session().actor.role === 'admin' ? (await call('/admin/accounts')).accounts : null;
    } catch (error) {
      // Session expiry is the status view's job; this panel only hides itself.
      if (error.status === 401) { mine = null; accounts = null; draw(); return; }
      notice = [notice, `The list could not be refreshed: ${plainReason(error)}`].filter(Boolean).join(' '); // after a change: what became of it stays
    }
    draw();
  }
  /** Fresh passkey confirmation for one exact change, then the change itself. */
  async function confirmed(action, target, params, path, done) {
    if (busy) return;
    busy = true; notice = 'Confirm with your passkey to continue.'; token = null; draw();
    let posted = false;
    try {
      const start = await call('/step-up/options', { action, target, params });
      const response = await getPasskey(start.options);
      posted = true;
      const result = await call(path, { ...params, stepUp: { challengeId: start.challengeId, response } });
      notice = done(result) ?? '';
    } catch (error) {
      notice = error.name === 'NotAllowedError' ? 'Passkey confirmation was cancelled. Nothing changed.'
        : posted && (error.lost || error.status >= 500) ? LOST : error.lost ? `${error.message} Nothing changed.` : plainReason(error);
    }
    busy = false;
    await load();
  }
  const name = (passkey) => passkey.label || 'Passkey';
  function ownRow(passkey) {
    return el('li', { class: 'passkey-row', 'data-passkey': passkey.id },
      el('span', {}, `${name(passkey)}${passkey.current ? ' · this device' : ''}`),
      el('span', { class: 'fine-print' }, passkey.state === 'pending' ? `Waiting for approval · added ${when(passkey.createdAt)} · pairing code ${passkey.pairingCode}` : `Added ${when(passkey.createdAt)} · last used ${when(passkey.lastUsedAt)}`),
      el('button', { class: 'button secondary', type: 'button', disabled: busy, 'aria-label': `Remove my passkey ${name(passkey)}${passkey.current ? ' (this device)' : ''}`,
        onclick: () => void confirmed('own_passkey_revoke', passkey.id, {}, `/account/passkeys/${passkey.id}/revoke`, () => passkey.current ? 'This device’s passkey was removed.' : 'Passkey removed.') }, 'Remove'));
  }
  function accountCard(account) {
    const who = account.displayName;
    const passkeys = account.passkeys.map((passkey) => el('li', { class: 'passkey-row', 'data-passkey': passkey.id },
      el('span', {}, passkey.state === 'pending' ? `${name(passkey)} · pending · added ${when(passkey.createdAt)} · pairing code ` : `${name(passkey)} · last used ${when(passkey.lastUsedAt)}`,
        ...(passkey.state === 'pending' ? [el('strong', { class: 'pairing-code' }, passkey.pairingCode)] : [])),
      ...(passkey.state === 'pending' ? [el('button', { class: 'button primary', type: 'button', disabled: busy, 'aria-label': `Approve passkey with pairing code ${passkey.pairingCode} for ${who}`,
        onclick: () => void confirmed('passkey_approve', passkey.id, {}, `/admin/passkeys/${passkey.id}/approve`, () => `Approved the device for ${who}.`) }, 'Approve')] : []),
      el('button', { class: 'button secondary', type: 'button', disabled: busy, 'aria-label': `Remove passkey ${name(passkey)} of ${who}`,
        onclick: () => void confirmed('passkey_revoke', passkey.id, {}, `/admin/passkeys/${passkey.id}/revoke`, () => `Removed a passkey of ${who}; its sessions ended.`) }, passkey.state === 'pending' ? 'Reject' : 'Remove')));
    const card = el('li', { class: 'account-card', 'data-account': account.id },
      el('strong', {}, who), el('span', { class: 'fine-print' }, `${account.role}${account.active ? '' : ' · disabled'} · ${account.passkeys.length} passkey${account.passkeys.length === 1 ? '' : 's'}`),
      el('ul', { class: 'passkey-list', 'aria-label': `Passkeys of ${who}` }, ...passkeys),
      el('div', { class: 'person-controls' },
        el('button', { class: 'button secondary', type: 'button', disabled: busy || !account.active, 'aria-label': `Create add-device token for ${who}`,
          onclick: () => void confirmed('token_issue', account.id, { label: '' }, `/admin/accounts/${account.id}/tokens`, (result) => { token = { accountId: account.id, value: result.token, expiresAt: result.expiresAt }; return `Token for ${who} created.`; }) }, 'Add a device'),
        el('button', { class: 'button secondary', type: 'button', disabled: busy, 'aria-label': `Make ${who} ${account.role === 'admin' ? 'a parent' : 'an admin'}`,
          onclick: () => void confirmed('account_role', account.id, { role: account.role === 'admin' ? 'parent' : 'admin' }, `/admin/accounts/${account.id}/role`, () => `${who} is now ${account.role === 'admin' ? 'a parent' : 'an admin'}.`) }, account.role === 'admin' ? 'Make parent' : 'Make admin'),
        el('button', { class: 'button secondary', type: 'button', disabled: busy, 'aria-label': `${account.active ? 'Disable' : 'Enable'} ${who}`,
          onclick: () => void confirmed('account_active', account.id, { active: !account.active }, `/admin/accounts/${account.id}/active`, () => `${who} ${account.active ? 'disabled; every session ended' : 'enabled'}.`) }, account.active ? 'Disable' : 'Enable')));
    if (token?.accountId === account.id) {
      card.append(el('label', { class: 'token-once' }, `One-use token for ${who}. Shown once; expires at ${when(token.expiresAt)}. Enter it on the new device under “First visit”, then approve the pairing code shown there.`,
        el('input', { type: 'text', readOnly: true, value: token.value, 'aria-label': `Add-device token for ${who}` })));
    }
    return card;
  }
  const createParent = (params) => void confirmed('account_create', '', params, '/admin/accounts', (result) => {
    adder?.clear();
    return `Created ${result.account.displayName}. Use “Add a device” to enroll their first passkey.`;
  });
  function draw() {
    if (!session() || !mine) { root.hidden = true; root.replaceChildren(); adder = null; stale = false; return; }
    adder?.sending(busy);
    // Never replace a field that has the focus, or a button that is held down. The Add a parent form is not replaced, so it does not count.
    const active = document.activeElement;
    stale = pressed() || root.contains(active) && active.matches('input, select') && !adder?.form.contains(active);
    if (stale) return;
    const above = [
      el('h2', { id: 'accounts-title' }, 'Devices and accounts'),
      el('button', { class: 'button secondary', type: 'button', disabled: busy, onclick: () => { notice = ''; void load(); } }, 'Refresh devices'),
      el('p', { class: 'notice', role: 'status', hidden: !notice }, notice),
      el('h3', {}, 'Your passkeys'),
      el('ul', { class: 'passkey-list', 'aria-label': 'Your passkeys' }, ...mine.map(ownRow)),
      ...(accounts ? [
        el('h3', {}, 'Parent accounts'),
        el('p', { class: 'fine-print' }, 'There is no limit on parent accounts or devices. New devices wait for your approval: compare the pairing code shown on the device before approving.'),
        el('ul', { class: 'account-list', 'aria-label': 'Parent accounts' }, ...accounts.map(accountCard)),
        el('h3', {}, 'Add a parent'),
      ] : [])];
    if (accounts && !adder) { adder = createParentForm(createParent); adder.show(children()); }
    // The form itself never leaves the page: moving it would drop the focus.
    for (const node of [...root.childNodes]) if (node !== adder?.form) node.remove();
    root.prepend(...above);
    if (adder && !adder.form.isConnected) root.append(adder.form);
    root.hidden = false;
  }
  function update() {
    const current = session(), next = current ? `${current.actor.id}:${current.actor.role}:${current.csrfToken}` : '';
    if (next !== key) { key = next; mine = null; accounts = null; notice = ''; token = null; draw(); if (next) void load(); return; }
    // While something is held down the choices stay as they are: what is sent is what the parent saw when pressing.
    if (adder && !held(root) && !pressed()) adder.show(children());
    if (stale) draw();
  }
  return { update };
}
