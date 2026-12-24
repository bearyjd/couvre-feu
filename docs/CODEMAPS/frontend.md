<!-- Generated: 2026-12-23 | Files scanned: 569 (origin/main e98732f, excl. .trail) | Token estimate: ~850 -->
# Frontend (web/public, static PWA, no bundler)
| File | Role |
|---|---|
| index.html, styles.css | parent shell: `#auth-view`, `#status-view`, `nav#tabbar` (home, kids, devices, alerts, more) |
| app.js (~860 lines) | main UI; calls /auth/session, /people, ops; imports `createX` factories and hands each a mount `<section>` (hidden until a flag or `/people` capability shows it); a tap on a Home card control (Pause, Resume / End now, Reward, Focus), on Block all / Unblock all, or on End extra time (request card and schedule editor) goes through `beginTap`/`settleTap`: it waits for a status read under way, does its own (End on the request card reads the time request list before that, in the same turn, so no other tap that uses this turn can overtake it; Grant and Decline do not use it and can), and is sent only if the revision, session and (for Resume / End now) the pause still match what the parent saw, else the reason is shown. The check must be done within 10 s of the tap; Block all / Unblock all is checked twice, before the passkey prompt and after it, each with its own 10 s, so the time the prompt is open is not limited, but a connection lost at any moment since the tap stops the change. Save schedule, Confirm delete, Extra time and Extra 60 min use only `readForTap` and the schedule editor's own revision and session checks, with no 10 s limit; Grant and Decline on the request card use neither, the service decides (`409 request_not_pending`). `pressed` puts the redraw of the Home cards, time requests, bulk panel and schedule editor off while anything on the page is held down (at most 5 s), because a panel that grows moves the ones below it; `held` keeps the status a panel was drawn from for the whole hold, so a change that arrives meanwhile is refused even when the panel looks the same; `checkClick` is the one rule for every button on the page: a pointer click counts only on the very button that was pressed, any other is dropped before any handler and the page says that nothing was sent (on a touch screen the click goes to whatever is under the finger at the release, e.g. after a banner moved the page); clicks without a pointer type and click count (as the keyboard or a script sends them) are never dropped, and a space counts as a press only when it lands on a button, not when it is typed or scrolls the page; `noteMissed` reports a release that gives no click because the pressed button in one of these four panels is gone |
| auth-client.js | WebAuthn createPasskey/getPasskey |
| status-cache.js | actor-scoped cache of status/alert evidence |
| tabs.js | bottom tab bar (top bar from 900 px); hash routes #home #kids #devices #alerts #more; Home sub-routes #home/{requests,bulk}; More sub-routes #more/{schedules,activity,coverage,os-controls,online-time,audit,accounts,install,digest,push,about}; Home badge shows the waiting request count; wraps the panels, never re-creates them |
| children.js | children, devices, Block all/Unblock all, bulk and inventory panels (changes behind step-up); the bulk panel checks status before the passkey prompt and again before it sends |
| kids-card.js, kids-model.js | Kids tab cards (PR #172); `replacedMacs` |
| inventory-wizard.js, -wizard-model.js, inventory-triage.js | find-a-device wizard and triage for "Devices on the network" |
| schedule-editor.js/.css | schedule CRUD UI (shared/src/schedule-edit.ts rules); per-card status line, reasons for unavailable controls (`changeInProgress` is the evidence rule, also used by app.js), "End extra time" (the existing 15-minute pause), End time in the router timezone; an open form survives the status refresh, and the next window can be drafted while one is pending; `schedules.editable` |
| schedule-templates.js | pure age-band template model (D1; four bands x school-night/weekend); wired into the schedule editor's add form as an "Age band (optional)" select (create mode only); `schedules.editable` |
| activity.js | per-child estimated activity (DOM + textContent only) |
| parent-alerts.js | server-persisted alerts + badge |
| operational-alerts.js | browser-local journal of operational alerts |
| accounts.js | passkeys and parent accounts |
| time-requests.js | parent: request links (copy, share, home-screen steps), approve/decline, Grant defaulting to the child's last granted minutes, "N waiting" count |
| coverage.js | per-child device coverage counts (`deviceCoverage`) |
| online-time.js | per-child daily online-time estimate (`quota`) |
| reward-time.js | Reward +15/+30 min (only when `/people` says `rewardTime`) |
| router-refusals.js | the shared parent texts for a refused change: `routerRefusal` (why the router refused, what to do next; used by app.js, children.js, reward-time.js, focus-window.js, time-requests.js) and `plainReason` (what the service answered; never a raw code; used by app.js, children.js, time-requests.js) |
| focus-window.js | Focus 15-120 min and the Focus chip (only when `/people` says `focusWindow`) |
| audit.js | "Activity log" (`GET /audit/limit/50`, older via `/before/:id`; only when `/people` says `auditLog`) |
| os-controls.js | "OS controls (entered by hand)" panel in More (`#more/os-controls`; only when `/people` says `osControls`): per-child counts from `GET /coverage/os-controls` and a form for `PUT /coverage/os-controls/:deviceId`; the form never shows saved values; nothing persisted |
| content-filter.js | "Content filter" card on Home (`GET/PUT /people/:id/filter`); 404 `route_not_found` hides it for the session; loosening retries with a passkey step-up after a 403 `step_up_required` |
| push-settings.js | "Notifications" panel in More (`#more/push`; admin only; read-only quiet hours, held kinds, digest schedule, provider state; `GET /push/settings`, 404/403 hides it; "Send test push" posts `/push/test` and shows only sent to push service / push failed (tag) / no push set up; nothing persisted, cleared on sign-out; behind `push.enabled`, unverified) |
| digest-preview.js | "Weekly digest preview" panel in More (`#more/digest`; admin only; `GET /digest/preview`; 404/403 hides it, 503 shows "unavailable", never zero; nothing persisted, cleared on sign-out; refetches after offline) |
| install-readiness.js | "Install readiness" panel (`/admin/install-readiness`, admin) |
| pwa-update.js | update prompt and session grace (`createUpdatePrompt`, `createSessionGrace`); pairs with the `skipWaiting` handler in sw.js |
| request.html, request.js | child page; token in URL fragment; countdown from the server `Date` header; focus window notice (`focusUntil`), night copy (`quietHours`), "Ask a parent directly" instead of the form (`askDirectly`) |
| sw.js | network-first shell; offline cache fallback only for GETs of listed `ASSETS` (no query string); no API cache, no queued writes |
| manifest.webmanifest, icon.svg | PWA metadata |

Service worker cache: `SHELL='cf-shell-dev'` placeholder; at startup service/src/sw-shell.ts reads every `ASSETS` file (34 paths), hashes sw.js + served bytes and rewrites it to `cf-shell-<hash>[-<variant>]`. Every shipped file must be in `ASSETS` (startup throws otherwise); never hand-bump the name; restart the server after editing assets.
Rules: dynamic text via textContent; nothing sensitive in browser storage.
Tests: web/tests/*.spec.ts (43 Playwright specs, chromium; browser-fixture.ts, bulk-fixture.ts); `npm run test:web` (`CF_WEB_TEST_PORT`, `--workers=1`).
