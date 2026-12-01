import { app, BrowserWindow, dialog, screen, Tray } from "electron";
import fs from "node:fs";
import path from "node:path";

/*
 * Development-only harness, active only when PANES_SELFTEST_DIR is set. Opens the camera list,
 * waits, then saves a screenshot of every window plus each camera window's playback stats
 * (lag behind live, decoded frames, rebuilds) to the folder, and exits.
 */

/**
 * Test windows keep their real places, sizes and rendering (screenshots, pixel levels and geometry
 * checks depend on them) but are invisible, let clicks through, never take the focus and stay off
 * the taskbar, so a test run doesn't get in the way of whoever is using the PC. PANES_TEST_SHOW=1
 * shows them, to watch a run.
 */
export function keepWindowsOutOfTheWay() {
  if (process.env.PANES_TEST_SHOW === "1") return;
  app.on("browser-window-created", (_event, win) => {
    win.setOpacity(0);
    win.setIgnoreMouseEvents(true);
    win.setFocusable(false);
    win.setSkipTaskbar(true);
  });
}

/**
 * A native message box can't be clicked by a test, and it would show on the screen of whoever is
 * using the PC, whatever the test windows do. In self-test runs dialog.showMessageBox answers
 * instead: the answer is the next button index in PANES_SELFTEST_ANSWERS (a JSON list), else the
 * dialog's cancelId, and every question goes into result.json as `dialogs`.
 */
const asked = [];
export function answerDialogs() {
  const answers = JSON.parse(process.env.PANES_SELFTEST_ANSWERS || "[]");
  dialog.showMessageBox = async (win, options) => {
    const o = options ?? win;
    const response = answers.length ? answers.shift() : (o.cancelId ?? 0);
    asked.push({ t: Date.now(), message: o.message, detail: o.detail ?? "", buttons: o.buttons ?? [], response });
    return { response, checkboxChecked: false };
  };
}
/**
 * A tray notification would show on the screen of whoever runs the tests too. In self-test runs
 * each one goes into result.json as `trayNotices` instead, and the tray-balloon-click action clicks
 * the last one.
 */
const notices = [];
let noticeTray = null;
export function recordTrayNotices() {
  Tray.prototype.displayBalloon = function (options) {
    noticeTray = this;
    notices.push({ t: Date.now(), title: options.title, content: options.content });
  };
}

