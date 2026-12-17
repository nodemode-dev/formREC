# Window

The window is the client in `web/`: vanilla TypeScript compiled by `tsc`, no framework and no bundler. The family shell is static in `web/index.html` (the title bar with the menus, the sidebar, the status bar and the Settings dialog), so it exists before the first paint; views fill reserved space in it. Every colour, radius, size and z-index is a token at the top of `web/app.css`.

## Layout

| Path | What lives there |
| --- | --- |
| `web/index.html` | the shell: title bar, sidebar (views, Share and follow, Record, Learn), status bar, the Settings dialog with its built-in sections |
| `web/app.css`, `web/views.css`, `web/styles/` | tokens and the shell; the working views scoped to `.rv` roots; one stylesheet per feature |
| `web/src/app.ts` | the router and views |
| `web/src/prepaint.ts` | served as prepaint.js before `app.css`: the theme and size before the first paint |
| `web/src/menus.ts`, `web/src/menu.ts`, `web/src/native-menu.ts` | `MENUS` (the one menu list), the in-window menu bar, the macOS menu bar |
| `web/src/titlebar.ts` | FormREC's own titlebar on Linux and Windows |
| `web/src/settings.ts`, `web/src/preferences.ts`, `web/src/prefs.ts`, `web/src/theme.ts`, `web/src/ui-scale.ts` | Preferences, themes and interface size |
| `web/src/home.ts`, `web/src/library.ts`, `web/src/studio.ts`, `web/src/player.ts` | Home, the Library, the Studio, the player |
| `web/src/player-controls.ts`, `web/src/player-keys.ts`, `web/src/sync.ts` | the control bar, the key map, keeping tracks in step |
| `web/src/features/registry.ts` | the client's extension points: player panels, actions, controls and layers, recording actions, settings sections, view routes, studio plugins, commands |
| `web/src/features/` | one module per feature ([[Feature-Modules]]) |
| `web/src/agent-bridge.ts`, `web/src/agent-commands.ts` | the window's end of the agent bridge: every page, menu row, action and preference as a command with typed params and a risk |
| `web/src/dock/`, `web/src/dock-adapter.ts` | the agent dock |
| `web/src/view-kit.ts`, `web/src/dom.ts`, `web/src/meter.ts` | inline SVG icons, panels, fields; `h()`; the level meter |
| `web/src/android.ts`, `web/src/android-whisper.ts` | the Android branch: save sheet, Whisper in the window |
| `web/guest.html`, `web/share.html`, `web/phone.html`, `web/desktop-*.html` | the guest page, the share page, the phone page, the desktop app's floating windows |
| `scripts/build-web.mjs`, `scripts/copy-web.mjs` | building and copying the client into the build |

## How it works

Feature modules register what they add at module load, before the first route is drawn, so every slot is filled in the view's first frame and nothing is inserted into a live view later. The menu bar is `MENUS`; on macOS `mountMenus` hands the same list (without Edit and Window) to the native menu instead of drawing it. Menus open over the page in the menu layer and never move anything.

Every play goes through `startPlay` in `player-controls.ts`: a play the browser refuses leaves the bar and the frame paused with the reason shown.

## The contract

1. Build DOM with `h()`; never parse text as HTML. Render links from a recording only when they are http(s).
2. Zero flash and zero layout shift: reserve space, then update text and attributes in place. Images carry their size.
3. Find elements by data attributes, never by visible text.
4. Style a feature in `web/styles/<id>.css` with tokens only, scoped under its own attribute or class.
5. A new UI action is a command in `web/src/features/registry.ts`, so agents can run it.
6. Do not add `play().catch(() => undefined)`; go through `startPlay`.
7. Release what a view holds when its signal aborts.

## Gotchas

- `web/src/sync.ts` still has two swallowed plays (follow and seek); CLAUDE.md marks that open.
- The client compiles with its own `web/tsconfig.json`; `npm run check` runs both type checks.

## Related

[[Architecture]] · [[Feature-Modules]] · [[Manual-Settings]]
