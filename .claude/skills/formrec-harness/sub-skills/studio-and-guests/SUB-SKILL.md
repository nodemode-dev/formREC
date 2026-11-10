---
name: studio-and-guests
description: Explains FormRec's studio takes and guests to a person, for an agent. Use when the person wants a podcast, interview, corporate message, screen recording or camera take, wants a guest on the same Wi-Fi to join, asks about tracks, marks, pausing, uploads or sending a take to FormCut, or asks why an agent cannot start a camera.
---

# studio-and-guests

## What an agent can and cannot do

A studio take uses the person's camera, screen and microphone, so it starts in the FormRec window, by the person. Over MCP an agent can explain the steps, then list the take (`formrec_list`, source `person`) and read it back (`formrec_get`: chapters from the marks, one track per source with its offset). There is no tool that starts a take, turns guests on or deletes a recording.

## A take, step by step (tell the person)

1. Open FormRec (`formrec serve --open`, or the desktop app) and choose Record.
2. Pick a mode: screen with camera and microphone, camera and microphone, or audio only. Every source records to its own track.
3. Start. Each track uploads in two-second chunks as it records, so closing the tab loses at most one chunk. Pause and resume as needed.
4. Press M at each moment worth a chapter. A mark can name the route and the code it is about (`src/app.ts:42`, `src/app.ts:10-30`, `src/app.ts#handleSave`); those become code anchors, resolved like a walkthrough's.
5. Stop. The take becomes a recording in the Library, with the marks as chapters.

## Guests on this network

1. In the studio, turn on guests. FormRec starts an HTTPS listener on this computer's network addresses (port 8771 by default) with a certificate it makes; it is on only while guests are on.
2. The guest opens the link it shows on a phone or computer on the same Wi-Fi, accepts the certificate, and enters the six-digit pairing code.
3. The guest joins the call and records their own camera and microphone at full quality, sending each as it records. The call is for talking only: each guest hears everyone but themselves.
4. Nothing leaves the network: no tunnel, no outside server. A paired device is remembered until the host forgets it.

Guest tracks are named `track-g<device>-camera` and `-mic` in the recording, each at its own offset.

## Edit it

A take is finished in FormRec itself (the feature tools in `references/feature-tools.md`: trim, transcripts, export, share). For a full timeline edit, Open in FormCut (`formrec_open_in_formcut`) places every track on its own FormCut timeline track at the right offset (FormCut must be running); for audio clean-up, FormWav.

## Show an example

The `studio-guest` demo is a real take with a host and one guest (see `demos`).
