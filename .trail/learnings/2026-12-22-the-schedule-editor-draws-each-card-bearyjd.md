---
title: "The schedule editor draws each card part on its own, and in-progress text needs positive evidence"
author: Bearyjd
date: 2026-12-22
branch: feat/schedule-editor-audit-fixes
cost: { minutes: 98, tokens: 398869 }
id: l-0869919f
scope: repo
status: active
src: agent
touches:
  - web/public/schedule-editor.js
  - web/public/app.js
  - web/tests/integration-schedule-editor.spec.ts
---

Decided: `paintCard` in web/public/schedule-editor.js redraws a card part only when its own markup key changes, and sets `disabled` in place, because keeping one redraw key for the whole editor meant any refresh or newly confirmed window replaced the open form and lost a half-typed time. Anything new in the card belongs in its own part, not in the form part.

Watch out: a null `revisionToken` does not mean a change is pending, because an unconfirmed router empties it too. `changeInProgress` holds the rule; use it before showing that a change is in progress. A focused control must be asked for its card before drawing, because `closest` finds nothing once the part is replaced.
