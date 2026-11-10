---
name: studio-and-guests
description: Changes to FormRec's studio, uploads, guests and the FormCut hand-off. Use for web/src/studio.ts, capture.ts, uploader.ts, rtc.ts, marks.ts, studio-guests.ts, guest.ts, src/server/studio-routes.ts, src/store/sessions.ts, src/studio, src/guests and src/handoff, pairing codes, device cookies, signalling, mix-minus, offsets, or a lost chunk.
---

# studio-and-guests

## A take

The client captures each source (screen, camera, microphone) with its own MediaRecorder and `uploader.ts` sends two-second chunks in order to the session's track (`/api/sessions/...` in `studio-routes.ts`). `sessions.ts` appends each chunk in order with one writer per track, so a retry cannot reorder or duplicate. Marks (`marks.ts`, the M key) carry text anchors (`anchor-text.ts`). Stop calls `finish.ts`: offsets per track, the main picture, chapters from marks, a new recording saved atomically; `remux.ts` adds a seek index by FFmpeg stream copy when FFmpeg is present (never a re-encode).

## Guests

- `src/guests/server.ts` is the only network listener: HTTPS (`tls.ts` makes a certificate for this computer's addresses), on only while guests are on (`PUT /api/guests`), serving the guest page and guest API and nothing else.
- `devices.ts`: one-time six-digit pairing codes (after formwav's remote.py) and the paired device's cookie, HttpOnly, Secure, SameSite=Strict.
- `room.ts`: presence and WebRTC signalling; a guest signals only the host.
- A guest writes only its own tracks, only in the room's current session.
- The call (`rtc.ts`) is for talking; the host builds a mix-minus so each guest hears everyone but themselves. Recording quality comes from each guest's own MediaRecorder, not the call.

## FormCut

`src/handoff/formcut.ts` finds FormCut's engine (`FORMCUT_ENGINE`, else engine.json in FormCut's data folder) and places every track on its own timeline track at its offset over JSON-RPC.

## Tests

tests/e2e-studio.test.ts runs a real take in Chromium with fake camera and microphone, host and guest; guests.test.ts covers pairing, cookies and the listener's routes; sessions.test.ts the ordered appends; handoff.test.ts the JSON-RPC.
