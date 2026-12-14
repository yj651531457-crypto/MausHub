import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SimulatedAgentAdapter } from '@maushub/adapter-example';
import { createMausHubRuntime, type MausHubRuntime } from '@maushub/server';

describe('1,000-Task Concurrency & Isolation Stress Test', () => {
  let runtime: MausHubRuntime | null = null;
  let dataDir = '';

  afterEach(async () => {
    if (runtime) {
      await runtime.stop();
      runtime = null;
    }
    if (dataDir) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('executes 1,000 concurrent tasks across 3 platforms and 30 sessions with 0 cross-session errors and 0 premature completions', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maushub-stress-'));
    const muse = new SimulatedAgentAdapter({ platformId: 'muse', defaultDelayMs: 0 });
    const yuanbao = new SimulatedAgentAdapter({ platformId: 'yuanbao', defaultDelayMs: 0 });
    const workbuddy = new SimulatedAgentAdapter({ platformId: 'workbuddy', defaultDelayMs: 0 });

    runtime = createMausHubRuntime({
      dataDir,
      adapters: [muse, yuanbao, workbuddy],
      ports: { control: 0, muse: 0, yuanbao: 0, workbuddy: 0 },
      allowDirectUnverifiedTestMode: true,
    });
    await runtime.start();

    const platforms = [
      { id: 'muse', model: 'muse-ai', adapter: muse },
      { id: 'yuanbao', model: 'yuanbao-auto', adapter: yuanbao },
      { id: 'workbuddy', model: 'workbuddy-auto', adapter: workbuddy },
    ] as const;

    const totalTasks = 1000;
    const promises = [];

    for (let i = 0; i < totalTasks; i++) {
      const p = platforms[i % platforms.length]!;
      const sessionIdx = i % 10; // 10 distinct sessions per platform = 30 sessions
      const sessionType = sessionIdx % 3 === 0 ? 'dm' : sessionIdx % 3 === 1 ? 'group' : 'delegation';
      const threadId = `stress_${p.id}_${sessionIdx}`;
      const botId = `bot_${p.id}`;
      const marker = `[TAG:${p.id}:${sessionIdx}:${sessionType}]`;

      const enq = runtime.scheduler.enqueueOrAttach({
        idempotencyKey: `stress:${p.id}:${i}`,
        platformId: p.id,
        modelId: p.model,
        identity: {
          botId,
          threadId,
          sessionType,
          groupId: sessionType === 'group' ? `grp_${sessionIdx}` : undefined,
          delegationTaskId: sessionType === 'delegation' ? `del_${sessionIdx}` : undefined,
          generation: 1,
        },
        sourceType:
          sessionType === 'dm'
            ? 'omb_dm'
            : sessionType === 'group'
              ? 'omb_group_mention'
              : 'omb_delegation',
        promptText: `${marker} payload #${i}`,
        attachments: [],
      });
      promises.push(enq.then((res) => res.waitForSettlement()));
    }

    const settled = await Promise.all(promises);
    const completedCount = settled.filter((t) => t.status === 'Completed').length;
    expect(completedCount).toBe(totalTasks);

    // Check 0 premature completions (every task has a verified result + dual delivery records)
    let prematureCompletions = 0;
    for (const t of settled) {
      const summary = runtime.resultCenter.getTaskDeliverySummary(t.id);
      if (!summary.result || !summary.result.evidence.completionMarkerDetected) {
        prematureCompletions += 1;
      }
      expect(summary.deliveries.length).toBeGreaterThanOrEqual(2);
    }
    expect(prematureCompletions).toBe(0);

    // Check 0 cross-session errors across all native sessions on all 3 adapters
    let crossSessionErrors = 0;
    for (const p of platforms) {
      for (const [, sessInfo] of p.adapter.sessions) {
        const expectedTags = new Set(
          sessInfo.prompts.map((txt) => txt.match(/\[TAG:[^\]]+\]/)?.[0]),
        );
        if (expectedTags.size > 1) {
          crossSessionErrors += 1;
        }
      }
    }
    expect(crossSessionErrors).toBe(0);
  }, 60_000);
});
