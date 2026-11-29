import { QueueStore } from './lib/queue-store.js';
import { TokenStore } from './lib/token-store.js';
import { TwitchAuth } from './auth/twitch-auth.js';
import { SpotifyAuth } from './auth/spotify-auth.js';
import { SpotifyClient } from './spotify/client.js';
import { TwitchEventSub } from './twitch/eventsub.js';
import { RedemptionProcessor } from './twitch/redemption-processor.js';
import { PlaybackCoordinator } from './playback/coordinator.js';

const AUTO_START_KEY = 'community-playlist-auto-start';
const DEBUG_SESSION_KEY = 'community-playlist-debug-session';

function validateConfig(config) {
  for (const key of ['twitchClientId', 'spotifyClientId', 'spotifyRedirectUri']) {
    if (!config[key] || String(config[key]).includes('YOUR_')) {
      throw new Error('Set ' + key + ' in config.local.js before starting the controller.');
    }
  }
  const redirect = new URL(config.spotifyRedirectUri);
  if (!config.provisioned && (redirect.origin !== location.origin || redirect.pathname !== location.pathname || redirect.search || redirect.hash)) {
    throw new Error('spotifyRedirectUri must exactly match the current page URL, without a query string or fragment.');
  }
}

class CommunityPlaylistApp {
  constructor(config) {
    this.config = config;
    this.autoStartKey = AUTO_START_KEY;
    const authStorage = config.provisioned ? localStorage : sessionStorage;
    if (config.provisioned) {
      if (config.twitchToken) localStorage.setItem('community-playlist-twitch-token', JSON.stringify(config.twitchToken));
      if (config.spotifyToken) localStorage.setItem('community-playlist-spotify-token', JSON.stringify(config.spotifyToken));
    }
    this.store = new QueueStore(localStorage, 'community-playlist-queue-v1', config.maxPendingRequests || 100);
    this.twitchAuth = new TwitchAuth({
      clientId: config.twitchClientId,
      refreshEndpoint: config.twitchRefreshUrl || (config.authServiceUrl && config.authRecordId
        ? new URL('/api/overlay/' + encodeURIComponent(config.authRecordId) + '/twitch/refresh', config.authServiceUrl).toString()
        : ''),
      refreshCredential: config.twitchRefreshCredential || '',
      scopes: ['bits:read', 'user:read:chat', 'user:write:chat'],
      tokenStore: new TokenStore(authStorage, 'community-playlist-twitch-token')
    });
    const spotifyTokenStore = new TokenStore(authStorage, 'community-playlist-spotify-token');
    const spotifyPkceStore = new TokenStore(sessionStorage, 'community-playlist-spotify-pkce');
    this.spotifyAuth = new SpotifyAuth({
      clientId: config.spotifyClientId,
      redirectUri: config.spotifyRedirectUri,
      scopes: [
        'user-read-playback-state',
        'playlist-read-private',
        'playlist-read-collaborative',
        'user-modify-playback-state'
      ],
      tokenStore: spotifyTokenStore,
      pkceStore: spotifyPkceStore
    });
    this.spotify = new SpotifyClient({ auth: this.spotifyAuth });
    this.playlistUri = String(config.playlistUri || '').trim();
    this.playlistId = this.playlistUri ? this.spotify.extractPlaylistId(this.playlistUri) : '';
    const debugRequested = new URLSearchParams(location.search).get('debug') === 'true';
    if (debugRequested) sessionStorage.setItem(DEBUG_SESSION_KEY, '1');
    this.debugEnabled = debugRequested || sessionStorage.getItem(DEBUG_SESSION_KEY) === '1';
    this.debugQueue = Promise.resolve();
    this.lastDebugMessageAt = 0;
    this.debugErrorKeys = new Set();
    this.coordinator = new PlaybackCoordinator({
      spotify: this.spotify,
      store: this.store,
      playlistUri: this.playlistUri,
      playlistId: this.playlistId,
      deviceId: config.spotifyDeviceId || '',
      pollIntervalMs: Math.max(1000, Number(config.pollIntervalMs) || 2000),
      onError: error => this.debugError('spotify-runtime', error)
    });
    this.redemptionProcessor = new RedemptionProcessor({
      store: this.store,
      spotify: this.spotify,
      coordinator: this.coordinator
    });
    this.eventSub = null;
    this.started = false;
    this.controllerLockRelease = null;
    this.controllerLockTask = null;
    this.broadcasterId = null;
    this.twitchIdentity = null;
    this.powerUp = null;
    this.startupStage = null;
    this.readyMessageSent = false;
  }

