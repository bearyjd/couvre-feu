---
title: The Add a parent form stays in the page and follows the list of children
author: Bearyjd
date: 2026-12-24
branch: fix/add-parent-form
id: l-1214d600
scope: repo
status: active
src: agent
touches:
  - web/public/accounts.js
  - web/public/app.js
---

Cause of the flaky "admin adds a parent and a device" test: accounts.js drew the form as soon as the accounts were read, which can be before GET /people has answered. The form then had no child checkboxes and was not drawn again, so Create account sent an empty personIds and the service refused it with invalid_person_scope.

Decided: `createParentForm` in web/public/accounts.js builds the form once per session and changes it in place. `state.peopleRead` in web/public/app.js says that the list came from the service in this session, because `state.people` can also be the saved snapshot and that one may miss a child or hold one that is gone.

Decided: the first list is ticked, a child that joins later is added unticked and named, whether or not the parent typed anything. "Has the parent started?" would be a second rule that can be wrong in the unsafe direction.

Watch out: the browser sends `submit` only after the click has gone through the whole page, and `endPress` draws what waited for the release in that click. A submit handler that reads the form then sees the new list, not the one the parent pressed on. So the choices are read in the button's click listener.

Ruled out: disabling the button with `disabled` while the list loads, because that drops the keyboard focus.

Watch out: a child is only new in `GET /people` when the signed-in admin's own `person_ids` changed. `acceptSession` in web/public/app.js treats that as a scope change, clears `state.people` and hides `#status-view` until the new list is here, so the focused field loses the focus. The form remembers it (`keepFocus`) and gives it back. A test that only fakes the `/people` body never hides the page and misses this: change `person_ids` in the demo store instead.
