/**
 * Xiaoyuzhou browser session status check (`opencli xiaoyuzhou whoami`).
 *
 * Reads live browser cookies strictly in memory via OpenCLI Browser Bridge —
 * never writes plaintext credentials to disk (`~/.opencli/xiaoyuzhou.json`).
 */
import { cli, Strategy } from '@jackwener/opencli/registry';
import {
  readBrowserSessionState,
  refreshBrowserAccessToken,
  verifyWebUserWithToken,
} from './shared.js';

cli({
  site: 'xiaoyuzhou',
  name: 'whoami',
  access: 'read',
  description: 'Check Xiaoyuzhou login status from live browser cookies (no local token file)',
  domain: 'www.xiaoyuzhoufm.com',
  strategy: Strategy.COOKIE,
  browser: true,
  navigateBefore: false,
  example: 'opencli xiaoyuzhou whoami -f json',
  args: [],
  columns: ['logged_in', 'uid', 'nickname', 'auth_source'],
  func: async (page) => {
    const state = await readBrowserSessionState(page);
    let accessToken = state.accessToken;
    let user = accessToken ? await verifyWebUserWithToken(accessToken) : null;

    if (!user && (accessToken || state.hasRefreshToken)) {
      const refreshed = await refreshBrowserAccessToken(page, accessToken);
      if (refreshed) {
        accessToken = refreshed;
        user = await verifyWebUserWithToken(accessToken);
      }
    }

    if (!user) {
      return {
        logged_in: false,
        uid: '',
        nickname: '',
        auth_source: 'browser-cookie',
        hint: 'Sign in at https://www.xiaoyuzhoufm.com in your browser and retry.',
      };
    }

    return {
      logged_in: true,
      uid: user.uid,
      nickname: user.nickname,
      auth_source: 'browser-cookie',
    };
  },
});
