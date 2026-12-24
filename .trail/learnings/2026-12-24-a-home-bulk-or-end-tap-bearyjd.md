---
title: "A Home, bulk or End tap waits for status and is compared with what the card showed"
author: Bearyjd
date: 2026-12-24
branch: fix/home-control-missed-tap
id: l-a12affea
scope: repo
status: active
src: agent
touches:
  - web/public/app.js
  - web/public/children.js
  - web/public/time-requests.js
  - web/public/schedule-editor.js
---

Cause: Pause, Resume, Reward, Focus, Block all and End extra time were disabled during each background status refresh, and a browser fires no click on a disabled button. A second cause was found on the way: the redraw after each refresh replaced the pressed button, so a press that overlapped it gave no click either.

Decided: `settleTap` in web/public/app.js does the waiting and the checks for all of them, on top of `refreshNext`. The tap carries the status its card was drawn from (`beginTap`), because a panel that is held back by `pressed` shows older status than `state.people`; comparing with `state.people` at the click would accept a change the parent never saw.

Watch out: a panel's draw key does not hold the revision, so "nothing to redraw" does not mean "nothing changed". A panel must not advance the status it remembers while a button in it is held (`held`, without the 5 second limit of `pressed`), or the click carries a revision the parent never saw. That sent an Unblock all over another parent's new pause.

Watch out: a pause or extra time that runs out changes no revision token, so Resume also compares the pause itself. A later tap must get null from `readForTap` and not start its own read: the order in which two waiting taps continue is only microtask order, and the later one could go first.

Watch out: anything else a tap has to read goes in through `first` of `readForTap`, not before `mutate`. End on the request card read its list before taking the lock, and a Resume or a Block all tapped meanwhile was sent in its place.

Ruled out: one page-wide lock inside `controlBlock`, because it would disable Save while a Home tap waits and lose that tap in silence again.

Watch out: holding back only the panel that is pressed is not enough. A card above it that grows moves the button from under the pointer, and only the browser's scroll anchoring hid that, not reliably (one CI run lost a press on Confirm with passkey, most likely this way). So `pressed` holds every panel back, and `noteMissed` reports a release where the button no longer is. Tests turn anchoring off with `overflow-anchor: none` to force it.

Watch out: on a touch screen the browser picks the click target when the finger lifts, so a banner that appears during the press turned Resume into Pause 30 min, and Grant into a Grant for another request. A mouse never does this, so only real touch input (CDP `Input.dispatchTouchEvent`, web/tests/touch-tap.spec.ts) shows it. `checkClick` drops every pointer click that is not on the pressed button. It holds as long as no code changes the action, child or value of a button that stays on screen: redraw it instead.

Ruled out: also holding back the banners, because every new thing above the cards would need the same special case.

Watch out: a space that is typed or scrolls the page also gives a keydown but never a click. Recording it as a press made `checkClick` drop the next Enter on any button, much later and with a false reason. So only a space on a button is recorded, that press ends shortly after its keyup, and a click without pointer type and click count is never dropped.