export function runSelfTest({ camWins, log, connections, hooks }) {
  const dir = process.env.PANES_SELFTEST_DIR;
  const waitMs = Number(process.env.PANES_SELFTEST_SEC || 20) * 1000;
  const samples = [];
  fs.mkdirSync(dir, { recursive: true });

  // PANES_SELFTEST_DUMP_SEC=n: save the first n seconds of each window's stream (init + fragments,
  // a playable fragmented MP4) as <cameraId>.mp4, for checking the encoder's color flags offline.
  const dumpSec = Number(process.env.PANES_SELFTEST_DUMP_SEC || 0);
  if (dumpSec > 0) {
    for (const cw of camWins.values()) {
      const wc = cw.win.webContents;
      const send = wc.send.bind(wc);
      const file = path.join(dir, `${cw.cameraId}.mp4`);
      let startedAt = 0;
      let done = false;
      wc.send = (channel, payload) => {
        if (!done && channel === "cam:init") {
          if (startedAt) done = true; // a second init means the stream restarted; keep the clean part
          else { startedAt = Date.now(); fs.writeFileSync(file, payload.data); }
        } else if (!done && startedAt && channel === "cam:media") {
          if (Date.now() - startedAt > dumpSec * 1000) done = true;
          else fs.appendFileSync(file, payload);
        }
        return send(channel, payload);
      };
    }
  }

  const gridTiles = () => hooks.gridTiles?.() ?? [];
  let sampleStartedAt = 0;
  const sample = async () => {
    const row = { t: Date.now(), cams: {} };
    sampleStartedAt = row.t;
    for (const [key, cw] of camWins) {
      try {
        const stats = await cw.win.webContents.executeJavaScript("window.__panesStats && window.__panesStats()");
        row.cams[key] = { ...stats, visible: cw.win.isVisible(), maximized: cw.win.isMaximized(), bounds: cw.win.getBounds(), aspectLock: cw.aspect ?? null };
      } catch (err) { row.cams[key] = { error: String(err) }; }
    }
    for (const { id, cw, bounds, visible } of gridTiles()) {
      try {
        const stats = await cw.wc.executeJavaScript("window.__panesStats && window.__panesStats()");
        row.cams[id] = { ...stats, visible, bounds, channel: cw.stream.channel, key: cw.key };
      } catch (err) { row.cams[id] = { error: String(err) }; }
    }
    samples.push(row);
  };
  const timer = setInterval(sample, 2_000);

  const findItem = (items, label) => {
    for (const i of items) {
      if (i.label === label) return i;
      const sub = i.submenu && findItem(i.submenu, label);
      if (sub) return sub;
    }
    return null;
  };
  const managerWindow = () => BrowserWindow.getAllWindows().find((w) => w.getTitle() === "Protect Panes");

  // PANES_SELFTEST_ACTIONS: JSON list of { at, do, win, ... } driving camera windows with real input.
  // `tile: "<grid name>#<index>"` instead of `win` drives a grid tile. tray-click, manager-js,
  // grid-menu-click (a grid window's own menu, { grid, index, label }), screen-event, power-event
  // and lock-state don't need a camera.
  const results = [];
  const APP_ACTIONS = new Set(["tray-click", "tray-balloon-click", "manager-js", "grid-menu-click", "screen-event", "power-event", "lock-state"]);
  for (const act of JSON.parse(process.env.PANES_SELFTEST_ACTIONS || "[]")) {
    setTimeout(async () => {
      let value;
      if (APP_ACTIONS.has(act.do)) {
        try {
          if (act.do === "tray-click") {
            const item = findItem(hooks.trayMenuTemplate(), act.label);
            if (!item?.click) throw new Error(`no tray item "${act.label}"`);
            item.click(item);
          } else if (act.do === "tray-balloon-click") {
            if (!noticeTray) throw new Error("no tray notification was shown");
            noticeTray.emit("balloon-click");
          } else if (act.do === "screen-event") {
            // A monitor can't be unplugged from a test: fire the event Electron would.
            screen.emit(act.event, {}, screen.getPrimaryDisplay(), []);
          } else if (act.do === "power-event") {
            // Nor can a test lock Windows: "lock-screen" or "unlock-screen", as powerMonitor sends them.
            // The app doesn't listen to the real ones in test runs (main.js).
            hooks.lockEvent(act.event);
          } else if (act.do === "lock-state") {
            // Windows locked or not, as the app reads it, with no event: an unlock Electron missed.
            hooks.setLockState(act.locked);
          } else if (act.do === "grid-menu-click") {
            const item = findItem(hooks.gridPageMenuTemplate(act.grid, act.index ?? null), act.label);
            if (!item?.click) throw new Error(`no grid menu item "${act.label}"`);
            item.click(item);
          } else {
            const mgr = managerWindow();
            if (!mgr) throw new Error("camera list isn't open");
            value = await mgr.webContents.executeJavaScript(act.js);
          }
          results.push({ act, ok: true, t: Date.now(), value });
        } catch (err) {
          results.push({ act, error: String(err), t: Date.now() });
        }
        return;
      }
      const cw = act.tile ? gridTiles().find((t) => t.id === `grid:${act.tile}`)?.cw : [...camWins.values()][act.win ?? 0];
      if (!cw) { results.push({ act, error: "no window" }); return; }
      const wc = cw.wc ?? cw.win.webContents;
      const mouse = (type, [x, y], extra = {}) => wc.sendInputEvent({ type, x, y, button: "left", clickCount: 1, ...extra });
      try {
        switch (act.do) {
          case "drag": {
            mouse("mouseDown", act.from);
            const steps = 10;
            for (let i = 1; i <= steps; i++) {
              const x = act.from[0] + ((act.to[0] - act.from[0]) * i) / steps;
              const y = act.from[1] + ((act.to[1] - act.from[1]) * i) / steps;
              mouse("mouseMove", [Math.round(x), Math.round(y)]);
              await new Promise((r) => setTimeout(r, 20));
            }
            mouse("mouseUp", act.to);
            break;
          }
          case "wheel":
            wc.sendInputEvent({ type: "mouseWheel", x: act.pos[0], y: act.pos[1], deltaX: 0, deltaY: act.dy, canScroll: true });
            break;
          case "dblclick":
            mouse("mouseDown", act.pos, { clickCount: 1 }); mouse("mouseUp", act.pos, { clickCount: 1 });
            mouse("mouseDown", act.pos, { clickCount: 2 }); mouse("mouseUp", act.pos, { clickCount: 2 });
            break;
          case "menu": {
            const { Menu } = await import("electron");
            const tpl = hooks.cameraContextMenuTemplate(cw);
            Menu.buildFromTemplate(tpl);
            const labels = (items) => items.map((i) => i.type === "separator" ? "--" : i.submenu ? { [i.label]: labels(i.submenu) } : `${i.checked ? "[x] " : ""}${i.label}`);
            results.push({ act, menu: labels(tpl) });
            break;
          }
          case "dewarp":
            hooks.updateDewarp(cw, act.changes);
            break;
          case "command":
            hooks.sendCommand(cw, act.cmd);
            break;
          case "key":
            wc.sendInputEvent({ type: "keyDown", keyCode: act.key });
            wc.sendInputEvent({ type: "keyUp", keyCode: act.key });
            break;
          case "resize":
            cw.win.setSize(act.size[0], act.size[1]);
            break;
          case "camera-js":
            value = await wc.executeJavaScript(act.js);
            break;
          case "crash":
            wc.forcefullyCrashRenderer();
            break;
          case "move":
            cw.win.setPosition(act.to[0], act.to[1]);
            break;
          case "menu-click": {
            const item = findItem(hooks.cameraContextMenuTemplate(cw), act.label);
            if (!item?.click) throw new Error(`no menu item "${act.label}"`);
            item.click(item);
            break;
          }
        }
        results.push({ act, ok: true, t: Date.now(), value });
      } catch (err) {
        results.push({ act, error: String(err) });
      }
    }, act.at);
  }

  // Optionally drive the camera list like a user would (dev only).
  if (process.env.PANES_SELFTEST_MANAGER_JS) {
    setTimeout(async () => {
      const mgr = managerWindow();
      try {
        const out = await mgr.webContents.executeJavaScript(process.env.PANES_SELFTEST_MANAGER_JS);
        fs.writeFileSync(path.join(dir, "manager-script.json"), JSON.stringify(out, null, 2));
      } catch (err) {
        fs.writeFileSync(path.join(dir, "manager-script.json"), JSON.stringify({ error: String(err) }));
      }
    }, 1_500);
  }

  setTimeout(async () => {
    clearInterval(timer);
    // The interval's last tick can land on this same moment (a run of 26 s, ticks every 2 s). A final
    // sample right after it read the same frame counts, and checks comparing the last two samples
    // ("plays again") failed on video that was playing fine. Seen in CI.
    const sinceLast = Date.now() - sampleStartedAt;
    if (sinceLast < 500) await new Promise((r) => setTimeout(r, 500 - sinceLast));
    await sample();
    const result = {
      connections: {},
      windows: {},
      samples,
      actions: results,
      dialogs: asked,
      trayNotices: notices,
      displays: screen.getAllDisplays().map((d) => ({ id: d.id, bounds: d.bounds, workArea: d.workArea, scaleFactor: d.scaleFactor })),
      objectPrototype: Object.keys(Object.prototype), // anything here means something polluted it
      manager: (() => { const m = managerWindow(); return m ? { visible: m.isVisible(), minimized: m.isMinimized() } : null; })(),
      cameraWindows: [...camWins.values()].map((cw) => ({ title: cw.win.getTitle(), visible: cw.win.isVisible(), minimized: cw.win.isMinimized() })),
      maximized: BrowserWindow.getAllWindows().filter((w) => w.isMaximized()).map((w) => w.getTitle()),
    };
    for (const [id, c] of connections) result.connections[id] = { state: c.state, message: c.message, cameras: c.cameras().length, snapshots: c.snapshotCount, subscriptions: c.subscriptionCounts, active: c.activeSubscriptions };
    if (process.env.PANES_SELFTEST_SHOWBAR) {
      for (const cw of camWins.values()) await cw.win.webContents.executeJavaScript("document.getElementById('bar').style.opacity = 1").catch(() => {});
      await new Promise((r) => setTimeout(r, 300));
    }
    // PANES_SELFTEST_NO_CAPTURE=1: no screenshots, for a run against the real consoles (their pictures
    // stay off disk); result.json still has every window's stats.
    const capture = process.env.PANES_SELFTEST_NO_CAPTURE !== "1";
    let i = 0;
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isVisible()) continue;
      const name = `${String(i++).padStart(2, "0")}-${win.getTitle().replace(/[^a-z0-9]+/gi, "_")}.png`;
      if (capture) fs.writeFileSync(path.join(dir, name), (await win.webContents.capturePage()).toPNG());
      result.windows[name] = win.getBounds();
    }
    // A grid window's capture is only its own page; each tile is a separate view.
    for (const { id, cw, bounds, visible } of gridTiles()) {
      if (!visible) continue;
      const name = `${id.replace(/[^a-z0-9]+/gi, "_")}.png`;
      if (capture) fs.writeFileSync(path.join(dir, name), (await cw.wc.capturePage()).toPNG());
      result.windows[name] = bounds;
    }
    fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result, null, 2));
    log.info(`self-test written to ${dir}`);
    app.exit(0);
  }, waitMs);
}
