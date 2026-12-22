// OS controls: per child, how many added devices have a hand record of their OS control, and a form to write one record.
// The records are what a parent typed. Nothing here checks a device, and a device with no record is unknown, never a zero.
// The service returns counts only, so the form cannot show what is saved for a device: it starts empty and says so.
// The panel exists only while GET /people says osControls is on. Nothing is persisted, it is emptied offline and on a session change,
// and all text is set with textContent.
const INTRO = 'You enter these records by hand after looking at the device. They are not checked against the device, and nothing here changes the device or the router.';
const FORM_NOTE = 'Saving replaces any earlier record for the device. For privacy the service returns counts only, so this form does not show what is already recorded.';
const FIELDS = ['devices', 'recorded', 'notRecorded', 'stale', 'noOsControl', 'installApprovalOn', 'dnsLocked', 'gaps'];
const CONTROLS = [['family_link', 'Google Family Link'], ['screen_time', 'Apple Screen Time'], ['family_safety', 'Microsoft Family Safety'], ['console', 'Console parental controls'], ['none', 'No OS control']];
const PLATFORMS = [['android', 'Android'], ['ios', 'iPhone or iPad'], ['windows', 'Windows'], ['macos', 'Mac'], ['chromeos', 'Chromebook'], ['console', 'Game console'], ['other', 'Other']];
const SWITCH = [['true', 'On'], ['false', 'Off']];
const REFUSED = { device_not_found: 'Not saved: this device can no longer be recorded here.' };
const NOT_SAVED = 'Not saved. Refresh the status and try again.';
const NO_ANSWER = 'The service gave no clear answer, so it is not known whether the record was saved. Check the counts, or save it again.';

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key.startsWith('data-') || key.startsWith('aria-') || key === 'role') node.setAttribute(key, value);
    else node[key] = value;
  }
  node.append(...children);
  return node;
}
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const usable = (body) => Boolean(body) && Number.isSafeInteger(body.generatedAt) && Array.isArray(body.children) && body.children.every((child) =>
  typeof child?.personId === 'string' && FIELDS.every((name) => isCount(child[name])) && CONTROLS.every(([name]) => isCount(child.byControl?.[name])));

function childRows(child) {
  const row = (name, text) => el('p', { 'data-row': name, textContent: text });
  if (child.devices === 0) return [row('devices', 'No device added')];
  const some = (name, label) => (child[name] > 0 ? [row(name, `${label}: ${child[name]}`)] : []);
  return [
    row('devices', `${child.devices} ${child.devices === 1 ? 'device' : 'devices'}`),
    // Every count below is out of the recorded devices only: with none recorded there is nothing to count.
    ...(child.recorded === 0 ? [] : [
      row('recorded', `Recorded by hand: ${child.recorded} of ${child.devices}`),
      ...CONTROLS.filter(([name]) => child.byControl[name] > 0).map(([name, label]) => row(name, `${label}: ${child.byControl[name]}`)),
      row('installApprovalOn', `Install approval recorded as on: ${child.installApprovalOn} of ${child.recorded} recorded`),
      row('dnsLocked', `DNS lock recorded as on: ${child.dnsLocked} of ${child.recorded} recorded`),
    ]),
    ...some('notRecorded', 'Not recorded, so unknown'),
    ...some('stale', 'Recorded more than 90 days ago'),
    ...(child.recorded === 0 ? [] : some('gaps', 'Needs a look')),
  ];
}

