import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, powerMonitor, screen, session, shell, Tray } from "electron";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CameraStream } from "./camera-stream.js";
import { ConsoleConnection, channelList, fisheyeInfo, pickChannel, resolveChannel } from "./console-connection.js";
import { autoGrid, cellRects, channelForTile, fitAspect, readingOrder, templateById, TEMPLATES } from "./grid.js";
import { cycleSeconds, GridWindow, MAX_CYCLE, tileMembers } from "./grid-window.js";
import { createLogger } from "./log.js";
import { LoadLog } from "./load-log.js";
import { consoleKey, installCertPinning } from "./cert-pins.js";
import { Previews } from "./previews.js";
import { ScreenLock } from "./screen-lock.js";
import { decryptPassword, DEFAULT_SETTINGS, encryptPassword, newId, Store } from "./store.js";
import { UPDATE_PUBLIC_KEY } from "./update-key.js";
import { scoopInstall, sourceKind, takeAfterUpdateNote, Updater, writeAfterUpdateNote } from "./updater.js";
import { debounce, isFileUrlOf, normalizeHost, raiseWithoutFocus, syncLoginItem, throttle } from "./util.js";
import { placeWindow, windowBounds } from "./window-bounds.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.join(__dirname, "..", "assets");
const MOCK = process.argv.includes("--mock");
const PROJECT_URL = "https://github.com/jamesccupps/UnifiCameraViewer";
const IS_WIN = process.platform === "win32";
// How often each live stream starts over (camera-stream.js says why). PANES_STREAM_REFRESH_MS is for
// test runs only; unset, CameraStream's own 30 minutes.
const STREAM_REFRESH_MS = (process.env.PANES_SELFTEST_DIR && Number(process.env.PANES_STREAM_REFRESH_MS)) || undefined;

if (process.env.PANES_USER_DATA) app.setPath("userData", process.env.PANES_USER_DATA);
else if (MOCK) app.setPath("userData", path.join(app.getPath("appData"), "Protect Panes (mock)"));
if (IS_WIN) app.setAppUserModelId("protect-panes");
// 360° dewarping uses WebGL. If the PC's graphics driver is missing or blocklisted, let Chromium fall
// back to its CPU renderer (SwiftShader) instead of disabling WebGL. The "unsafe" in the name is
// about running untrusted web pages through it; this app only renders its own local pages.
app.commandLine.appendSwitch("enable-unsafe-swiftshader");
// Self-test runs keep their windows invisible (selftest.js) and other windows cover them, so Chromium
// mustn't treat covered windows as hidden: it would stop previews and throttle playback mid-test.
if (process.env.PANES_SELFTEST_DIR) app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");

let store;
let log;
let tray = null;
let managerWin = null;
let quitting = false;
let updater = null;
let failedUpdate = null; // the version an in-app update was installing, when this start shows it didn't
let previews = null;
let loadLog = null;
let screenLock = null;
let testLocked = false; // self-test runs: the lock state their power events and lock-state actions say

const connections = new Map(); // consoleId -> ConsoleConnection
const camWins = new Map();     // key "<consoleId>/<cameraId>" -> player of that camera's window
const senders = new Map();     // webContents.id -> player

// A player is one camera page and its stream: { key, consoleId, cameraId, win, wc, stream, aspect }:
// a camera window, or a grid tile, which also has { gw, tile, index, autoChannel }. A window's
// settings (quality, 360° view, picture...) live in store.data.windows[key], a tile's in the tile
// itself, so the same camera can look different in a grid; entryOf() is the one place that knows.
const entryOf = (cw) => cw.tile ?? store.data.windows[cw.key];
const players = () => [...camWins.values(), ...gridPlayers()];

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showManager());
  app.on("window-all-closed", () => { /* keep running in the tray */ });
  app.on("before-quit", () => { quitting = true; store?.flush(); });
  // Every page here is the app's own and stays put. Without this, a file or link dropped onto any
  // window navigated it (Chromium's default), and the dropped page inherited that window's IPC: on
  // the camera list it could point a saved console at another host, which then got the password.
  // No page opens windows or needs a permission either (Electron grants them all by default).
  app.on("web-contents-created", (_e, wc) => {
    wc.on("will-navigate", (e) => e.preventDefault());
    wc.on("will-redirect", (e) => e.preventDefault());
    wc.on("will-attach-webview", (e) => e.preventDefault());
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
  });
  app.whenReady().then(() => session.defaultSession.setPermissionRequestHandler((_wc, _permission, done) => done(false)));
  // After repeated GPU process crashes Chromium quietly falls back to software decoding; leave a trace.
  app.on("child-process-gone", (_e, d) => { if (d.type === "GPU") log?.warn(`GPU process gone (${d.reason}, exit ${d.exitCode})`); });
  // A failed start used to exit with nothing on screen and nothing in the log, every launch.
  app.whenReady().then(init).catch((err) => {
    console.error(err);
    log?.error(`startup failed: ${err?.stack ?? err}`);
    if (!process.env.PANES_SELFTEST_DIR) {
      dialog.showErrorBox("Protect Panes couldn't start", `${err?.message ?? err}\n\nDetails are in protect-panes.log in ${app.getPath("userData")}.`);
    }
    app.exit(1);
  });
}

