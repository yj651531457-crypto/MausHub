import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MausHubError } from '@maushub/contracts';

const SENSITIVE_BASENAMES = new Set([
  '.env',
  'credentials.json',
  'credentials.bin',
  'bot-api.json',
  'secrets.dpapi.json',
  'id_rsa',
  'id_ed25519',
]);

export interface IlinkCredentials {
  botToken: string;
  baseUrl: string;
  ilinkBotId: string;
  ilinkUserId: string;
}

export interface IlinkUpdateItem {
  type: number;
  text_item?: { text?: string };
  image_item?: {
    aeskey?: string;
    media?: { encrypt_query_param?: string; aes_key?: string };
  };
}

export interface IlinkUpdateMessage {
  msg_id?: string;
  from_user_id?: string;
  context_token?: string;
  create_time?: number;
  item_list?: IlinkUpdateItem[];
}

export interface IlinkUpdatesResponse {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  get_updates_buf?: string;
  msgs?: IlinkUpdateMessage[];
}

export function generateWechatUin(): string {
  const num = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(num), 'utf8').toString('base64');
}

export function buildIlinkHeaders(botToken: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    Authorization: `Bearer ${botToken}`,
    'X-WECHAT-UIN': generateWechatUin(),
  };
}

export function encryptAes128Ecb(plainBuf: Buffer, keyBuf: Buffer): Buffer {
  const cipher = crypto.createCipheriv('aes-128-ecb', keyBuf, null);
  return Buffer.concat([cipher.update(plainBuf), cipher.final()]);
}

export function decryptAes128Ecb(encryptedBuf: Buffer, keyBuf: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-128-ecb', keyBuf, null);
  return Buffer.concat([decipher.update(encryptedBuf), decipher.final()]);
}

export function assertSafeOutboundPath(filePath: string, kind: 'image' | 'file' = 'file'): string {
  if (!filePath || typeof filePath !== 'string') {
    throw new Error('Attachment path must not be empty');
  }
  const resolved = path.resolve(filePath.trim());
  const lower = resolved.toLowerCase();
  const base = path.basename(lower);

  if (
    SENSITIVE_BASENAMES.has(base) ||
    base.startsWith('.env.') ||
    /\.(key|pem|p12|pfx)$/i.test(base) ||
    lower.includes('\\.ssh\\') ||
    lower.includes('/.ssh/')
  ) {
    throw new Error(`Security policy blocks sending sensitive file: ${path.basename(resolved)}`);
  }

  if (!fs.existsSync(resolved)) {
    throw new Error(`File does not exist: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw new Error(`Target is not a regular file: ${resolved}`);
  }
  const maxBytes = kind === 'image' ? 20 * 1024 * 1024 : 50 * 1024 * 1024;
  if (stat.size > maxBytes) {
    throw new Error(`File exceeds size limit (${Math.round(maxBytes / (1024 * 1024))}MB)`);
  }
  return resolved;
}

export class IlinkClient {
  private readonly channelVersion: string;
  private readonly defaultBaseUrl: string;

  constructor(options: { baseUrl?: string; channelVersion?: string } = {}) {
    this.defaultBaseUrl = (options.baseUrl ?? 'https://ilinkai.weixin.qq.com').replace(/\/+$/, '');
    this.channelVersion = options.channelVersion ?? '1.0.0';
  }

  async getBotQrCode(): Promise<{ qrcode: string; qrcode_img_content: string }> {
    const res = await fetch(`${this.defaultBaseUrl}/ilink/bot/get_bot_qrcode?bot_type=3`, {
      method: 'GET',
      headers: { 'iLink-App-ClientVersion': '1' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`get_bot_qrcode HTTP ${res.status}`);
    }
    return (await res.json()) as { qrcode: string; qrcode_img_content: string };
  }

  async getQrCodeStatus(qrcode: string): Promise<{
    status: string;
    bot_token?: string;
    baseurl?: string;
    ilink_bot_id?: string;
    ilink_user_id?: string;
  }> {
    const url = `${this.defaultBaseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'iLink-App-ClientVersion': '1' },
      signal: AbortSignal.timeout(40_000),
    });
    if (!res.ok) {
      throw new Error(`get_qrcode_status HTTP ${res.status}`);
    }
    return (await res.json()) as {
      status: string;
      bot_token?: string;
      baseurl?: string;
      ilink_bot_id?: string;
      ilink_user_id?: string;
    };
  }

  async postIlink<T>(
    creds: IlinkCredentials,
    apiPath: string,
    body: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<T> {
    const baseUrl = (creds.baseUrl || this.defaultBaseUrl).replace(/\/+$/, '');
    const res = await fetch(`${baseUrl}${apiPath}`, {
      method: 'POST',
      headers: buildIlinkHeaders(creds.botToken),
      body: JSON.stringify({
        ...body,
        base_info: { channel_version: this.channelVersion },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      if (res.status === 429) {
        throw new MausHubError({
          category: 'QUOTA_EXCEEDED',
          component: 'IlinkClient',
          message: `iLink ${apiPath} quota exceeded (HTTP 429)`,
          retryable: true,
        });
      }
      throw new MausHubError({
        category: 'NETWORK_ERROR',
        component: 'IlinkClient',
        message: `iLink ${apiPath} HTTP ${res.status}: ${text.slice(0, 200)}`,
        retryable: res.status >= 500,
      });
    }

    const data = (await res.json()) as { ret?: number; errcode?: number; errmsg?: string };
    if (data.ret === -14 || data.errcode === -14) {
      throw new MausHubError({
        category: 'AUTH_EXPIRED',
        component: 'IlinkClient',
        message: `iLink session expired (ret=${data.ret}, errcode=${data.errcode})`,
        retryable: false,
        requiresHuman: true,
      });
    }
    return data as T;
  }

  async getUpdates(
    creds: IlinkCredentials,
    getUpdatesBuf: string,
    timeoutMs = 35_000,
  ): Promise<IlinkUpdatesResponse> {
    return this.postIlink<IlinkUpdatesResponse>(
      creds,
      '/ilink/bot/getupdates',
      { get_updates_buf: getUpdatesBuf || '' },
      timeoutMs,
    );
  }

  async sendMessage(
    creds: IlinkCredentials,
    toUserId: string,
    contextToken: string,
    text: string,
    clientId?: string,
  ): Promise<void> {
    const msg = {
      from_user_id: '',
      to_user_id: toUserId,
      client_id: clientId ?? crypto.randomUUID(),
      message_type: 2,
      message_state: 2,
      context_token: contextToken,
      item_list: [{ type: 1, text_item: { text } }],
    };

    const data = await this.postIlink<{ ret?: number; errcode?: number; errmsg?: string }>(
      creds,
      '/ilink/bot/sendmessage',
      { msg },
      15_000,
    );

    if ((data.ret !== undefined && data.ret !== 0) || (data.errcode !== undefined && data.errcode !== 0)) {
      const code = data.ret ?? data.errcode;
      const isQuota = /quota|limit|freq/i.test(data.errmsg ?? '');
      throw new MausHubError({
        category: isQuota ? 'QUOTA_EXCEEDED' : 'NETWORK_ERROR',
        component: 'IlinkClient',
        message: `iLink sendmessage rejected (code=${code}, errmsg=${data.errmsg ?? ''})`,
        retryable: isQuota,
      });
    }
  }
}
