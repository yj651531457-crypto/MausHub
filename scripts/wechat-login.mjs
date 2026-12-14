import { DpapiSecretStore, ensureRuntimePaths, resolveRuntimePaths } from '@maushub/security';
import { IlinkClient } from '@maushub/wechat';

async function main() {
  const paths = ensureRuntimePaths(resolveRuntimePaths());
  const store = new DpapiSecretStore(paths.secretsPath);
  const client = new IlinkClient();

  const qr = await client.getBotQrCode();
  console.log('Scan QR URL:', qr.qrcode_img_content);

  for (;;) {
    const st = await client.getQrCodeStatus(qr.qrcode);
    if (st.status === 'confirmed' && st.bot_token && st.ilink_user_id) {
      await store.set(
        'wechat_ilink_credentials',
        JSON.stringify({
          botToken: st.bot_token,
          baseUrl: st.baseurl || 'https://ilinkai.weixin.qq.com',
          ilinkBotId: st.ilink_bot_id || '',
          ilinkUserId: st.ilink_user_id,
        }),
      );
      console.log('WeChat credentials saved securely via Windows DPAPI.');
      return;
    }
    if (st.status === 'expired') {
      throw new Error('QR code expired; run script again.');
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
