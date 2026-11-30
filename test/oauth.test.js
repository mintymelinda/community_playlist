import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStorage } from '../src/lib/queue-store.js';
import { TokenStore } from '../src/lib/token-store.js';
import { TwitchAuth } from '../src/auth/twitch-auth.js';

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

test('Twitch Device Code flow polls pending authorization then validates the broadcaster token', async () => {
  const tokenStore = new TokenStore(new MemoryStorage(), 'twitch');
  const urls = [];
  let tokenPolls = 0;
  let codeInfo = null;
  const fetchImpl = async (url, options = {}) => {
    urls.push(url);
    if (url.endsWith('/device')) {
      return jsonResponse({
        device_code: 'device-code',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://www.twitch.tv/activate',
        expires_in: 60,
        interval: 1
      });
    }
    if (url.endsWith('/token')) {
      tokenPolls += 1;
      if (tokenPolls === 1) return jsonResponse({ status: 400, message: 'authorization_pending' }, 400);
      return jsonResponse({
        access_token: 'access',
        refresh_token: 'refresh-1',
        expires_in: 14400,
        scope: ['bits:read', 'user:read:chat']
      });
    }
    if (url.endsWith('/validate')) {
      return jsonResponse({
        client_id: 'twitch-client',
        user_id: 'broadcaster-1',
        scopes: ['bits:read', 'user:read:chat']
      });
    }
    throw new Error('Unexpected URL: ' + url);
  };

  const auth = new TwitchAuth({
    clientId: 'twitch-client',
    scopes: ['bits:read', 'user:read:chat'],
    tokenStore,
    fetchImpl,
    sleep: async () => {},
    onDeviceCode: info => { codeInfo = info; }
  });

  const session = await auth.authorize();
  assert.equal(session.accessToken, 'access');
  assert.equal(session.refreshToken, 'refresh-1');
  assert.equal(auth.identity.user_id, 'broadcaster-1');
  assert.equal(tokenPolls, 2);
  assert.equal(codeInfo.userCode, 'ABCD-EFGH');
  assert.equal(urls.some(url => url.endsWith('/validate')), true);
});