  async acquireControllerLock() {
    const lockManager = globalThis.navigator?.locks;
    if (!lockManager?.request) {
      throw new Error('This browser does not support Web Locks, which are required to prevent multiple controller tabs from issuing competing Spotify playback commands.');
    }

    let resolveAcquired;
    let rejectAcquired;
    const acquired = new Promise((resolve, reject) => {
      resolveAcquired = resolve;
      rejectAcquired = reject;
    });
    const held = new Promise(resolve => { this.controllerLockRelease = resolve; });
    const lockName = 'community-playlist-controller';

    this.controllerLockTask = lockManager.request(lockName, { mode: 'exclusive', ifAvailable: true }, async lock => {
      if (!lock) {
        rejectAcquired(new Error('Another Community Playlist controller tab is already running. Stop it before starting this tab.'));
        return;
      }
      resolveAcquired();
      await held;
    }).catch(error => {
      rejectAcquired(error);
    });

    try {
      await acquired;
    } catch (error) {
      this.controllerLockRelease?.();
      this.controllerLockRelease = null;
      await this.controllerLockTask;
      this.controllerLockTask = null;
      throw error;
    }
  }

  async releaseControllerLock() {
    this.controllerLockRelease?.();
    this.controllerLockRelease = null;
    await this.controllerLockTask?.catch(() => {});
    this.controllerLockTask = null;
  }

  async start() {
    if (this.started) return this.status();
    validateConfig(this.config);
    await this.acquireControllerLock();

    try {
      return await this.startWithControllerLock();
    } catch (error) {
      // A failed startup must not leave the coordinator polling Spotify after
      // the controller lock has been released. This also makes a later manual
      // start attempt begin from a clean lifecycle state.
      this.eventSub?.stop();
      this.eventSub = null;
      this.coordinator.stop();
      this.started = false;
      await this.debugError('startup-' + (this.startupStage || 'unknown'), error);
      await this.releaseControllerLock();
      throw error;
    }
  }

  async startWithControllerLock() {
    this.startupStage = 'spotify-authentication';
    await this.spotifyAuth.handleRedirect();
    if (!this.spotifyAuth.session?.accessToken) {
      sessionStorage.setItem(this.autoStartKey, '1');
      await this.spotifyAuth.beginAuthorization();
      return { mode: 'spotify-authorization' };
    }

    this.startupStage = 'twitch-authentication';
    this.twitchIdentity = await this.twitchAuth.validate();
    // The Twitch account that completes OAuth is the channel identity. The
    // application owner/client ID is not a separate chat user or moderator.
    this.broadcasterId = this.twitchIdentity.user_id;

    this.startupStage = 'twitch-power-up-discovery';
    const powerUp = await this.discoverPowerUp();
    this.powerUp = powerUp;

    // Validate Spotify before starting the coordinator's recurring poll.
    // If Spotify rejects startup, no background requests should survive the
    // failed initialization attempt.
    this.startupStage = 'spotify-connection-validation';
    await this.coordinator.assertReady();
    await this.coordinator.start();
    await this.redemptionProcessor.retryPending();
    this.startupStage = 'twitch-eventsub-connection';
    this.eventSub = new TwitchEventSub({
      twitchAuth: this.twitchAuth,
      broadcasterId: this.broadcasterId,
      powerUpId: powerUp.id,
      store: this.store,
      onRedemption: request => this.redemptionProcessor.accept(request),
      onChatCommand: command => this.handleChatCommand(command),
      onDebug: details => this.debugChat(details)
    });

    try {
      await this.eventSub.connect();
    } catch (error) {
      this.eventSub.stop();
      this.coordinator.stop();
      throw error;
    }

    this.started = true;
    this.startupStage = null;
    await this.announceReady();
    console.info('[community-playlist] Controller is running. Power-up: ' + powerUp.title + '. Playlist: ' + (this.playlistUri || 'selected from current Spotify playback'));
    this.debugChat({ event: 'controller-started', channel: this.twitchIdentity.login, broadcasterId: this.broadcasterId, powerUpId: powerUp.id, eventSubSessionId: this.eventSub.sessionId, debug: this.debugEnabled });
    return this.status();
  }

