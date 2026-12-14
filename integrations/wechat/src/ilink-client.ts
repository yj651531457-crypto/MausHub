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
  file_item?: {
    file_name?: string;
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
  private readonly cdnBaseUrl: string;

  constructor(options: { baseUrl?: string; cdnBaseUrl?: string; channelVersion?: string } = {}) {
    this.defaultBaseUrl = (options.baseUrl ?? 'https://ilinkai.weixin.qq.com').replace(/\/+$/, '');
    this.cdnBaseUrl = (options.cdnBaseUrl ?? 'https://novac2c.cdn.weixin.qq.com/c2c').replace(/\/+$/, '');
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

  private parseAesKey(aesKeySpec: string): Buffer {
    if (!aesKeySpec) {
      throw new Error('Missing AES key');
    }
    if (/^[0-9a-f]{32}$/i.test(aesKeySpec)) {
      return Buffer.from(aesKeySpec, 'hex');
    }
    const decoded = Buffer.from(aesKeySpec, 'base64');
    if (decoded.length === 16) {
      return decoded;
    }
    if (decoded.length === 32 && /^[0-9a-f]{32}$/i.test(decoded.toString('ascii'))) {
      return Buffer.from(decoded.toString('ascii'), 'hex');
    }
    throw new Error(`Unsupported AES key format (decoded=${decoded.length} bytes)`);
  }

  async downloadAndDecryptMedia(encryptQueryParam: string, aesKeySpec: string): Promise<Buffer> {
    const url = `${this.cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(encryptQueryParam)}`;
    const res = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      throw new MausHubError({
        category: 'NETWORK_ERROR',
        component: 'IlinkClient',
        message: `CDN download failed: HTTP ${res.status}`,
        retryable: res.status >= 500,
      });
    }
    const encrypted = Buffer.from(await res.arrayBuffer());
    const keyBuf = this.parseAesKey(aesKeySpec);
    return decryptAes128Ecb(encrypted, keyBuf);
  }

  async downloadAndDecryptImage(encryptQueryParam: string, aesKeySpec: string): Promise<Buffer> {
    return this.downloadAndDecryptMedia(encryptQueryParam, aesKeySpec);
  }

  async downloadAndDecryptFile(encryptQueryParam: string, aesKeySpec: string): Promise<Buffer> {
    return this.downloadAndDecryptMedia(encryptQueryParam, aesKeySpec);
  }

  async uploadMediaToCdn(
    creds: IlinkCredentials,
    filePath: string,
    mediaType: 1 | 3,
    toUserId: string,
  ): Promise<{
    downloadParam: string;
    aesKeyHex: string;
    aesKeyBase64: string;
    rawSize: number;
    ciphertextSize: number;
    fileName: string;
  }> {
    const resolved = assertSafeOutboundPath(filePath, mediaType === 1 ? 'image' : 'file');
    const plainBuf = fs.readFileSync(resolved);
    const aesKey = crypto.randomBytes(16);
    const aesKeyHex = aesKey.toString('hex');
    const aesKeyBase64 = Buffer.from(aesKeyHex, 'utf8').toString('base64');
    const filekey = crypto.randomBytes(16).toString('hex');
    const rawSize = plainBuf.length;
    const rawMd5 = crypto.createHash('md5').update(plainBuf).digest('hex');
    const encrypted = encryptAes128Ecb(plainBuf, aesKey);
    const ciphertextSize = encrypted.length;

    const uploadResp = await this.postIlink<{
      ret?: number;
      errcode?: number;
      errmsg?: string;
      upload_param?: string;
    }>(
      creds,
      '/ilink/bot/getuploadurl',
      {
        filekey,
        media_type: mediaType,
        to_user_id: toUserId,
        rawsize: rawSize,
        rawfilemd5: rawMd5,
        filesize: ciphertextSize,
        no_need_thumb: true,
        aeskey: aesKeyHex,
      },
      15_000,
    );

    if (!uploadResp.upload_param) {
      throw new MausHubError({
        category: 'NETWORK_ERROR',
        component: 'IlinkClient',
        message: `getuploadurl missing upload_param (errmsg=${uploadResp.errmsg ?? ''})`,
        retryable: true,
      });
    }

    const cdnUrl = `${this.cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(
      uploadResp.upload_param,
    )}&filekey=${encodeURIComponent(filekey)}`;

    const putRes = await fetch(cdnUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(encrypted),
      signal: AbortSignal.timeout(30_000),
    });

    if (!putRes.ok) {
      throw new MausHubError({
        category: 'NETWORK_ERROR',
        component: 'IlinkClient',
        message: `CDN upload failed: HTTP ${putRes.status}`,
        retryable: putRes.status >= 500,
      });
    }

    const downloadParam = putRes.headers.get('x-encrypted-param');
    if (!downloadParam) {
      throw new MausHubError({
        category: 'NETWORK_ERROR',
        component: 'IlinkClient',
        message: 'CDN upload response missing x-encrypted-param header',
        retryable: true,
      });
    }

    return {
      downloadParam,
      aesKeyHex,
      aesKeyBase64,
      rawSize,
      ciphertextSize,
      fileName: path.basename(resolved),
    };
  }

  async sendImageMessage(
    creds: IlinkCredentials,
    toUserId: string,
    imagePath: string,
    contextToken: string,
    clientId?: string,
  ): Promise<void> {
    const uploaded = await this.uploadMediaToCdn(creds, imagePath, 1, toUserId);
    const msg = {
      from_user_id: '',
      to_user_id: toUserId,
      client_id: clientId ?? crypto.randomUUID(),
      message_type: 2,
      message_state: 2,
      context_token: contextToken,
      item_list: [
        {
          type: 2,
          image_item: {
            media: {
              encrypt_query_param: uploaded.downloadParam,
              aes_key: uploaded.aesKeyBase64,
              encrypt_type: 1,
            },
            mid_size: uploaded.ciphertextSize,
          },
        },
      ],
    };

    const data = await this.postIlink<{ ret?: number; errcode?: number; errmsg?: string }>(
      creds,
      '/ilink/bot/sendmessage',
      { msg },
      15_000,
    );

    if ((data.ret !== undefined && data.ret !== 0) || (data.errcode !== undefined && data.errcode !== 0)) {
      throw new MausHubError({
        category: 'NETWORK_ERROR',
        component: 'IlinkClient',
        message: `iLink sendImageMessage rejected (errmsg=${data.errmsg ?? ''})`,
        retryable: true,
      });
    }
  }

  async sendFileMessage(
    creds: IlinkCredentials,
    toUserId: string,
    filePath: string,
    contextToken: string,
    clientId?: string,
  ): Promise<void> {
    const uploaded = await this.uploadMediaToCdn(creds, filePath, 3, toUserId);
    const msg = {
      from_user_id: '',
      to_user_id: toUserId,
      client_id: clientId ?? crypto.randomUUID(),
      message_type: 2,
      message_state: 2,
      context_token: contextToken,
      item_list: [
        {
          type: 4,
          file_item: {
            media: {
              encrypt_query_param: uploaded.downloadParam,
              aes_key: uploaded.aesKeyBase64,
              encrypt_type: 1,
            },
            file_name: uploaded.fileName,
            len: String(uploaded.rawSize),
          },
        },
      ],
    };

    const data = await this.postIlink<{ ret?: number; errcode?: number; errmsg?: string }>(
      creds,
      '/ilink/bot/sendmessage',
      { msg },
      15_000,
    );

    if ((data.ret !== undefined && data.ret !== 0) || (data.errcode !== undefined && data.errcode !== 0)) {
      throw new MausHubError({
        category: 'NETWORK_ERROR',
        component: 'IlinkClient',
        message: `iLink sendFileMessage rejected (errmsg=${data.errmsg ?? ''})`,
        retryable: true,
      });
    }
  }
}