test('TwitchAuth binds the browser default fetch receiver when validating a token', async () => {
  const tokenStore = new TokenStore(new MemoryStorage(), 'twitch-default-fetch');
  tokenStore.save({
    accessToken: 'access',
    refreshToken: 'refresh',
    expiresAt: Date.now() + 60_000,
    scopes: ['bits:read', 'user:read:chat']
  });

  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async function (url, options = {}) {
    assert.equal(this, globalThis, 'default fetch must be invoked with the global receiver');
    assert.equal(url, 'https://id.twitch.tv/oauth2/validate');
    assert.equal(options.headers.Authorization, 'OAuth access');
    called = true;
    return jsonResponse({
      client_id: 'twitch-client',
      user_id: 'broadcaster-1',
      scopes: ['bits:read', 'user:read:chat']
    });
  };

  try {
    const auth = new TwitchAuth({
      clientId: 'twitch-client',
      scopes: ['bits:read', 'user:read:chat'],
      tokenStore
    });
    const identity = await auth.validate();
    assert.equal(called, true);
    assert.equal(identity.user_id, 'broadcaster-1');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Twitch Helix API serializes object request bodies as JSON', async () => {
  const tokenStore = new TokenStore(new MemoryStorage(), 'twitch-helix-json');
  tokenStore.save({
    accessToken: 'access',
    refreshToken: 'refresh',
    expiresAt: Date.now() + 5 * 60_000,
    scopes: ['bits:read', 'user:read:chat']
  });

  const subscription = {
    type: 'channel.custom_power_up_redemption.add',
    version: '1',
    condition: {
      broadcaster_user_id: 'broadcaster-1',
      reward_id: 'power-up-1'
    },
    transport: {
      method: 'websocket',
      session_id: 'eventsub-session-1'
    }
  };
  let request;
  const auth = new TwitchAuth({
    clientId: 'twitch-client',
    scopes: ['bits:read', 'user:read:chat'],
    tokenStore,
    fetchImpl: async (url, options) => {
      request = { url, options };
      return jsonResponse({ data: [] });
    }
  });

  await auth.api('/eventsub/subscriptions', {
    method: 'POST',
    body: subscription
  });

  assert.equal(request.url, 'https://api.twitch.tv/helix/eventsub/subscriptions');
  assert.equal(request.options.headers['Content-Type'], 'application/json');
  assert.equal(request.options.headers['Client-Id'], 'twitch-client');
  assert.equal(request.options.headers.Authorization, 'Bearer access');
  assert.equal(typeof request.options.body, 'string');
  assert.deepEqual(JSON.parse(request.options.body), subscription);
});

test('TwitchAuth refreshes provisioned overlay tokens through the server-side auth service', async () => {
  const tokenStore = new TokenStore(new MemoryStorage(), 'twitch-server-refresh');
  tokenStore.save({
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
    expiresAt: Date.now() - 1000,
    scopes: ['bits:read']
  });
  let request;
  const auth = new TwitchAuth({
    clientId: 'twitch-client',
    refreshEndpoint: 'https://auth.example.test/api/overlay/record-1/twitch/refresh',
    refreshCredential: 'overlay-capability',
    scopes: ['bits:read'],
    tokenStore,
    fetchImpl: async (url, options) => {
      request = { url, options };
      return jsonResponse({
        access_token: 'server-refreshed-access',
        refresh_token: 'server-refreshed-refresh',
        expires_in: 14400,
        scope: ['bits:read']
      });
    }
  });

  assert.equal(await auth.getAccessToken(), 'server-refreshed-access');
  assert.equal(request.url, 'https://auth.example.test/api/overlay/record-1/twitch/refresh');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.headers.Authorization, 'Bearer overlay-capability');
  assert.equal(JSON.parse(request.options.body).refresh_token, undefined);
  assert.equal(tokenStore.load().refreshToken, 'server-refreshed-refresh');
});

test('TwitchAuth keeps provisioned credentials when the auth service is temporarily unavailable', async () => {
  const tokenStore = new TokenStore(new MemoryStorage(), 'twitch-server-refresh-retry');
  tokenStore.save({
    accessToken: 'expired-access',
    refreshToken: 'still-valid-refresh',
    expiresAt: Date.now() - 1000,
    scopes: ['bits:read']
  });
  const auth = new TwitchAuth({
    clientId: 'twitch-client',
    refreshEndpoint: 'https://auth.example.test/api/overlay/record-1/twitch/refresh',
    refreshCredential: 'overlay-capability',
    scopes: ['bits:read'],
    tokenStore,
    fetchImpl: async () => jsonResponse({ error: 'auth service unavailable' }, 502)
  });

  await assert.rejects(auth.getAccessToken(), /retry when the auth service is available/);
  assert.equal(tokenStore.load().refreshToken, 'still-valid-refresh');
});

test('Twitch refresh stores the rotated single-use refresh token', async () => {
  const tokenStore = new TokenStore(new MemoryStorage(), 'twitch');
  tokenStore.save({
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
    expiresAt: Date.now() - 1000,
    scopes: ['bits:read']
  });
  let submitted;
  const auth = new TwitchAuth({
    clientId: 'twitch-client',
    clientSecret: 'twitch-client-secret',
    scopes: ['bits:read'],
    tokenStore,
    fetchImpl: async (url, options) => {
      submitted = new URLSearchParams(options.body);
      return jsonResponse({
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        expires_in: 14400,
        scope: ['bits:read']
      });
    }
  });

  assert.equal(await auth.getAccessToken(), 'new-access');
  assert.equal(submitted.get('refresh_token'), 'old-refresh');
  assert.equal(submitted.get('client_secret'), 'twitch-client-secret');
  assert.equal(tokenStore.load().refreshToken, 'new-refresh');
});

