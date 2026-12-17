// Online time: per child and day, an estimate of minutes online from the router's traffic counters. Estimate only; nothing here
// pauses or limits anything. The panel exists only while GET /people says onlineTime is on. Nothing is persisted, it is emptied
// offline and on a session change, and all text is set with textContent. Unknown is shown as unknown, never as 0.
const LIMITS = "Estimate only. Nothing is paused or limited by it. Counts only devices added to a child; mobile data, hotspots, guest Wi-Fi and VPNs are not covered, and some router traffic can be missed. Days are UTC days. Kept for 8 weeks as daily totals only. Unverified on this router.";
const OPEN_DAYS = 14;
const DAY_FIELDS = ['expectedMinutes', 'coveredMinutes', 'unknownMinutes'];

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
const validDay = (day) => typeof day?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day.date) && DAY_FIELDS.every((name) => Number.isSafeInteger(day[name]) && day[name] >= 0)
  && ['complete', 'partial', 'none'].includes(day.coverage) && (day.estimatedOnlineMinutes === null || Number.isSafeInteger(day.estimatedOnlineMinutes));
const usable = (body) => Boolean(body) && body.estimate === true && typeof body.disclaimer === 'string' && Array.isArray(body.children)
  && body.children.every((child) => typeof child?.personId === 'string' && Array.isArray(child.days) && child.days.every(validDay));
const minutes = (value) => value >= 60 ? `${Math.floor(value / 60)} h ${value % 60} min` : `${value} min`;
const dayName = (date) => new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

// "At least" whenever some minutes were not measured; "Unknown" when none were; a measured zero says what was measured.
export function describe(day) {
  if (day.coverage === 'none' || day.estimatedOnlineMinutes === null) return 'Unknown';
  const under = day.possiblyUndercounted ? ' (traffic may be undercounted)' : '';
  if (day.estimatedOnlineMinutes === 0) return (day.coverage === 'partial' ? 'None in the minutes measured' : 'None counted') + under;
  return `${day.coverage === 'partial' ? 'At least' : 'About'} ${minutes(day.estimatedOnlineMinutes)} online${under}`;
}
const dayRow = (day) => el('p', { 'data-date': day.date, textContent: `${dayName(day.date)}: ${describe(day)}` });

export function createOnlineTime({ session, people, offline, version }) {
  const root = document.querySelector('#online-time-panel');
  let key = '', epoch = 0, loading = false, asked = null, data = null, failed = false, drawn = '';
  const sessionKey = () => { const current = session(); return current ? `${current.actor.id}:${current.csrfToken}` : ''; };
  // Forgets everything, including a request in flight: its answer belongs to an earlier session.
  function reset() {
    epoch++; loading = false; asked = null; data = null; failed = false; drawn = '';
    root.replaceChildren(); root.hidden = true;
  }
  const offered = () => Boolean(key) && !offline() && people()?.onlineTime === true;

  function draw() {
    if (!data && !failed) return;
    const names = new Map(people().people.map((person) => [person.id, person.name]));
    const shown = data ? data.children.filter((child) => names.has(child.personId)) : [];
    // Redrawn only when what it says changes, so a status poll never disturbs a reader.
    const signature = JSON.stringify([failed, data?.generatedAt, shown, shown.map((child) => names.get(child.personId))]);
    if (signature === drawn) return;
    drawn = signature;
    const view = [el('h2', { id: 'online-time-title', textContent: 'Online time (estimate)' })];
    if (data) {
      view.push(el('p', { 'data-estimate': '', textContent: data.disclaimer }));
      view.push(...shown.map((child) => {
        const newest = [...child.days].reverse();
        return el('div', { class: 'coverage-child', 'data-person': child.personId },
          el('h3', { textContent: names.get(child.personId) }),
          ...newest.slice(0, OPEN_DAYS).map(dayRow),
          ...(newest.length > OPEN_DAYS ? [el('details', {}, el('summary', { textContent: 'Earlier weeks' }), ...newest.slice(OPEN_DAYS).map(dayRow))] : []));
      }));
    } else {
      view.push(el('p', { role: 'status', textContent: 'Online time could not be loaded.' }));
    }
    view.push(el('p', { class: 'fine-print', 'data-limits': '', textContent: LIMITS }));
    root.replaceChildren(...view);
    root.hidden = false;
  }

  // Each new status read asks again, so the estimate is never older than the status shown beside it.
  async function load() {
    const mine = epoch;
    loading = true; asked = version();
    let body = null, gone = false;
    try {
      const response = await fetch('/online-time', { method: 'GET', credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(15000) });
      gone = response.status === 404;
      if (response.ok) body = await response.json();
    } catch { /* shown as not loaded */ }
    if (mine !== epoch) return;
    loading = false;
    if (gone) { data = null; failed = false; drawn = ''; root.replaceChildren(); root.hidden = true; return; }
    data = usable(body) ? body : null; failed = data === null;
    draw();
  }

  function update() {
    const next = sessionKey();
    if (next !== key) { key = next; reset(); }
    // update() runs every second: with nothing asked for or held there is nothing to forget, and writing `hidden` again would wake the tabs' observer.
    if (!offered()) { if (loading || asked !== null || data || failed) reset(); return; }
    draw();
    if (!loading && asked !== version()) void load();
  }
  return { update };
}
