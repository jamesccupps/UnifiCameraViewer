# Roadmap

Owner requests after running 1.1.0 on the real consoles (2026-10-26), and later. Each item records what's already known from the code and the live run, the likely approach, and what's still open. Items 1-7 shipped in 1.2.0 and 8-11 in 1.3.0. The follow-ups built for 1.4.0 are: #1's brightness/contrast, #5's grid window, #6's small updates, the housekeeping item, and the new #12 and #13.

Evidence from that session: self-test run against both real consoles (scratch copy of the config). It covered the 4 saved windows, 3 normal and one 360° camera in quad, all on channel 2 (Low, 640×360 / 640×640). All 4 were live at 0.35-0.44 s lag with 0-1 dropped frames over 20 s, and the quad ran on hardware GL (Iris Xe, D3D11).

---

## 1. Picture looks dark / should be lighter

**Status:** cause found and fixed (2026-10-27), shipped in 1.2.0. Falsification test 2 below hit:
- Every measured camera sends full-range luma, but three of the four don't flag it. Chromium reads those as limited range and turns everything below Y=16 solid black. One camera's picture in the app was 6.0% pure black, against 0.1% for a correct PC-range decode.
- The app now rewrites the SPS to declare full range (`src/avc-range.js`). Afterwards it measured 0.02%. Shadows keep their detail; mid-tones barely move.
- Right-click → **Color range** overrides per camera.
- Brightness/contrast: built for 1.4.0 at the owner's request (2026-10-27). Right-click → **Adjust picture…** has Brightness and Contrast sliders (50-200 %), saved per window as `picture`. It's a CSS filter on the video and the dewarp canvas. The range suite measures it on screen: brightness 200 % shows Y=24 as ~48, and contrast 50 % lifts black to ~64. It's cosmetic and can't recover shadow detail the encoder dropped. Test 1 below (side by side with Protect's web view) still needs the owner.

Original notes:

Known:
- Nothing in the app alters color. There are no CSS filters on `<video>`, and the dewarp fragment shader is a plain `texture2D` passthrough.
- Overlays only darken their own area: the name label (`rgba(0,0,0,.55)`) and the hover bar (`.78`, only while hovering).
- The saved windows all use the Low channel. It's softer, but that alone shouldn't change brightness.

Falsification tests, in order:
1. Same camera, same channel, same moment: screenshot Protect's web live view and the Protect Panes window side by side and compare mean luma. If they match, the darkness is the camera's exposure or image settings in Protect, not this app.
2. If Panes is darker, capture an init + media segment and check the H.264 VUI `video_full_range_flag` / `colour_primaries` (`ffprobe -show_streams`). A range mismatch between what the camera flags and what Chromium assumes would crush the blacks.

Possible app-side fix if (1) points at us: a per-window brightness/contrast adjustment (CSS `filter`, GPU-cheap). Tradeoff: it's cosmetic. It won't recover shadow detail the encoder already threw away.

## 2. Hide the status dot + camera name, and collapse it on small windows

**Status:** built, shipped in 1.2.0. Mock-suite tests cover it. Not yet tried on the real consoles.

- Global: camera list → **Show camera names** (`settings.showNames`) hides the dot and label in every window. It's the master switch.
- Per window: right-click → **Show name** (`windows[key].hideName`). It's greyed out while the global switch is off.
- Small windows: when the full label would be wider than 50% of the window (`LABEL_MAX_SHARE` in camera.js), only the dot is shown. The full label comes back when the window is widened. It's measured on every resize, so long and short names each collapse at their own width.
- Open: whether 50% feels right on the real windows. A 353 px window with a 27-character label sits just under the line, at about 47%. Also open: whether the dot alone should hide on very small windows.

## 3. Time on 360° dewarp views

**Status:** built (2026-10-27), shipped in 1.2.0, as option (a) below. Right-click → **Show time** (`windows[key].clock`) overrides the default for any window. Format: `YYYY-MM-DD HH:MM:SS`. It shows only over live video and hides on windows too narrow for it. `npm run test:mock` covers it.

Background: confirmed app limitation. Normal cameras show the camera's own timestamp bottom-right. The 360° quad shows none, because the timestamp is in a corner of the fisheye frame, outside the circle the dewarp samples.

Options:
- **(a) App-drawn clock** in a corner of the dewarp canvas, from the PC clock, offset by the measured live lag (~0.2-0.7 s). Simple and always legible. Tradeoff: it's PC time, not NVR time. If the PC isn't on NTP it won't match recordings.
- **(b) Copy the camera's own timestamp region** from the raw fisheye frame and composite it into the canvas. It's the camera's real time, true to the frame. Tradeoff: the timestamp's position and size vary by model and setting. At 640×640 Low it's barely readable, and it needs a calibration step like the image circle.
- (c) Stream timestamps: not usable. The library rebases timestamps to zero on every (re)connect.

Recommend (a), on by default in dewarp modes only, with a per-window toggle and the format matched to Protect's timestamp.

## 4. Apply to all cameras

**Status:** built (2026-10-27), shipped in 1.2.0.
- Right-click → **Apply to all cameras** copies quality, always on top, show name, show time and color range, one at a time or all of them, to every camera on every console, including ones never opened.
- The camera list has **Quality for all…** per console.
- Applying High with more than 6 windows on screen asks first. Dewarp settings aren't copied, since they're per lens.
- `npm test` covers it (mock and hide suites).

Original notes: quality (`channel`), always-on-top and dewarp settings were per window only.

- Add **Apply to all** at two scopes: per console (in its card) and global. Settings: quality, always on top, name label (once per-window exists, #2), and the clock (#3).
- Guard: High on dozens of cameras will saturate Intel iGPU decode. A two-console site can easily have 50+ cameras. Show the count and confirm before applying High.
- Dewarp mode/mount should apply only to fisheye cameras.

## 5. Dashboards / grids / saved views like UniFi

**Status:** built (2026-10-27) as (a) plus Protect liveview import, shipped in 1.2.0.
- Named layouts are saved from the camera list and switched from the list or the tray.
- Import opens the liveview in the layout editor (since 1.4.3), as a grid window or separate windows. It keeps the same grid and each slot's cameras. In a grid window a slot that cycles keeps cycling on Protect's interval; separate windows show the slot's first camera.
- `npm run test:layouts` and the e2e suite cover it; the e2e suite checks the real library's `client.liveviews`.
- (b), the grid window: built for 1.4.0 at the owner's request.
  - The layout editor's **Open as → One grid window** makes one framed window with a WebContentsView per tile running the ordinary camera page. Each tile keeps 360° dewarp and PTZ, the clock, picture and the right-click menu.
  - Tiles have their own settings, so a camera can look different in a grid and in its window. Quality follows the tile's size unless the tile picks one.
  - Grids are managed from the tile menu (Layout, Edit grid…, Full screen, Close grid, Remove from grid; "Put a camera here" on an empty tile), the Layouts tab and the tray.
  - They reopen at launch and hide with Hide cameras. `npm run test:grid` covers it.
  - "Enlarge this tile": built for 1.4.3 (double-click or the tile menu; the other tiles hide and pause until it goes back).
  - Importing a Protect liveview as a grid: built for 1.4.3 (the import fills in the layout editor).
  - Slot cycling: built for 1.4.3, from Protect liveviews only (`npm run test:cycle`).
    - It cycles on time only. Protect's `cycleMode` values aren't known, so a motion-triggered mode, if there is one, isn't reproduced.
    - Pre-buffering the next camera: built for 1.4.7. The next camera's page loads under the one on screen and takes over at its first frame, so a switch has no gap. A tile's quality change (Enlarge, a resize, its Quality menu) works the same way.
    - Not built: making or editing a cycle in the editor.

Original notes:

Two different features:
- **(a) Named layouts.** Save the set of open windows plus their bounds, quality and dewarp state under a name, and switch between them from the tray or the list. This fits the free-floating, one-window-per-camera design and is mostly config work (`layouts{name: windows-snapshot}`).
- **(b) Grid window.** One window holding N cameras in a grid, like Protect's Liveview. This breaks "one window per camera": it needs several MSE players in one renderer plus layout code, and per-tile hover/PTZ.
- **Import from Protect:** the library already exposes the console's saved liveviews (`client.liveviews` → `{name, layout, slots[{cameras[], cycleMode, cycleInterval}]}`). Either (a) or (b) could offer "Import liveview" instead of building layouts by hand. Cycling slots would be new work.

Recommend (a) first, plus importing Protect liveviews as named layouts. Do (b) only if floating windows turn out to be the wrong shape for a dashboard screen.

## 6. Update in place instead of downloading a new zip

**Status:** built (2026-10-27) as the recommended in-app updater, shipped in 1.2.0.
- Settings → Updates takes an https:// URL or a folder holding a release.
- Install requires an Ed25519-signed `latest.json` and a zip that matches its signed checksum.
- A PowerShell helper swaps the folder, with rollback, then relaunches.
- `npm run test:update` covers it, including the real helper.
- Signing key: `%USERPROFILE%\.protect-panes\update-signing-key.pem`, public half in `src/update-key.js`.
- The asar-only delta: built for 1.4.0.
  - A release also carries `ProtectPanes-app.asar.gz` (~1.5 MB). The signed manifest gives it the Electron version it needs and the size/SHA-256 of the unpacked file.
  - Copies on that Electron, installed or portable, download only that. The helper checks the unpacked hash and swaps `resources\app.asar` with rollback.
  - Everything else falls back to the full installer or zip.
  - Tradeoff: an installed copy's Settings → Apps version lags until the next full update.
- Default update location: this repo's latest GitHub release (`releases/latest/download`).
- Portable copies of 1.2.0 and 1.3.0 started from Explorer or a shortcut could not install: the helper inherited the install folder as its working folder, which blocks renaming it. Fixed in 1.3.1. Installed copies were not affected.
- Code signing: from 1.4.8 the exe, the uninstaller and Setup.exe are Authenticode-signed (Azure Artifact Signing, in release jobs that run no npm code; CLAUDE.md, Releasing). The updater still relies on the Ed25519 manifest alone. 1.4.8 is a full update, so every copy that takes it gets the signed exe.

Original notes: releases were an unsigned portable zip (~159 MB), and the owner replaced the folder by hand.

Options:
- **Squirrel / electron `autoUpdater`.** Needs an installer, an update feed, and realistically code signing. That's a lot of process for a single-site tool.
- **In-app updater (recommended):**
  1. Check a manifest at a configured source (a LAN share or a GitHub release).
  2. Download the zip and verify a SHA-256 plus an **Ed25519 signature** against a public key compiled into the app. The exe is unsigned, so this signature is the only thing standing between the update path and arbitrary code execution.
  3. Stage the new build beside the current one, quit, swap folders with a small helper, and relaunch. Settings in `%APPDATA%` carry over.
- **Cheaper variant:** ship only `resources/app.asar` when the Electron version hasn't changed (a few MB instead of 159), with a full zip for Electron bumps.
- Constraint: the install folder must be writable by the user (e.g. `C:\Tools\Protect Panes` or `%LOCALAPPDATA%`), not `Program Files`, or the swap needs elevation.
- Open: where updates are published (LAN share vs GitHub), and whether to check automatically or only on "Check for updates".

## 7. Hide all / put them back the way they were

**Status:** built (2026-10-27), shipped in 1.2.0. `npm run test:hide` covers it. Decisions: hidden survives a restart; Bring cameras to front and Reset window positions leave hidden windows hidden; Show all stays literal. The notes below are the design as proposed.

Requested 2026-10-27.

Known from the code:
- **Show all** (per console, `mgr:open-all`) opens a window for *every* camera on that console, which can be dozens. There's no inverse.
- Closing a window already remembers its position, size, quality and 360° views, so one camera reopens where it was. What isn't remembered is *which set* was on screen.
- Each window can be minimized, and its stream pauses (`CameraStream.pause()`). There's no minimize-all, though. And with **Hide cameras from taskbar** on (as in the real config), a minimized window has no taskbar button; only **Bring cameras to front** gets it back.

Proposed:
- **Hide cameras / Show cameras**, a global toggle in the tray menu and the camera list header. Hide takes every window currently on screen off the screen and pauses its stream (no bandwidth, no decode). Show brings back exactly that set, at the same positions and sizes and with the same 360° views, without stealing focus (`showInactive()`).
- **Hide all** per console, next to Show all: the same thing for one console's windows. While any of them are hidden, the button reads **Restore**.
- Both use one per-window flag (`windows[key].hidden`), so the camera list can show hidden windows distinctly from closed ones.

How to hide, with tradeoffs:
- **`win.hide()` + paused stream (recommended).** Bounds are untouched, and restore is quick: about 1-2 s to the first frame, because the stream has to restart and wait for a keyframe. Cost: each hidden window keeps its renderer process and some GPU memory, which is fine for the handful normally on screen.
- **Minimize.** Same cost as hide, but it plays the Windows minimize animation per window, and with taskbar hiding on there's no way back except Bring to front.
- **Close and remember the set.** Frees the memory, but restoring means recreating every window and reconnecting its stream, so it's slower. It survives a restart for free via the existing `open` flag.

Open:
- Should "hidden" survive an app restart? Suggestion: yes. At launch, skip creating hidden windows (saves memory) and create them on Show.
- Should **Bring cameras to front** also un-hide hidden windows, or only raise the visible ones? Today it restores everything, minimized ones included.
- Should **Show all** keep meaning "every camera on the console", or become "restore what I had" when windows are hidden? Suggestion: keep it literal, and let Restore / Show cameras do the putting back.

## 8. One download: an installer

**Status:** built (2026-10-27), shipped in 1.3.0. `ProtectPanes-Setup.exe` is a per-user NSIS installer with shortcuts and an uninstaller, published alongside the zip. Installer copies update by running the new installer silently; zip copies keep the folder swap. CI installs, starts and uninstalls it on a throwaway runner.

## 9. Arrange windows and Close all

**Status:** built (2026-10-27), shipped in 1.3.0.
- **Arrange** tiles the windows on a screen: Auto (best fit for that screen's size and shape) or fixed layouts (1, 2×2, 1+5, 1+7, 3×3, 2+8, 1+12, 4×4, 5×5). The top-left camera gets the big tile.
- Optionally each camera's quality follows its tile size.
- **Close all** per console is the opposite of Show all.
- `npm run test:arrange` covers it.

## 10. Layout editor (exacqVision-style)

**Status:** built (2026-10-27), shipped in 1.3.0.
- Pick a screen and a layout, then drag cameras from the list into tiles (or double-click them), swap tiles by dragging, or start from what's on screen.
- Each 360° camera gets a view per tile: Quad (default), Single, Panorama or Fisheye.
- Save, or save and apply. Edit reopens it.
- `npm run test:editor` covers it.

## 11. Easier camera list

**Status:** built (2026-10-27), shipped in 1.3.0.
- Cameras / Layouts / Settings tabs, and hover tips on every control.
- A camera filter, and a per-console "⋯" menu for the rarely used actions.
- An About section with the version, the project page and the log folder.

## 12. Hide unused cameras in the camera list

Requested 2026-10-27: "a few cameras that are offline because they aren't being used right now".

**Status:** built for 1.4.0.
- **Hide from list** on a camera's row (`windows[key].listHidden`) moves it into a collapsed **Hidden from list (N)** section at the bottom of its console, with **Show in list** to put it back.
- Show all and the layout editor skip it, its window closes, and the camera count leaves it out.
- `npm run test:list` covers it.

## 13. Previews in the camera list

Requested 2026-10-27: "a way to show a preview or screenshot in the camera selection window".

**Status:** built for 1.4.0.
- Each camera row has a still from Protect's snapshot endpoint (the read-only one its web UI uses for thumbnails, through the library's `Camera.snapshot()`). Hovering it, or a camera in the layout editor, shows a bigger one with its age.
- Requests are limited:
  - each picture is kept 30 s;
  - at most 3 requests run at once;
  - offline cameras are never asked;
  - only rows on screen while the list is visible are fetched, refreshed about once a minute.
- Settings → **Show camera previews** turns it off.
- `npm run test:list` and the e2e suite cover it; e2e checks a real JPEG through the library.

## 14. After an update, put the cameras back in front

Requested 2026-11-12, for the next release: if the cameras were in front of everything when you pressed update, they should come back in front afterwards, with the camera list minimized or out of the way.

**Status:** built (2026-11-13) as proposed below, for the next release. The choices made: minimized rather than tray only, and "camera or grid windows on screen" as the condition. `npm run test:update` covers the note (read once, stale, damaged) and two starts with a note in place: a done update (list minimized, camera shown) and one that didn't install (the list shows and says so). Both start checks fail without the change. Not checkable in a test: whether `moveTop()` puts the cameras above another app's window, since test windows are invisible. It's the call Bring cameras to front makes.

**First real update (2026-11-20, 1.4.1x → 1.4.13):** it worked. The cameras came back above other apps and the list stayed minimized. But with nothing changing on screen, the owner thought it hadn't loaded, and clicked the tray, which put the list on top. Two helper-style launches (`cmd /c start /min powershell … Start-Process`) in self-test mode also kept the list minimized, with and without camera windows. So for 1.4.14 the start that finds the note shows a tray notification ("Protect Panes updated to X"; clicking it opens the list).

**The 1.4.16 update on Camera Desktop (2026-11-25):** the app logged "cameras back in front", but the owner found them still behind. `moveTop()` (`SetWindowPos(HWND_TOP)` without activation) doesn't lift a background program's window above the window in front, and the copy the helper starts is a background program. Measured with invisible windows while Chrome was in front: `moveTop()` stayed below 3 times of 3; always on top switched on and off went above 3 of 3. That's `raiseWithoutFocus()` for 1.4.17. Confirmed on Camera Desktop (2026-11-30): its update to 1.4.17 brought the cameras back above exacqVision. The update suite now checks the order against the window another program has in front, which the "not checkable" above had left out. The 1.4.13 update that worked most likely had nothing of another program's in front.

Known from the code (1.4.9):
- **Install and restart** (`installUpdate()`) quits at once. The helper then relaunches `ProtectPanes.exe` with no arguments, on both the folder and the installer paths (the last `Start-Process` in `HELPER_PS1`). So the new copy can't tell an update just started it. The silent installer doesn't start a second copy: electron-builder's one-click template (`installSection.nsh`) starts the app after a silent install only with `--force-run`, and the helper passes `/S --updated`.
- At startup the camera and grid windows open with `showInactive()`. Then `showManager()` runs unless Start hidden is on (and there's a console and an open window). The list's `ready-to-show` calls `show()`, which activates it, so it lands on top of the cameras.
- So after every in-app update, the camera list covers the cameras until it's closed or **Bring cameras to front** is used.
- Nothing tells you afterwards whether the update worked. Only Settings → About shows the version, and a failure is only in the helper's `apply-update.log`.

Proposed:
1. Before quitting, `installUpdate()` writes a one-shot marker in the staging folder, `%LOCALAPPDATA%\Protect Panes\updates\after-update.json`. It holds the version being installed, the time, and whether any camera or grid window was on screen (open, not hidden, not minimized).
2. At startup, if the marker is there, read it and delete it. Act on it only if it's recent (a few minutes), so it can never affect a later ordinary start.
   - Open the windows as usual, then bring them to front the way Bring cameras to front does: `showInactive()` + `moveTop()`, with no focus taken (exacqVision runs on the same screen) and hidden windows left hidden.
   - Open the camera list minimized, so it keeps its taskbar button, instead of shown.
   - If `app.getVersion()` isn't the marker's version, the update failed and the helper relaunched the old copy. Show the list as today, with the failure in Settings → Updates.
3. With no camera on screen before the update, start as today: the list shows.

Open:
- **Minimized, or tray only** (as Start hidden does)? Suggestion: minimized, since one click brings it back and it's easier to notice. The tray tooltip could say "Updated to X" either way.
- **"In front of everything" can't be checked literally at Install time**: you click Install in the camera list, so the list is in front at that moment. Suggestion: the condition is "camera windows were on screen", not their z-order.
- Should cameras set to **Always on top** need anything extra? They're above other windows already; `moveTop()` keeps the order among them.

Testing: the list suite's `sampleZOrder()` (Win32 `GetWindow` through PowerShell) already checks the real z-order. A self-test start with a marker file in place can check that the cameras end up above a minimized list, and that a stale or mismatched marker starts as today. The update suite's real-helper run can check that the marker is written before the quit and is still there after the swap.

## 15. Double-click any camera to enlarge it, and again to go back

Requested 2026-11-13: "any camera should be able to be double clicked to enlarge and double clicked again to go back to where it was". The owner wasn't sure how it would work with the 360° quads, whose views can be dragged.

**Status:** built (2026-11-13) for 1.4.11. CLAUDE.md (Gotchas, double-click to enlarge) has the detail.

Known before:
- Grid tiles already did this inside their grid window (double-click, or **Enlarge this tile**).
- A camera window's double-click did nothing, except in a 360° Quad view, where it enlarged one view to the whole window and back.
- Dragging a view aims it. A double-click isn't a drag, so the two don't conflict.

The two options for quads:
- **A (chosen):** double-click a view, and the window fills the screen with that view. Double-click again brings the four back, with the window back in its place. One gesture for "look closer".
- **B:** keep the quad's double-click as it was, and put "Enlarge window" in the right-click menu.

Built:
- A window enlarges by the system maximize, so it returns to the exact rect, and the saved place never changes.
- It works with Lock layout on. So does the quad's view double-click, which Lock layout used to block along with aiming.
- The bounds suite double-clicks a plain window and a Quad window, locked and unlocked: enlarged, then back to the same bounds, with the view focused and back. All four enlarge checks fail without the change.

## 16. An "auto" setting for the cameras

Requested 2026-11-13: "some sort of auto setting for the cameras". It means **Auto quality for camera windows** (the owner confirmed it, 2026-11-13).

**Status:** not built.

Known from the code (1.4.11):
- A camera window has one fixed quality: High, Medium or Low (`windows[key].channel`, Protect's channel 0/1/2), Medium by default (`pickChannel()`).
- Grid tiles already pick theirs. A tile with no quality of its own follows its size (`tileQuality()` → `channelForTile()`: Low up to 700 physical pixels wide, Medium up to 1400, High above that). It picks again 600 ms after a resize settles, and switches make-before-break.
- Arrange, with **Match each camera's quality to its tile size** on (`arrangeQuality`, the default), sets each window's quality once from its tile's width. After that it's fixed again.
- Since 1.4.11 a double-click enlarges a window to its whole screen. At Medium (1280×720), that's upscaled on a 1920-wide or 4K screen.

Proposed:
- A fourth choice, **Quality: Auto**, in the window's menu, Apply to all and the camera list's Quality for all. A window on Auto picks with the tiles' thresholds from its physical width: again when a resize settles, when it's enlarged (most likely High), and when it goes back.
- Saved as `channel: "auto"`. Older copies would read that as Medium: `pickChannel()` treats anything that isn't an integer as 1.
- Existing windows keep their quality. Whether new windows start on Auto is the owner's call.
- The switch restarts the window's stream. Since 1.4.10 the page holds the last frame meanwhile, so the picture freezes for about a second rather than going blank. Tiles' make-before-break (two streams for that second) could follow for windows too.

Costs:
- Every change is a new stream negotiation and a second of frozen picture. A drag-resize waits until it settles, as tiles do.
- An enlarged window on High pulls the camera's top stream: more bandwidth and GPU decode than today's Medium. That's the point of enlarging, but it adds up on a weak PC.
- The tiles' thresholds put a window up to 700 pixels wide on Low, below today's Medium default. Windows may want their own thresholds.

Other readings of "auto setting" that were considered (not what was asked):
- Picture: automatic brightness and contrast. Color range is already automatic.
- Layout: Arrange running again by itself when cameras are opened or closed.
- Cycling: a window stepping through several cameras, as grid tiles imported from a Protect liveview do.

## 17. Check door readers' video against a remembered certificate

From the review of 2026-11-15 (finding 1), which noted that this one stream type is outside the certificate pin. SECURITY.md lists it as a known limit since 1.4.12.

**Status:** not built.

Known:
- Cameras on UniFi Access door readers (UA G3 Pro) stream through `bareLivestream()`, which dials Protect's own listener at the port the console minted. Going through UniFi OS on the pinned address needs the login cookie, which only the library holds: tried on the real reader in a 1.4.10 trial run, and it failed. So that socket isn't on the console's pinned host:port, and cert-pins.js leaves it alone.
- The exposure: someone who can answer at the console's address on that port can show false video for those cameras, and sees that stream's token. The login and every other camera's video go through the checked connection.

Options:
- **Trust on first use for the listener:** a second remembered certificate per console (say `streamCertSha256`), saved the first time that port is seen. cert-pins.js's `lookup` would answer for host:<that port> too. A change would need the same "Trust the new certificate…" step as the console's own.
- **Compare with the console's own pin,** if Protect's listener presents the same certificate as UniFi OS. That's worth one read-only check against a real console: a TLS handshake to each port, comparing fingerprints. If they match, no second pin is needed.

## 18. Show only part of a 360° camera, dewarped (a wall-mounted one especially)

Requested 2026-11-25: for a 360° camera like Camera Desktop's Receiving (wall-mounted), view only the part of the scene you care about, dewarped, instead of the whole 360.

**Status:** answered by Single view for Receiving. The owner tried it on 2026-11-25 and it looks about the same as Protect's own dewarped view of that camera (compared side by side in screenshots). The narrowable panorama below stays an idea, for an area too wide for one flat view.

Already in the app (since 1.0 / 1.2):
- **Single view** (right-click → 360° view → Single view): one dewarped view of part of the scene, filling the window. Drag to aim, scroll to zoom (vertical field of view 10-120°). Lock layout locks the aim. This is the straight answer to "only part of it, dewarped".
- **Quad** shows four such views. Receiving is set up that way (Nov 23 config): mount wall, one wide view (74°) looking down and three zoomed-in views (26°) along the wall at tilt -5°.
- **Panorama** for a wall mount is one 180° strip, for a ceiling mount two. Drag moves it.
- **Mount** (ceiling / wall / desk) comes from Protect and can be changed from the menu.

The gap:
- A Single view is a flat (perspective) picture. Past about 100° across it stretches the edges, so a wide area like a loading dock doesn't fit one view well.
- A panorama strip, which keeps straight lines vertical across a wide angle, is fixed at 180°. Scroll does nothing on it, so you can't keep just, say, the 100° that covers the dock doors and lose the floor and ceiling at the sides.

Proposed:
- **Zoomable panorama:** scroll on a panorama strip narrows or widens its span (about 60-180°), and drag aims it, as in a Single view. Saved per window and per grid tile as `pano.span` (absent = 180°, so saved layouts don't change). For a ceiling mount, each of the two strips gets the same span; or a ceiling panorama could become one strip once it's narrowed.
- Draw-side, it's a small change: `layout()` and the strip uniform in dewarp.js already take a span per viewport (`vp.span`, now always 180), and drag already uses it.

Open:
- Is a narrowed panorama what's wanted, or is Single view enough once you know it's there? Try Receiving in Single view first.
- Ceiling mounts: keep two strips when narrowed, or one?
- The window's shape: a 100° strip wants a wide window; the 360° Aspect ratio menu has 21:9 and Any shape already.

## 19. Pause the cameras while Windows is locked

Found 2026-12-01: Camera Desktop ran at 100 % CPU every night, though it sits locked and unused.

**Status:** shipped in 1.4.19 (Settings → Pause while Windows is locked, on by default). CLAUDE.md, How video flows step 8, has how it works.

What the readings showed (HW Blackbox, every 5 s, against its lock and unlock events, Nov 27 to Dec 1):
- The extra load follows the Windows lock, not the time of day. The GPU went from about 1.5 W to 5.5 W within 15 s of the lock at 16:47 and back within 10 s of the unlocks at 08:52 and 09:48. Through the locked long weekend (Nov 27-29) it stayed high all day.
- Locked against unlocked: the PC about 780 % of 800 against about 635 %, Windows' compositor (dwm) 58 % of the GPU against about 22 %, interrupts +33, exacqVision +27, Protect Panes +38 (about 394 % against 356 %). No new process appears, and the CPU temperature stays at about 69 °C.
- Not the monitor going to sleep: the jump comes before Windows' 60 s screen-off, and the drop comes at the unlock itself, not when the screen woke for the PIN.

**Checked on Camera Desktop, its first locked night on 1.4.19** (Dec 1 16:51 to Dec 2 10:30 local, 17 h 38 min):
- The log said `Windows locked: pausing 14 streams until it's unlocked` at the lock and `Windows unlocked after 17 h 38 min: starting 14 streams again` at the unlock, each within a second of HW Blackbox's session events. There was no "unlock wasn't reported" warning, so the lock state read "locked" there all night.
- Every load line overnight: `paused while Windows locked 60 min`, main and GPU 0, pages 3 % in all, no video in.
- HW Blackbox, against the 1.4.17 night before (averages from 10 min after the lock to 10 min before the unlock):
  - The PC went from 783 % of 800 to 99 %, and CPU load from 98 % to 13 %.
  - The CPU package went from 24.6 W to 4.5 W, the GPU from 5.7 W to 0.6 W, and the CPU temperature from 69.5 °C to 42.4 °C.
  - Protect Panes went from 394 % to 4 %, dwm from 55 % CPU and 58 % of the GPU to 4 % and 5 %, and exacqVision from 93 % to 40 %.
  - Within 30 s of the lock, the GPU went from 1.4 W to 0.6 W and the package from 22 W to 7 W. On 1.4.17 the GPU had gone from 1.4 W to 5.5 W at the lock.
- So the compositor's extra work behind the lock was Protect Panes' windows, not Windows' own. Why live video windows cost dwm more behind the lock screen than on the desktop still isn't known.
- By day nothing changed, as expected: the PC about 650 %, Protect Panes about 353 %.
- 6 s after the unlock, 2 of the 14 streams asked for a restart ("no new frames") and came back. There were none after that.

---

## Housekeeping found along the way

- Done for 1.4.0: store.js uses safeStorage's async API (the sync one is deprecated in Electron 45 and would break on a later upgrade). On the owner's real config, the async API reads passwords the sync one saved, and the reverse also works, so going back to 1.3.x still works. e2e checks a password saved the 1.3.x way.
