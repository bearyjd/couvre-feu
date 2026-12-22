// Child request page. The capability token lives in the URL fragment, which browsers never send to servers.
const $ = (selector) => document.querySelector(selector);
const token = decodeURIComponent(location.hash.slice(1));
const POLL_MS = 5000;
let timer = null;

async function call(path, body) {
  const response = await fetch(path, {
    method: 'POST', credentials: 'omit', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, ...body }), signal: AbortSignal.timeout(12000),
  });
  const result = await response.json();
  // Server time from the response, so remaining time never depends on this device's clock. Missing or unreadable: no countdown.
  const serverTime = Date.parse(response.headers.get('Date') ?? '');
  result.serverNow = Number.isFinite(serverTime) ? Math.floor(serverTime / 1000) : null;
  if (!response.ok) { const error = new Error(result.error?.message ?? 'The request could not be completed.'); error.code = result.error?.code; throw error; }
  return result;
}
const clock = (epoch) => new Date(epoch * 1000).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const minutes = (value) => value === 60 ? '1 hour' : `${value} minutes`;
// Whole minutes left until a server epoch, rounded up, from the server's own time at the last poll.
const left = (status, until) => until && status.serverNow ? Math.ceil((until - status.serverNow) / 60) : null;
const about = (count) => count === 1 ? 'about 1 minute' : `about ${count} minutes`;
const wait = (seconds) => seconds >= 60 ? `${Math.ceil(seconds / 60)} minutes` : `${seconds} seconds`;

function approvedText(status) {
  const rest = left(status, status.allowanceUntil);
  return `Approved: ${minutes(status.grantedMinutes)}, until ${clock(status.allowanceUntil)}.${rest === null ? '' : rest > 0 ? ` About ${rest === 1 ? '1 minute' : `${rest} minutes`} left.` : ' The extra time is about to end.'}`;
}
// A parent-started focus window. Older services send no focusUntil, and one that is over by server time is ignored.
const inFocus = (status) => Number.isSafeInteger(status.focusUntil) && status.focusUntil > (status.serverNow ?? 0);
// Quiet hours come from the service, never from this device's clock. Older services send no field, and the daytime text stays.
const night = (status) => status.quietHours === true;
// Nobody can decide requests for now. The service does not say why, and neither does this page.
const DIRECT = 'Requests cannot be answered here right now. Ask a parent directly.';
const UNANSWERED = ['none', 'pending', 'expired', 'cancelled'];
function describe(status) {
  switch (status.state) {
    case 'pending': {
      const open = left(status, status.expiresAt);
      return `Waiting for a parent. ${night(status) ? 'It is night-time, so a parent may not see this in time.' : 'A parent will see this.'} You asked for ${minutes(status.minutes)}. ${open === null ? `This request expires at ${clock(status.expiresAt)}.` : open > 0 ? `This request stays open for ${about(open)} more.` : 'This request is about to expire.'}`;
    }
    case 'approved':
      // A pause during the grant keeps the request approved but ends the extra time: never keep promising it.
      if (status.code === 'grant_ended') return 'A parent paused access, so the extra time has ended.';
      return approvedText(status);
    case 'declined': return 'Not this time. A parent said no.';
    case 'expired': return night(status) ? 'Nobody answered. Please ask a parent in the morning.' : 'Nobody answered in time. You can ask again.';
    case 'cancelled': return 'This request was cancelled.';
    case 'unsupported': return 'Not supported yet: a schedule is blocking access and cannot be overridden here. Please ask a parent directly.';
    case 'apply_failed': return 'A parent approved, but the change could not be applied. Please ask a parent directly.';
    default: return 'Choose how much time you would like to ask for.';
  }
}
function render(status) {
  const form = $('#child-form');
  const direct = status.askDirectly === true;
  let text = direct && UNANSWERED.includes(status.state) ? DIRECT : describe(status);
  if (inFocus(status)) {
    const notice = `Paused for focus until ${clock(status.focusUntil)}, a parent decides.`;
    // The notice replaces "Not supported" and a grant that no longer applies; any other request state stays readable after it.
    text = status.state === 'unsupported' || (status.state === 'approved' && status.code !== 'grant_ended') ? notice : `${notice} ${text}`;
  }
  if (direct) { if (!text.includes('a parent directly')) text += ` ${DIRECT}`; }
  else if (status.state !== 'pending' && status.retryAfter > 0) text += ` You can ask again in ${wait(status.retryAfter)}.`;
  $('#child-state').textContent = text;
  form.hidden = direct || !status.canRequest;
  clearTimeout(timer);
  timer = setTimeout(() => void poll(), POLL_MS);
}
function invalid(message) {
  clearTimeout(timer);
  $('#child-form').hidden = true;
  $('#child-state').textContent = message;
}
async function poll() {
  if (document.hidden) { timer = setTimeout(() => void poll(), POLL_MS); return; }
  try { render(await call('/child/status', {})); }
  catch (error) {
    if (error.code === 'link_invalid') invalid('This link is not active. Ask a parent for a new one.');
    else { $('#child-state').textContent = 'Cannot reach the service. Trying again…'; timer = setTimeout(() => void poll(), POLL_MS); }
  }
}
$('#child-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = new FormData(event.target), button = event.target.querySelector('button');
  button.disabled = true;
  try { render(await call('/child/request', { minutes: Number(form.get('minutes')), reason: String(form.get('reason') ?? '').trim() })); $('#child-reason').value = ''; }
  catch (error) { $('#child-state').textContent = error.message; }
  finally { button.disabled = false; }
});
// Coming back to the page refreshes the countdown at once instead of showing the last value from before it was hidden.
document.addEventListener('visibilitychange', () => { if (!document.hidden && /^[A-Za-z0-9_-]{43}$/.test(token)) { clearTimeout(timer); void poll(); } });
if (!/^[A-Za-z0-9_-]{43}$/.test(token)) invalid('This link is not valid. Ask a parent for a new one.');
else void poll();
