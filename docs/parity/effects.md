# Effects: the camera, the bubble and the microphone (FormRec 0.4.0)

Feature id `effects`. Server: `src/features/effects/` (`index.ts` routes and MCP tools, `schema.ts` the zod schema and the geometry). Client: `web/src/features/effects.ts` (registrations), `web/src/effects-layout.ts` (layout, geometry copy, remembered choices, span clock), `web/src/effects-pipeline.ts` (pure image maths, the `Pipeline`, the avatar stream), `web/src/effects-render.ts` (WebGL2 drawing and the frame loop), `web/src/effects-worker.ts` (the worker that draws), `web/src/effects-audio.ts` and `web/src/effects-gate.ts` (microphone), `web/src/effects-noise-dsp.ts` (resampler, frame assembler, RNNoise loader, mix, CPU guard), `web/src/effects-noise.ts` (the worklet), `web/src/effects-noise-node.ts` (loading and guarding it), `web/src/effects-noise-player.ts` (the playback filter), `src/features/effects/noise.ts` (defaults and routes), `web/vendor/rnnoise/` (the vendored module and its licences). Styles: `web/styles/effects.css`. Tests: `tests/effects-schema.test.ts`, `tests/effects-pipeline.test.ts`, `tests/effects-routes.test.ts`, `tests/effects-browser.test.ts`, `tests/effects-noise-dsp.test.ts`, `tests/effects-noise-browser.test.ts`, `tests/effects-noise-playback.test.ts`, `tests/effects-noise-export.test.ts`, `tests/effects-noise-routes.test.ts`.

## Rows

