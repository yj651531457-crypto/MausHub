import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, type MausHubDb } from '@maushub/database';
import { createLogger, MausHubEventBus } from '@maushub/observability';
import { ResultCenter } from '@maushub/result-delivery';
import {
  IlinkClient,
  WeChatBridgeCore,
  WeChatLiveRunner,
  type IlinkCredentials,
  type OmbHookClient,
} from '@maushub/wechat';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('P0-04 Regression: Atomic WeChat Outbox, lease recovery, media & persistent thread', () => {
  const dirs: string[] = [];
  const dbs: MausHubDb[] = [];
  const servers: http.Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await new Promise<void>((r) => s.close(() => r()));
    }
    while (dbs.length > 0) {
      try {
        dbs.pop()!.close();
      } catch {
        // ignore
      }
    }
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('Regression #5: two concurrent flushOutbox loops claim the same message only once and preserve clientId across lease recovery', async () => {
    const dir = createTempDir('maushub-p004-claim-');
    dirs.push(dir);
    const db = openDatabase(path.join(dir, 'maushub.db'));
    dbs.push(db);
    const logger = createLogger({ name: 'p0-04-claim', level: 'silent' });

    const bridgeA = new WeChatBridgeCore({ database: db, logger, allowedOwnerId: 'owner@im.wechat' });
    const bridgeB = new WeChatBridgeCore({ database: db, logger, allowedOwnerId: 'owner@im.wechat' });

    const enqId = bridgeA.enqueueFinalReply('task-claim-1', 'owner@im.wechat', 'Hello atomic outbox', []);
    expect(typeof enqId).toBe('string');

    const seenClientIds: string[] = [];
    const slowSend = async (req: { clientId?: string }) => {
      seenClientIds.push(req.clientId ?? 'missing');
      await new Promise((r) => setTimeout(r, 40));
    };

    await Promise.all([
      bridgeA.flushOutbox(slowSend as never),
      bridgeB.flushOutbox(slowSend as never),
    ]);

    expect(seenClientIds.length).toBe(1);
    expect(seenClientIds[0]).not.toBe('missing');

    // Now test stale lease recovery & stable clientId
    const enq2Id = bridgeA.enqueueFinalReply('task-lease-2', 'owner@im.wechat', 'Crash recovery msg', []);
    const rowBefore = db.raw
      .prepare('SELECT client_id FROM wechat_outbox WHERE id = ?')
      .get(enq2Id) as Record<string, unknown> | undefined;
    const initialClientId = rowBefore?.client_id as string;
    expect(typeof initialClientId).toBe('string');
    expect(initialClientId.length).toBeGreaterThan(4);

    // Simulate worker crash leaving status='sending' with expired lease
    db.raw
      .prepare(
        `UPDATE wechat_outbox SET status = 'sending', lease_owner = 'dead-worker', lease_expires_at = ? WHERE id = ?`,
      )
      .run(new Date(Date.now() - 60_000).toISOString(), enq2Id);

    const recoveredClientIds: string[] = [];
    await bridgeB.flushOutbox((async (req: { clientId?: string }) => {
      recoveredClientIds.push(req.clientId ?? '');
    }) as never);

    expect(recoveredClientIds).toEqual([initialClientId]);
  });

  it('Regression #6: WeChat restart restores ombThreadId, contextToken, cursor, and pending outbox', async () => {
    const dir = createTempDir('maushub-p004-restart-');
    dirs.push(dir);
    const dbPath = path.join(dir, 'maushub.db');
    const logger = createLogger({ name: 'p0-04-restart', level: 'silent' });

    const db1 = openDatabase(dbPath);
    try {
      const bridge1 = new WeChatBridgeCore({ database: db1, logger, allowedOwnerId: 'owner@im.wechat' });
      (bridge1 as unknown as { updateChannelState(id: string, patch: Record<string, unknown>): void }).updateChannelState('wx-main', {
        cursor: 'cursor-88',
        threadGeneration: 4,
        ombThreadId: 'omb-thread-persist-99',
        contextToken: 'ctx-token-persist-99',
      });
      bridge1.enqueueFinalReply('task-restart-1', 'owner@im.wechat', 'Pending reply across restart', []);
    } finally {
      db1.close();
    }

    // Simulate process restart with fresh DB + Bridge instance
    const db2 = openDatabase(dbPath);
    dbs.push(db2);
    const bridge2 = new WeChatBridgeCore({ database: db2, logger, allowedOwnerId: 'owner@im.wechat' });
    const state = bridge2.getChannelState('wx-main') as {
      cursor: string;
      threadGeneration: number;
      ombThreadId?: string | null;
      contextToken?: string | null;
    };

    expect(state.cursor).toBe('cursor-88');
    expect(state.threadGeneration).toBe(4);
    expect(state.ombThreadId).toBe('omb-thread-persist-99');
    expect(state.contextToken).toBe('ctx-token-persist-99');

    const sent: string[] = [];
    await bridge2.flushOutbox(async (req) => {
      sent.push(req.text);
    });
    expect(sent).toEqual(['Pending reply across restart']);
  });

  it('Regression #7: IlinkClient encrypts/uploads/downloads image & file attachments via CDN and fails outbox on send error', async () => {
    const dir = createTempDir('maushub-p004-media-');
    dirs.push(dir);
    const cdnStore = new Map<string, Buffer>();
    const sentPayloads: unknown[] = [];
    let failNextSend = false;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const url = req.url ?? '/';
        if (url.startsWith('/ilink/bot/getuploadurl')) {
          const uploadParam = 'mock-upload-param-1';
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ret: 0, upload_param: uploadParam }));
          return;
        }
        if (url.startsWith('/cdn/upload')) {
          const key = `enc-${cdnStore.size + 1}`;
          cdnStore.set(key, body);
          res.writeHead(200, { 'x-encrypted-param': key });
          res.end('ok');
          return;
        }
        if (url.startsWith('/cdn/download')) {
          const u = new URL(url, 'http://127.0.0.1');
          const param = u.searchParams.get('encrypted_query_param') ?? '';
          const buf = cdnStore.get(param);
          if (!buf) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.end(buf);
          return;
        }
        if (url.startsWith('/ilink/bot/sendmessage')) {
          if (failNextSend) {
            res.writeHead(500);
            res.end(JSON.stringify({ ret: -1, errmsg: 'simulated send failure' }));
            return;
          }
          sentPayloads.push(JSON.parse(body.toString('utf8')));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ret: 0 }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    servers.push(server);
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const creds: IlinkCredentials = {
      botToken: 'test-token',
      ilinkBotId: 'bot-wx-1',
      baseUrl,
    };
    const ilink = new IlinkClient({ cdnBaseUrl: `${baseUrl}/cdn` } as never);

    // Create real sample image and file
    const imgPath = path.join(dir, 'sample.png');
    const imgBytes = crypto.randomBytes(128);
    fs.writeFileSync(imgPath, imgBytes);

    const txtPath = path.join(dir, 'report.txt');
    const txtBytes = Buffer.from('MausHub attachment content 12345', 'utf8');
    fs.writeFileSync(txtPath, txtBytes);

    await (ilink as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>).sendImageMessage(
      creds,
      'owner@im.wechat',
      imgPath,
      'ctx-1',
    );
    await (ilink as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>).sendFileMessage(
      creds,
      'owner@im.wechat',
      txtPath,
      'ctx-1',
    );

    expect(sentPayloads.length).toBe(2);

    // Decrypt back from CDN
    const msg1 = sentPayloads[0] as { msg: { item_list: Array<{ image_item: { media: { encrypt_query_param: string; aes_key: string } } }> } };
    const imgItem = msg1.msg.item_list[0]!.image_item;
    const decryptedImg = await (ilink as unknown as Record<string, (...a: unknown[]) => Promise<Buffer>>).downloadAndDecryptImage(
      imgItem.media.encrypt_query_param,
      imgItem.media.aes_key,
    );
    expect(decryptedImg.equals(imgBytes)).toBe(true);

    const msg2 = sentPayloads[1] as { msg: { item_list: Array<{ file_item: { media: { encrypt_query_param: string; aes_key: string } } }> } };
    const fileItem = msg2.msg.item_list[0]!.file_item;
    const decryptedFile = await (ilink as unknown as Record<string, (...a: unknown[]) => Promise<Buffer>>).downloadAndDecryptFile(
      fileItem.media.encrypt_query_param,
      fileItem.media.aes_key,
    );
    expect(decryptedFile.equals(txtBytes)).toBe(true);

    // Verify failed send leaves outbox in retry state (not delivered)
    const db = openDatabase(path.join(dir, 'outbox-fail.db'));
    dbs.push(db);
    const logger = createLogger({ name: 'p0-04-fail', level: 'silent' });
    const bridge = new WeChatBridgeCore({ database: db, logger, allowedOwnerId: 'owner@im.wechat' });
    const enqId = bridge.enqueueFinalReply('task-img-fail', 'owner@im.wechat', 'With image', [
      { id: 'att-1', name: 'sample.png', mimeType: 'image/png', localPath: imgPath },
    ]);

    failNextSend = true;
    await bridge.flushOutbox(async (req) => {
      for (const att of req.attachments) {
        if (att.localPath) {
          await (ilink as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>).sendImageMessage(
            creds,
            req.recipientId,
            att.localPath,
            'ctx-1',
          );
        }
      }
    });

    const rowAfterFail = db.raw
      .prepare('SELECT status, attempts, delivered_at FROM wechat_outbox WHERE id = ?')
      .get(enqId) as { status: string; attempts: number; delivered_at: string | null };
    expect(rowAfterFail.status).toBe('pending');
    expect(rowAfterFail.attempts).toBe(1);
    expect(rowAfterFail.delivered_at).toBeNull();
  });

  it('handles shortcut commands (/status, /clear, /todo, /记, /找, /sync) in WeChatLiveRunner', async () => {
    const dir = createTempDir('maushub-p004-cmd-');
    dirs.push(dir);
    const db = openDatabase(path.join(dir, 'maushub.db'));
    dbs.push(db);
    const logger = createLogger({ name: 'p0-04-cmd', level: 'silent' });
    const eventBus = new MausHubEventBus();
    const resultCenter = new ResultCenter(db, eventBus);
    const bridge = new WeChatBridgeCore({ database: db, logger, allowedOwnerId: 'owner@im.wechat' });

    const sentTexts: string[] = [];
    const fakeIlink = {
      getUpdates: async () => ({ ret: 0, msgs: [], get_updates_buf: 'buf-1' }),
      sendMessage: async (_creds: IlinkCredentials, p: { text: string }) => {
        sentTexts.push(p.text);
        return { ret: 0 };
      },
    } as unknown as IlinkClient;

    const ombForwarded: string[] = [];
    const fakeOmbHook = {
      sendMessage: async (p: { text: string }) => {
        ombForwarded.push(p.text);
        return { threadId: 'omb-t1' };
      },
    } as unknown as OmbHookClient;

    const runner = new WeChatLiveRunner({
      bridge,
      ilinkClient: fakeIlink,
      ombHookClient: fakeOmbHook,
      resultCenter,
      eventBus,
      logger,
      ownerId: 'owner@im.wechat',
      channelId: 'wx-main',
      getCredentials: async () => ({
        botToken: 'tok',
        ilinkBotId: 'bot',
        baseUrl: 'http://127.0.0.1:1',
      }),
    });

    // Inject shortcut inbox items
    bridge.ingestMessages(
      'wx-main',
      ['/status', '/todo', '/记 buy milk', '/找 milk', '/sync', '/clear'].map((cmd, idx) => ({
        channelId: 'wx-main',
        senderId: 'owner@im.wechat',
        externalMsgId: `cmd-${idx}`,
        text: cmd,
        attachments: [],
      })),
      'cur-cmd',
    );
    (bridge as unknown as { updateChannelState?(id: string, patch: Record<string, unknown>): void }).updateChannelState?.('wx-main', {
      contextToken: 'ctx-cmd-1',
    });

    await (runner as unknown as { processPendingInbox(): Promise<void> }).processPendingInbox();
    await runner.flushOnce();

    // Shortcut commands should produce local replies (not forwarded as raw prompts to OMB)
    expect(sentTexts.length).toBeGreaterThanOrEqual(5);
  });
});
