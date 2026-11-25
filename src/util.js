// Small shared helpers.

import { pathToFileURL } from "node:url";

/** Resolve after `ms`, or immediately when `signal` aborts. Never rejects. */
export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    }
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/**
 * Puts a window above other programs' windows without taking the focus. moveTop() alone
 * (SetWindowPos HWND_TOP, no activation) leaves a background program's window under the one in
 * front: measured 2026-11-25 with Chrome in front, 3 runs of 3. The copy the update helper starts
 * is such a program, so from 1.4.10 to 1.4.16 the cameras could come back behind the window in front
 * after an update (on Camera Desktop, after 1.4.16's). Always on top on and off again takes the
 * window into the topmost band and back to the top of the normal one, above the window in front,
 * still without the focus. A window that's always on top by choice stays that way.
 */
export function raiseWithoutFocus(win) {
  if (win.isDestroyed()) return;
  if (win.isAlwaysOnTop()) {
    win.moveTop();
    return;
  }
  win.setAlwaysOnTop(true);
  win.setAlwaysOnTop(false);
}

export function debounce(fn, ms) {
  let timer = null;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; fn(...args); }, ms);
  };
  wrapped.flush = (...args) => { clearTimeout(timer); timer = null; fn(...args); };
  return wrapped;
}

export function throttle(fn, ms) {
  let last = 0;
  let timer = null;
  return () => {
    const wait = last + ms - Date.now();
    if (wait <= 0) { last = Date.now(); fn(); return; }
    if (!timer) timer = setTimeout(() => { timer = null; last = Date.now(); fn(); }, wait);
  };
}

/** Accept "192.168.1.1", "https://192.168.1.1/", "nvr.local:443/protect" and return just host[:port]. */
export function normalizeHost(input) {
  let h = String(input ?? "").trim();
  h = h.replace(/^[a-z]+:\/\//i, "");
  h = h.split("/")[0];
  return h;
}

/**
 * Make "start at login" match `wanted`, touching the OS only when it doesn't already. `read()` returns
 * the current { openAtLogin }, `write(on)` changes it. Returns true if it wrote. On Windows every write
 * or delete under HKCU\...\Run is an autostart (ASEP) change, which Microsoft Defender flagged as an
 * anomaly when the app did it on every launch.
 */
export function syncLoginItem(wanted, read, write) {
  if (!!read().openAtLogin === !!wanted) return false;
  write(!!wanted);
  return true;
}

export function errorText(err) {
  if (!err) return "Unknown error";
  return err.message || String(err);
}

/**
 * Is `url` (a frame's URL, as Chromium reports it) the file URL of `file`? Chromium and Node spell
 * the same path differently: Chromium leaves a "%" in a folder name raw ("100%%20O'Brien", which no
 * URL decoder accepts) and a "~" as is, Node writes %25 and %7E. So both are brought to one form by
 * decoding only printable-ASCII escapes, then compared without query or hash (camera.html?tile=1)
 * and without case (Windows paths). A folder literally named like "a%41b" won't match: IPC from it
 * is refused rather than trusted.
 */
export function isFileUrlOf(url, file) {
  const canonical = (u) => String(u ?? "")
    .replace(/[?#].*$/, "")
    .replace(/%([0-9a-f]{2})/gi, (m, hex) => {
      const c = Number.parseInt(hex, 16);
      return c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : m.toUpperCase();
    })
    .toLowerCase();
  return !!url && canonical(url) === canonical(pathToFileURL(file).href);
}
