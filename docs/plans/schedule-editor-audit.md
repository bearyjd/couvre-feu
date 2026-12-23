# Schedule editor, Extra time and Skip tonight: completed audit

Naming: the control this audit calls Skip tonight is now labelled Extra 60 min.

Status: completes section 5.9 of [roadmap-v2.md](roadmap-v2.md). The build-ready findings 1 to 6 are built in the web app (marked below), as are the owner decisions of 2026-12-22 marked *Built*; the contract changes are not. The sections above the findings describe the page as audited, before that work. Everything here sits behind `schedules.editable` (off by default) and is unverified on the live router.

## How it was checked

- **[Code]**: read at commit `21fc738`. Files and symbols are named; line numbers are not, because they move.
- **[Browser]**: observed in headless Chromium at 390x844 (320x640 where stated) with a throwaway Playwright probe on the integration fixture (`web/tests/bulk-fixture.ts`): fictional children, a fake router, the test as dispatcher. The probe is not committed.
- **[Inference]**: neither of the above. No phone, screen reader or live router was used.

## Tap counts

One tap per control; a native select counts as two (open, choose). Typing in a time picker, scrolling and the passkey prompt are not counted. All start on Home, so each includes one tap on More. Counted from the controls each flow needs [Code]; the template, delete, Extra time and pause flows were also driven in the browser.

| Parent task | Taps | Steps |
|---|---|---|
| Add one window from an age band | 5 | More, Add, band (2), Save |
| Add school nights and weekend from a band | 9 | the above, wait for the first to settle, then Add, band (2), Save |
| Add a five-day window by hand | 10 plus time entry | More, Add, five days, Start, Stop, Save |
| Change one time | 4 plus time entry | More, Edit, time field, Save; plus a passkey if it loosens |
| Delete a window | 3 plus passkey | More, Delete, Confirm |
| Extra time (15, 30 or 60) | 2 | More, the amount |
| Skip tonight | 2 | More, Skip tonight |
| End either early, schedule resumes by itself | 2 | Home, Pause 15 min (see below) |
| End either early with the plain Pause | 3 | Home, Pause (until I resume), wait, Resume |

The earlier "about 6 taps" for two windows is 8 on the editor itself, or 6 if a select counts as one tap. Extra time and Skip tonight send at once, with no confirmation step.

## Does a second window have to wait for the first?

**Yes, today, for two windows with different times.** One window already covers any set of days with the same times, so it is not needed for "every school night".

- Service: `IntegrationPolicy.queue` (`service/src/integration-policy.ts`) allows one unsettled operation for the whole installation and answers `409 operation_in_progress`; `people()` returns `revisionToken: null` meanwhile (and also when the router is not confirmed, so null alone does not mean a change is pending). Another child's change blocks too.
- Page: `controlBlock` and `unsettled` (`web/public/app.js`) disable the editor. In the browser, Add was disabled and `revisionToken` was null while the first window was pending; Add came back after the router confirmed it.
- Length of the wait: with automatic dispatch the service polls every 2 to 15 seconds (`dispatch.pollSeconds`, `integration-config.ts`). Without it, the wait lasts until an operator dispatches the change.
- Only sending has to wait. Not being able to open and fill the second form is a page choice.
- `IntegrationPolicy.scheduleEdit` already replaces one child's whole window set in one operation, but no HTTP route calls it. Saving both windows at once therefore needs a contract change.

## Can Extra time and Skip tonight already be ended?

**Yes, through a manual pause. There is no separate allowance-end route, and the editor shows no End control.**

- Both write the same router-side allowance as grants and rewards (`scheduleAllowance` in `integration-schedule-allowance.ts`, `allowancePolicy` in `integration-allowance.ts`), capped at 60 minutes from router time.
- `IntegrationPolicy.mutateAuthorized` removes the child's allowance on any pause. The existing test "Manual Pause clears a schedule allowance and prevents another from lifting the pause" (`service/tests/integration-schedule-allowance.test.ts`) covers it.
- "End extra time" (`endGrant` in `web/public/time-requests.js`) is that same pause, sent with no end time. It appears only on an approved time request, never for schedule Extra time or Skip tonight.

Observed in the browser fixture, starting from an active window plus a confirmed 15-minute Extra time:

| Action on Home | Allowance | Afterwards |
|---|---|---|
| Pause (until I resume), then Resume | removed | paused until Resume; then the schedule blocks |
| Pause 15 min | removed | paused; after expiry the schedule blocks, no second action |
| Pause, 1 minute | removed | same, after 1 minute |

Consequences:

