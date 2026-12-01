---
name: demos
description: Points a person at the demos that ship with FormREC. Use when the person asks what FormREC makes, wants to see an example walkthrough or studio take, asks for a demo or a sample recording, or wants a link to open one.
---

# demos

## Find them

`formrec_demos` lists every demo that ships with FormREC: `id`, `title`, `kind` (`walkthrough` or `studio`), `shows` (what is in it), `pointAt` (who it is for), `chapters` (id, title, start), `durationMs`, `tracks`, the `route` (`#/demo/<id>`) and `player`, the full link (demos need no token). `references/tools.md` has the same list as a table.

Never invent a demo id: take it from `formrec_demos`.

## Point the person at one

1. Pick by what they asked: an agent-made, code-linked walkthrough is `self-tour`; a podcast or interview with a guest is `studio-guest`.
2. Give the `player` link and one sentence from `shows`. To send them to a moment, name the chapter title and its start (`startMs` as minutes and seconds).
3. Say that the link opens while FormREC runs (`formrec serve`, or the desktop app). If it is not running, the same demos are on Home under Demos and in Help > Demo.

A demo opens in the player under a Demo bar with a way back to Home. It is never added to the library, cannot be deleted, and cannot be sent to FormCut from there, so `formrec_list` and `formrec_get` do not see demos.

## Make one like it

For a walkthrough like `self-tour`, follow `walkthroughs`; `examples/formrec-self-tour.json` in a checkout is its source. For a take like `studio-guest`, follow `studio-and-guests`.
