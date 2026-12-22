---
title: Night push for requests needs a third watermark
author: Bearyjd
date: 2026-12-22
branch: feat/night-requests
cost: { minutes: 126, tokens: 523386 }
id: l-3d47fc21
scope: repo
status: active
src: agent
touches:
  - service/src/push-runtime.ts
  - service/src/time-requests.ts
---

push.requestsAtNight could not simply move time_request_pending from the held set to the urgent set in service/src/push-runtime.ts: the marks are alert ids, so on a restart with the option changed a waiting request below the urgent mark would be lost, and one already pushed above it would repeat. Each holdable kind now has its own mark, fixed whatever the option says, and the option only changes when a request is released. Releasing requests at night under the old shared held mark was ruled out because a request with a higher id would carry the mark past a still-held repeated_blocked_attempts alert. The new key went to requests and alert_held_push_id stayed with the other kind, so an older build can only repeat an open request, never skip a held alert. Tests that read exact child status keys at the integration fixture clock see quietHours, because that clock falls in New York night.