- The withdrawn claim ("no End is a safety gap") stays withdrawn. No router change is needed.
- An untimed pause outlives the window: a parent who forgets Resume leaves the child blocked the next morning. A timed pause does not, but if the window ends first the child stays paused for the rest of the 15 minutes.
- Resume alone does not end an allowance; it keeps it by design.

## Errors and recovery

Sound, and covered by `web/tests/integration-schedule-editor.spec.ts` and `schedule-editor.spec.ts`: a stale revision, a cancelled or refused passkey and a busy refusal keep the draft; a lost response becomes "Outcome unknown", disables controls and is never resent; an edit cannot overwrite a window changed elsewhere; a router refusal keeps the committed window.

Problems found:

1. **The 10-second status refresh rebuilds the open form. [Browser]** `render` in `schedule-editor.js` puts `enabled` in its redraw key. `enabled` goes false and true again during every refresh, so the whole editor is replaced twice each time. A half-typed Start time was erased, the caret moved, and an opened "Each window" list closed. A native time picker open on a phone would probably lose its field too [Inference].
2. **Results appear off screen. [Browser]** Results go to `#notice` at the top of the page, and the operation status is on the Home tab. After Save, Extra time or a cap refusal, `#notice` was 339 to 1,052 px above the viewport and the child's card said nothing. A parent sees buttons go grey with no reason.
3. **Disabled controls give no reason. [Code, Browser]** Extra time and Skip tonight are greyed out alike for a paused child, no active window, an unverified clock and a pending change (`allowanceStatus`).
4. **Wrong reason when another change is pending. [Browser]** Saving then says "Schedules changed elsewhere or permissions changed", because `refreshIntent` compares against a null `revisionToken`. The draft is kept. An unconfirmed router gives the same wrong text, because it also makes the token null. Home then errs the other way: with the router unconfirmed and nothing pending, `unsettled` in `app.js` counts any `unknown` status, so the page shows "A change is already in progress".
5. **Home contradicts the editor. [Browser]** With `rewardTime` off, Home shows a disabled "Extra time 15 / 30 / 60 min" and "not turned on for your account in this installation" while schedule Extra time is active and usable on More.
6. **The end time is shown in UTC [Code, Browser]** ("Router reported extra time until 03:53 UTC on ..."), while windows use the router timezone. The parent has to convert it.

## Accessibility at phone width

Measured in Chromium. No screen reader was run.

- Good: no horizontal scrolling with the form open at 320 px; all buttons, inputs and selects are at least 48 px high; day choices are 57 to 69 px wide and 66 px high; focus moves to the first bad field after a failed Save and to Confirm after Delete.
- **Focus is lost. [Browser]** It falls to `<body>` after Save, Cancel, Keep it, a completed delete and an Extra time tap.
- **Errors are not exposed. [Browser]** `updateLive` calls `toggleAttribute('aria-invalid', ...)`, which writes an empty value. Browsers treat that as false: the Name field with a visible error had `invalid: false` in the accessibility tree. The day, Start and Stop errors also have no `aria-describedby`.
- **"Each window" is a 14 px high target. [Browser]**
- Add focuses the optional-to-change Name field (prefilled `window_1`) first, which probably opens the phone keyboard over the age-band choice [Browser for focus, Inference for the keyboard].

## Findings, sorted

### Build-ready, web only

No new route, field, flag or router change. Best value first. All six are built; each has scenarios named `audit N: ...` in `web/tests/integration-schedule-editor.spec.ts`.

