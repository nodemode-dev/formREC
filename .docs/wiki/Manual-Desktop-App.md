# The Desktop App

The desktop app for macOS, Windows and Linux is the same window as the browser version, around the same server: it starts that server with a bundled Node 22 on 127.0.0.1 and shows the window once the page is ready, so there is no white flash. What it adds is mostly for recording other apps: floating controls over every app, a tray menu, system-wide shortcuts, click highlights and direct display capture on Linux.

## Install

Download it from formai.tools or the FormREC releases on formcompiler ([[Getting-Started]]). It needs macOS 14 or newer, Windows 10 or newer, or Linux with glibc 2.35 or newer.

| Your computer | File |
| --- | --- |
| Mac with Apple silicon | `formrec-<version>-macos-arm64.zip`: unzip and open FormREC |
| Mac with an Intel processor | `formrec-<version>-macos-x86_64.zip` |
| Windows PC | `formrec-<version>-windows-x86_64-setup.exe` (installer) or the portable `.zip` |
| Linux PC | `formrec-<version>-linux-x86_64.zip`, holding the AppImage |

The Linux AppImage adds FormREC to your desktop's applications menu the first time it starts; Preferences, Appearance, Applications menu turns that off.

## Floating over every app

While a screen take records, FormREC floats these over every app (Preferences, Desktop app):

| Setting | What it does |
| --- | --- |
| Camera bubble | the camera bubble on top of every window |
| Recording controls | a small bar with pause, stop, restart, cancel, draw and confetti |
| Highlight clicks | a ripple where each click lands, in any app (macOS and Windows) |
| Keep a click log | saved with the recording as ripples the editor can show, hide or zoom to later |
| Zoom to clicks | automatic zoom from the click log |
| Display | the display the Studio records |
| Hide desktop clutter | hides desktop icons while you record (macOS, Windows, GNOME and XFCE; KDE Plasma has no setting an app may change) |
| Do not disturb | silences notifications while you record (set up once; FormREC shows how for macOS and Windows) |
| Shortcuts | the system-wide shortcuts below |
| Command line | installs the `formrec` command |
| Notifications | FormREC tells you when a recording is saved or shared; Test shows one |

## The tray

The FormREC icon in the menu bar (macOS) or system tray (Windows, Linux):

- Quick Record: Screen and Camera, Quick Record: Camera, Quick Record: Audio
- Pause (Resume while paused), Stop and Save, Restart, Cancel (while recording)
- Open FormREC, Quit FormREC

## System-wide shortcuts

| Key | Does |
| --- | --- |
| Alt+Shift+L | start or stop |
| Alt+Shift+P | pause or resume |
| Alt+Shift+R | restart |
| Alt+Shift+X | cancel |
| Alt+Shift+D | draw over the screen |
| Alt+Shift+E | confetti |

Change them in Preferences, Desktop app, Shortcuts. A shortcut another app already holds is reported as not bound.

## The titlebar and menus

- **macOS:** the menus are only in the system menu bar, built from the same list as the window's; the window keeps its traffic lights.
- **Windows and Linux:** FormREC draws its own titlebar: the app mark and the menus, the title in the middle, minimise, maximise or restore and close at the right. Drag it by its empty space, double-click to maximise, resize from any edge.
- **Linux:** Preferences, Appearance, Titlebar can use the desktop's titlebar instead, with the menus in a row of their own under it.

## Recording on Linux

On X11 the desktop app records the display you pick directly, with no system picker (Studio, Display); elsewhere the system's own picker asks what to share. The AppImage uses the system's Wayland libraries; `FORMREC_BUNDLED_WAYLAND=1` keeps its own.

## Agent walkthroughs

Walkthroughs an agent records headless need Playwright's Chromium, which is not bundled: Help, **Install the Recorder Browser...** downloads it once. The Studio does not need it.

## Connecting agents to the installed app

```json
{ "mcpServers": { "formrec": { "command": "/Applications/FormREC.app/Contents/MacOS/formrec-desktop", "args": ["mcp"] } } }
```

`formrec agents install` registers the installed app's `formrec-desktop mcp` when the app is on this computer (it brings its own Node).

## Related

[[User-Manual]] · [[Manual-Keyboard-Shortcuts]] · [[Desktop-Shell]]
