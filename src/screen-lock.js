/*
 * Stops every live stream while Windows is locked, and starts them again at unlock (Settings: Pause
 * while Windows is locked).
 *
 * Why: nobody sees the cameras behind the lock screen, yet they cost as much as ever, and the PC
 * more. On Camera Desktop (14 windows on a 35 W i3; HW Blackbox's readings against its lock and
 * unlock events, 2026-11-27 to 12-01) the GPU went from about 1.5 W to 5.5 W within 15 s of each
 * lock and back within 10 s of each unlock. Windows' compositor's share of the GPU went from about
 * 22 to 58 %, and the PC from about 80 % CPU to all of it, every night and through a long weekend.
 * Protect Panes was about 390 % of a core of that. Why Windows works harder behind the lock isn't
 * known; the monitor going to sleep isn't it (the jump comes before, and the drop at the unlock).
 *
 * Electron reports the lock and the unlock (powerMonitor). An unlock it missed would leave the
 * cameras frozen all day, so while paused the lock state is read again every POLL_MS, and the
 * streams start if Windows is unlocked.
 */
const POLL_MS = 15_000;

export class ScreenLock {
  #isLocked;
  #enabled;
  #onChange;
  #log;
  #pollMs;
  #now;
  #since = null;     // when this pause started
  #countFrom = null; // the start of this pause's time not yet taken by takePausedMs()
  #pausedMs = 0;     // finished pauses' time not yet taken
  #timer = null;

  /**
   * @param {object} opts
   * @param {() => boolean} opts.isLocked - Windows is locked right now
   * @param {() => boolean} opts.enabled - the setting
   * @param {(paused: boolean, ms: number) => void} opts.onChange - pause or start every stream; ms: how long it was paused
   * @param {{warn: (msg: string) => void}} opts.log
   * @param {number} [opts.pollMs]
   * @param {() => number} [opts.now]
   */
  constructor({ isLocked, enabled, onChange, log, pollMs = POLL_MS, now = Date.now }) {
    this.#isLocked = isLocked;
    this.#enabled = enabled;
    this.#onChange = onChange;
    this.#log = log;
    this.#pollMs = pollMs;
    this.#now = now;
  }

  get paused() { return this.#since !== null; }

  /** Windows was locked (powerMonitor "lock-screen"). */
  locked() {
    if (this.paused || !this.#enabled()) return;
    this.#since = this.#countFrom = this.#now();
    this.#onChange(true, 0);
    this.#timer = setInterval(() => {
      if (this.#isLocked()) return;
      this.#log.warn("Windows is unlocked, but the unlock wasn't reported: starting the streams again");
      this.unlocked();
    }, this.#pollMs);
  }

  /** Windows was unlocked (powerMonitor "unlock-screen"). */
  unlocked() {
    if (!this.paused) return;
    clearInterval(this.#timer);
    this.#timer = null;
    const now = this.#now();
    const ms = now - this.#since;
    this.#pausedMs += now - this.#countFrom;
    this.#since = this.#countFrom = null;
    this.#onChange(false, ms);
  }

  /** Time paused since the last call, a pause still going included (the hourly load line). */
  takePausedMs() {
    const now = this.#now();
    const ms = this.#pausedMs + (this.paused ? now - this.#countFrom : 0);
    this.#pausedMs = 0;
    if (this.paused) this.#countFrom = now;
    return ms;
  }
}