  async discoverPowerUp() {
    const { data = [] } = await this.twitchAuth.api('/bits/custom_power_ups?broadcaster_id=' + encodeURIComponent(this.broadcasterId));
    const eligible = data.filter(item => item.is_enabled && item.is_user_input_required && !item.is_paused && item.is_in_stock);
    const powerUp = this.config.powerUpId
      ? eligible.find(item => item.id === this.config.powerUpId)
      : eligible.length === 1 ? eligible[0] : null;

    if (!powerUp) {
      if (this.config.powerUpId) throw new Error('Configured Power-up must be enabled, in stock, and require viewer text input.');
      if (!eligible.length) throw new Error('No enabled, in-stock Custom Power-up requiring viewer text input was found.');
      throw new Error('Multiple eligible Custom Power-ups found. Set powerUpId in config.local.js.');
    }
    return powerUp;
  }

  async handleChatCommand(command) {
    if (command.command !== 'skip') return;
    console.info('[community-playlist] Authorized !skip received.', { user: command.user || null });
    await this.debugChat({ event: 'skip-command-received', user: command.user || null, playback: this.coordinator.status() });
    try {
      const skipped = await this.coordinator.skip();
      console.info('[community-playlist] !skip processing finished.', { skipped, playback: this.coordinator.status() });
      await this.debugChat({ event: 'skip-command-result', skipped, playback: this.coordinator.status(), reason: skipped ? 'skip accepted' : 'Spotify playback state/device/playlist context did not allow a skip' });
    } catch (error) {
      console.error('[community-playlist] !skip failed.', error);
      await this.debugChat({ event: 'skip-command-error', error: error.message, playback: this.coordinator.status() });
      throw error;
    }
  }

  async announceReady() {
    if (this.readyMessageSent || !this.twitchIdentity?.user_id) return;
    // This one startup announcement is intentionally sent even when debug is
    // disabled. All other diagnostic chat output remains debug-only.
    this.readyMessageSent = true;
    await this.sendChatMessage('Song request bot Connected and ready for requests', 'readiness');
  }

  debugError(source, error, details = {}) {
    if (!this.debugEnabled) return Promise.resolve();
    const message = String(error?.message || error || 'Unknown connection error');
    const key = source + ':' + message;
    if (this.debugErrorKeys.has(key)) return Promise.resolve();
    this.debugErrorKeys.add(key);
    return this.debugChat({ event: 'connection-error', source, error: message, ...details });
  }

  debugChat(details) {
    if (!this.debugEnabled) return Promise.resolve();
    const text = '[CP debug] ' + (typeof details === 'string' ? details : JSON.stringify(details));
    const message = text.length > 450 ? text.slice(0, 447) + '...' : text;
    return this.sendChatMessage(message, 'diagnostics');
  }