1. **Keep the open form through a refresh.** *Built: each part of a card is drawn only when it changes, so a new window or status text leaves the form alone too.* Take `enabled` out of the redraw key in `render` and set `disabled` in place on the existing buttons. Test: a half-typed time, the caret and an open "Each window" list survive two refresh cycles, and buttons still disable while a change is pending.
2. **Show the result and the reason in the child's card.** *Built. The 60-minute limit is explained by the refusal of a tap, not before it: the page has no router time to predict it exactly. The other half of error 4 is corrected in `controlBlock`.* Add one `role="status"` line per card with the pending, confirmed, refused or unknown text the page already produces, and one line saying why Extra time or Skip tonight is unavailable (paused, no active window, clock unverified, change in progress, limit reached), from fields already in `GET /people`. Give a reason only on positive evidence, as set out below; otherwise use neutral text such as "Status is not confirmed. Refresh." Correct the save message in `refreshIntent` the same way (error 4). Never say confirmed before the operation is.

   **When "another change is in progress" may be shown.** Integration service. Rows are [Browser] unless marked [Code]:

   | State | `revisionToken` | What `GET /people` shows | Text |
   |---|---|---|---|
   | Change pending on a visible child | null | `latestOperation.state` is `pending` | in progress |
   | Outcome of a sent change unknown | null | `latestOperation.state` is `unknown`, `confirmedAt` null [Code] | in progress, outcome unknown |
   | Router unconfirmed, no change yet | null | `status` is `unknown`, `latestOperation` null | neutral |
   | Router unconfirmed after a confirmed change | null | `status` and `latestOperation.state` are `unknown`, `confirmedAt` set | neutral |
   | Observation stale, or a visible child's device not enrolled [Code] | null | no unsettled operation | neutral |
   | Change pending only on a child outside the viewer's scope | null | `observationHealth` is `healthy` for every visible child, `errors` empty, no unsettled `latestOperation` | in progress, without saying whose |

   - Say it when a visible child's `latestOperation.state` is `pending`, or `unknown` with `confirmedAt` null; when `revisionToken` is null while every visible child's `observationHealth` is `healthy`; or on a `409 operation_in_progress` reply. In `people()` a null token has only two causes, an unconfirmed router or enrollment and an active operation, and the first always leaves a visible child not `healthy`.
   - A null `revisionToken` alone, a `status` of `unknown`, and `unsettled()` or `controlBlock()` as they stand are not evidence.
   - If the router is unconfirmed while a change is pending only outside the viewer's scope, the page cannot tell, so the text stays neutral.
   - The other reasons need the same care: check `observationHealth` is `healthy` first, because an unconfirmed router also empties the allowance fields.
   - Tests: one per browser-observed row above, asserting the text and that the draft is kept.
3. **Offer "End extra time" in the editor, and show its end in the router timezone.** *Built. The offer is checked again on the status read just before sending. A lost or unreadable answer is shown as "Outcome unknown", never as "not ended".* Send the existing 15-minute pause through `mutate`. Offer it only while `allowanceStatus` reports both `until` and `available`, that is, a live allowance over an active window with no manual pause underneath: a pause replaces an existing one, so sending it over an untimed pause would shorten that. Say before the tap that it pauses the child for 15 minutes and that the schedule then applies. Format the time with `scheduleTimezone` and keep the ISO `datetime`.
4. **Repair focus and error semantics.** *Built.* Set `aria-invalid="true"` or remove it; link the day, Start and Stop errors with `aria-describedby`; return focus to Add, the row's button or the tapped amount, or to the card heading when that control is gone or disabled.
5. **Let the next window be drafted while one is pending**, with only Save disabled. *Built for Add; Edit and Delete still wait. An offered name follows the windows as they settle, until a create is sent whose outcome is unknown: from then on it stays, so saving again cannot add the same window twice.* `nextId` must be recomputed at Save if untouched, or it repeats the pending window's name. This saves waiting, not taps.
6. **Smaller fixes.** *Built.* Correct the Home wording when schedule Extra time is available (error 5); give "Each window" a 44 px target; focus the age-band choice instead of Name on Add.

### Needs a contract change

- Save school nights and weekend together: an HTTP route for a whole-set edit, with the same step-up on loosening.
- End an allowance without pausing the child: a service route that removes only the allowance. The policy format already allows it, so no router change is expected, but none was tested.

### Decided by the owner on 2026-12-22

The sections above keep the old name and behaviour as audited.

- Skip tonight covers at most 60 minutes, so skipping a whole night takes repeated taps. **Decided:** keep the 60-minute cap and rename the control "Extra 60 min". Reason: the old name suggests the whole night is skipped. *Built.*
- Granting Extra time before a window starts is refused (`schedule_not_active`). **Decided:** keep refusing. Reason: no window is active, so there is nothing to lift. No change needed.
- "End extra time" on a time request was untimed when audited. **Decided:** it becomes a 15-minute pause. Reason: an untimed pause stays until someone resumes it, so a forgotten one still blocks the next morning. *Built. It is not offered over a manual pause in the last status read, or while the service still owes a pause back after the grant, because the 15-minute pause would replace either. The card does not say whether that pause is blocking access, because the status and the requests are separate reads.*

### Not a problem

- Passkey step-up on loosening and deleting: `isLoosening` (`schedule-loosening.ts`) fails closed, and adding or tightening needs no passkey.
- One change at a time in the service: it protects the revision check and should stay.
- No confirmation before Extra time or Skip tonight: the effect is one child, at most 60 minutes, and it can be ended.
- Overlapping windows: allowed and explained in the form.

The reasons above are this audit's analysis, not a quotation of the owner. The next step is the live pilot, not more features.

## Limits

Browser results come from a fake router. They show what the service and page do, not packet behaviour. Real dispatch delay, iOS and Android pickers, and screen-reader speech were not measured.
