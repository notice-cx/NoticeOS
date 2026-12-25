import { createCustomerSchedules } from './customer-schedule-tick.mjs';
import { REPORT_EFFECT_LIMIT_MS } from './local-customer-reports.mjs';
import { CUSTOMER_BACKUP_EFFECT_MS } from './customer-backup.mjs';

/** The customer schedule on a Node timer: one tick now, then one a minute. */
export async function startLocalCustomerSchedules(options) {
  const schedules = createCustomerSchedules({ ...options,
    effectLimits: { backup: CUSTOMER_BACKUP_EFFECT_MS, report: REPORT_EFFECT_LIMIT_MS } });
  await schedules.tick();
  const timer = setInterval(() => { void schedules.tick().catch(() => console.warn('Customer schedule unavailable.')); }, 60_000);
  timer.unref();
  return { status: schedules.status, start: schedules.start, whenIdle: schedules.whenIdle, manualBackup: schedules.manualBackup, pastDays: schedules.pastDays,
    rebuildPanels: schedules.rebuildPanels, panelRebuilds: schedules.panelRebuilds,
    async close() {
      clearInterval(timer);
      await schedules.close();
    },
    planFrom: schedules.planFrom, personWaiting: schedules.personWaiting };
}
