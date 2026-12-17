# Android and Touch

FormREC for Android (from v0.15.0) runs on Android 14 or newer, on 64-bit ARM tablets, phones and desktop-mode devices (Samsung DeX, Chromebook-class). It is the same window as on the desktop, in an Android WebView, with an engine of its own inside the app and Android's own screen recording. The Android app is **in testing**: it is built and listed with each release but has not been checked on a physical device.

## Install

1. Download `formrec-<version>-android-arm64.apk` from FormREC's release on formcompiler's release page ([[Getting-Started]]).
2. Open it on the device and allow the install.
3. FormREC for Android and the older FormREC Companion (which sends a phone's screen to FormREC on a computer) install side by side.

## Layouts

| Device | Layout |
| --- | --- |
| At least 1024 dp wide with a mouse or touchpad | the desktop layout |
| At least 600 dp | the tablet layout, touch-sized |
| Narrower | the phone layout |

The full menu row shows on every screen and scrolls sideways on a narrow phone.

## Record

1. Studio (or File, New Recording). The Studio on Android is one panel.
2. Choose what to record: the screen, the front or back camera, the screen with the camera as a bubble, or the camera with your effects.
3. Type a title, set the microphone switch, press **Record**.
4. Android asks before every screen take which screen to record and, the first time, for the camera and the microphone.
5. While it records, a notification says so and has a **Stop** button. Press Stop there or in the Studio.

The take is encoded on the device (H.264 video, AAC sound, MP4) and lands in the library. With the screen and the camera, the camera plays as the bubble over the screen.

## What else works

- **Effects:** View, Camera and effects (mirror, touch-up, auto light, background blur or picture, colour filters, the avatar). In the player, the bubble's layout and the Noise filter work as on the desktop.
- **Transcripts:** Transcribe in the Transcript panel runs Whisper on the device (WebGPU when there is one). The speech model, about 80 MB, is downloaded once from huggingface.co after you agree. Captions, transcript downloads and Ask use it.
- **Library and player:** every take plays in FormREC's player. A video another app shares or opens with FormREC (MP4 or WebM) becomes a recording.
- **Edit and export:** trim the start and end, cut ranges out, split, move and remove spans, keep versions, and export the edited take as MP4. Each cut lands on its exact frame.
- **Ask and providers:** Preferences, AI has the same providers as the desktop; keys are sealed on the device by a key in the Android Keystore.

## Saving

Every save goes through Android's save sheet (ACTION_CREATE_DOCUMENT), so you choose the folder and the name: File, **Save to This Device...** (with a recording open), every download or export in the window, and the editor's MP4 export.

## Agents

The agent dock lists Ask, Ollama when a server answers at its address, and Claude Code, Codex, OpenCode and Grok Build when they are installed in Termux; it starts them in Termux. Termux needs two things once:

1. FormREC allowed to run commands in Termux (Android settings, Apps, FormREC, Permissions);
2. `allow-external-apps=true` in `~/.termux/termux.properties`.

Until then the dock explains these two steps.

## On the desktop only

Anything the Android engine does not answer says "This is not on Android: FormREC's desktop app has it." That includes guests, Live, sharing and the relay, the editor's other tools (clips, music, frame and background, noise reduction, replaced speech, burnt-in captions, the bubble composed into an export, WebM, GIF and sound-only exports), agent walkthroughs, and FormREC's MCP server.

## Related

[[User-Manual]] · [[Manual-Files-and-Export]] · [[Android]]
