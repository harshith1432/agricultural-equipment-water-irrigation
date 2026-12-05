/**
 * Real-time irrigation schedule executor.
 *
 * Nothing in this codebase previously turned a saved schedule into an actual
 * hardware command - the admin console, the legacy in-memory /api/irrigation
 * routes, and the mobile app's local-only stub all just stored schedule rows
 * with zero execution path. This ticks every 30s, checks all enabled
 * Firestore 'irrigation_schedules' docs against the current day/time, and
 * fires real OPEN/CLOSE actuations through adminConsoleService.actuatePlotValve()
 * - the same path the mobile app's Irrigate button and the admin console use
 * to reach the physical ESP32 over its persistent WebSocket connection.
 */
import { adminConsoleService } from './adminConsoleService.js';

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const TICK_MS = 30 * 1000;

// Farmers enter schedule times as their own local wall-clock time (IST) in
// the app. Render's containers run with the OS/Node process clock in UTC,
// so comparing against now.getHours()/getMinutes() (process-local time)
// silently compared "17:32" against the server's UTC clock instead of IST -
// the schedule would only fire 5.5 hours late. Shifting the epoch by the
// fixed IST offset and reading UTC getters off the shifted instant gives
// the correct IST wall-clock regardless of the process's own timezone.
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

class ScheduleRunner {
  constructor() {
    this.timer = null;
    // Dedup guard so a slot firing isn't repeated across ticks within the
    // same day: `${scheduleId}:${slotIndex}:${dateStr}:OPEN|CLOSE` -> true
    this.firedToday = new Map();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch(err => console.error('[scheduleRunner] tick failed:', err.message));
    }, TICK_MS);
    if (typeof this.timer.unref === 'function') this.timer.unref();
    console.log('[scheduleRunner] started - checking irrigation schedules every 30s');
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  _purgeStaleGuards(dateStr) {
    for (const key of this.firedToday.keys()) {
      if (!key.includes(dateStr)) this.firedToday.delete(key);
    }
  }

  _addMinutes(hhmm, minutesToAdd) {
    const [h, m] = hhmm.split(':').map(Number);
    const total = (((h * 60 + m) + minutesToAdd) % (24 * 60) + 24 * 60) % (24 * 60);
    const nh = Math.floor(total / 60);
    const nm = total % 60;
    return `${String(nh).padStart(2, '0')}:${String(nm).padStart(2, '0')}`;
  }

  async tick() {
    const istNow = new Date(Date.now() + IST_OFFSET_MS);
    const dateStr = istNow.toISOString().slice(0, 10);
    const dayName = DAY_NAMES[istNow.getUTCDay()];
    const nowMinuteKey = `${String(istNow.getUTCHours()).padStart(2, '0')}:${String(istNow.getUTCMinutes()).padStart(2, '0')}`;

    this._purgeStaleGuards(dateStr);

    const { schedules } = await adminConsoleService.listSchedules({ enabled: true });
    for (const sched of schedules) {
      if (!sched.farmId || !sched.plotId) continue;
      if (Array.isArray(sched.daysOfWeek) && sched.daysOfWeek.length > 0 && !sched.daysOfWeek.includes(dayName)) continue;

      const slots = Array.isArray(sched.slots) && sched.slots.length > 0
        ? sched.slots
        : (sched.startTime ? [{ startTime: sched.startTime, durationMinutes: sched.durationMinutes || 20 }] : []);

      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i];
        if (!slot?.startTime) continue;
        const duration = Number(slot.durationMinutes) || 20;

        const openKey = `${sched.id}:${i}:${dateStr}:OPEN`;
        if (slot.startTime === nowMinuteKey && !this.firedToday.has(openKey)) {
          this.firedToday.set(openKey, true);
          this._fire(sched, 'OPEN', duration);
        }

        const closeKey = `${sched.id}:${i}:${dateStr}:CLOSE`;
        const closeTime = this._addMinutes(slot.startTime, duration);
        if (closeTime === nowMinuteKey && !this.firedToday.has(closeKey)) {
          this.firedToday.set(closeKey, true);
          this._fire(sched, 'CLOSE', 0);
        }
      }
    }
  }

  async _fire(sched, action, durationMinutes) {
    try {
      console.log(`[scheduleRunner] firing ${action} for schedule '${sched.name}' (farm=${sched.farmId}, plot=${sched.plotId})`);
      await adminConsoleService.actuatePlotValve({
        farmId: sched.farmId,
        plotId: sched.plotId,
        action,
        durationMinutes,
        waitForAck: false,
        actor: 'SCHEDULE_RUNNER'
      });
    } catch (err) {
      console.warn(`[scheduleRunner] failed to actuate schedule '${sched.id}' (${action}):`, err.message);
    }
  }
}

export const scheduleRunner = new ScheduleRunner();
