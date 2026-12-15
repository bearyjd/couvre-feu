// Device coverage: per child, how many added devices the router lists and how many had traffic counted between counter reads in the last day.
// Counts only. A device whose counter did not rise is not counted, and one that could not be measured is said so.
// The panel exists only while GET /people says deviceCoverage is on. Nothing is persisted, it is emptied offline and on a session
// change, and all text is set with textContent. A counter that was never read is said so, never shown as a zero.
const LIMITS = "Counts only devices added to a child. Mobile data, hotspots, guest Wi-Fi and VPNs are not covered. Download counting is IPv4 only and can undercount. In the router's rules is what the router reports, not a test of blocking. Unverified on this router.";
const FIELDS = ['devices', 'inRouterRules', 'notInRouterRules', 'unknown', 'countedLastDay', 'unmeasuredLastDay', 'changingAddress'];
const EXCEPTIONS = [['notInRouterRules', "Not in the router's rules"], ['unknown', 'Router status unknown'], ['changingAddress', 'Using a changing Wi-Fi address']];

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
const usable = (body) => Boolean(body) && Number.isSafeInteger(body.generatedAt) && (body.countersReadAt === null || Number.isSafeInteger(body.countersReadAt))
  && Array.isArray(body.children) && body.children.every((child) => typeof child?.personId === 'string' && FIELDS.every((name) => Number.isSafeInteger(child[name]) && child[name] >= 0));
const when = (epoch) => new Date(epoch * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function childRows(child, counted) {
  const row = (name, text) => el('p', { 'data-row': name, textContent: text });
  if (child.devices === 0) return [row('devices', 'No device added')];
  // With no device counted or measured, "0 of N" would claim more than is known. The count covers the reads only, not the whole day.
  const unmeasured = child.unmeasuredLastDay;
  const traffic = unmeasured >= child.devices
    ? [row('countedLastDay', 'Traffic in the last day could not be measured')]
    : [row('countedLastDay', `Traffic counted between reads in the last day: ${child.countedLastDay} of ${child.devices}`),
      ...(unmeasured > 0 ? [row('unmeasuredLastDay', `Traffic could not be measured: ${unmeasured}`)] : [])];
  return [
    row('devices', `${child.devices} ${child.devices === 1 ? 'device' : 'devices'}`),
    ...(child.inRouterRules === null ? [] : [row('inRouterRules', `In the router's rules: ${child.inRouterRules} of ${child.devices}`)]),
    ...(counted ? traffic : []),
    ...EXCEPTIONS.filter(([name]) => child[name] > 0).map(([name, label]) => row(name, `${label}: ${child[name]}`)),
  ];
}

// What the router's rules hold is a present-tense claim: once the status on screen is out of date they are unknown, as the server
// itself answers for an observation that is not fresh.
// No "0 of N" row then either: that would read as a count of the rules.
const asUnknown = (child) => ({ ...child, inRouterRules: null, notInRouterRules: 0, unknown: child.devices });

export function createCoverage({ session, people, offline, version, stale }) {
  const root = document.querySelector('#coverage-panel');
  let key = '', epoch = 0, loading = false, asked = null, data = null, failed = false, drawn = '';
  // outdated: the counts in hand were on screen with an out-of-date status, so only a new read may state the router's rules again.
  let outdated = false, wasStale = false;
  const sessionKey = () => { const current = session(); return current ? `${current.actor.id}:${current.csrfToken}` : ''; };
  // Forgets everything, including a request in flight: its answer belongs to an earlier session or status.
  function reset() {
    epoch++; loading = false; asked = null; data = null; failed = false; drawn = '';
    outdated = false; wasStale = false;
    root.replaceChildren(); root.hidden = true;
  }
  const offered = () => Boolean(key) && !offline() && people()?.deviceCoverage === true;

  function draw() {
    if (!data && !failed) return;
    if (stale()) outdated = true;
    const names = new Map(people().people.map((person) => [person.id, person.name]));
    const shown = data ? data.children.filter((child) => names.has(child.personId)).map((child) => outdated ? asUnknown(child) : child) : [];
    // Redrawn only when what it says changes, so a status poll never disturbs a reader.
    const signature = JSON.stringify([failed, outdated && data?.generatedAt, data?.countersReadAt, shown, shown.map((child) => names.get(child.personId))]);
    if (signature === drawn) return;
    drawn = signature;
    const view = [el('h2', { id: 'coverage-title', textContent: 'Device coverage' })];
    if (data) {
      const counted = data.countersReadAt !== null;
      view.push(el('p', { class: 'fine-print', 'data-counters': '', textContent: counted ? `Traffic counters last read ${when(data.countersReadAt)}` : 'Traffic counters have not been read' }));
      if (outdated) view.push(el('p', { 'data-stale': '', textContent: `Out of date: counts from ${when(data.generatedAt)}. The router's rules are unknown until the status is refreshed.` }));
      view.push(...shown.map((child) => el('div', { class: 'coverage-child', 'data-person': child.personId },
        el('h3', { textContent: names.get(child.personId) }), ...childRows(child, counted))));
    } else {
      view.push(el('p', { role: 'status', textContent: 'Device coverage could not be loaded.' }));
    }
    view.push(el('p', { class: 'fine-print', 'data-limits': '', textContent: LIMITS }));
    root.replaceChildren(...view);
    root.hidden = false;
  }

  // Each new status read asks again, so the counts are never older than the status shown beside them.
  async function load() {
    const mine = epoch;
    loading = true; asked = version();
    let body = null, gone = false;
    try {
      const response = await fetch('/coverage', { method: 'GET', credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(15000) });
      gone = response.status === 404;
      if (response.ok) body = await response.json();
    } catch { /* shown as not loaded */ }
    if (mine !== epoch) return;
    loading = false;
    if (gone) { data = null; failed = false; drawn = ''; root.replaceChildren(); root.hidden = true; return; }
    data = usable(body) ? body : null; failed = data === null; outdated = false;
    draw();
  }

  function update() {
    const next = sessionKey();
    if (next !== key) { key = next; reset(); }
    // tick() calls this every second: with nothing asked for or held there is nothing to forget, and writing `hidden` again would
    // wake the tabs' observer each time. Held counts can outlive `asked`: a read in flight can answer after it was cleared.
    if (!offered()) { if (loading || asked !== null || data || failed) reset(); return; }
    // A status that is current again always gets its own read, even when its version matches the last one asked for.
    if (wasStale && !stale()) asked = null;
    wasStale = stale();
    draw();
    if (!loading && asked !== version()) void load();
  }
  return { update };
}
