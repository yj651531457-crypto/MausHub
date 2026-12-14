import { describe, expect, it } from 'vitest';
import { AutomationScheduler } from '@maushub/feeds';
import { createLogger } from '@maushub/observability';
import { shouldAllowAutoRestart } from '@maushub/supervisor';

describe('Supervisor Restart Policy & AutomationScheduler', () => {
  it('blocks auto-restart during maintenance, upgrades, active tasks, or transient failures', () => {
    expect(
      shouldAllowAutoRestart({
        maintenanceMode: true,
        upgrading: false,
        activeTaskCount: 0,
        consecutiveFailures: 5,
      }).allow,
    ).toBe(false);

    expect(
      shouldAllowAutoRestart({
        maintenanceMode: false,
        upgrading: true,
        activeTaskCount: 0,
        consecutiveFailures: 5,
      }).allow,
    ).toBe(false);

    expect(
      shouldAllowAutoRestart({
        maintenanceMode: false,
        upgrading: false,
        activeTaskCount: 2,
        consecutiveFailures: 5,
      }).allow,
    ).toBe(false);

    expect(
      shouldAllowAutoRestart({
        maintenanceMode: false,
        upgrading: false,
        activeTaskCount: 0,
        consecutiveFailures: 2,
      }).allow,
    ).toBe(false);

    expect(
      shouldAllowAutoRestart({
        maintenanceMode: false,
        upgrading: false,
        activeTaskCount: 0,
        consecutiveFailures: 3,
      }).allow,
    ).toBe(true);
  });

  it('runs registered automation jobs and records status', async () => {
    const sched = new AutomationScheduler(createLogger({ level: 'silent' }));
    sched.register({
      id: 'job-1',
      name: 'Test Job',
      intervalMs: 60_000,
      enabled: false,
      run: async () => 'done-ok',
    });
    const st = await sched.runJob('job-1');
    expect(st.lastStatus).toBe('ok');
    expect(st.lastSummary).toBe('done-ok');
  });
});
