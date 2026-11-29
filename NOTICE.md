# Notices

FormRec is licensed under Apache-2.0 (see LICENSE). It uses and ships the following.

## Dependencies

| Package | Licence | Use |
|---|---|---|
| @modelcontextprotocol/sdk | MIT | the MCP server (`formrec mcp`) |
| playwright | Apache-2.0 | the headless recorder for agent-made walkthroughs; Chromium is downloaded by `npx playwright install chromium`, not shipped |
| selfsigned | MIT | the certificate the guest listener makes for this computer |
| zod | MIT | parsing walkthroughs and recordings |
| @node-saml/node-saml 5.2.0 | MIT | SAML 2.0 single sign-on on the relay (signed responses and assertions checked with xml-crypto) |
| xml-crypto, xml-encryption, xml2js, xmlbuilder, xpath, @xmldom/xmldom, @xmldom/is-dom-node, escape-html (node-saml's dependencies) | MIT | XML signatures, encryption, parsing and building for SAML |
| sax (node-saml's dependency, through xml2js) | BlueOak-1.0.0 | the XML parser xml2js uses |
| @types/node, @types/qs, @types/xml2js, @types/xml-encryption, undici-types (node-saml's dependencies) | MIT | type declarations only; no code runs |

Development only: typescript (Apache-2.0), vitest and @vitest/coverage-v8 (MIT), @types/node (MIT).

## Desktop app

| Component | Licence | Use |
|---|---|---|
| Node.js 22 runtime | MIT, with the licences of the libraries it bundles (shipped as `app/NODE_LICENSE`) | runs `formrec serve --desktop` inside the app; downloaded from nodejs.org by `setup/stage_desktop` and checked against `setup/node-runtime.sha256` |
| tauri (with its tray-icon feature), tauri-build and the Tauri plugins in `src-tauri/Cargo.toml` (single-instance, shell, dialog, opener, deep-link, notification, global-shortcut) | MIT or Apache-2.0 | the desktop window, the sidecar, the native menu, the tray, `formrec://` links and file associations, native notifications, global shortcuts |
| objc2, objc2-app-kit (macOS only) | MIT or Apache-2.0 (or Zlib) | the floating windows' macOS behaviour (above full-screen apps, left out of screen capture) |
| objc2-foundation, block2 (macOS only; already in the lock through tauri and wry) | MIT or Apache-2.0 (or Zlib) | recording an iPhone or iPad on USB through AVFoundation and CoreMediaIO, system frameworks (`src-tauri/src/phone.rs`) |
| the crates in `src-tauri/Cargo.lock` | MIT or Apache-2.0 (each crate's own) | linked into the desktop shell |
| the production npm dependencies above | as listed | staged into the app's resources without install scripts or browsers |

## Demos and art

| File | Source | Licence |
|---|---|---|
| `demos/self-tour/*` | recorded by FormRec from this repository (`scripts/make-demos.mjs`) | Apache-2.0 |
| `demos/studio-guest/*` | pictures generated with FFmpeg, voices synthesised with FFmpeg's flite filter (CMU Flite, BSD-style), recorded by FormRec; see its CREDITS.md | Apache-2.0 |
| `assets/app-icon/*`, `src-tauri/icons/*` | FormRec's official app icons (tile, dark and light) from nodemode.ai, resized | all rights reserved by nodemode.ai; not covered by Apache-2.0 |
| `web/brand/*` (including `phone-*.png`, the phone page's home screen icons), `extension/icons/*` | FormRec's official in-app mark (with drop shadow, dark and light) and app icon from nodemode.ai, cropped and resized | all rights reserved by nodemode.ai; not covered by Apache-2.0 |
| `src/features/**`, `src/relay/**`, `src/apps/**`, `src/mail/**`, `src/wtdiff/**`, `shared/**`, `web/src/features/**`, `web/src/*-*.ts`, `web/styles/*`, `web/*.html`, `web/formrec-record-sdk.d.ts`, `extension/*` (but its icons), `web/src/formrec-sdk.ts`, `web/src/formrec-embed.ts`, `web/src/formrec-record-sdk.ts`, `relay/*.md` | written for FormRec; the zip reader and writer, the QR encoder, the person segmenter, the SMTP client, the PostgreSQL wire protocol, the JWT, OIDC, OAuth 2.1 and SCIM code are FormRec's own; icons are drawn inline as SVG | Apache-2.0 |
| whisper.cpp and its models (not shipped) | MIT | transcription, used when the person installs whisper.cpp; a model (tiny to large-v3-turbo, from huggingface.co/ggerganov/whisper.cpp, or small.en-tdrz from huggingface.co/akashmjn/tinydiarize-whisper.cpp) is downloaded only on the person's click and checked against whisper.cpp's SHA-1 and its SHA-256 and size |
| `web/vendor/rnnoise/rnnoise.wasm` | RNNoise (BSD-3-Clause; Jean-Marc Valin, Mozilla, Xiph.Org Foundation, Mark Borgerding) as built in @jitsi/rnnoise-wasm 0.2.1 (Apache-2.0), file `dist/rnnoise.wasm`, SHA-256 677147b9248aedc0a00de79dc090d1ecead37c08c8bb773a790da16109d2c487, with RNNoise's default model weights | BSD-3-Clause and Apache-2.0; both licence texts ship beside it (`COPYING-rnnoise.txt`, `LICENSE-rnnoise-wasm.txt`, `SOURCE.txt`); none of the package's JavaScript ships |
| `tests/fixtures/saml/onelogin-2014-05-28.*`, `tests/fixtures/saml/verizon-idp-hub-2014-06-05.*` (tests only, not shipped) | signed SAML responses and their certificates from node-saml's test suite, github.com/node-saml/node-saml `test/tests.spec.ts` and `test/types.ts` | MIT (Copyright (c) 2012 Henri Bergius, (c) 2011 Michael Bosworth) |
| `apps/android/gradlew`, `apps/android/gradlew.bat`, `apps/android/gradle/wrapper/*` (gradle-wrapper.jar SHA-256 7d3a4ac4de1c32b59bc6a4eb8ecb8e612ccd0cf1ae1e99f66902da64df296172) | the Gradle Wrapper 8.10.2 from gradle.org | Apache-2.0 |
| Robolectric 4.14.1, androidx.test:core 1.6.1, androidx.work:work-testing 2.10.0, com.vaadin.external.google:android-json 0.0.20131108.vaadin1 (the Android app's tests only, fetched by Gradle, not shipped in the app) | Maven Central and Google Maven | MIT (Robolectric), Apache-2.0 (the others) |
| scrcpy server 3.3.1 (`scrcpy-server-v3.3.1`, not shipped) | Apache-2.0 (Copyright (C) 2018 Genymobile, Copyright (C) 2018-2025 Romain Vimont; github.com/Genymobile/scrcpy) | recording an Android phone or emulator: downloaded once, at first use, from the scrcpy release on github.com into `<data>/phone/scrcpy/`, accepted only with SHA-256 a0f70b20aa4998fbf658c94118cd6c8dab6abbb0647a3bdab344d70bc1ebcbb8 (the value the release publishes), pushed to the phone over adb and run there; the client side of its protocol is FormRec's own (`src/features/phone/scrcpy.ts`, `mkv.ts`) |
| adb, Android SDK Platform-Tools (not shipped) | Android Software Development Kit License (Google's terms) | talking to an Android phone; used only when the person has installed it (PATH, ANDROID_HOME, ANDROID_SDK_ROOT or the SDK's usual folder) |
| cloudflared (not shipped) | Apache-2.0 | the public-link tunnel, when the person installs it or clicks Download cloudflared (fetched from github.com/cloudflare/cloudflared releases into `<data>/bin`); Tailscale and ngrok are used only when the person has them |
| `apps/*` (the other products' halves of the integration apps) | written for FormRec | Apache-2.0. They name packages installed in the vendor's own tooling when the owner deploys them, not shipped by FormRec: `@hubspot/ui-extensions` (HubSpot's) and react (MIT) for the HubSpot card; `@forge/api`, `@forge/resolver`, `@forge/bridge` (Atlassian's Forge terms) and esbuild (MIT) for the Jira app; AndroidX, Jetpack Compose, WorkManager and kotlinx-coroutines (Apache-2.0) and Google Play services' code scanner (Google's terms) for the Android app; the iOS app uses system frameworks only; Zendesk's app SDK loads from Zendesk's CDN at run time |
| `relay/Dockerfile` | written for FormRec, built on the official `node:22-slim` image (Node.js MIT; the image's Debian packages under their own licences) | Apache-2.0 |
| FFmpeg, flite, espeak-ng (not shipped) | LGPL/GPL (FFmpeg), BSD-style (flite), GPL (espeak-ng) | used when present on the computer for exports, posters, noise reduction and synthesised voice; FormRec runs them as separate programs |
| `web/views.css`, `web/src/view-kit.ts`, `web/src/meter.ts` | written for FormRec; the icons are drawn inline as SVG | Apache-2.0 |
| `.claude/skills/*`, `.agents/skills/*` | written for FormRec; `references/tools.md` is generated from the MCP server | Apache-2.0 |
| `docs/images/*` | screenshots of FormRec | Apache-2.0 |

No third-party media, fonts or icons ship with FormRec. The one third-party file it ships is the RNNoise WebAssembly module above. 0.6.0 adds one npm dependency, @node-saml/node-saml, with the packages it brings in the rows above.