| Row | Loom feature | What FormRec does | Where | Verified by |
| --- | --- | --- | --- | --- |
| R1-05 | Avatar instead of camera | The panel's "Bubble picture" switch: Camera or Avatar. Avatar records a still picture (the viewer's own, cropped to 256 px) or initials on a colour as the camera track, so the player and any export show it like a camera. When a recording has no camera track, `effects.json` `avatar` (initials, or `effects-avatar.png` uploaded beside the recording) is drawn as the bubble by the player layer. | `avatarStream` in effects-pipeline.ts; `[data-effects-source]`, `[data-effects-avatar-*]`; `PUT /api/effects/:id/avatar`; `effects.json` `avatar`; MCP `formrec_set_bubble_layout` `avatar` | effects-browser "processes a 720p camera..." (avatar stream colour); effects-routes "takes an avatar picture as a PNG only..."; effects-schema (avatar validation). The player's avatar-without-camera drawing has no browser test. |
| R1-14 | Bubble across apps (desktop) vs one tab | The layout is recording data: `effects.json` per recording and the viewer's choices in `localStorage` `formrec.effects` (`Prefs` in effects-layout.ts). The floating window over other apps is the desktop agent's; it reads the same `Prefs` shape and `bubbleRect`. In the browser the bubble is laid out on the studio stage and the player. | effects-layout.ts `Prefs`, `bubbleRect`; schema.ts | effects-schema "is the same geometry on the client"; effects-pipeline "reads remembered choices defensively" |
| R1-15 | Bubble shapes | Circle, rounded square (Loom's squircle), square, portrait (3:4). Loom's landscape rectangle is not offered: the brief asked for these four. | `[data-effects-shape]`; CSS `[data-effects-bubble="<shape>"]` | effects-browser player test (portrait geometry, shape attribute); check-view test (rounded) |
| R1-16 | Bubble sizes | Five steps (12, 16, 20, 26, 34 percent of the picture's width) on a slider, changeable before and during a take. | `SIZE_STEPS`; `[data-effects-size]` | effects-schema "puts a corner bubble a margin from the edges, at the size step"; browser geometry checks at size 4 |
| R1-17 | Bubble position | The four corners (buttons) or anywhere by dragging the bubble on the studio stage (or the #/effects check view); a drop near a corner snaps to it; remembered. | `dropPosition`; `[data-effects-corner]`, `[data-effects-handle]` | effects-pipeline "snaps a dragged bubble..."; effects-browser check-view test (drag to the centre, stored position 0.5) |
| R1-18 | Bubble fills the screen | Double-click the bubble on the stage, the "Fill the screen" button or the `effects.fill-bubble` command: while recording this becomes a `fill` span on the take's clock, and the player gives the camera the whole picture during it. | `SpanClock`; `[data-effects-fill]`; `data-effects-span="fill"` | effects-pipeline "records hide and fill spans..."; effects-browser check view (double-click sets fill) and player (fill span covers the stage); screenshots effects-check-fill.png, effects-player-fill.png |
| R1-20 | Camera frames | Ring, thick ring, glow, double, or none, in any colour; drawn with box-shadow so the bubble's box never changes. | `[data-effects-frame]`; `bubble.frame` | effects-browser player test (thick frame colour in the computed box-shadow) |
| R1-21 | Virtual backgrounds and blur | Blur, a solid colour, four preset gradients (Dusk, Studio, Forest, Ocean) or the viewer's picture. Blur uses the camera's own `backgroundBlur` constraint when the platform offers it; everything else (and blur elsewhere) uses FormRec's own segmentation, see Segmentation below. | `Renderer` in effects-render.ts; `browserBlur`; `[data-effects-background]` | effects-browser "processes a 720p camera..." (blur and preset run with `builtin` segmentation); effects-pipeline "separates a person-coloured figure..." |
| R1-22 | Camera filters | None, Vivid, Mono, Chrome, Warm, Vibey, Rainbow (a moving hue wash), as colour matrices in the shader. | `filterMatrix`; `[data-effects-filter]` | effects-pipeline "colour filters"; effects-browser (Mono output pixels are grey) |
| R1-23 | Touch up my appearance | A slider: an edge-preserving smoothing weighted by a skin-tone test, so skin is smoothed and edges, eyes and hair are kept; remembered. | shader `uTouch`, `skinLikelihood`; `[data-effects-touchup]` | effects-pipeline "knows skin tones..."; effects-browser touch-up run |
| R1-24 | Auto lighting | Levels from each frame's histogram (2nd and 98th percentiles, mean pulled toward 0.47), bounded so a dark room's noise is not blown up, and eased over frames so it never flickers. | `frameStats`, `autoLevels`; `[data-effects-autolight]` | effects-pipeline "auto lighting" |
| R1-25 | Flip (mirror) camera | Mirror switch, baked into the recorded camera track (set it before recording, as in Loom). | shader `uMirror`; `[data-effects-mirror]` | effects-browser mono-mirror run |
| R1-27 | Mic level indicator | The panel's meter, with a "too loud" state that turns it red (peak at or above 0.89, held for 0.8 s) and a quiet state. The studio's own meter stays as it was. | `loudness`; `[data-effects-meter][data-level]` | effects-pipeline "reads the level as quiet, ok or loud..."; effects-browser check-view test (meter leaves quiet with the fake microphone) |
| R1-28 | Background noise suppression | Applied at capture, so the track carries the cleaned voice: the browser's noiseSuppression, echoCancellation and autoGainControl through applyConstraints, then Off, Light gate or ML suppression. ML suppression is RNNoise (a recurrent neural network, BSD-3-Clause) as WebAssembly in an AudioWorklet, resampled to 48 kHz and cut into 480-sample frames at any context rate, with a strength (dry and wet mix) and a CPU guard that moves a take to the light gate when the render thread cannot keep up. Chosen per take in Settings, Effects (with a live before and after meter) and in the studio panel. | `processMic`, `NoiseSuppressor`, `Rnnoise`, `CpuGuard`; `effects-noise*.ts`, `effects-gate.ts`; `web/vendor/rnnoise/`; `[data-effects-noise-mode]`, `[data-effects-noise-strength]` | effects-noise-dsp (resampling, frame assembly, SNR +30 dB, speech energy kept); effects-noise-browser (module loads under the CSP, OfflineAudioContext at 48000 and 44100 Hz, capture chain on the fake microphone, Settings with layout shift 0); effects-pipeline "opens the gate for speech..." |
| R2-15 | Background noise suppression (post) | A per-recording "Noise filter": the same suppressor over the media elements through Web Audio, in the player (a button in the header) and on share pages (applied from the page's boot data, no switch for viewers). Off by default; the workspace default is `playerNoiseFilterDefault` in `<data>/effects/noise.json`; a recording's own choice is `noiseFilter` in effects.json and wins. Switching never pauses or seeks (the graph is built once and a message turns the wet mix on or off). Downloads keep the original audio; the edit export's "Apply noise filter" writes a separate `-clean` file with FFmpeg (arnndn with FORMREC_RNNOISE_MODEL, else afftdn). | `effects-noise-player.ts`; `noise.ts` (`noiseFilterFor`); `GET/PUT /api/effects/:id/noise-filter`, `/api/effects/-/noise`; share `boot.noiseFilter`; edit `ExportSchema.noiseFilter` | effects-noise-playback (toggle while playing, levels, CLS 0; share page applies the setting, follows the default, own off beats default on); effects-noise-export (astats noise floor 12 dB lower); effects-noise-routes |
| R2-17 | Recording enhancements | Touch-up and auto lighting are chosen before recording and baked into the camera track; what was applied is stored in `effects.json` `capture` for the record. Not adjustable afterwards, as in Loom. | `effects.json` `capture`; `layoutPatch` | effects-routes (capture stored and validated) |

## effects.json (for the export)

`<data>/recordings/<id>/effects.json`, validated by `EffectsSchema` (exported from `src/features/effects/schema.ts`). The edit feature's export (the one exporter: documents' Export, `formrec_export`, share's MP4 and Download MP4 go through it) reads it with `EffectsSchema` and renders the same layout with `bubbleRect(bubble, width, height)` and `bubbleRadius(bubble, bubbleWidth)` (`src/features/edit/adapters.ts` `readBubble`, `bubbleBox`): the shape as a rounded mask, the corner or dragged spot, the size, no bubble during hidden spans and the studio's camera-off ranges, and the camera over the whole picture during fill spans. `tests/edit-exportwire.test.ts` reads a rendered frame back and finds the bubble at `bubbleRect`'s place, and gone while the camera was off.

The studio calls the studio plugins (`camera`, `screen`, `mic`, `panel`, `stage`, `onState` in `web/src/studio.ts`), so the effects run in every take.

```json
{
  "effects": 1,
  "bubble": {
    "shape": "circle | rounded | square | portrait",
    "size": 3,
    "position": { "corner": "top-left | top-right | bottom-left | bottom-right" },
    "frame": { "style": "none | ring | thick | glow | double", "color": "#ffffff" }
  },
  "spans": [{ "startMs": 4000, "endMs": 9000, "mode": "fill | hidden" }],
  "avatar": { "kind": "initials", "text": "AL", "color": "#f97316" },
  "capture": {
    "source": "camera | avatar", "mirror": false, "filter": "none | vivid | mono | chrome | warm | vibey | rainbow",
    "touchUp": 0.4, "autoLight": true, "background": "none | blur | color | preset | image",
    "segmentation": "none | browser | builtin", "noiseSuppression": true, "strongNoiseFilter": false
  },
  "updatedAt": "2026-11-10T12:00:00.000Z"
}
```

- `position` is a corner, or `{ "x": 0..1, "y": 0..1 }`: the bubble's centre as fractions of the picture, clamped so the bubble stays inside.
- `size` 1 to 5 picks the width from `SIZE_STEPS` (0.12, 0.16, 0.2, 0.26, 0.34 of the picture's width); circle, rounded and square are square, portrait is 4:3 tall at that width. Corner bubbles sit `MARGIN` (0.025 of the picture's width) from the edges.
- Corner radius: circle half the width, rounded 22 percent of the width, portrait 12 percent, square none.
- Frames are drawn outside the bubble: ring 3 px, thick 6 px, glow an 18 px blur over 3 px, double two 3 px rings with a 3 px dark gap, at 1080p scale.
- `spans` are on the recording's timeline (ms), sorted, never overlapping (`normalizeSpans`). In a `fill` span the camera covers the whole picture (cover-cropped); in a `hidden` span there is no bubble. The player switches at its time updates (about four times a second).
- `avatar` is shown as the bubble only when the recording has no camera track; `{ "kind": "image", "file": "effects-avatar.png" }` names the picture beside the recording.
- `capture` is informational: these effects are already in the camera track.
- No file means the defaults: a circle, size 3, bottom right, white ring, no spans.

## Routes and tools

- `GET /api/effects/:id` gives `{ recordingId, stored, effects }` (defaults when nothing is stored). `PUT /api/effects/:id` takes a patch (bubble fields merge; spans, avatar and capture replace; `avatar: null` removes it). `DELETE /api/effects/:id` forgets it. `PUT /api/effects/:id/avatar` takes a PNG of at most 512 KB, checked by its signature, saved as `effects-avatar.png` (served by the media route through the feature's `files` pattern `^effects-avatar\.png$`). All behind the token; ids are checked; unknown recordings are 404.
- MCP: `formrec_bubble_layout` (read only) and `formrec_set_bubble_layout` (shape, size, corner or at, frame, spans, avatar initials).
- The studio saves the layout on `onState('saved', ctx, id)`.

## Segmentation: what quality it reaches

The browser's `backgroundBlur` constraint is used when the camera offers it (Chrome on some platforms); it does blur only. Everywhere else FormRec segments a 160 x 90 copy of each frame: a head-and-shoulders prior, a colour model learned as it runs (background colours from the frame's edges, person colours from its centre, then its own confident answers), and motion near the body, smoothed in space and over frames, upsampled and feathered in the shader. On a synthetic person-coloured figure against a distinct background it separates cleanly within 12 frames (unit test). It has not been measured on real people: the test machine's fake camera shows a synthetic pattern. Expected weak spots: hair or clothes close to the wall's colour, hands far from the body, a person sitting far off centre, and edges that lag a fast move by a few frames. It is good enough for a blurred background behind a centred speaker; for a replaced background it is noticeably rougher than a learned model. No model was vendored.

## Measurements

Measured on the build machine, which is a shared 2 CPU VM (load average 40 to 75 during the runs, 16 other build agents) whose WebGL2 is SwiftShader, a software renderer; the numbers say nothing about a machine with a GPU, where this shader costs well under a millisecond.

- Frame time at 1280 x 720 (tests/effects-browser.test.ts, no CPU throttling, `--silent=false` prints it), at load average 14 (mean / p95 per frame, 2.5 s per run): no effects 14.0 / 21.2 ms; mono and mirror 19.7 / 54.9 ms; touch-up, auto lighting and Vivid 24.9 / 38.7 ms; blur with the built-in segmentation 27.2 / 40.0 ms; a preset background with every effect 31.7 / 34.5 ms in the worker, 28.3 / 59.5 ms on the page, 17.4 / 23.0 ms on the video-element path. A run at load 20 gave 18.0 ms with no effects and 98.3 ms for blur. At load 40 to 70 every path took 500 to 900 ms a frame. These are SwiftShader numbers, so only the ratios mean anything: segmentation and the blur pass cost the most. The drawing runs in a worker where the browser allows it, so the page stays responsive however slow a frame is; frames that cannot be drawn in time are dropped by the processor's two-frame queue.
- CPU-side parts in Node at load 67: segmentation 4.4 ms a frame (160 x 90), frame statistics 0.54 ms.
- Layout shift at 4x CPU throttling (Chromium's layout-shift observer from the first frame): the #/effects check view, with preview, every control changed, a drag and a double-click: 0. The player with a stored layout, through a fill span and a hidden span: 0. The bubble is placed by `transform` only and held invisible (not moved) until its layout arrives.

## Not built

- Loom's player-side noise filter for already recorded audio (FormRec filters at capture).
- A landscape bubble shape.
- During a fill span the camera covers the player's native controls; the bubble lets clicks and keyboard through (pointer-events none), but the control bar is not visible until the span ends.
- The floating bubble window over other apps (the desktop agent's, from this layout data).
- The export draws the bubble's shape, size, position, hidden and fill spans, but not its frame (ring, glow, double) and not an avatar drawn by the player when there is no camera track.
