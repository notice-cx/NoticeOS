import { createCustomerSchedules } from '../customer-schedule-tick.mjs';

// The isolate keeps the schedule between scheduled events, as the Node host
// keeps it between timer ticks.
let schedules, at = 0;
const calls = [];

export default {
  async scheduled(event, env) {
    at = event.scheduledTime;
    schedules ??= createCustomerSchedules({ connectionString: env.FIXTURE_STORE, grantConnectionString: env.FIXTURE_GRANT, now: () => at,
      worker: { async fetch(request) { calls.push(await request.json()); return Response.json({ outcome: 'ran' }); } } });
    await schedules.tick();
    await schedules.whenIdle();
  },
  fetch() { return Response.json(calls); },
};