export function createOsControls({ session, people, offline, version }) {
  const root = document.querySelector('#os-controls-panel');
  let key = '', epoch = 0, reads = 0, loading = false, asked = null, data = null, failed = false, drawn = '';
  let view = null, listed = '', saving = false;
  const sessionKey = () => { const current = session(); return current ? `${current.actor.id}:${current.csrfToken}` : ''; };
  // Forgets everything, entries included, and any request in flight: its answer belongs to an earlier session.
  function reset() {
    epoch++; reads++; loading = false; asked = null; data = null; failed = false; drawn = '';
    view = null; listed = ''; saving = false;
    root.replaceChildren(); root.hidden = true;
  }
  const offered = () => Boolean(key) && !offline() && people()?.osControls === true;

  const choices = (name, label, options) => {
    const select = el('select', { id: `os-controls-${name}`, name, required: true }, el('option', { value: '', textContent: 'Choose...' }), ...options.map(([value, text]) => el('option', { value, textContent: text })));
    return { select, node: el('div', { class: 'os-controls-field' }, el('label', { htmlFor: select.id, textContent: label }), select) };
  };
  // Built once per session. Later reads change only the counts and the device list, so a half-filled form survives a status poll.
  function build() {
    const counts = el('div'), status = el('p', { role: 'status', 'data-os-controls-status': '' });
    const fields = {
      device: choices('device', 'Device', []), platform: choices('platform', 'Platform', PLATFORMS), osControl: choices('osControl', 'OS control', CONTROLS),
      installApproval: choices('installApproval', 'Install approval', SWITCH), dnsLocked: choices('dnsLocked', 'DNS lock', SWITCH),
    };
    const button = el('button', { class: 'button secondary', type: 'submit', textContent: 'Save record' });
    const form = el('form', { class: 'os-controls-form', 'aria-labelledby': 'os-controls-form-title' },
      el('h3', { id: 'os-controls-form-title', textContent: 'Record a device' }), el('p', { class: 'fine-print', textContent: FORM_NOTE }),
      ...Object.values(fields).map(({ node }) => node), button);
    form.addEventListener('submit', (event) => { event.preventDefault(); void save(); });
    view = { counts, status, form, button, select: Object.fromEntries(Object.entries(fields).map(([name, { select }]) => [name, select])) };
    root.replaceChildren(el('h2', { id: 'os-controls-title', textContent: 'OS controls (entered by hand)' }), el('p', { class: 'fine-print', textContent: INTRO }), counts, form, status);
  }

  function drawDevices() {
    // A device being removed is refused by the service and left out of its counts.
    const groups = people().people.map((person) => ({ name: person.name, devices: person.devices.filter((device) => device.change !== 'removing').map(({ id, label }) => ({ id, label })) })).filter((group) => group.devices.length);
    const signature = JSON.stringify(groups);
    if (signature === listed) return;
    listed = signature;
    const { device } = view.select, chosen = device.value;
    device.replaceChildren(device.options[0], ...groups.map((group) => el('optgroup', { label: group.name }, ...group.devices.map(({ id, label }) => el('option', { value: id, textContent: label })))));
    device.value = groups.some((group) => group.devices.some(({ id }) => id === chosen)) ? chosen : '';
    view.form.hidden = groups.length === 0;
  }

  function draw() {
    if (!data && !failed) return;
    if (!view) build();
    drawDevices();
    const names = new Map(people().people.map((person) => [person.id, person.name]));
    const shown = data ? data.children.filter((child) => names.has(child.personId)) : [];
    // Redrawn only when what it says changes, so a status poll never disturbs a reader.
    const signature = JSON.stringify([failed, shown, shown.map((child) => names.get(child.personId))]);
    if (signature !== drawn) {
      drawn = signature;
      view.counts.replaceChildren(...(data
        ? shown.map((child) => el('div', { class: 'coverage-child', 'data-person': child.personId }, el('h3', { textContent: names.get(child.personId) }), ...childRows(child)))
        : [el('p', { role: 'status', textContent: 'The records could not be loaded, so what is recorded is unknown.' })]));
    }
    if (root.hidden) root.hidden = false;
  }

  async function load() {
    const mine = ++reads;
    loading = true; asked = version();
    let body = null, gone = false;
    try {
      const response = await fetch('/coverage/os-controls', { method: 'GET', credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(15000) });
      gone = response.status === 404;
      if (response.ok) body = await response.json();
    } catch { /* shown as not loaded */ }
    if (mine !== reads) return;
    loading = false;
    if (gone) { const at = asked; reset(); asked = at; return; } // turned off: stay quiet until the next status read
    data = usable(body) ? body : null; failed = data === null;
    draw();
  }

  async function save() {
    if (saving || !offered()) return;
    const mine = epoch, { select, status, button } = view, id = select.device.value, label = select.device.selectedOptions[0].textContent;
    const record = { platform: select.platform.value, osControl: select.osControl.value, installApproval: select.installApproval.value === 'true', dnsLocked: select.dnsLocked.value === 'true' };
    saving = true; button.setAttribute('aria-disabled', 'true'); status.textContent = 'Saving...';
    let text = NO_ANSWER, saved = false;
    try {
      const response = await fetch(`/coverage/os-controls/${encodeURIComponent(id)}`, { method: 'PUT', credentials: 'same-origin', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session().csrfToken }, body: JSON.stringify(record), signal: AbortSignal.timeout(15000) });
      const body = await response.json();
      if (response.ok && body?.ok === true) { saved = true; text = `Record saved for ${label}. It is what you entered, not checked against the device.`; }
      else if (response.status >= 400 && response.status < 500) { const code = body?.error?.code; text = Object.hasOwn(REFUSED, code) ? REFUSED[code] : NOT_SAVED; }
    } catch { /* no usable answer: the outcome is unknown */ }
    if (mine !== epoch) return;
    saving = false; button.removeAttribute('aria-disabled'); status.textContent = text;
    // Emptied so that the entries on screen are never taken for what the service holds.
    if (saved) view.form.reset();
    // A read already in flight can predate the write: this one replaces it.
    void load();
  }

  function update() {
    const next = sessionKey();
    if (next !== key) { key = next; reset(); }
    if (!offered()) { if (loading || asked !== null || data || failed) reset(); return; }
    draw();
    if (!loading && asked !== version()) void load();
  }
  return { update };
}
