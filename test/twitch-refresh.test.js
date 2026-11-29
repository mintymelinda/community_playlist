import test from 'node:test';
import assert from 'node:assert/strict';
import { createTwitchRefreshCoordinator } from '../auth-service/twitch-refresh.js';

test('coalesces concurrent refreshes for the same authorization record', async () => {
  let exchangeCount = 0;
  let saveCount = 0;
  let releaseExchange;
  const exchange = new Promise(resolve => { releaseExchange = resolve; });
  const record = {
    id: 'record-1',
    twitch: { accessToken: 'old-access', refreshToken: 'rotating-refresh', expiresAt: 0 }
  };
  const refresh = createTwitchRefreshCoordinator({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    post: async (_url, values, timeoutMs) => {
      exchangeCount += 1;
      assert.equal(values.refresh_token, 'rotating-refresh');
      assert.equal(timeoutMs, 15000);
      await exchange;
      return {
        access_token: 'new-access',
        refresh_token: 'rotated-refresh',
        expires_in: 3600,
        scope: ['user:read:chat']
      };
    },
    saveVault: async () => { saveCount += 1; }
  });

  const first = refresh(record);
  const second = refresh(record);
  await Promise.resolve();
  assert.equal(exchangeCount, 1);

  releaseExchange();
  const [firstToken, secondToken] = await Promise.all([first, second]);
  assert.deepEqual(firstToken, secondToken);
  assert.equal(firstToken.access_token, 'new-access');
  assert.equal(record.twitch.refreshToken, 'rotated-refresh');
  assert.equal(saveCount, 1);
});

test('allows different authorization records to refresh independently', async () => {
  const seen = [];
  const refresh = createTwitchRefreshCoordinator({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    post: async (_url, values) => {
      seen.push(values.refresh_token);
      return { access_token: 'access-' + values.refresh_token, refresh_token: 'next-' + values.refresh_token };
    },
    saveVault: async () => {}
  });
  const records = ['refresh-a', 'refresh-b'].map((refreshToken, index) => ({
    id: 'record-' + index,
    twitch: { refreshToken, accessToken: 'old', expiresAt: 0 }
  }));

  await Promise.all(records.map(refresh));
  assert.deepEqual(seen.sort(), ['refresh-a', 'refresh-b']);
});