async function init() {
  // Before any window exists, so none of them (nor a message box) ever shows up on the screen of
  // whoever runs the tests.
  if (process.env.PANES_SELFTEST_DIR) {
    const selftest = await import("./selftest.js");
    selftest.keepWindowsOutOfTheWay();
    selftest.answerDialogs();
    selftest.recordTrayNotices();
  }
  store = new Store();
  log = createLogger(path.join(app.getPath("userData"), "protect-panes.log"));
  log.info(`Protect Panes ${app.getVersion()} starting${MOCK ? " (mock mode)" : ""}`);
  store.setLogger(log);
  Menu.setApplicationMenu(null);

  if (MOCK && !store.data.consoles.length) {
    store.data.consoles.push(
      { id: newId(), name: "Building", host: "mock-building", username: "mock", password: null },
      { id: newId(), name: "Garage", host: "mock-garage", username: "mock", password: null, mockCameras: ["Bay Door", "Ramp"] },
    );
    store.flush();
  }

  // Drop whatever points at a camera on a console that no longer exists.
  const consoleIds = new Set(store.data.consoles.map((c) => c.id));
  pruneCameras((key) => consoleIds.has(key.split("/")[0]));

  updater = new Updater({
    currentVersion: app.getVersion(),
    getSource: () => store.settings.updateSource,
    publicKey: updatePublicKey(),
    stageDir: updateStageDir(),
    installKind: installKind(),
    electronVersion: process.versions.electron,
    fetch: (url, init) => net.fetch(url, init), // Chromium networking: Windows proxy settings and certificate store
    log: log.child("update"),
  });
  updater.on("state", () => { notifyManager(); updateTrayMenu(); });
  previews = new Previews({
    getCamera: (key) => { const [consoleId, cameraId] = key.split("/"); return connections.get(consoleId)?.camera(cameraId); },
    log: log.child("preview"),
  });
  // Windows locked: every stream stops until it's unlocked (screen-lock.js says why). Self-test runs
  // leave the real lock alone, since the owner may lock this PC mid-run: their power-event and
  // lock-state actions drive it (hooks below), and a CI runner's desktop reads as locked anyway.
  // PANES_LOCK_POLL_MS is for test runs only.
  const selftest = !!process.env.PANES_SELFTEST_DIR;
  screenLock = new ScreenLock({
    isLocked: selftest ? () => testLocked : () => powerMonitor.getSystemIdleState(1) === "locked",
    enabled: () => store.settings.pauseWhenLocked,
    onChange: lockChanged,
    log: log.child("lock"),
    pollMs: (selftest && Number(process.env.PANES_LOCK_POLL_MS)) || undefined,
  });
  if (!selftest) {
    powerMonitor.on("lock-screen", () => screenLock.locked());
    powerMonitor.on("unlock-screen", () => screenLock.unlocked());
  }

  // What the app costs, hourly, so a slow PC's log shows the trend (load-log.js says why).
  // PANES_LOAD_LOG_MS is for test runs only.
  loadLog = new LoadLog({
    getMetrics: () => app.getAppMetrics(),
    getStreams: () => players().map((cw) => ({ state: cw.stream?.status.state, channel: cw.stream?.channel, view: entryOf(cw)?.dewarp?.mode })),
    pausedMs: () => screenLock.takePausedMs(),
    pageName,
    log: log.child("load"),
  });
  loadLog.start((process.env.PANES_SELFTEST_DIR && Number(process.env.PANES_LOAD_LOG_MS)) || 60 * 60_000);

  createTray();
  applyLoginItem();
  registerIpc();
  screen.on("display-removed", () => displaysChanged(false));
  screen.on("display-added", () => displaysChanged(true));
  screen.on("display-metrics-changed", () => displaysChanged(true));
  // At startup only say whether there's an update; downloading waits for a click.
  if (sourceKind(store.settings.updateSource)) updater.check({ download: false });
  // A wall PC can run for weeks and would hear of a release only at its next start: check again once
  // a day, the same way. Not while an update is downloading or ready to install: a check resets
  // "ready", and the download would have to start over. PANES_UPDATE_CHECK_MS is for test runs only.
  const recheckMs = (process.env.PANES_SELFTEST_DIR && Number(process.env.PANES_UPDATE_CHECK_MS)) || 24 * 60 * 60_000;
  setInterval(() => {
    if (sourceKind(store.settings.updateSource) && !["downloading", "ready"].includes(updater.state.status)) updater.check({ download: false });
  }, recheckMs);

  if (!MOCK) pinConsoleCertificates();
  const MockConnection = MOCK ? (await import("./mock.js")).MockConnection : null;
  for (const cfg of store.data.consoles) startConnection(cfg, MockConnection);

  // Started by an update's helper? Install was clicked in the camera list, and showing the list now
  // would put it over the cameras. If cameras were on screen, raise them instead (without taking the
  // focus) and leave the list minimized. An update that didn't install starts as usual, and says so.
  const note = takeAfterUpdateNote(updateStageDir());
  const updated = note?.version === app.getVersion();
  if (note && !updated) {
    failedUpdate = note.version;
    log.warn(`the update to ${note.version} didn't install; this is still ${app.getVersion()} (apply-update.log in ${updateStageDir()})`);
  } else if (updated) {
    log.info(`updated to ${note.version}${note.camerasOnScreen ? ": cameras back in front, camera list minimized" : ""}`);
  }
  const raise = !!(updated && note.camerasOnScreen);
  // Otherwise a finished update looks like nothing happened: the cameras come back as they were and
  // the list where Install was clicked stays minimized (the owner waited, then opened the tray to
  // check). Windows shows this as a notification, without the focus; clicking it opens the list.
  if (updated) {
    tray.displayBalloon({
      iconType: "info",
      title: `Protect Panes updated to ${note.version}`,
      content: raise ? "Your cameras are back. The camera list is minimized on the taskbar." : "The update installed.",
      noSound: true,
    });
  }

  // Hidden windows ("Hide cameras") stay part of the layout but aren't created until shown.
  const openKeys = Object.entries(store.data.windows).filter(([, w]) => w.open && !w.hidden).map(([k]) => k);
  for (const key of openKeys) openCameraWindow(key, { raise });
  const openGrids = store.data.grids.filter((g) => g.open && !g.hidden);
  for (const g of openGrids) gridWindow(g).open({ raise });

  if (!store.data.consoles.length || !(openKeys.length || openGrids.length) || !store.settings.startHidden) showManager({ minimized: raise });

  if (process.env.PANES_SELFTEST_DIR) {
    const openGridWins = () => [...gridWins.values()].filter((g) => g.isOpen);
    (await import("./selftest.js")).runSelfTest({
      camWins, log, connections, store,
      hooks: {
        cameraContextMenuTemplate, trayMenuTemplate, updateDewarp, sendCommand,
        // As powerMonitor's "lock-screen" / "unlock-screen" would, and the lock state with no event.
        lockEvent: (event) => {
          testLocked = event === "lock-screen";
          if (testLocked) screenLock.locked();
          else screenLock.unlocked();
        },
        setLockState: (locked) => { testLocked = !!locked; },
        // Grid tiles are named "grid:<grid name>#<tile index>" in samples and actions.
        gridTiles: () => openGridWins().flatMap((gw) => gw.players.map((cw) => ({ id: `grid:${gw.grid.name}#${cw.index}`, cw, bounds: gw.tileBounds(cw.index), visible: gw.win.isVisible() && gw.tileShown(cw.index) }))),
        gridPageMenuTemplate: (name, index) => {
          const gw = openGridWins().find((g) => g.grid.name === name);
          if (!gw) throw new Error(`no open grid "${name}"`);
          return gridPageMenuTemplate(gw, index);
        },
      },
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Consoles

// TLS certificate pinning (cert-pins.js): each console's certificate is trusted the first time it's
// seen; a different one later stops that console until the owner trusts it in the camera list.
const certSeen = new Map(); // pin key -> fingerprint of the different certificate a console presented
const consolesAt = (key) => store.data.consoles.filter((c) => consoleKey(c.host) === key);

function pinConsoleCertificates() {
  installCertPinning({
    lookup: (key) => {
      const c = consolesAt(key)[0];
      return c ? { pin: c.certSha256 ?? null } : null;
    },
    pinned: (key, fingerprint) => {
      for (const c of consolesAt(key)) {
        if (c.certSha256) continue;
        c.certSha256 = fingerprint;
        log.info(`[${c.name || c.host}] trusting its TLS certificate (SHA-256 ${fingerprint.slice(0, 23)}…) from now on`);
      }
      store.save();
    },
    mismatch: (key, fingerprint) => {
      if (certSeen.get(key) === fingerprint) return;
      certSeen.set(key, fingerprint);
      for (const c of consolesAt(key)) {
        log.warn(`[${c.name || c.host}] presented a different TLS certificate (SHA-256 ${String(fingerprint).slice(0, 23)}…) than the one trusted (${c.certSha256?.slice(0, 23)}…); not connecting`);
      }
      notifyManager();
    },
  });
}

/** The owner checked the new certificate: trust it and connect. */
async function trustNewCertificate(id) {
  const cfg = store.data.consoles.find((c) => c.id === id);
  const key = cfg && consoleKey(cfg.host);
  const fingerprint = key && certSeen.get(key);
  if (!fingerprint) return;
  for (const c of consolesAt(key)) c.certSha256 = fingerprint;
  certSeen.delete(key);
  store.flush();
  log.info(`[${cfg.name || cfg.host}] new TLS certificate trusted by the user (SHA-256 ${fingerprint.slice(0, 23)}…)`);
  for (const c of consolesAt(key)) await connections.get(c.id)?.restart(c);
  notifyManager();
}

function startConnection(cfg, MockConnection = null) {
  const conn = MockConnection
    ? new MockConnection(cfg)
    : new ConsoleConnection(cfg, () => decryptPassword(cfg.password, (plain) => reEncryptPassword(cfg, plain)), log.child(cfg.name || cfg.host), {
      certChanged: () => certSeen.has(consoleKey(cfg.host)),
    });
  conn.on("state", () => {
    notifyManager();
    for (const cw of players()) {
      if (cw.consoleId !== cfg.id) continue;
      cw.stream?.kick();
      if (conn.state === "connected") refreshCameraMeta(cw);
    }
  });
  connections.set(cfg.id, conn);
  conn.start();
  return conn;
}

async function reEncryptPassword(cfg, plain) {
  try {
    cfg.password = await encryptPassword(plain);
    store.save();
    log.info(`[${cfg.name || cfg.host}] saved password re-encrypted with the current key`);
  } catch (err) {
    log.warn(`[${cfg.name || cfg.host}] couldn't re-encrypt the saved password: ${err.message}`);
  }
}

async function saveConsole(input) {
  const name = String(input?.name ?? "").trim().slice(0, 60);
  const host = normalizeHost(input?.host);
  const username = String(input?.username ?? "").trim();
  const password = String(input?.password ?? "");
  if (!host) throw new Error("Enter the console's IP address or hostname.");
  if (!username) throw new Error("Enter the local account username.");

  let cfg = store.data.consoles.find((c) => c.id === input?.id);
  if (!cfg) {
    if (!password) throw new Error("Enter the password.");
    cfg = { id: newId(), name: name || host, host, username, password: await encryptPassword(password) };
    store.data.consoles.push(cfg);
    store.flush();
    startConnection(cfg);
  } else {
    if (consoleKey(host) !== consoleKey(cfg.host)) {
      // Another address is another device. The saved password isn't sent to it unasked (a mistyped
      // IP would hand it to whatever answers there), and its certificate is trusted afresh.
      if (!password) throw new Error("Enter the password again for the new address.");
      certSeen.delete(consoleKey(cfg.host));
      delete cfg.certSha256;
    }
    Object.assign(cfg, { name: name || host, host, username });
    if (password) cfg.password = await encryptPassword(password);
    store.flush();
    await connections.get(cfg.id)?.restart(cfg);
  }
  notifyManager();
  return cfg.id;
}

async function removeConsole(id) {
  for (const cw of [...camWins.values()]) if (cw.consoleId === id) cw.win.close();
  pruneCameras((key) => !key.startsWith(`${id}/`));
  for (const g of store.data.grids) gridWins.get(g.id)?.sync();
  store.data.consoles = store.data.consoles.filter((c) => c.id !== id);
  store.flush();
  const conn = connections.get(id);
  connections.delete(id);
  await conn?.stop();
  notifyManager();
}

// ---------------------------------------------------------------------------------------------
// Camera windows

// Every explicit open (switch, Find, Show all, Show cameras) ends with the window on screen, so it
// also clears a "hidden" flag.
/**
 * `key` if it's "<consoleId>/<cameraId>" on a console that exists, else null. The one check for
 * keys a page sends. The camera itself isn't checked: before a console connects its cameras are
 * only the saved ones, and they can still be opened.
 */
function cameraKey(key) {
  const k = String(key ?? "");
  const [consoleId, cameraId, ...rest] = k.split("/");
  return cameraId && !rest.length && store.data.consoles.some((c) => c.id === consoleId) ? k : null;
}

function openCameraWindow(key, { flash = true, raise = false } = {}) {
  const existing = camWins.get(key);
  if (existing) {
    const entry = store.data.windows[key];
    if (entry?.hidden) {
      delete entry.hidden;
      store.save();
      existing.stream.resume();
      updateTrayMenu();
      notifyManager();
    }
    existing.win.showInactive();
    existing.win.moveTop();
    if (flash) highlight(existing);
    return;
  }
  if (!cameraKey(key)) return;
  const [consoleId, cameraId] = key.split("/");

  const entry = (store.data.windows[key] ??= { open: true, bounds: null, channel: null, onTop: false, name: "" });
  entry.open = true;
  delete entry.hidden;
  store.save();

  const s = store.settings;
  const bounds = fitBounds(entry.bounds) ?? nextDefaultBounds();
  const win = new BrowserWindow({
    ...bounds,
    frame: false,
    show: false,
    resizable: !s.lockLayout,
    movable: !s.lockLayout,
    minimizable: true,
    maximizable: true,
    fullscreenable: false,
    minWidth: 160,
    minHeight: 90,
    alwaysOnTop: !!entry.onTop,
    skipTaskbar: !!s.hideFromTaskbar,
    backgroundColor: "#000000",
    title: cameraTitle(key),
    icon: path.join(ASSETS, "icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload-camera.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  placeWindow(win, bounds); // constructor bounds alone come out a few DIP off (window-bounds.js)

  const wcId = win.webContents.id;
  const cw = { key, consoleId, cameraId, win, wc: win.webContents, stream: null, aspect: null };
  camWins.set(key, cw);
  senders.set(wcId, cw);
  reloadOnCrash(cw);

  cw.stream = new CameraStream({
    getConnection: () => connections.get(consoleId),
    cameraId,
    resolveChannel: (cam) => resolveChannel(cam, store.data.windows[key]?.channel),
    getRange: () => store.data.windows[key]?.range ?? "auto",
    send: (channel, payload) => {
      if (!win.isDestroyed()) win.webContents.send(channel, payload);
      if (channel === "cam:media") loadLog.media(key, payload.byteLength);
    },
    refreshMs: STREAM_REFRESH_MS,
    onRefresh: () => loadLog.refresh(),
    log: log.child(`cam ${cameraId.slice(-6)}`),
  });
  if (screenLock.paused) cw.stream.lock();

  win.loadFile(path.join(__dirname, "renderer", "camera.html"));
  if (process.env.PANES_DEVTOOLS === "1") win.webContents.openDevTools({ mode: "detach" });
  // Never steal focus from whatever the operator is using (exacqVision etc.). `raise` (after an
  // update) also puts it above other apps' windows, still without the focus.
  win.once("ready-to-show", () => { win.showInactive(); if (raise) raiseWithoutFocus(win); });
  // Arrange and the editor's "Use what's on screen" count only visible windows, per screen. The
  // notify at the end of openCamera comes before ready-to-show, so tell the list on each change.
  for (const ev of ["show", "hide", "minimize", "restore"]) win.on(ev, notifyManager);
  win.on("maximize", () => { if (!cw.enlarging) undoLockedMaximize(win); });
  // A locked window was made resizable only to be enlarged (enlargeWindow()).
  win.on("unmaximize", () => { if (store.settings.lockLayout && !win.isDestroyed()) win.setResizable(false); });

  const saveBounds = debounce(() => {
    if (win.isDestroyed() || win.isMinimized() || win.isMaximized() || displaysChanging()) return;
    entry.bounds = windowBounds(win);
    store.save();
    notifyManager(); // it may be on another screen now
  }, 250);
  win.on("move", saveBounds);
  win.on("resize", saveBounds);
  win.on("minimize", () => cw.stream.pause());
  win.on("restore", () => cw.stream.resume());
  win.on("closed", () => {
    cw.stream.stop();
    camWins.delete(key);
    senders.delete(wcId);
    if (!quitting) {
      entry.open = false;
      delete entry.hidden;
      store.save();
      updateTrayMenu();
      notifyManager();
    }
  });
  updateTrayMenu();
  notifyManager();
}

// The library pools one session per camera and channel, so restarting one player's subscription
// rejoined the same websocket whenever another window or tile on that camera kept it open, and
// "Reconnect stream" reconnected nothing. Stop every player on that session first, then start them.
function reconnectStream(cw) {
  const shared = players().filter((p) => p.consoleId === cw.consoleId && p.cameraId === cw.cameraId && p.stream.channel === cw.stream.channel);
  for (const p of shared) p.stream.stop();
  for (const p of shared) p.stream.start();
}

/** Windows locked or unlocked (screen-lock.js): stop or start every stream, windows and grid tiles. */
function lockChanged(paused, ms) {
  // A grid page still loading under a tile takes over first, so its stream is among the players.
  if (paused) for (const gw of gridWins.values()) gw.settleNow();
  let n = 0;
  for (const cw of players()) if (paused ? cw.stream.lock() : cw.stream.unlock()) n++;
  const s = Math.round(ms / 1000);
  const span = s < 120 ? `${s} s` : s < 7200 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  log.info(paused ? `Windows locked: pausing ${n} streams until it's unlocked` : `Windows unlocked after ${span}: starting ${n} streams again`);
}

// A camera page whose renderer died (out of memory, a crash) stayed black for good while its stream
// kept pulling video into nothing. Stop the stream and reload the page; the new page's cam:ready
// starts the stream again (or leaves it paused). A page that keeps dying is reloaded less often.
function reloadOnCrash(cw) {
  let crashes = 0;
  let lastCrash = 0;
  cw.wc.on("render-process-gone", (_e, { reason, exitCode }) => {
    if (reason === "clean-exit" || senders.get(cw.wc.id) !== cw) return; // closed on purpose
    log.warn(`camera page for ${cw.cameraId} gone (${reason}, exit ${exitCode}); reloading`);
    cw.stream.stop();
    crashes = Date.now() - lastCrash > 60_000 ? 1 : crashes + 1;
    lastCrash = Date.now();
    setTimeout(() => {
      if (!cw.wc.isDestroyed() && senders.get(cw.wc.id) === cw) cw.wc.reload();
    }, Math.min(1_000 * 2 ** (crashes - 1), 60_000));
  });
  cw.wc.on("unresponsive", () => log.warn(`camera page for ${cw.cameraId} isn't responding`));
  cw.wc.on("responsive", () => log.info(`camera page for ${cw.cameraId} is responding again`));
}

function closeCamera(key) {
  const cw = camWins.get(key);
  if (cw) return cw.win.close();
  // A window hidden at launch was never created; just drop it from the layout.
  const entry = store.data.windows[key];
  if (!entry?.open) return;
  entry.open = false;
  delete entry.hidden;
  store.save();
  updateTrayMenu();
  notifyManager();
}

// ---------------------------------------------------------------------------------------------
// Hide cameras / Show cameras: take the on-screen windows away and put exactly those back later,
// at the same places. Hidden windows pause their streams like minimized ones (no bandwidth, no
// decode) and keep their renderer, so Show only has to wait for a keyframe.

const hiddenKeys = (consoleId = null) => Object.entries(store.data.windows)
  .filter(([key, w]) => w.open && w.hidden && (!consoleId || key.startsWith(`${consoleId}/`)))
  .map(([key]) => key);
// Grid windows hold cameras from any console, so only the global Hide / Show cameras touch them.
const hiddenGrids = () => store.data.grids.filter((g) => g.open && g.hidden);
const hiddenCount = () => hiddenKeys().length + hiddenGrids().length;

function hideCameras(consoleId = null) {
  for (const cw of camWins.values()) {
    if (consoleId && cw.consoleId !== consoleId) continue;
    const entry = store.data.windows[cw.key];
    // Minimized windows aren't on screen, so they aren't part of what Show brings back.
    if (!entry || entry.hidden || cw.win.isDestroyed() || cw.win.isMinimized()) continue;
    entry.hidden = true;
    cw.stream.pause();
    cw.win.hide();
  }
  if (!consoleId) {
    for (const gw of gridWins.values()) {
      if (!gw.isOpen || gw.grid.hidden || gw.win.isMinimized()) continue;
      gw.grid.hidden = true;
      gw.hide();
    }
  }
  store.save();
  updateTrayMenu();
  notifyManager();
}

function showHiddenCameras(consoleId = null) {
  for (const key of hiddenKeys(consoleId)) openCameraWindow(key, { flash: false });
  if (!consoleId) {
    for (const g of hiddenGrids()) {
      delete g.hidden;
      const gw = gridWindow(g);
      if (gw.isOpen) gw.show();
      else gw.open();
    }
    store.save();
  }
  updateTrayMenu();
  notifyManager();
}

/** "Close all": the opposite of Show all. Each camera keeps its saved place for next time. */
function closeAllCameras(consoleId) {
  for (const [key, w] of Object.entries(store.data.windows)) {
    if (w.open && key.startsWith(`${consoleId}/`)) closeCamera(key);
  }
}

/** "Show all": every camera on the console except the ones hidden from the list. */
function openAllCameras(consoleId) {
  for (const cam of connections.get(consoleId)?.cameras() ?? []) {
    const key = `${consoleId}/${cam.id}`;
    if (!store.data.windows[key]?.listHidden) openCameraWindow(key);
  }
}

/**
 * Hide from list: for cameras nobody uses right now (often offline). They move to the bottom of
 * their console in the camera list, Show all and the layout editor skip them, and the window closes.
 */
function setListHidden(key, hidden) {
  if (!cameraKey(key)) return;
  const entry = (store.data.windows[key] ??= { open: false, bounds: null, channel: null, onTop: false, name: "" });
  if (hidden) {
    entry.listHidden = true;
    if (entry.open) closeCamera(key);
  } else {
    delete entry.listHidden;
  }
  store.save();
  notifyManager();
}

// ---------------------------------------------------------------------------------------------
// Arrange windows: tile the camera windows on one screen into a layout (src/grid.js).

const onScreenWindows = () => [...camWins.values()].filter((cw) => !cw.win.isDestroyed() && cw.win.isVisible()
  && !cw.win.isMinimized() && !store.data.windows[cw.key]?.hidden);

/** The screen to arrange: the one the camera list is on, else the one under the mouse. */
function arrangeDisplay(fromManager) {
  if (fromManager && managerWin && !managerWin.isDestroyed() && managerWin.isVisible()) return screen.getDisplayMatching(managerWin.getBounds());
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
}

/**
 * Tile the windows on `display` (or, if none are there yet, every window on screen) into the
 * template, keeping their current reading order. Windows past the template's last cell are left
 * where they are. With "Match quality to tile size" on, each camera's channel follows its tile.
 */
function arrangeWindows(templateId = "auto", display = arrangeDisplay(false)) {
  const area = display.workArea;
  const all = onScreenWindows();
  let wins = all.filter((cw) => screen.getDisplayMatching(cw.win.getBounds()).id === display.id);
  if (!wins.length) wins = all;
  if (!wins.length) return { arranged: 0, left: 0 };
  wins = readingOrder(wins, (cw) => cw.win.getBounds());
  const tpl = templateId === "auto" ? autoGrid(wins.length, area) : templateById(templateId);
  if (!tpl) throw new Error(`unknown layout ${templateId}`);
  const rects = cellRects(tpl, area);
  const n = Math.min(wins.length, rects.length);
  for (let i = 0; i < n; i++) {
    const cw = wins[i];
    const b = fitAspect(rects[i], cw.aspect ?? 16 / 9);
    if (cw.win.isMaximized()) cw.win.unmaximize();
    placeWindow(cw.win, b);
    if (store.settings.arrangeQuality) {
      const ch = channelForTile(b.width * display.scaleFactor);
      if (store.data.windows[cw.key]?.channel !== ch) setChannel(cw, ch);
    }
  }
  store.save();
  notifyManager();
  return { arranged: n, left: wins.length - n };
}

// ---------------------------------------------------------------------------------------------
// Named layouts: a saved set of on-screen windows with their places and per-window settings.
// Applying one closes the windows it doesn't include and opens or moves the ones it does.

const LAYOUT_FIELDS = ["bounds", "channel", "onTop", "hideName", "clock", "range", "picture", "dewarp"];

function layoutEntry(key) {
  const entry = store.data.windows[key] ?? {};
  const cw = camWins.get(key);
  const out = {};
  for (const f of LAYOUT_FIELDS) if (entry[f] !== undefined) out[f] = structuredClone(entry[f]);
  if (cw && !cw.win.isDestroyed() && !cw.win.isMinimized() && !cw.win.isMaximized()) out.bounds = windowBounds(cw.win);
  return out;
}

function putLayout(name, windows, { editor = undefined, replaceId = null } = {}) {
  const clean = String(name ?? "").trim().slice(0, 60);
  if (!clean) throw new Error("Give the layout a name.");
  if (!Object.keys(windows).length) throw new Error("There are no camera windows on screen to save.");
  const byId = replaceId ? store.data.layouts.find((l) => l.id === replaceId) : null;
  const byName = store.data.layouts.find((l) => l.name.toLowerCase() === clean.toLowerCase());
  const existing = byId ?? byName;
  // Layout A edited in the editor and saved under layout B's name: A takes the name and B goes, as
  // saving under an existing name always replaces it. Both used to stay, two entries with one name
  // in the Layouts tab and the tray (review 2026-11-15, finding 4).
  if (byId && byName && byName !== byId) store.data.layouts.splice(store.data.layouts.indexOf(byName), 1);
  if (existing) {
    Object.assign(existing, { name: clean, windows });
    if (editor) existing.editor = editor;
    else delete existing.editor;
  } else {
    store.data.layouts.push({ id: newId(), name: clean, windows, ...(editor && { editor }) });
  }
  store.save();
  updateTrayMenu();
  notifyManager();
  return (existing ?? store.data.layouts.at(-1)).id;
}

function saveCurrentLayout(name) {
  const windows = {};
  for (const [key, w] of Object.entries(store.data.windows)) {
    if (w.open && !w.hidden && camWins.has(key)) windows[key] = layoutEntry(key);
  }
  return putLayout(name, windows);
}

function applyLayout(id) {
  const layout = store.data.layouts.find((l) => l.id === id);
  if (!layout) return;
  const consoleIds = new Set(store.data.consoles.map((c) => c.id));
  const want = Object.entries(layout.windows).filter(([key]) => consoleIds.has(key.split("/")[0]));
  const wantKeys = new Set(want.map(([key]) => key));
  for (const [key, w] of Object.entries(store.data.windows)) if (w.open && !wantKeys.has(key)) closeCamera(key);
  for (const [key, saved] of want) {
    const entry = (store.data.windows[key] ??= { open: false, bounds: null, channel: null, onTop: false, name: "" });
    const restart = entry.channel !== (saved.channel ?? null) || (entry.range ?? "auto") !== (saved.range ?? "auto");
    const lens = lensOf(entry.dewarp); // the camera's lens, not the one this layout was saved with
    for (const f of LAYOUT_FIELDS) {
      if (saved[f] === undefined) delete entry[f];
      else entry[f] = structuredClone(saved[f]);
    }
    if (entry.dewarp && Object.keys(lens).length) applyLens(entry.dewarp, lens);
    entry.channel ??= null;
    const cw = camWins.get(key);
    if (cw && !cw.win.isDestroyed()) {
      if (cw.win.isMaximized()) cw.win.unmaximize();
      const b = fitBounds(entry.bounds);
      if (b) placeWindow(cw.win, b);
      applyAspect(cw);
      cw.win.setAlwaysOnTop(!!entry.onTop, "floating");
      if (restart) cw.stream.restart();
      setTimeout(() => refreshCameraMeta(cw), restart ? 50 : 0);
    }
    openCameraWindow(key, { flash: false }); // creates it, or un-hides and raises it
  }
  store.save();
  updateTrayMenu();
  notifyManager();
}

function deleteLayout(id) {
  store.data.layouts = store.data.layouts.filter((l) => l.id !== id);
  store.save();
  updateTrayMenu();
  notifyManager();
}

/**
 * A Protect liveview as a layout editor draft, saved only from the editor. It takes the editor
 * template with as many tiles as the liveview has slots (Protect offers the same set: 1, 2x2,
 * 1+5 … 5x5), or the next bigger one, with the slots in order, on the screen the camera list is on.
 * A slot that cycles through several cameras in Protect keeps its cycle (grid windows only).
 */
function liveviewDraft(consoleId, liveviewId) {
  const conn = connections.get(consoleId);
  const lv = conn?.liveviews?.().find((l) => l.id === liveviewId);
  if (!lv) throw new Error("That liveview isn't on the console any more.");
  const bySize = TEMPLATES.filter((t) => t.cells).sort((a, b) => a.cells.length - b.cells.length);
  const tpl = bySize.find((t) => t.cells.length >= lv.slots.length) ?? bySize.at(-1);
  const seen = new Set();
  const cells = tpl.cells.map((_, i) => {
    const keys = (lv.slots[i]?.cameras ?? []).map((id) => `${consoleId}/${id}`);
    // Each camera is the first of one tile only; it can still come round in other tiles' cycles.
    const key = keys.find((k) => !seen.has(k));
    if (!key) return null;
    seen.add(key);
    const others = keys.filter((k) => k !== key);
    return others.length ? { key, mode: "quad", cycle: { keys: others, seconds: cycleSeconds(lv.slots[i].seconds) } } : { key, mode: "quad" };
  });
  const display = managerWin && !managerWin.isDestroyed() ? screen.getDisplayMatching(managerWin.getBounds()) : screen.getPrimaryDisplay();
  return {
    name: `${consoleName(consoleId)} · ${lv.name}`,
    displayId: display.id,
    templateId: tpl.id,
    cells,
    left: lv.slots.slice(tpl.cells.length).filter((s) => s.cameras.length).length,
  };
}

// ---------------------------------------------------------------------------------------------
// Layout editor (camera list → Layouts → New layout…): a template on a chosen screen, with a camera
// dragged into each cell. The renderer only sends ids; bounds are computed here with grid.js.

const VIEW_MODES = ["quad", "single", "panorama", "off"];

function screensForEditor() {
  const primary = screen.getPrimaryDisplay().id;
  const all = onScreenWindows();
  // Physical pixels, for the label only. Electron rounds the DIP size (3440 px at 150% = 2293.33 →
  // 2294 DIP → 3441), and nothing exposes the panel's own size. Panels are even-sized, so an odd
  // result is that rounding: snap it to even. Layout math uses the exact work area, not this.
  const even = (v) => (v % 2 ? v - 1 : v);
  const px = (d) => ({ width: even(Math.round(d.size.width * d.scaleFactor)), height: even(Math.round(d.size.height * d.scaleFactor)) });
  return screen.getAllDisplays()
    .sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y)
    .map((d, i) => ({
      id: d.id,
      label: `Screen ${i + 1}${d.id === primary ? " (main)" : ""} · ${px(d).width}×${px(d).height}`,
      workArea: d.workArea,
      scaleFactor: d.scaleFactor,
      primary: d.id === primary,
      onScreen: readingOrder(all.filter((cw) => screen.getDisplayMatching(cw.win.getBounds()).id === d.id), (cw) => cw.win.getBounds()).map((cw) => cw.key),
      // Each 360° window's current view, so "Use what's on screen" keeps it instead of making it Quad.
      views: Object.fromEntries(all.filter((cw) => store.data.windows[cw.key]?.dewarp).map((cw) => [cw.key, viewOf(store.data.windows[cw.key].dewarp)])),
    }));
}

/**
 * The editor's cells, checked: [{ key, mode, cycle? } | null], one per tile of tpl, each camera
 * first in one tile only. cycle is { keys: [the other cameras], seconds }.
 */
function editorCells(input, tpl) {
  const known = (k) => typeof k === "string" && cameraKey(k) !== null;
  const seen = new Set();
  return (Array.isArray(input?.cells) ? input.cells : []).slice(0, tpl.cells.length).map((c) => {
    const key = typeof c?.key === "string" ? c.key : "";
    if (!known(key) || seen.has(key)) return null;
    seen.add(key);
    const cell = { key, mode: VIEW_MODES.includes(c.mode) ? c.mode : "quad" };
    const others = [...new Set(Array.isArray(c.cycle?.keys) ? c.cycle.keys.filter((k) => known(k) && k !== key) : [])].slice(0, MAX_CYCLE - 1);
    if (others.length) cell.cycle = { keys: others, seconds: cycleSeconds(c.cycle.seconds) };
    return cell;
  });
}

/** A 360° camera's dewarp settings for an editor view choice, starting from `base`; null for a normal camera. */
function dewarpForView(key, mode, base) {
  const cam = connections.get(key.split("/")[0])?.camera(key.split("/")[1]);
  const fisheye = cam ? fisheyeInfo(cam).fisheye : !!base;
  if (!fisheye) return null;
  const b = base ?? defaultDewarp(cam ? fisheyeInfo(cam).mount : "ceiling");
  return { ...structuredClone(b), mode: mode === "single" ? "quad" : mode, focus: mode === "single" ? Math.max(0, b.focus ?? 0) : -1 };
}

/** The editor's name for a saved dewarp state (Single view is quad with one view enlarged). */
const viewOf = (d) => (d?.mode === "quad" && (d.focus ?? -1) >= 0 ? "single" : d?.mode ?? "quad");

/**
 * Validate an editor submission. "Open as: separate windows" turns it into a layout of windows;
 * "one grid window" into a grid (saveEditorGrid). Returns the layout's or grid's id.
 */
function saveEditorLayout(input) {
  const tpl = templateById(String(input?.templateId ?? ""));
  if (!tpl?.cells) throw new Error("Pick a layout.");
  const display = screen.getAllDisplays().find((d) => d.id === Number(input?.displayId)) ?? screen.getPrimaryDisplay();
  const cells = editorCells(input, tpl);
  if (input?.as === "grid") return saveEditorGrid(input, tpl, display, cells);
  const rects = cellRects(tpl, display.workArea);
  const windows = {};
  cells.forEach((c, i) => {
    if (!c) return;
    const entry = layoutEntry(c.key);
    const cw = camWins.get(c.key);
    const bounds = fitAspect(rects[i], cw?.aspect ?? 16 / 9);
    const out = { ...entry, bounds };
    if (store.settings.arrangeQuality) out.channel = channelForTile(bounds.width * display.scaleFactor);
    const dewarp = dewarpForView(c.key, c.mode, entry.dewarp);
    if (dewarp) out.dewarp = dewarp;
    windows[c.key] = out;
  });
  if (!Object.keys(windows).length) throw new Error("Drag at least one camera into the layout.");
  const id = putLayout(input?.name, windows, {
    replaceId: typeof input?.id === "string" ? input.id : null,
    editor: { displayId: display.id, templateId: tpl.id, cells },
  });
  if (input?.apply) applyLayout(id);
  return id;
}

// ---------------------------------------------------------------------------------------------
// Grid windows (src/grid-window.js): several cameras in one window's tiles, like a Protect liveview.
// The layout editor makes them ("Open as: one grid window"); the tile's right-click menu and the
// Layouts tab manage them.

const gridWins = new Map(); // grid id -> GridWindow (created on first open, dropped when closed)
const gridPlayers = () => [...gridWins.values()].flatMap((gw) => gw.players);
const TILE_FIELDS = ["range", "picture", "hideName", "clock"]; // what a new tile copies from the camera's window
let pendingEditor = null; // grid id the camera list should open in the editor (tile menu → Edit grid…)

/** A tile with only the cameras `keep` accepts, changed in place; null when its own camera goes. */
/**
 * Drop every camera `keep` says no to: window entries, grid tiles (and their cycles), and saved
 * layouts' windows and editor cells. Layouts used to keep a removed console's cameras: applying one
 * skipped them, but the Layouts tab counted them and an export carried them.
 */
function pruneCameras(keep) {
  for (const key of Object.keys(store.data.windows)) if (!keep(key)) delete store.data.windows[key];
  for (const g of store.data.grids) g.tiles = g.tiles.map((t) => pruneTile(t, keep));
  for (const l of store.data.layouts) {
    for (const key of Object.keys(l.windows)) if (!keep(key)) delete l.windows[key];
    if (!Array.isArray(l.editor?.cells)) continue;
    l.editor.cells = l.editor.cells.map((c) => {
      if (typeof c?.key !== "string" || !keep(c.key)) return null;
      if (Array.isArray(c.cycle?.keys)) {
        c.cycle.keys = c.cycle.keys.filter((k) => typeof k === "string" && keep(k));
        if (!c.cycle.keys.length) delete c.cycle;
      }
      return c;
    });
  }
}

function pruneTile(t, keep) {
  if (!t || !keep(t.key)) return null;
  if (t.cycle) {
    t.cycle.then = t.cycle.then.filter((m) => keep(m.key));
    if (!t.cycle.then.length) delete t.cycle;
  }
  return t;
}

function saveEditorGrid(input, tpl, display, cells) {
  const name = String(input?.name ?? "").trim().slice(0, 60);
  if (!name) throw new Error("Give the grid a name.");
  if (!cells.some(Boolean)) throw new Error("Drag at least one camera into the grid.");
  const existing = store.data.grids.find((g) => g.id === input?.id);
  const tiles = cells.map((c) => {
    if (!c) return null;
    // The same camera already in this grid keeps its tile settings; a new tile starts from its window's.
    // The same object, too: an open grid matches pages to tiles by identity, so a copy closed and
    // reopened every tile's page and stream on each save.
    const kept = existing?.tiles.find((t) => t?.key === c.key);
    const tile = kept ?? { key: c.key };
    if (!kept) for (const f of TILE_FIELDS) if (store.data.windows[c.key]?.[f] !== undefined) tile[f] = structuredClone(store.data.windows[c.key][f]);
    const dewarp = dewarpForView(c.key, c.mode, kept?.dewarp ?? store.data.windows[c.key]?.dewarp);
    if (dewarp) tile.dewarp = dewarp;
    else delete tile.dewarp;
    if (c.cycle) {
      // The other cameras of a cycle have settings of their own, kept the same way. The editor
      // doesn't show their 360° views, so a new one starts with its window's.
      const before = new Map((kept?.cycle?.then ?? []).map((m) => [m.key, m]));
      tile.cycle = { seconds: c.cycle.seconds, then: c.cycle.keys.map((k) => before.get(k) ?? newTile(k)) };
    } else delete tile.cycle;
    return tile;
  });
  let grid = existing;
  if (grid) {
    Object.assign(grid, { name, templateId: tpl.id, tiles, editor: { displayId: display.id } });
  } else {
    grid = { id: newId(), name, templateId: tpl.id, tiles, bounds: { ...display.workArea }, open: false, editor: { displayId: display.id } };
    store.data.grids.push(grid);
  }
  store.save();
  const gw = gridWins.get(grid.id);
  gw?.sync();
  for (const cw of gw?.players ?? []) refreshCameraMeta(cw); // a kept tile's 360° view may have changed
  if (input?.apply) openGrid(grid.id);
  updateTrayMenu();
  notifyManager();
  return grid.id;
}

function gridWindow(grid) {
  let gw = gridWins.get(grid.id);
  if (gw) return gw;
  gw = new GridWindow(grid, {
    settings: () => store.settings,
    save: () => store.save(),
    fitBounds,
    boundsFrozen: displaysChanging,
    defaultBounds: () => {
      const a = screen.getPrimaryDisplay().workArea;
      return { x: a.x + 40, y: a.y + 40, width: Math.round(a.width * 0.7), height: Math.round(a.height * 0.7) };
    },
    icon: path.join(ASSETS, "icon.png"),
    gridPage: path.join(__dirname, "renderer", "grid-window.html"),
    gridPreload: path.join(__dirname, "preload-grid.cjs"),
    cameraPage: path.join(__dirname, "renderer", "camera.html"),
    cameraPreload: path.join(__dirname, "preload-camera.cjs"),
    makePlayer: makeTilePlayer,
    dropPlayer: (cw) => { cw.stream.stop(); senders.delete(cw.wcId); },
    screenLocked: () => screenLock.paused,
    refreshMeta: (cw) => setTimeout(() => refreshCameraMeta(cw), 50),
    log: log.child("grid"),
    tilesResized: (g, rects) => {
      // A drag-resize sends a stream of these; only restart streams once it settles.
      clearTimeout(g.qualityTimer);
      g.qualityTimer = setTimeout(() => tileQuality(g, rects), g.players.some((p) => p.stream.channel !== null) ? 600 : 0);
    },
    closed: (g) => {
      clearTimeout(g.qualityTimer);
      gridWins.delete(g.id);
      if (quitting) return;
      g.grid.open = false;
      delete g.grid.hidden;
      store.save();
      updateTrayMenu();
      notifyManager();
    },
  });
  gridWins.set(grid.id, gw);
  return gw;
}

function makeTilePlayer({ gw, index, tile, wc, like = null, autoChannel }) {
  const [consoleId, cameraId] = tile.key.split("/");
  // A cycling tile's next camera takes over the tile's size-based quality, so it starts on the right
  // channel instead of Medium and a restart once tileQuality catches up.
  const cw = { key: tile.key, consoleId, cameraId, win: gw.win, wc, wcId: wc.id, gw, tile, index, stream: null, aspect: null,
    autoChannel: autoChannel !== undefined ? autoChannel : like?.autoChannel ?? null };
  cw.stream = new CameraStream({
    getConnection: () => connections.get(consoleId),
    cameraId,
    resolveChannel: (cam) => resolveChannel(cam, tile.channel ?? cw.autoChannel ?? undefined),
    getRange: () => tile.range ?? "auto",
    send: (channel, payload) => {
      if (!wc.isDestroyed()) wc.send(channel, payload);
      if (channel === "cam:media") loadLog.media(cw.key, payload.byteLength);
      // A page loading under a tile's (grid-window.js) whose stream gave up takes over at once: the
      // tile should say the camera is offline, not keep showing the one before it.
      if (channel === "cam:status" && (payload.state === "offline" || payload.state === "error")) gw.ready(cw, payload.state);
    },
    refreshMs: STREAM_REFRESH_MS,
    onRefresh: () => loadLog.refresh(),
    log: log.child(`grid ${cameraId.slice(-6)}`),
  });
  if (screenLock.paused) cw.stream.lock();
  senders.set(wc.id, cw);
  reloadOnCrash(cw);
  return cw;
}

/** Each tile's stream follows its size (like Arrange's "Match quality"), unless the tile picked one. */
function tileQuality(gw, rects) {
  if (!gw.isOpen) return;
  const scale = screen.getDisplayMatching(gw.win.getBounds()).scaleFactor;
  for (const cw of gw.players) {
    const r = rects[cw.index];
    if (r && !r.width) continue; // hidden behind an enlarged tile: keep its quality for coming back
    const auto = store.settings.arrangeQuality && r ? channelForTile(r.width * scale) : null;
    const latest = gw.upcoming(cw.index) ?? cw; // a page still loading under this one counts
    if (latest.autoChannel === auto) continue;
    // Playing: a new page at that quality takes over at its first frame (make-before-break).
    if (latest.tile.channel == null && cw.stream.channel !== null) gw.restream(cw.index, auto);
    else cw.autoChannel = latest.autoChannel = auto; // a picked quality, or not started yet: kept for its next start
  }
}

function openGrid(id) {
  const grid = store.data.grids.find((g) => g.id === id);
  if (!grid) return;
  grid.open = true;
  delete grid.hidden;
  store.save();
  const gw = gridWindow(grid);
  if (gw.isOpen) gw.show();
  else gw.open();
  updateTrayMenu();
  notifyManager();
}

function closeGrid(id) {
  gridWins.get(id)?.close();
}

function deleteGrid(id) {
  closeGrid(id);
  store.data.grids = store.data.grids.filter((g) => g.id !== id);
  store.save();
  updateTrayMenu();
  notifyManager();
}

function setGridTile(grid, index, tile) {
  const n = templateById(grid.templateId)?.cells?.length ?? grid.tiles.length;
  grid.tiles = Array.from({ length: n }, (_, i) => (i === index ? tile : grid.tiles[i] ?? null));
  store.save();
  gridWins.get(grid.id)?.sync();
  notifyManager();
}

/** Switch a grid's layout; cameras keep their order, and ones past the last tile come out. */
async function setGridTemplate(grid, templateId) {
  const tpl = templateById(templateId);
  if (!tpl?.cells) return;
  // The placed cameras keep their order and close up, so a smaller layout loses the ones past its
  // last tile, with their tile settings. That's saved at once with no undo: ask first.
  const lost = grid.tiles.filter(Boolean).slice(tpl.cells.length);
  if (lost.length) {
    const names = lost.map((t) => {
      const more = t.cycle?.then?.length ?? 0;
      return more ? `${cameraTitle(t.key)} (and the ${more === 1 ? "camera" : `${more} cameras`} it cycles to)` : cameraTitle(t.key);
    });
    const n = lost.length === 1 ? "1 camera" : `${lost.length} cameras`;
    const { response } = await dialog.showMessageBox(gridWins.get(grid.id)?.win, {
      type: "warning",
      buttons: [`Remove ${n} and switch`, "Cancel"],
      defaultId: 1,
      cancelId: 1,
      message: `Switch "${grid.name}" to ${tpl.label}?`,
      detail: `${tpl.label} has ${tpl.cells.length === 1 ? "1 tile" : `${tpl.cells.length} tiles`}, so ${n} come${lost.length === 1 ? "s" : ""} out of the grid: ${names.join(", ")}. `
        + "Their tile settings (quality, 360° view, picture, cycle) go with them.",
    });
    if (response !== 0 || !store.data.grids.includes(grid)) return;
  }
  // Placed again: the grid may have changed while the question was open.
  const placed = grid.tiles.filter(Boolean);
  grid.templateId = tpl.id;
  grid.tiles = Array.from({ length: tpl.cells.length }, (_, i) => placed[i] ?? null);
  store.save();
  gridWins.get(grid.id)?.sync();
  notifyManager();
}

function setGridOnTop(grid, onTop) {
  grid.onTop = onTop;
  const gw = gridWins.get(grid.id);
  if (gw?.isOpen) gw.win.setAlwaysOnTop(onTop, "floating");
  store.save();
}

function setTileChannel(cw, channel) {
  if (channel === null) delete cw.tile.channel;
  else cw.tile.channel = channel;
  store.save();
  cw.gw.restream(cw.index); // the page at the new quality takes over at its first frame
}

function editGrid(id) {
  pendingEditor = id;
  showManager();
  notifyManager();
}

/** A new tile for a camera picked from an empty tile's menu: starts from the camera's window settings. */
function newTile(key) {
  const tile = { key };
  const entry = store.data.windows[key];
  for (const f of TILE_FIELDS) if (entry?.[f] !== undefined) tile[f] = structuredClone(entry[f]);
  const dewarp = dewarpForView(key, entry?.dewarp ? viewOf(entry.dewarp) : "quad", entry?.dewarp);
  if (dewarp) tile.dewarp = dewarp;
  return tile;
}

function gridMenuItems(gw) {
  const grid = gw.grid;
  return [
    { label: `Grid: ${grid.name}`, enabled: false },
    {
      label: "Layout",
      submenu: TEMPLATES.filter((t) => t.cells).map((t) => ({
        label: t.label, type: "radio", checked: grid.templateId === t.id, click: () => setGridTemplate(grid, t.id),
      })),
    },
    { label: "Edit grid…", click: () => editGrid(grid.id) },
    { label: "Always on top", type: "checkbox", checked: !!grid.onTop, click: () => setGridOnTop(grid, !grid.onTop) },
    { label: "Full screen", type: "checkbox", checked: gw.isOpen && gw.win.isFullScreen(), click: () => gw.win.setFullScreen(!gw.win.isFullScreen()) },
    { label: "Lock layout", type: "checkbox", checked: !!store.settings.lockLayout, click: () => setSetting("lockLayout", !store.settings.lockLayout) },
    { type: "separator" },
    { label: "Camera list…", click: () => showManager() },
    { label: "Close grid", click: () => gw.close() },
  ];
}

/** Right-click on an empty tile (or the gaps): put a camera there, or the grid's own items. */
function gridPageMenuTemplate(gw, index) {
  const empty = Number.isInteger(index) && !gw.grid.tiles[index];
  const inGrid = new Set(gw.grid.tiles.flatMap(tileMembers).map((t) => t.key));
  const pick = empty
    ? [{
      label: "Put a camera here",
      submenu: store.data.consoles.map((c) => {
        const cams = (connections.get(c.id)?.cameras() ?? []).filter((cam) => !store.data.windows[`${c.id}/${cam.id}`]?.listHidden);
        return {
          label: c.name,
          enabled: cams.length > 0,
          submenu: cams.length ? cams.map((cam) => ({
            label: cam.name,
            enabled: !inGrid.has(`${c.id}/${cam.id}`),
            click: () => setGridTile(gw.grid, index, newTile(`${c.id}/${cam.id}`)),
          })) : [{ label: "No cameras", enabled: false }],
        };
      }),
    }, { type: "separator" }]
    : [];
  return [...pick, ...gridMenuItems(gw)];
}

/** A tile's right-click menu: the camera's own items (for this tile), then the grid's. */
function tileMenuTemplate(cw) {
  const tile = cw.tile;
  const meta = cameraMeta(cw);
  return [
    { label: meta.consoleName ? `${meta.title} - ${meta.consoleName}` : meta.title, enabled: false },
    { type: "separator" },
    cw.gw.enlarged === cw.index
      ? { label: "Show all tiles", click: () => cw.gw.enlarge(null) }
      : { label: "Enlarge this tile", click: () => cw.gw.enlarge(cw.index) },
    { type: "separator" },
    { label: "Match tile size", type: "radio", checked: tile.channel == null, click: () => setTileChannel(cw, null) },
    ...meta.channels.map((ch) => ({ label: ch.label, type: "radio", checked: tile.channel === ch.id, click: () => setTileChannel(cw, ch.id) })),
    { type: "separator" },
    { label: meta.fisheye ? "360° view" : "360° view (fisheye lens)", submenu: dewarpMenu(cw) },
    {
      label: "Color range",
      submenu: RANGES.map((id) => ({ label: RANGE_LABELS[id], type: "radio", checked: (tile.range ?? "auto") === id, click: () => setRange(cw, id) })),
    },
    { label: "Adjust picture…", click: () => sendCommand(cw, "picture") },
    { label: "Show name", type: "checkbox", checked: meta.showNames, enabled: !!store.settings.showNames, click: () => toggleName(cw) },
    { label: "Show time", type: "checkbox", checked: meta.clock, click: () => toggleClock(cw) },
    { label: "Reconnect stream", click: () => reconnectStream(cw) },
    { label: "Remove from grid", click: () => setGridTile(cw.gw.grid, cw.index, null) },
    { type: "separator" },
    ...gridMenuItems(cw.gw),
  ];
}

function cameraTitle(key) {
  const [consoleId, cameraId] = key.split("/");
  const conn = connections.get(consoleId);
  let name = "";
  try { name = conn?.camera(cameraId)?.name ?? ""; } catch { /* ignore */ }
  const entry = store.data.windows[key];
  if (name && entry && entry.name !== name) { entry.name = name; store.save(); }
  return name || entry?.name || "Camera";
}

/**
 * What the page in process `pid` shows, for the load line: a camera's name (a tile's says its grid),
 * the camera list, or a grid window's own page. Pages sharing a process are listed together. Reads
 * names without cameraTitle(), which saves the config when a name changed.
 */
function pageName(pid) {
  const camera = (cw) => {
    const [consoleId, cameraId] = cw.key.split("/");
    let name = "";
    try { name = connections.get(consoleId)?.camera(cameraId)?.name ?? ""; } catch { /* ignore */ }
    name ||= store.data.windows[cw.key]?.name || cameraId.slice(-6);
    return cw.gw ? `${name} in ${cw.gw.grid.name}` : name;
  };
  const owns = (wc) => !!wc && !wc.isDestroyed() && wc.getOSProcessId() === pid;
  const names = players().filter((cw) => owns(cw.wc)).map(camera);
  if (managerWin && !managerWin.isDestroyed() && owns(managerWin.webContents)) names.push("camera list");
  for (const gw of gridWins.values()) if (gw.isOpen && owns(gw.win.webContents)) names.push(`grid ${gw.grid.name}`);
  return names.length > 1 ? `${names[0]} +${names.length - 1} more` : names[0] ?? null;
}

function consoleName(consoleId) {
  return store.data.consoles.find((c) => c.id === consoleId)?.name ?? "";
}

function cameraMeta(cw) {
  const entry = entryOf(cw) ?? {};
  const conn = connections.get(cw.consoleId);
  const cam = conn?.camera(cw.cameraId);
  const multi = store.data.consoles.length > 1;
  ensureDewarp(cw, cam);
  return {
    title: cameraTitle(cw.key),
    consoleName: multi ? consoleName(cw.consoleId) : "",
    // The global setting is the master switch; hideName turns the label off for one window.
    showNames: !!store.settings.showNames && !entry.hideName,
    streamInfo: !!store.settings.showStreamInfo,
    clock: showClock(entry),
    locked: !!store.settings.lockLayout,
    onTop: !!entry.onTop,
    channel: cw.stream?.channel ?? entry.channel ?? null,
    channels: cam ? channelList(cam).map(({ id, label }) => ({ id, label })) : [],
    fisheye: cam ? fisheyeInfo(cam).fisheye : !!entry.dewarp,
    dewarp: entry.dewarp ?? null,
    picture: entry.picture ?? null,
  };
}

// ---------------------------------------------------------------------------------------------
// 360° dewarping. The renderer does the work; main only owns the saved settings.

const DEWARP_MODES = ["off", "quad", "panorama"];
const MOUNTS = ["ceiling", "wall", "desk"];
// Shapes a 360° window can keep (dewarp.aspect, absent = 16:9). "free" = no lock, any shape.
const DEWARP_ASPECTS = [["16:9", "16:9 (default)"], ["4:3", "4:3"], ["3:2", "3:2"], ["1:1", "1:1 (square)"], ["21:9", "21:9 (ultrawide)"], ["free", "Any shape (no lock)"]];

function defaultViews(mount) {
  // Quad order: top-left, top-right, bottom-left, bottom-right.
  // Wall: four 45°-wide views tiling the lens's 180° (26° tall at 16:9).
  if (mount === "wall") return [-67.5, -22.5, 22.5, 67.5].map((pan) => ({ pan, tilt: -5, fov: 26 }));
  const tilt = mount === "desk" ? 35 : -35;
  return [0, 90, -90, 180].map((pan) => ({ pan, tilt, fov: 62 }));
}

function defaultDewarp(mount, mode = "quad") {
  const m = MOUNTS.includes(mount) ? mount : "ceiling";
  return {
    mode,
    mount: m,
    lensFov: 180,
    circle: null, // auto-detected from the picture on first view
    views: defaultViews(m),
    focus: -1,
    pano: { pan: 0, tilt: m === "wall" ? 0 : m === "desk" ? 35 : -35 },
  };
}

// The lens (where its image circle sits, how it's mounted, how wide it sees) belongs to the camera,
// not to one view of it. A window, each layout and each grid tile keeps its own dewarp copy, so a fix
// made in one (Adjust image circle in the window) was undone by the next layout switch and never
// reached the camera's grid tiles. Lens edits now go to every copy, and applying a layout keeps the
// lens the camera has.
const LENS_FIELDS = ["mount", "lensFov", "circle"];
const lensOf = (d) => Object.fromEntries(LENS_FIELDS.filter((f) => d?.[f] !== undefined).map((f) => [f, structuredClone(d[f])]));

function applyLens(d, lens) {
  if (lens.mount && lens.mount !== d.mount) { // other geometry: that copy's views start over
    d.views = defaultViews(lens.mount);
    d.pano = defaultDewarp(lens.mount).pano;
    d.focus = -1;
  }
  Object.assign(d, structuredClone(lens));
}

const lensCopies = (key) => [
  store.data.windows[key]?.dewarp,
  ...store.data.layouts.map((l) => l.windows[key]?.dewarp),
  ...store.data.grids.flatMap((g) => g.tiles.flatMap(tileMembers).filter((t) => t.key === key).map((t) => t.dewarp)),
].filter(Boolean);

function shareLens(key, lens, from = null) {
  for (const d of lensCopies(key)) applyLens(d, lens);
  for (const cw of players()) if (cw.key === key && cw !== from) refreshCameraMeta(cw);
}

/** A circle the camera already has in another copy (its window first), or null. */
const knownCircle = (key, except) => structuredClone(lensCopies(key).find((d) => d !== except && d.circle)?.circle ?? null);

const finite = (...v) => v.every(Number.isFinite);
const DEWARP_FIELD_OK = {
  mode: (v) => DEWARP_MODES.includes(v),
  mount: (v) => MOUNTS.includes(v),
  lensFov: (v) => finite(v),
  circle: (v) => v === null || finite(v?.x, v?.y, v?.r),
  views: (v) => Array.isArray(v) && v.length === 4 && v.every((x) => finite(x?.pan, x?.tilt, x?.fov)),
  focus: (v) => Number.isInteger(v) && v >= -1 && v <= 3,
  pano: (v) => finite(v?.pan, v?.tilt),
};

/**
 * Fill in what a saved 360° record lacks, from the defaults for its mount; true if anything changed.
 * The app always writes whole records, but a hand-edited or crafted file needn't: a panorama without
 * `pano` threw on every frame in the page and showed a blank view.
 */
function completeDewarp(d) {
  const base = defaultDewarp(d.mount, DEWARP_FIELD_OK.mode(d.mode) ? d.mode : "quad");
  let changed = false;
  for (const [field, ok] of Object.entries(DEWARP_FIELD_OK)) {
    if (!ok(d[field])) { d[field] = base[field]; changed = true; }
  }
  return changed;
}

/** First time a 360° camera is shown, switch it to quad view with the mount Protect reports. */
function ensureDewarp(cw, cam) {
  const entry = entryOf(cw);
  if (!entry) return;
  if (entry.dewarp !== undefined && entry.dewarp !== null && (typeof entry.dewarp !== "object" || Array.isArray(entry.dewarp))) {
    delete entry.dewarp; // not a record at all: decide again, as for a camera seen for the first time
  }
  if (entry.dewarp) {
    if (completeDewarp(entry.dewarp)) store.save();
    return;
  }
  if (entry.dewarp !== undefined || !cam) return;
  const info = fisheyeInfo(cam);
  entry.dewarp = info.fisheye ? defaultDewarp(info.mount) : null;
  store.save();
}

function updateDewarp(cw, changes) {
  const entry = entryOf(cw);
  if (!entry) return;
  const cam = connections.get(cw.consoleId)?.camera(cw.cameraId);
  const d = entry.dewarp ?? defaultDewarp(cam ? fisheyeInfo(cam).mount : "ceiling", "off");
  if (changes.mount && changes.mount !== d.mount) {
    // New mount = new geometry; start the views over.
    d.views = defaultViews(changes.mount);
    d.pano = defaultDewarp(changes.mount).pano;
    d.focus = -1;
  }
  Object.assign(d, changes);
  entry.dewarp = d;
  if (changes.mount || changes.lensFov) shareLens(cw.key, lensOf(d), cw);
  store.save();
  refreshCameraMeta(cw);
}

const num = (v, lo, hi) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : null);
// Wrap to (-180, 180] so 180 stays 180.
const angle = (v) => {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  const a = ((v % 360) + 360) % 360;
  return a > 180 ? a - 360 : a;
};

/** Merge pan/tilt/zoom, focus and circle edits coming back from a camera window. */
function saveDewarpFromRenderer(cw, patch) {
  const d = entryOf(cw)?.dewarp;
  if (!d || !patch || typeof patch !== "object") return;
  if (Array.isArray(patch.views) && patch.views.length === 4) {
    const views = patch.views.map((v) => ({ pan: angle(v?.pan), tilt: num(v?.tilt, -90, 90), fov: num(v?.fov, 10, 120) }));
    if (views.every((v) => v.pan !== null && v.tilt !== null && v.fov !== null)) d.views = views;
  }
  if (patch.pano && typeof patch.pano === "object") {
    const pan = angle(patch.pano.pan);
    const tilt = num(patch.pano.tilt, -80, 80);
    if (pan !== null && tilt !== null) d.pano = { pan, tilt };
  }
  if (Number.isInteger(patch.focus) && patch.focus >= -1 && patch.focus <= 3) d.focus = patch.focus;
  if (patch.circle && typeof patch.circle === "object") {
    const x = num(patch.circle.x, 0, 1);
    const y = num(patch.circle.y, 0, 1);
    const r = num(patch.circle.r, 0.05, 1.5);
    if (x !== null && y !== null && r !== null) {
      // The page guesses a circle on first view when its copy has none. If the camera already has
      // one (fixed by hand in its window, say), that one wins rather than the guess spreading.
      const known = patch.auto === true && knownCircle(cw.key, d);
      d.circle = known || { x, y, r };
      if (known) refreshCameraMeta(cw);
      else shareLens(cw.key, { circle: d.circle }, cw);
    }
  }
  store.save();
}

/**
 * Brightness / contrast (Adjust picture…): a CSS filter in the camera window, so it's cheap and
 * cosmetic. 1 is unchanged. Returns null for "unchanged", undefined for anything invalid.
 */
function cleanPicture(p) {
  const b = num(p?.brightness, 0.5, 2);
  const c = num(p?.contrast, 0.5, 2);
  if (b === null || c === null) return undefined;
  const r = (v) => Math.round(v * 100) / 100;
  return r(b) === 1 && r(c) === 1 ? null : { brightness: r(b), contrast: r(c) };
}

function savePictureFromRenderer(cw, patch) {
  const entry = entryOf(cw);
  const pic = cleanPicture(patch);
  if (!entry || pic === undefined) return;
  if (pic) entry.picture = pic;
  else delete entry.picture;
  store.save();
}

const pictureLabel = (p) => (p ? `${Math.round(p.brightness * 100)}% brightness, ${Math.round(p.contrast * 100)}% contrast` : "normal");

function sendCommand(cw, cmd) {
  if (!cw.wc.isDestroyed()) cw.wc.send("cam:command", { cmd });
}

function dewarpMenu(cw) {
  const d = entryOf(cw)?.dewarp ?? null;
  const mode = d?.mode ?? "off";
  const setMode = (m) => updateDewarp(cw, { mode: m, focus: -1 });
  const needsConfig = (fn) => () => {
    if (!entryOf(cw)?.dewarp) updateDewarp(cw, {});
    fn();
  };
  // Single view is quad with one view enlarged (the same state double-click toggles).
  const single = mode === "quad" && (d?.focus ?? -1) >= 0;
  // The views fill the window, so this is the shape the window keeps. A grid tile's shape is the grid's.
  const aspect = d?.aspect ?? "16:9";
  const aspectMenu = cw.gw ? [] : [{
    label: "Aspect ratio",
    submenu: [
      ...(store.settings.lockAspect ? [] : [{ label: "Turn on Keep video shape (Settings) to use these", enabled: false }, { type: "separator" }]),
      ...DEWARP_ASPECTS.map(([id, label]) => ({ label, type: "radio", checked: aspect === id, click: () => updateDewarp(cw, { aspect: id }) })),
    ],
  }];
  return [
    { label: "Quad view", type: "radio", checked: mode === "quad" && !single, click: () => setMode("quad") },
    { label: "Single view", type: "radio", checked: single, click: () => updateDewarp(cw, { mode: "quad", focus: single ? d.focus : 0 }) },
    { label: "Panorama", type: "radio", checked: mode === "panorama", click: () => setMode("panorama") },
    { label: "Fisheye (no dewarp)", type: "radio", checked: mode === "off", click: () => setMode("off") },
    { type: "separator" },
    ...aspectMenu,
    {
      label: "Mount",
      submenu: MOUNTS.map((m) => ({
        label: m[0].toUpperCase() + m.slice(1),
        type: "radio",
        checked: (d?.mount ?? "ceiling") === m,
        click: () => updateDewarp(cw, { mount: m }),
      })),
    },
    {
      label: "Lens field of view",
      submenu: [180, 190, 200, 220].map((f) => ({
        label: `${f}°`,
        type: "radio",
        checked: (d?.lensFov ?? 180) === f,
        click: () => updateDewarp(cw, { lensFov: f }),
      })),
    },
    { label: "Adjust image circle…", click: needsConfig(() => sendCommand(cw, "calibrate")) },
    { label: "Auto-detect image circle", click: needsConfig(() => sendCommand(cw, "autodetect")) },
    { label: "Reset views", enabled: !!d, click: () => updateDewarp(cw, { views: defaultViews(d.mount), pano: defaultDewarp(d.mount).pano, focus: -1 }) },
  ];
}

function refreshCameraMeta(cw) {
  if (cw.wc.isDestroyed()) return;
  const meta = cameraMeta(cw);
  if (camWins.get(cw.key) === cw) cw.win.setTitle(meta.title);
  cw.wc.send("cam:meta", meta);
}

function highlight(cw) {
  if (!cw.wc.isDestroyed()) cw.wc.send("cam:highlight");
}

function setChannel(cw, channel) {
  const entry = entryOf(cw);
  if (!entry || !Number.isInteger(channel)) return;
  entry.channel = channel;
  store.save();
  cw.stream.restart();
  setTimeout(() => refreshCameraMeta(cw), 50);
}

const RANGES = ["auto", "full", "limited"];
const RANGE_LABELS = { auto: "Auto (recommended)", full: "Full (0-255)", limited: "Limited (16-235)" };
const HIGH = 0;              // Protect's channel ids: 0 High, 1 Medium, 2 Low
const HIGH_WARN_WINDOWS = 6; // more High streams than this can swamp integrated-graphics decode

// ---------------------------------------------------------------------------------------------
// Apply to all cameras: copy per-window settings to every camera, open or not, so cameras
// opened later start with them too.

function allCameraKeys(consoleId = null) {
  const keys = new Set(Object.keys(store.data.windows).filter((k) => !consoleId || k.startsWith(`${consoleId}/`)));
  for (const [id, conn] of connections) {
    if (consoleId && id !== consoleId) continue;
    for (const cam of conn.cameras()) keys.add(`${id}/${cam.id}`);
  }
  return [...keys];
}

/** Keep only known settings with valid values; the camera list sends these over IPC. */
function cleanChanges(c) {
  const out = {};
  if (Number.isInteger(c?.channel) && c.channel >= 0 && c.channel < 10) out.channel = c.channel;
  for (const k of ["onTop", "hideName", "clock"]) if (typeof c?.[k] === "boolean") out[k] = c[k];
  if (c?.clock === null) out.clock = null; // each camera's own default (on in quad and panorama views)
  if (RANGES.includes(c?.range)) out.range = c.range;
  if (c && "picture" in c) {
    const pic = c.picture === null ? null : cleanPicture(c.picture);
    if (pic !== undefined) out.picture = pic;
  }
  return out;
}

function applyToAll(changes, consoleId = null) {
  changes = cleanChanges(changes);
  for (const key of allCameraKeys(consoleId)) {
    const entry = (store.data.windows[key] ??= { open: false, bounds: null, channel: null, onTop: false, name: "" });
    const cw = camWins.get(key);
    let restart = false;
    if ("channel" in changes && entry.channel !== changes.channel) { entry.channel = changes.channel; restart = true; }
    if ("range" in changes && (entry.range ?? "auto") !== changes.range) {
      if (changes.range === "auto") delete entry.range;
      else entry.range = changes.range;
      restart = true;
    }
    if ("onTop" in changes) {
      entry.onTop = changes.onTop;
      cw?.win.setAlwaysOnTop(changes.onTop, "floating");
    }
    if ("hideName" in changes) {
      if (changes.hideName) entry.hideName = true;
      else delete entry.hideName;
    }
    if ("clock" in changes) {
      if (changes.clock === null) delete entry.clock;
      else entry.clock = changes.clock;
    }
    if ("picture" in changes) {
      if (changes.picture) entry.picture = { ...changes.picture };
      else delete entry.picture;
    }
    if (!cw || cw.win.isDestroyed()) continue;
    if (restart) {
      cw.stream.restart(); // a hidden window's paused stream stays paused and picks this up on Show
      setTimeout(() => refreshCameraMeta(cw), 50);
    } else {
      refreshCameraMeta(cw);
    }
  }
  store.save();
  notifyManager();
}

const onScreenCount = () => [...camWins.values()].filter((cw) => !store.data.windows[cw.key]?.hidden).length;

/** From a camera's right-click menu; asks first before putting many windows on High. */
async function applyToAllFromWindow(cw, changes) {
  if (changes.channel === HIGH && onScreenCount() > HIGH_WARN_WINDOWS) {
    const { response } = await dialog.showMessageBox(cw.win, {
      type: "warning",
      buttons: ["Switch to High", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      message: `Switch all ${onScreenCount()} open cameras to High?`,
      detail: "High streams are up to 4K. Decoding many at once can overload integrated graphics and make every window stutter.",
    });
    if (response !== 0) return;
  }
  applyToAll(changes);
}

function applyAllMenu(cw) {
  const entry = entryOf(cw) ?? {};
  const meta = cameraMeta(cw);
  const chan = meta.channels.find((c) => c.id === meta.channel);
  const onOff = (v) => (v ? "on" : "off");
  const values = {
    ...(chan ? { channel: chan.id } : {}),
    onTop: !!entry.onTop,
    hideName: !!entry.hideName,
    clock: showClock(entry),
    range: entry.range ?? "auto",
    picture: entry.picture ?? null,
  };
  const item = (label, changes, extra = {}) => ({ label, click: () => applyToAllFromWindow(cw, changes), ...extra });
  return [
    ...(chan ? [item(`Quality: ${chan.label.split(" · ")[0]}`, { channel: chan.id })] : []),
    item(`Always on top: ${onOff(values.onTop)}`, { onTop: values.onTop }),
    item(`Show name: ${onOff(!values.hideName)}`, { hideName: values.hideName }),
    item(`Show time: ${onOff(values.clock)}`, { clock: values.clock }),
    item(`Color range: ${RANGE_LABELS[values.range].replace(" (recommended)", "")}`, { range: values.range }),
    item(`Picture: ${pictureLabel(values.picture)}`, { picture: values.picture }),
    { type: "separator" },
    // The time as this window has it set, not as it shows: an untouched 360° window shows it by
    // default, and copying that put the app's clock on every normal camera, over the camera's own
    // timestamp (review 2026-11-15, finding 4). With nothing set, each camera keeps its own default.
    item("All of the above", { ...values, clock: typeof entry.clock === "boolean" ? entry.clock : null }),
  ];
}

function setRange(cw, range) {
  const entry = entryOf(cw);
  if (!entry || !RANGES.includes(range)) return;
  if (range === "auto") delete entry.range;
  else entry.range = range;
  store.save();
  cw.stream.restart(); // the range is applied to the init segment, so a fresh one has to be sent
}

function toggleOnTop(cw) {
  if (cw.gw) return setGridOnTop(cw.gw.grid, !cw.gw.grid.onTop); // a tile's window is the grid
  const entry = entryOf(cw);
  entry.onTop = !entry.onTop;
  cw.win.setAlwaysOnTop(entry.onTop, "floating");
  store.save();
  refreshCameraMeta(cw);
  notifyManager();
}

// Dewarped views cut the camera's own timestamp out of the picture, so they get the app's clock
// unless the window says otherwise (`clock` true/false overrides).
const showClock = (entry) => entry.clock ?? ["quad", "panorama"].includes(entry.dewarp?.mode);

function toggleClock(cw) {
  const entry = entryOf(cw);
  entry.clock = !showClock(entry);
  store.save();
  refreshCameraMeta(cw);
}

function toggleName(cw) {
  const entry = entryOf(cw);
  entry.hideName = !entry.hideName;
  store.save();
  refreshCameraMeta(cw);
}

function applyAspect(cw) {
  if (cw.gw || cw.win.isDestroyed()) return; // a tile letterboxes inside its cell; the grid keeps its shape
  if (!store.settings.lockAspect || !cw.aspect) {
    cw.win.setAspectRatio(0);
    return;
  }
  cw.win.setAspectRatio(cw.aspect);
  if (cw.win.isMaximized()) return;
  // Snap the current size to the video's shape so there are no black bars.
  const b = windowBounds(cw.win);
  const h = Math.round(b.width / cw.aspect);
  if (Math.abs(h - b.height) > 2) placeWindow(cw.win, { ...b, height: Math.max(90, h) });
}

function fitBounds(b) {
  return fitsOnScreen(b)
    ? { x: Math.round(b.x), y: Math.round(b.y), width: Math.max(160, Math.round(b.width)), height: Math.max(90, Math.round(b.height)) }
    : null;
}

// Saved bounds are reused only if the window's top edge lands on a connected display: that's where a
// camera window's drag strip (its hover bar) and a grid's title bar are, so a window whose top is off
// screen can't be moved back by hand.
function fitsOnScreen(b) {
  if (!b || ![b.x, b.y, b.width, b.height].every(Number.isFinite)) return false;
  return screen.getAllDisplays().some(({ workArea: a }) => {
    const ix = Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x);
    return ix >= 100 && b.y >= a.y - 8 && b.y + 30 <= a.y + a.height;
  });
}

// A monitor that goes away (unplugged, a KVM switch, DisplayPort sleep) has its windows moved onto
// the other screens by Windows. Saving those moves made them the layout for good, and nothing put
// the windows back when the monitor returned. While displays change, moves aren't saved; once one
// is added (or changes), windows whose saved place fits on screen again go back there.
let displaysSettleAt = 0;
const displaysChanging = () => Date.now() < displaysSettleAt;
function displaysChanged(restore) {
  displaysSettleAt = Date.now() + 3_000;
  if (restore) setTimeout(restoreSavedPlaces, 1_500);
}

function restoreSavedPlaces() {
  const same = (a, b) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
  const put = (win, b) => {
    if (!b || win.isDestroyed() || win.isMinimized() || win.isMaximized() || win.isFullScreen() || !fitsOnScreen(b)) return;
    if (!same(windowBounds(win), b)) placeWindow(win, b);
  };
  for (const cw of camWins.values()) put(cw.win, store.data.windows[cw.key]?.bounds);
  for (const gw of gridWins.values()) if (gw.isOpen) put(gw.win, gw.grid.bounds);
}

let cascade = 0;
function nextDefaultBounds() {
  const a = screen.getPrimaryDisplay().workArea;
  const step = (cascade++ % 10) * 32;
  return { x: a.x + 80 + step, y: a.y + 80 + step, width: 480, height: 270 };
}

function tileOpenWindows() {
  // "Reset positions": cascade every open camera window back onto the primary display.
  cascade = 0;
  for (const cw of camWins.values()) {
    const b = nextDefaultBounds();
    if (cw.win.isMaximized()) cw.win.unmaximize();
    placeWindow(cw.win, b);
    applyAspect(cw);
    if (!store.data.windows[cw.key]?.hidden) cw.win.showInactive();
  }
  const a = screen.getPrimaryDisplay().workArea;
  for (const gw of gridWins.values()) {
    if (!gw.isOpen) continue;
    if (gw.win.isFullScreen()) gw.win.setFullScreen(false);
    if (gw.win.isMaximized()) gw.win.unmaximize();
    placeWindow(gw.win, { x: a.x + 40, y: a.y + 40, width: Math.round(a.width * 0.7), height: Math.round(a.height * 0.7) });
  }
}

// Lock layout makes windows neither movable nor resizable, but Windows still maximizes them: Win+↑,
// the system menu, a double-click on a grid's title bar, another program's ShowWindow. Measured
// (review U3): WM_SYSCOMMAND SC_MAXIMIZE and ShowWindow(SW_MAXIMIZE) both maximized a locked
// window, and `maximizable: false` changed neither its style nor the outcome. Undoing it does.
function undoLockedMaximize(win) {
  if (store.settings.lockLayout && !win.isDestroyed()) win.unmaximize();
}

// Double-click a camera window: it fills its screen's work area, and the next double-click puts it
// back where it was. It's the system maximize, so Windows keeps the place to go back to, and what
// already leaves a maximized window's bounds alone (saving them, layouts, Arrange) does here too.
// Lock layout allows it, being the owner's own click on a window that then goes back. A window that
// can't be resized doesn't grow when maximized (seen in the U3 probe), so a locked one is resizable
// while enlarged ("unmaximize" in openCameraWindow locks it again).
function enlargeWindow(cw, want = !cw.win.isMaximized()) {
  const { win } = cw;
  if (win.isDestroyed() || win.isMinimized() || want === win.isMaximized()) return;
  if (!want) {
    win.unmaximize();
    return;
  }
  cw.enlarging = true; // not a Win+↑ for undoLockedMaximize() to undo
  setTimeout(() => { cw.enlarging = false; }, 1_000);
  if (store.settings.lockLayout) win.setResizable(true);
  win.maximize();
  win.moveTop();
}

function bringAllToFront() {
  for (const cw of camWins.values()) {
    if (store.data.windows[cw.key]?.hidden) continue; // hidden stays hidden until Show cameras
    if (cw.win.isMinimized()) cw.win.restore();
    cw.win.showInactive();
    cw.win.moveTop();
  }
  for (const gw of gridWins.values()) {
    if (!gw.isOpen || gw.grid.hidden) continue;
    if (gw.win.isMinimized()) gw.win.restore();
    gw.show();
  }
}

function cameraContextMenu(cw) {
  Menu.buildFromTemplate(cameraContextMenuTemplate(cw)).popup({ window: cw.win });
}

function cameraContextMenuTemplate(cw) {
  if (cw.gw) return tileMenuTemplate(cw);
  const entry = entryOf(cw) ?? {};
  const meta = cameraMeta(cw);
  const template = [
    { label: meta.consoleName ? `${meta.title} - ${meta.consoleName}` : meta.title, enabled: false },
    { type: "separator" },
    ...meta.channels.map((ch) => ({
      label: ch.label,
      type: "radio",
      checked: ch.id === meta.channel,
      click: () => setChannel(cw, ch.id),
    })),
    ...(meta.channels.length ? [{ type: "separator" }] : []),
    { label: meta.fisheye ? "360° view" : "360° view (fisheye lens)", submenu: dewarpMenu(cw) },
    {
      label: "Color range",
      submenu: RANGES.map((id) => ({ label: RANGE_LABELS[id], type: "radio", checked: (entry.range ?? "auto") === id, click: () => setRange(cw, id) })),
    },
    { label: "Adjust picture…", click: () => sendCommand(cw, "picture") },
    { label: "Apply to all cameras", submenu: applyAllMenu(cw) },
    { type: "separator" },
    { label: "Always on top", type: "checkbox", checked: !!entry.onTop, click: () => toggleOnTop(cw) },
    { label: "Show name", type: "checkbox", checked: meta.showNames, enabled: !!store.settings.showNames, click: () => toggleName(cw) },
    { label: "Show time", type: "checkbox", checked: meta.clock, click: () => toggleClock(cw) },
    { label: "Lock layout", type: "checkbox", checked: !!store.settings.lockLayout, click: () => setSetting("lockLayout", !store.settings.lockLayout) },
    { label: "Reconnect stream", click: () => reconnectStream(cw) },
    { type: "separator" },
    { label: "Camera list…", click: () => showManager() },
    { label: "Close this camera", click: () => cw.win.close() },
  ];
  return template;
}

// ---------------------------------------------------------------------------------------------
// Settings

function setSetting(name, value) {
  // Own boolean settings only: `in` also took "toString" and the like, and a boolean updateSource.
  if (!Object.hasOwn(DEFAULT_SETTINGS, name) || typeof DEFAULT_SETTINGS[name] !== "boolean" || typeof value !== "boolean") return;
  store.settings[name] = value;
  store.save();
  switch (name) {
    case "lockLayout": {
      const wins = [...[...camWins.values()].map((cw) => cw.win), ...[...gridWins.values()].filter((g) => g.isOpen).map((g) => g.win)];
      for (const win of wins) {
        win.setMovable(!value);
        win.setResizable(!value);
      }
      updateTrayMenu();
      break;
    }
    case "lockAspect":
      for (const cw of camWins.values()) applyAspect(cw);
      break;
    case "hideFromTaskbar":
      for (const cw of camWins.values()) cw.win.setSkipTaskbar(value);
      for (const gw of gridWins.values()) if (gw.isOpen) gw.win.setSkipTaskbar(value);
      break;
    case "arrangeQuality":
      for (const gw of gridWins.values()) gw.sync(); // re-lays out, which re-picks each tile's quality
      break;
    case "launchAtLogin":
      applyLoginItem();
      break;
    case "showPreviews":
      if (!value) previews.clear();
      break;
  }
  for (const cw of players()) refreshCameraMeta(cw);
  notifyManager();
}

// ---------------------------------------------------------------------------------------------
// Updates (src/updater.js). Only the packaged app installs them; from source the key can be
// swapped for tests via PANES_UPDATE_PUBKEY_FILE, which a packaged build ignores.

function updatePublicKey() {
  if (!app.isPackaged && process.env.PANES_UPDATE_PUBKEY_FILE) return fs.readFileSync(process.env.PANES_UPDATE_PUBKEY_FILE, "utf8");
  return UPDATE_PUBLIC_KEY;
}

// Not in the roaming %APPDATA% profile: a 150 MB download shouldn't roam.
function updateStageDir() {
  if (process.env.PANES_USER_DATA || !process.env.LOCALAPPDATA) return path.join(app.getPath("userData"), "updates");
  return path.join(process.env.LOCALAPPDATA, "Protect Panes", "updates");
}

// ProtectPanes-Setup.exe (NSIS) leaves "Uninstall ProtectPanes.exe" next to the app. Such copies
// update by running the new installer; swapping in the zip's folder would delete the uninstaller.
// A copy Scoop installed is left to `scoop update` (scoopInstall() in updater.js).
function installKind() {
  if (!app.isPackaged) return "folder";
  if (scoopInstall(path.dirname(process.execPath))) return "scoop";
  try {
    return fs.readdirSync(path.dirname(process.execPath)).some((f) => /^Uninstall .+\.exe$/i.test(f)) ? "installer" : "folder";
  } catch {
    return "folder";
  }
}

function setUpdateSource(value) {
  const v = String(value ?? "").trim();
  if (v && !sourceKind(v)) throw new Error("Use an https:// address or a folder path, for example \\\\server\\share\\Protect Panes.");
  store.settings.updateSource = v;
  store.save();
  notifyManager();
}

function installUpdate() {
  if (!app.isPackaged) throw new Error("Updates install only into the packaged app, not when running from source.");
  updater.install({ installDir: path.dirname(process.execPath), exeName: path.basename(process.execPath), pid: process.pid });
  // After install() only: if it throws, the app keeps running and no note may be left behind. The
  // helper waits for this process to exit, so the note is there before the new copy starts.
  const onScreen = (w) => w.isVisible() && !w.isMinimized();
  const camerasOnScreen = [...camWins.values()].some((cw) => onScreen(cw.win))
    || [...gridWins.values()].some((gw) => gw.isOpen && onScreen(gw.win));
  try {
    writeAfterUpdateNote(updateStageDir(), { version: updater.state.version, camerasOnScreen });
  } catch (err) {
    log.warn(`couldn't leave the after-update note: ${err.message}`);
  }
  log.info(`installing update ${updater.state.version}; quitting so the helper can swap the folder`);
  quitting = true;
  app.quit();
}

// Start with Windows. Test runs and scratch-config runs (PANES_SELFTEST_DIR / PANES_USER_DATA) leave
// the PC's real startup entries alone. Otherwise the Run key is written or cleared only when it
// doesn't match the setting already: doing it on every launch tripped Defender's ASEP anomaly alert.
// Known gap: an entry left by a copy in another folder isn't seen as "on", so it isn't cleared here.
function applyLoginItem() {
  if (!IS_WIN && process.platform !== "darwin") return;
  if (process.env.PANES_SELFTEST_DIR || process.env.PANES_USER_DATA) return;
  const opts = { path: process.execPath };
  const changed = syncLoginItem(store.settings.launchAtLogin,
    () => app.getLoginItemSettings(opts),
    (on) => app.setLoginItemSettings({ ...opts, openAtLogin: on }));
  if (changed) log.info(`Start with Windows turned ${store.settings.launchAtLogin ? "on" : "off"}`);
}

// ---------------------------------------------------------------------------------------------
// Manager window + tray

/** `minimized` (startup after an update) creates the list minimized; an open list is just shown. */
function showManager({ minimized = false } = {}) {
  if (managerWin && !managerWin.isDestroyed()) {
    if (managerWin.isMinimized()) managerWin.restore();
    managerWin.show();
    managerWin.focus();
    return;
  }
  managerWin = new BrowserWindow({
    width: 860,
    height: 640,
    minWidth: 560,
    minHeight: 420,
    show: false,
    title: "Protect Panes",
    backgroundColor: "#111417",
    icon: path.join(ASSETS, "icon.png"),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload-manager.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  managerWin.loadFile(path.join(__dirname, "renderer", "manager.html"));
  if (process.env.PANES_DEVTOOLS === "1") managerWin.webContents.openDevTools({ mode: "detach" });
  managerWin.once("ready-to-show", () => (minimized ? managerWin.minimize() : managerWin.show()));
  managerWin.on("close", (e) => {
    // Closing the list just hides it; the cameras keep running. Quit lives in the tray/menu.
    if (!quitting) {
      e.preventDefault();
      managerWin.hide();
    }
  });
  managerWin.on("closed", () => { managerWin = null; });
}

const notifyManager = throttle(() => {
  if (managerWin && !managerWin.isDestroyed()) managerWin.webContents.send("mgr:changed");
}, 250);

function managerState() {
  const shown = (consoleId = null) => [...camWins.values()]
    .filter((cw) => (!consoleId || cw.consoleId === consoleId) && !store.data.windows[cw.key]?.hidden).length;
  const editing = pendingEditor; // consumed: the list opens the editor once
  pendingEditor = null;
  return {
    mock: MOCK,
    settings: { ...store.settings },
    hiddenCount: hiddenCount(),
    shownCount: shown() + [...gridWins.values()].filter((g) => g.isOpen && !g.grid.hidden).length,
    layouts: store.data.layouts.map((l) => ({ id: l.id, name: l.name, count: Object.keys(l.windows).length, editor: l.editor ?? null })),
    grids: store.data.grids.map((g) => ({
      id: g.id,
      name: g.name,
      open: !!gridWins.get(g.id)?.isOpen,
      hidden: !!g.hidden,
      count: new Set(g.tiles.flatMap(tileMembers).map((t) => t.key)).size,
      // In the editor's own terms, so Edit reopens it as it was saved.
      editor: {
        displayId: g.editor?.displayId ?? null,
        templateId: g.templateId,
        cells: g.tiles.map((t) => (t ? { key: t.key, mode: viewOf(t.dewarp), ...(t.cycle && { cycle: { keys: t.cycle.then.map((m) => m.key), seconds: t.cycle.seconds } }) } : null)),
      },
    })),
    openEditor: editing,
    screens: screensForEditor(),
    templates: TEMPLATES.map((t) => ({ id: t.id, label: t.label, cols: t.cols ?? null, rows: t.rows ?? null, cells: t.cells ?? null })),
    onScreenCount: onScreenWindows().length,
    update: { status: updater?.state.status, version: updater?.state.version, message: updater?.state.message, scoop: !!updater?.state.scoop, failed: failedUpdate, current: app.getVersion() },
    consoles: store.data.consoles.map((c) => {
      const conn = connections.get(c.id);
      const live = conn?.cameras() ?? [];
      // Keep showing saved cameras while a console is offline so they can still be closed.
      const known = new Map(live.map((cam) => [cam.id, cam]));
      for (const [key, w] of Object.entries(store.data.windows)) {
        const [cid, camId] = key.split("/");
        if (cid === c.id && !known.has(camId)) known.set(camId, { id: camId, name: w.name || "Camera", online: false, model: "", channels: [], stale: true });
      }
      const cameras = [...known.values()].map((cam) => {
        const key = `${c.id}/${cam.id}`;
        const w = store.data.windows[key];
        const cw = camWins.get(key);
        const hidden = !!(w?.open && w.hidden);
        return {
          ...cam, key, open: !!cw || hidden, hidden, listHidden: !!w?.listHidden,
          // A closed camera shows the channel its window would open at, not the saved wish: with Medium
          // turned off in Protect the list said "High" for a window that would open at Low.
          channel: cw?.stream?.channel ?? (cam.channels?.length ? pickChannel(cam.channels.map((ch) => ch.id), w?.channel) : w?.channel ?? null),
          onTop: !!w?.onTop, status: cw?.stream?.status ?? null,
          // Grids it's on screen in: the row said "closed" while the camera played in a grid. A tile's
          // player is the camera it shows now, so a cycle's other cameras aren't counted while away.
          inGrids: [...gridWins.values()].filter((gw) => gw.isOpen && !gw.grid.hidden && gw.players.some((p) => p.key === key)).map((gw) => gw.grid.name),
        };
      });
      return {
        id: c.id,
        name: c.name,
        host: c.host,
        username: c.username,
        state: conn?.state ?? "idle",
        message: conn?.message ?? "",
        controllerName: conn?.controllerName ?? null,
        // For "Trust the new certificate": what was trusted, and what the console presents now.
        cert: certSeen.has(consoleKey(c.host)) ? { trusted: c.certSha256 ?? null, seen: certSeen.get(consoleKey(c.host)) } : null,
        hiddenCount: hiddenKeys(c.id).length,
        shownCount: shown(c.id),
        openCount: Object.entries(store.data.windows).filter(([key, w]) => w.open && key.startsWith(`${c.id}/`)).length,
        liveviews: (conn?.liveviews?.() ?? []).map((lv) => ({ id: lv.id, name: lv.name, count: new Set(lv.slots.flatMap((sl) => sl.cameras)).size })),
        cameras,
      };
    }),
  };
}

function createTray() {
  const img = nativeImage.createFromPath(path.join(ASSETS, "tray.png"));
  tray = new Tray(img.isEmpty() ? nativeImage.createEmpty() : img);
  tray.setToolTip("Protect Panes");
  tray.on("click", () => showManager());
  tray.on("double-click", () => showManager());
  tray.on("balloon-click", () => showManager());
  updateTrayMenu();
}

function trayMenuTemplate() {
  return [
    { label: "Camera list…", click: () => showManager() },
    // One toggle: while anything is hidden it puts it back, otherwise it hides what's on screen.
    hiddenCount()
      ? { label: "Show cameras", click: () => showHiddenCameras() }
      : { label: "Hide cameras", click: () => hideCameras() },
    { label: "Bring cameras to front", click: () => bringAllToFront() },
    {
      label: "Arrange windows",
      submenu: TEMPLATES.map((t) => ({ label: t.label, click: () => arrangeWindows(t.id, arrangeDisplay(false)) })),
    },
    ...(store.data.layouts.length
      ? [{ label: "Layouts", submenu: store.data.layouts.map((l) => ({ label: l.name, click: () => applyLayout(l.id) })) }]
      : []),
    ...(store.data.grids.length
      ? [{
        label: "Grid windows",
        submenu: store.data.grids.map((g) => {
          const open = !!gridWins.get(g.id)?.isOpen;
          return { label: g.name, type: "checkbox", checked: open, click: () => (open ? closeGrid(g.id) : openGrid(g.id)) };
        }),
      }]
      : []),
    { label: "Lock layout", type: "checkbox", checked: !!store.settings.lockLayout, click: (item) => setSetting("lockLayout", item.checked) },
    { type: "separator" },
    ...(updater?.state.status === "ready"
      ? [{
        label: `Install update ${updater.state.version} and restart`,
        click: () => { try { installUpdate(); } catch (err) { dialog.showMessageBox({ type: "error", message: err.message }); } },
      }]
      : updater?.state.status === "available" ? [{ label: `Update ${updater.state.version} available…`, click: () => showManager() }] : []),
    { label: "Quit Protect Panes", click: () => { quitting = true; app.quit(); } },
  ];
}

function updateTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate()));
}

// ---------------------------------------------------------------------------------------------
// Settings export and import (Settings → Move to another PC). The file holds everything but the
// passwords, which are encrypted for this Windows account (DPAPI) and unreadable anywhere else.

const EXPORT_FORMAT = "protect-panes-settings";
// These stay as each PC has them, both ways. The update location too: from a file, \\some-host\share
// would be opened at every start, and Windows sends that host the user's network credentials, signed
// updates or not.
const THIS_PC_SETTINGS = ["launchAtLogin", "updateSource"];
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
const FILE_FILTERS = [{ name: "Protect Panes settings", extensions: ["json"] }];
// The self-test can't click a file dialog: it names the file, and an import goes ahead unasked.
const testFile = () => (process.env.PANES_SELFTEST_DIR && process.env.PANES_TEST_FILE) || null;

async function exportSettings() {
  let file = testFile();
  if (!file) {
    const r = await dialog.showSaveDialog(managerWin, {
      title: "Export Protect Panes settings",
      defaultPath: path.join(app.getPath("documents"), "Protect Panes settings.json"),
      filters: FILE_FILTERS,
    });
    if (r.canceled || !r.filePath) return null;
    file = r.filePath;
  }
  const d = store.data;
  const settings = { ...d.settings };
  for (const k of THIS_PC_SETTINGS) delete settings[k];
  const out = {
    format: EXPORT_FORMAT,
    formatVersion: 1,
    appVersion: app.getVersion(),
    exportedAt: new Date().toISOString(),
    consoles: d.consoles.map(({ password: _password, ...c }) => c),
    windows: d.windows,
    layouts: d.layouts,
    grids: d.grids,
    settings,
  };
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  log.info(`settings exported to ${file}`);
  return { path: file };
}

async function importSettings() {
  let file = testFile();
  if (!file) {
    const r = await dialog.showOpenDialog(managerWin, { title: "Import Protect Panes settings", properties: ["openFile"], filters: FILE_FILTERS });
    if (r.canceled || !r.filePaths?.[0]) return null;
    file = r.filePaths[0];
  }
  if (fs.statSync(file).size > MAX_IMPORT_BYTES) throw new Error("That file is too big to be a Protect Panes settings export.");
  let data;
  try {
    // Without a byte-order mark, which Windows PowerShell 5.1 writes at the start of UTF-8 (an export
    // edited and saved with Set-Content or Out-File), and which JSON.parse refuses.
    data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    throw new Error("That file isn't a Protect Panes settings export: it isn't valid JSON.");
  }
  if (data?.format !== EXPORT_FORMAT || !Array.isArray(data.consoles)) throw new Error("That file isn't a Protect Panes settings export.");
  if (!testFile()) {
    const { response } = await dialog.showMessageBox(managerWin, {
      type: "question",
      buttons: ["Import and restart", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      message: `Replace this PC's settings with the ones in ${path.basename(file)}?`,
      detail: "Consoles, layouts, grid windows, window places and settings are all replaced, and the app restarts with them. "
        + "Consoles already on this PC (same address and username) keep their saved password. For the others, enter it once with ⋯ → Edit console…. "
        + "Start with Windows and the update location stay as this PC has them. "
        + "A copy of the current settings is kept as config.json.before-import.",
    });
    if (response !== 0) return null;
  }
  const now = store.data;
  const consoles = data.consoles
    .filter((c) => c && typeof c.id === "string" && typeof c.host === "string")
    // Addresses as Add console takes them ("https://10.0.0.5/" is 10.0.0.5), for the login and for
    // matching passwords and pins below.
    .map((c) => ({ ...c, host: normalizeHost(c.host) }))
    .filter((c) => c.host)
    .map(({ password: _ignored, ...c }) => {
      // A saved password goes only to the console it was saved for: the same address and username.
      // Matching on id alone would let an edited file send it to another host.
      const here = now.consoles.find((h) => consoleKey(h.host) === consoleKey(c.host) && h.username === c.username);
      // So does a pin: the certificate this PC already trusts for that address wins over the file's.
      return { ...c, password: here?.password ?? null, ...(here?.certSha256 ? { certSha256: here.certSha256 } : {}) };
    });
  // Only settings this version knows, each of the kind it expects ("false" as text read as on);
  // anything else takes its default.
  const fromFile = data.settings && typeof data.settings === "object" ? data.settings : {};
  const settings = {};
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    if (THIS_PC_SETTINGS.includes(k)) { if (now.settings[k] !== undefined) settings[k] = now.settings[k]; }
    else if (typeof fromFile[k] === typeof v) settings[k] = fromFile[k];
  }
  if (fs.existsSync(store.file)) fs.copyFileSync(store.file, `${store.file}.before-import`);
  store.replace({ version: 1, consoles, windows: data.windows, layouts: data.layouts, grids: data.grids, settings });
  const imported = store.data.consoles; // one per id, as the store keeps them
  log.info(`settings imported from ${file}: ${imported.length} consoles, ${imported.filter((c) => !c.password).length} needing a password`);
  // Everything (windows, grids, connections, tray) comes up from the new settings as at any start.
  // A self-test run carries on so it can report; its harness reads config.json.
  if (testFile()) return { restarting: false };
  setTimeout(() => {
    tray?.destroy();
    app.relaunch();
    app.exit(0);
  }, 500);
  return { restarting: true };
}

// ---------------------------------------------------------------------------------------------
// IPC

function registerIpc() {
  // A sender is trusted for what its webContents is AND for the page in it being ours: a page that
  // got in some other way (navigation is blocked, but this is the last line) gets nothing.
  const ourPage = (e, page) => isFileUrlOf(e.senderFrame?.url, path.join(__dirname, "renderer", page));
  const fromCamera = (e) => (ourPage(e, "camera.html") ? senders.get(e.sender.id) ?? null : null);

  ipcMain.on("cam:ready", (e) => {
    const cw = fromCamera(e);
    if (!cw) return;
    refreshCameraMeta(cw);
    cw.stream.restart();
  });
  ipcMain.on("cam:aspect", (e, size) => {
    const cw = fromCamera(e);
    const w = Number(size?.width);
    const h = Number(size?.height);
    if (!cw) return;
    if (w === 0 && h === 0) { // a 360° view set to any shape: no lock
      cw.aspect = null;
      applyAspect(cw);
      return;
    }
    if (!(w > 0 && h > 0)) return;
    const aspect = w / h;
    if (cw.aspect && Math.abs(cw.aspect - aspect) < 0.001) return;
    cw.aspect = aspect;
    applyAspect(cw);
  });
  ipcMain.on("cam:reset", (e, reason) => {
    const cw = fromCamera(e);
    if (!cw) return;
    log.info(`renderer requested reset for ${cw.cameraId}: ${String(reason).slice(0, 80)}`);
    loadLog?.restart(reason);
    cw.stream.restart();
  });
  // The page can't decode this stream at all (no codec it supports, e.g. H.265 without hardware
  // decode). Stop pulling it until something could change that: another quality, Reconnect stream,
  // a reload, or a restore after minimizing.
  ipcMain.on("cam:unsupported", (e) => {
    const cw = fromCamera(e);
    if (!cw) return;
    log.warn(`${cw.cameraId} ch${cw.stream.channel}: no codec this PC can play; stream stopped`);
    cw.stream.halt("This PC can't play this stream");
  });
  ipcMain.on("cam:context-menu", (e) => { const cw = fromCamera(e); if (cw) cameraContextMenu(cw); });
  ipcMain.on("cam:dewarp", (e, patch) => { const cw = fromCamera(e); if (cw) saveDewarpFromRenderer(cw, patch); });
  ipcMain.on("cam:picture", (e, patch) => { const cw = fromCamera(e); if (cw) savePictureFromRenderer(cw, patch); });
  ipcMain.on("cam:toggle-top", (e) => { const cw = fromCamera(e); if (cw) toggleOnTop(cw); });
  // Double-click on a grid tile: fill the grid window with it, or go back to the grid.
  ipcMain.on("cam:enlarge", (e, opts) => {
    const cw = fromCamera(e);
    if (!cw) return;
    if (cw.gw) cw.gw.enlarge(cw.index);
    else enlargeWindow(cw, typeof opts?.enlarged === "boolean" ? opts.enlarged : undefined);
  });
  // A page's first frame after an init: a grid tile's next page takes over from the one on screen.
  ipcMain.on("cam:shown", (e) => { const cw = fromCamera(e); if (cw?.gw) cw.gw.ready(cw, "first frame"); });
  ipcMain.on("cam:close", (e) => {
    const cw = fromCamera(e);
    if (cw?.gw) setGridTile(cw.gw.grid, cw.index, null);
    else cw?.win.close();
  });
  ipcMain.on("grid:context-menu", (e, index) => {
    const gw = ourPage(e, "grid-window.html") && [...gridWins.values()].find((g) => g.isOpen && g.win.webContents === e.sender);
    if (gw) Menu.buildFromTemplate(gridPageMenuTemplate(gw, Number.isInteger(index) ? index : null)).popup({ window: gw.win });
  });

  const fromManager = (e) => managerWin && !managerWin.isDestroyed() && e.sender === managerWin.webContents && ourPage(e, "manager.html");
  const handle = (channel, fn) => ipcMain.handle(channel, async (e, arg) => {
    if (!fromManager(e)) return null; // only the camera list may call these
    return fn(arg);
  });

  handle("mgr:state", () => managerState());
  handle("mgr:save-console", (input) => saveConsole(input));
  handle("mgr:remove-console", (id) => removeConsole(String(id)));
  handle("mgr:reconnect", async (id) => { await connections.get(String(id))?.restart(); });
  handle("mgr:trust-cert", (id) => trustNewCertificate(String(id)));
  handle("mgr:open-camera", (key) => openCameraWindow(String(key)));
  handle("mgr:close-camera", (key) => closeCamera(String(key)));
  handle("mgr:hide-cameras", (consoleId) => hideCameras(consoleId ? String(consoleId) : null));
  handle("mgr:close-all", (consoleId) => closeAllCameras(String(consoleId)));
  handle("mgr:open-log-folder", () => shell.openPath(app.getPath("userData")));
  handle("mgr:export-settings", () => exportSettings());
  handle("mgr:import-settings", () => importSettings());
  handle("mgr:open-project", () => shell.openExternal(PROJECT_URL)); // fixed URL; the renderer can't pass one
  handle("mgr:arrange", ({ templateId } = {}) => arrangeWindows(String(templateId ?? "auto"), arrangeDisplay(true)));
  handle("mgr:show-cameras", (consoleId) => showHiddenCameras(consoleId ? String(consoleId) : null));
  handle("mgr:find-camera", (key) => openCameraWindow(String(key)));
  handle("mgr:set-channel", ({ key, channel } = {}) => {
    // A camera on a known console, and a real channel id. "__proto__" as the key used to write
    // .channel onto Object.prototype (every object then had one); NaN or 1.5 used to be saved.
    const k = cameraKey(key);
    if (!k || !Number.isInteger(channel) || channel < 0 || channel > 9) return;
    const cw = camWins.get(k);
    if (cw) return setChannel(cw, channel);
    const entry = (store.data.windows[k] ??= { open: false, bounds: null, channel: null, onTop: false, name: "" });
    entry.channel = channel;
    store.save();
  });
  handle("mgr:set-setting", ({ name, value } = {}) => setSetting(String(name), value));
  handle("mgr:apply-all", ({ consoleId, changes } = {}) => applyToAll(changes, consoleId ? String(consoleId) : null));
  handle("mgr:set-update-source", (value) => setUpdateSource(value));
  handle("mgr:check-update", () => updater.check({ download: true }).then(() => undefined));
  handle("mgr:install-update", () => installUpdate());
  handle("mgr:save-layout", (name) => saveCurrentLayout(name));
  handle("mgr:save-editor-layout", (input) => saveEditorLayout(input));
  handle("mgr:apply-layout", (id) => applyLayout(String(id)));
  handle("mgr:delete-layout", (id) => deleteLayout(String(id)));
  handle("mgr:liveview-draft", ({ consoleId, liveviewId } = {}) => liveviewDraft(String(consoleId), String(liveviewId)));
  handle("mgr:bring-to-front", () => bringAllToFront());
  handle("mgr:reset-positions", () => tileOpenWindows());
  handle("mgr:open-all", (consoleId) => openAllCameras(String(consoleId)));
  handle("mgr:set-list-hidden", ({ key, hidden } = {}) => setListHidden(String(key), !!hidden));
  handle("mgr:preview", (key) => (store.settings.showPreviews && cameraKey(key) ? previews.get(cameraKey(key)) : null));
  handle("mgr:raise", () => managerWin.moveTop());
  handle("mgr:open-grid", (id) => openGrid(String(id)));
  handle("mgr:close-grid", (id) => closeGrid(String(id)));
  handle("mgr:delete-grid", (id) => deleteGrid(String(id)));
  handle("mgr:quit", () => { quitting = true; app.quit(); });
}