  sendChatMessage(message, purpose) {
    if (!this.twitchIdentity?.user_id) return Promise.resolve();
    this.debugQueue = this.debugQueue.catch(() => {}).then(async () => {
      const wait = Math.max(0, 1100 - (Date.now() - this.lastDebugMessageAt));
      if (wait) await new Promise(resolve => setTimeout(resolve, wait));
      const result = await this.twitchAuth.api('/chat/messages', {
        method: 'POST',
        body: { broadcaster_id: this.broadcasterId, sender_id: this.twitchIdentity.user_id, message }
      });
      this.lastDebugMessageAt = Date.now();
      if (result.data?.[0]?.is_sent === false) throw new Error(result.data[0].drop_reason?.message || 'Twitch did not send the chat message.');
    }).catch(error => console.warn('[community-playlist] Could not send Twitch chat ' + purpose + ' message.', error));
    return this.debugQueue;
  }

  async stop() {
    this.eventSub?.stop();
    this.redemptionProcessor.dispose();
    this.coordinator.stop();
    this.started = false;
    await this.releaseControllerLock();
    console.info('[community-playlist] Controller stopped. Spotify playback was not paused.');
  }

  async resume() {
    return this.coordinator.resume();
  }

  status() {
    return {
      running: this.started,
      channel: this.twitchIdentity?.login || null,
      powerUp: this.powerUp ? { id: this.powerUp.id, title: this.powerUp.title } : null,
      playlistUri: this.playlistUri,
      playback: this.coordinator.status()
    };
  }
}

function readProvisionedConfig() {
  let config = null;
  const match = location.hash.match(/^#cp=([A-Za-z0-9_-]+)$/);
  if (match) {
    const encoded = match[1].replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(encoded);
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    config = JSON.parse(new TextDecoder().decode(bytes));
    if (config.version !== 1 || config.provisioned !== true) throw new Error('Invalid OBS provisioning data.');
    history.replaceState({}, document.title, location.pathname + location.search);
    if (config.twitchToken) localStorage.setItem('community-playlist-twitch-token', JSON.stringify(config.twitchToken));
    if (config.spotifyToken) localStorage.setItem('community-playlist-spotify-token', JSON.stringify(config.spotifyToken));
    delete config.twitchToken;
    delete config.spotifyToken;
    localStorage.setItem('community-playlist-provisioned-config', JSON.stringify(config));
  }
  if (!config) {
    try { config = JSON.parse(localStorage.getItem('community-playlist-provisioned-config') || 'null'); }
    catch { config = null; }
  }
  return config;
}

async function bootstrap() {
  let config = readProvisionedConfig();
  if (!config) {
    // Check the optional local module before importing it. A missing module on
    // GitHub Pages resolves to an HTML 404 document and causes a MIME warning.
    const localConfigUrl = new URL('../config.local.js', import.meta.url);
    try {
      const response = await fetch(localConfigUrl, { cache: 'no-store' });
      const contentType = response.headers.get('content-type') || '';
      if (response.ok && /(?:java|ecma)script/i.test(contentType)) {
        const configModule = await import(localConfigUrl.href);
        config = configModule.default || configModule;
      }
    } catch (error) {
      console.warn('[community-playlist] Could not load optional config.local.js:', error);
    }
  }

  if (!config) {
    console.info('[community-playlist] No OBS provisioning fragment or saved configuration found. Showing setup instructions.');
    return;
  }

  document.getElementById('setup-required')?.remove();
  const app = new CommunityPlaylistApp(config);
  globalThis.communityPlaylist = {
    start: () => app.start().catch(error => {
      console.error('[community-playlist] Could not start:', error);
      throw error;
    }),
    stop: () => app.stop(),
    resume: () => app.resume(),
    status: () => app.status()
  };


  console.info('[community-playlist] Headless controller loaded.');
  if (config.autoStart || sessionStorage.getItem(app.autoStartKey) === '1') {
    sessionStorage.removeItem(app.autoStartKey);
    await app.start();
  }
}
bootstrap().catch(error => console.error('[community-playlist] Initialization failed:', error));
