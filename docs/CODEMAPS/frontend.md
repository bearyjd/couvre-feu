<!-- Generated: 2026-11-29 | Files scanned: 503 (origin/main 85e6773, excl. .trail) | Token estimate: ~960 -->
# Frontend (web/public, static PWA, no bundler)
| File | Role |
|---|---|
| index.html, styles.css | parent shell: `#auth-view`, `#status-view`, `nav#tabbar` (home, kids, devices, alerts, more) |
| app.js (~660 lines) | main UI; calls /auth/session, /people, ops; imports `createX` factories and hands each a mount `<section>` (hidden until a flag or `/people` capability shows it) |
| auth-client.js | WebAuthn createPasskey/getPasskey |
| status-cache.js | actor-scoped cache of status/alert evidence |
| tabs.js | bottom tab bar (top bar from 900 px); hash routes #home #kids #devices #alerts #more; More sub-routes #more/{schedules,activity,audit,accounts,install,digest,push,about}; wraps the panels, never re-creates them |
| children.js | children, devices, Block all/Unblock all, bulk and inventory panels (changes behind step-up) |
| kids-card.js, kids-model.js | Kids tab cards (PR #172); `replacedMacs` |
| inventory-wizard.js, -wizard-model.js, inventory-triage.js | find-a-device wizard and triage for "Devices on the network" |
| schedule-editor.js/.css | schedule CRUD UI (shared/src/schedule-edit.ts rules); per-card status line, reasons for unavailable controls (`changeInProgress` is the evidence rule, also used by app.js), "End extra time" (the existing 15-minute pause); `schedules.editable` |
| schedule-templates.js | pure age-band template model (D1; four bands x school-night/weekend); wired into the schedule editor's add form as an "Age band (optional)" select (create mode only); `schedules.editable` |
| activity.js | per-child estimated activity (DOM + textContent only) |
| parent-alerts.js | server-persisted alerts + badge |
| operational-alerts.js | browser-local journal of operational alerts |
| accounts.js | passkeys and parent accounts |
| time-requests.js | parent: request links, approve/decline |
| reward-time.js | Reward +15/+30 min (only when `/people` says `rewardTime`) |
| focus-window.js | Focus 15-120 min and the Focus chip (only when `/people` says `focusWindow`) |
| audit.js | "Activity log" (`GET /audit/limit/50`, older via `/before/:id`; only when `/people` says `auditLog`) |
| os-controls.js | "OS controls (entered by hand)" panel in More (`#more/os-controls`; only when `/people` says `osControls`): per-child counts from `GET /coverage/os-controls` and a form for `PUT /coverage/os-controls/:deviceId`; the form never shows saved values; nothing persisted |
| content-filter.js | "Content filter" card on Home (`GET/PUT /people/:id/filter`); 404 `route_not_found` hides it for the session; loosening retries with a passkey step-up after a 403 `step_up_required` |
| push-settings.js | "Notifications" panel in More (`#more/push`; admin only; read-only quiet hours, held kinds, digest schedule, provider state; `GET /push/settings`, 404/403 hides it; "Send test push" posts `/push/test` and shows only sent to push service / push failed (tag) / no push set up; nothing persisted, cleared on sign-out; behind `push.enabled`, unverified) |
| digest-preview.js | "Weekly digest preview" panel in More (`#more/digest`; admin only; `GET /digest/preview`; 404/403 hides it, 503 shows "unavailable", never zero; nothing persisted, cleared on sign-out; refetches after offline) |
| install-readiness.js | "Install readiness" panel (`/admin/install-readiness`, admin) |
| pwa-update.js | update prompt and session grace (`createUpdatePrompt`, `createSessionGrace`); pairs with the `skipWaiting` handler in sw.js |
| request.html, request.js | child page; token in URL fragment |
| sw.js | network-first shell; offline cache fallback only for GETs of listed `ASSETS` (no query string); no API cache, no queued writes |
| manifest.webmanifest, icon.svg | PWA metadata |

Service worker cache: `SHELL='cf-shell-dev'` placeholder; at startup service/src/sw-shell.ts reads every `ASSETS` file (30 paths), hashes sw.js + served bytes and rewrites it to `cf-shell-<hash>[-<variant>]`. Every shipped file must be in `ASSETS` (startup throws otherwise); never hand-bump the name; restart the server after editing assets.
Rules: dynamic text via textContent; nothing sensitive in browser storage.
Tests: web/tests/*.spec.ts (29 Playwright specs, chromium; browser-fixture.ts, bulk-fixture.ts); `npm run test:web` (`CF_WEB_TEST_PORT`, `--workers=1`).
