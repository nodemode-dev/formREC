# Studio and Guests

The studio subsystem turns live sources into a recording: the window records each source and posts it in two-second chunks; the server keeps a session with one track per source and finishes it into a recording when the take stops. Guests on the same network post their own tracks into the same session through a separate HTTPS listener, the only part of FormREC that listens beyond loopback.

## Layout

| Path | What lives there |
| --- | --- |
| `web/src/studio.ts` | the Studio view: layouts, the stage, the record bar, the Studio tools tabs |
| `web/src/studio-logic.ts` | layouts (`screen-camera`, `screen`, `camera`, `audio`, `meeting`, `presentation`, `canvas`), qualities, the studio commands and their shortcuts |
| `web/src/studio-control.ts`, `studio-devices.ts`, `studio-devices-ui.ts`, `studio-panels.ts`, `studio-script.ts`, `studio-sound.ts`, `studio-compose.ts` | control, devices, panels (notes, rewind, screenshots), the script, sound and level check, composed layouts |
| `web/src/capture.ts`, `web/src/uploader.ts`, `web/src/wav-recorder.ts`, `web/src/voice-master.ts` | recording sources, chunk uploads, the Voice master WAV |
| `web/src/levels.ts`, `web/src/level-engine.ts`, `web/src/meter.ts` | the dBFS meter, peak hold, clips |
| `web/src/studio-guests.ts`, `web/src/guest.ts`, `web/src/rtc.ts` | guests in the Studio; the guest page; WebRTC |
| `web/src/features/studio.ts` | the studio's commands and settings section |
| `src/store/sessions.ts` | sessions and tracks: chunks appended in order, one writer per track |
| `src/server/studio-routes.ts` | the studio's routes and the guests' admin |
| `src/studio/finish.ts` | a stopped session becomes a recording: offsets, main picture, chapters |
| `src/studio/remux.ts` | FFmpeg stream copy for a seek index, when FFmpeg is present |
| `src/studio/master.ts`, `recover.ts`, `screenshots.ts`, `devices.ts`, `meta.ts` | Voice master, crash recovery, screenshots, devices, capture metadata |
| `src/guests/server.ts` | the HTTPS guest listener and its only routes |
| `src/guests/devices.ts` | pairing codes and device cookies |
| `src/guests/room.ts` | presence and WebRTC signalling |
| `src/guests/tls.ts` | the certificate for this computer's addresses |
| `src/features/studio/`, `src/features/live/`, `src/features/phone/` | studio extras, live streaming, a phone as a source |

## How it works

A take is a session. Each source records with the browser's recorder and posts a chunk every two seconds to its own track; the server appends chunks in order with one writer per track, so a closed tab loses at most one chunk. A track's container (WebM or fragmented MP4) is decided by its first chunk, because WebKit's recorder writes only MP4. On Stop, `finish.ts` builds the recording from the session and `remux.ts` adds a seek index by stream copy when FFmpeg is there.

Guests: turning guests on starts the HTTPS listener (port 8771 by default) with a certificate this computer makes. A guest opens the link, enters a six-digit pairing code (five minutes, one use) and gets a device cookie. The guest records its own camera and microphone and posts them into the room's current session; the call between host and guests is WebRTC for talking only.

Live: `src/features/live/` streams what the player shows through FFmpeg to RTMP or RTMPS destinations, through a loopback forwarder; a failing stream never stops the recording.

## The contract

1. The guest listener is the one thing on the network: HTTPS, on only while guests are on, serving the guest page and the guest API and nothing else.
2. A guest writes only its own tracks, only in the room's current session, and signals only the host.
3. The guest listener's only cookie is the paired device's (HttpOnly, Secure, SameSite=Strict).
4. A stream key is held in memory by the live forwarder only, never in an argument list, an environment or a log.
5. Every studio action is a command in `SHORTCUTS` or `DESKTOP_COMMANDS` (`web/src/studio-logic.ts`) so the desktop app's controls and agents run the same path.

## Gotchas

- The camera and screen files are pictures only, with no sound; the microphone is its own track.
- Alt+Shift+C is the Studio's Cancel; the desktop's system-wide Cancel is Alt+Shift+X so the two never collide (`src/features/desktop/schema.ts`).
- Recorded replies, video requests and the SDKs still take WebM only.

## Related

[[Architecture]] · [[Manual-Studio]] · [[Desktop-Shell]]
