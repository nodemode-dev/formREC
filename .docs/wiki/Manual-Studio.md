# The Studio

The Studio is where you record. Every source (the screen, each camera, each microphone, each guest) records to its own track and uploads in two-second chunks while it records, so closing the tab loses at most one chunk. Open it with the sidebar's Studio, File, New Recording (Ctrl+N), or the sidebar's Record group (Screen, Camera, Audio only).

## Layouts

The row above the stage picks the layout.

| Layout | Records |
| --- | --- |
| Screen+cam | the screen, the camera and the microphone (the camera shows as a bubble) |
| Screen | the screen and the microphone, no camera |
| Camera | the camera and the microphone, full stage |
| Audio | audio only, for a podcast |
| Meeting | a call on this computer: its window, its sound and your microphone, each its own track |
| Slides | slides (images, or a PDF shown in a tab) or a browser tab, with your camera beside it; each slide becomes a chapter |
| Canvas | a designed backdrop with a heading, text and your camera |

The screen can be the whole screen, a window, a browser tab, the current tab, or a region (left, top, width and height as % of the screen). Quality is 720p, 1080p, 1440p or 4K (2160p).

## Recording a take

1. Choose the layout and, in **Source**, the title, what to share, the quality, the camera and the microphone.
2. **Get ready** (Alt+Shift+L) shows the sources on the stage and counts down.
3. **Record**. While it records: **Pause** (Alt+Shift+P), M drops a chapter mark, Alt+Shift+K takes a screenshot, Alt+Shift+B rewinds (trims the end you just said), Alt+Shift+V turns the camera on or off.
4. **Stop** (Alt+Shift+S), then **Save**. **Restart** (Alt+Shift+R) starts again; **Cancel** (Alt+Shift+C) throws the take away.

A dBFS level meter is always on screen, with the target band, peak hold, a clip light and a count.

If you stop sharing the screen, or the camera of a camera take is unplugged, the take stops by itself and waits for **Save**. When another source goes away (the microphone, the camera beside a shared screen), the rest keeps recording and the status line says what is missing.

If the studio closes during a take, or a take could not be saved, **Takes**, Unsaved takes offers to recover it, without its marks. A take whose window closed while it recorded is offered after two minutes.

## The Studio tools

The column beside the stage has these tabs (some appear only where they apply).

| Tab | What is in it |
| --- | --- |
| Source | title, what to share, quality, camera, microphone, devices (Refresh devices), Computer sound on its own track (Meeting), the region |
| Display | desktop app only: which display to record; on X11 Linux the display is recorded directly, with no system picker |
| Phone | record a phone on the same Wi-Fi as another source |
| Camera | Camera and effects: the bubble's shape (circle, rounded, square, portrait, landscape) and size, filters, touch-up, auto lighting, background blur or picture, mirror; the AI avatar |
| Sound | Check level (speak for six seconds), noise suppression, Voice master (a lossless 48 kHz 24-bit WAV beside the Opus track, with every browser process off, and "Start with 8 s of room tone") |
| Scene | Canvas and slides; the bubble's place on the picture |
| Prompter | speaker notes (only you see them; never recorded), the teleprompter on the stage, and Script (one paragraph at a time; Space marks it done and drops a chapter) |
| Voice | voice-over settings for this take |
| Guests and captions | guests on this network (below), and Live captions |
| Live stream | stream to YouTube, Twitch, LinkedIn, Facebook or any RTMP or RTMPS server while recording, and a live link for viewers |
| Distractions | desktop app: Hide desktop clutter and Do not disturb while you record |
| Takes | the Tracks list with each track's upload, chapter marks, screenshots, and recovery |
| More | the rest that features add |

## Guests on this network

1. Guests and captions, **Let guests join on this network**.
2. A guest on the same Wi-Fi opens the link and enters the pairing code (five minutes, one use).
3. Each guest records their own camera and microphone at full quality and sends it as it goes; the call is only for talking (each guest hears everyone but themselves).

Nothing leaves the network: the guest listener is HTTPS with a certificate this computer makes, on port 8771, only while guests are on. Preferences, Guests holds the guest port and the paired devices.

## Going live

1. Live stream, **Add destination**: a name, the server address and the stream key (YouTube has a preset).
2. Record as usual; the stream shows what the player shows. A failing stream never stops the recording, and the stream key never appears on a command line.
3. **Turn link on** gives viewers a live link on this network or your tunnel (about 10 seconds behind), for Anyone with the link, Anyone with the password, or Only these people. Not through the relay.

Live needs FFmpeg and the desktop or browser app; it is not on Android.

## Studio shortcuts

| Key | Does |
| --- | --- |
| Alt+Shift+L | get ready, then record |
| Alt+Shift+P | pause or resume |
| Alt+Shift+S | stop the take |
| Alt+Shift+R | restart the take |
| Alt+Shift+C | cancel the take |
| Alt+Shift+B | rewind (trim the end) |
| Alt+Shift+V | camera on or off |
| Alt+Shift+K | screenshot |
| Alt+Shift+N | speaker notes on the stage |
| Alt+Shift+O | open the Studio |
| M | chapter mark (not while typing) |
| Space | in Script mode: this paragraph is done, next |
| PageDown, Right, Space / PageUp, Left | in the Slides layout: next / previous slide |

The desktop app adds system-wide shortcuts that work in any app ([[Manual-Desktop-App]]).

## Related

[[User-Manual]] · [[Manual-Player-and-Editing]] · [[Manual-Desktop-App]] · [[Studio-and-Guests]]
