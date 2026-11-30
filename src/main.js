import { QueueStore } from './lib/queue-store.js';
import { TokenStore } from './lib/token-store.js';
import { TwitchAuth } from './auth/twitch-auth.js';
import { InvidiousPlaybackClient } from './invidious/client.js';
import { TwitchEventSub } from './twitch/eventsub.js';
import { RedemptionProcessor } from './twitch/redemption-processor.js';
import { PlaybackCoordinator } from './playback/coordinator.js';

const AUTO_START_KEY = 'community-playlist-auto-start';
const DEBUG_SESSION_KEY = 'community-playlist-debug-session';

function validateConfig(config) {
  for (const key of ['twitchClientId', 'invidiousBaseUrl', 'playlistUrl']) {
    if (!config[key] || String(config[key]).includes('YOUR_')) {
      throw new Error('Set ' + key + ' in the hosted setup configuration before starting the controller.');
    }
  }

}

class CommunityPlaylistApp {
  constructor(config) {
    this.config = config;
    this.autoStartKey = AUTO_START_KEY;
    const authStorage = config.provisioned ? localStorage : sessionStorage;
    if (config.provisioned) {
      if (config.twitchToken) localStorage.setItem('community-playlist-twitch-token', JSON.stringify(config.twitchToken));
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
    this.playlistUrl = String(config.playlistUrl || '').trim();
    this.audioPlayer = document.createElement('audio');
    this.audioPlayer.preload = 'auto';
    this.audioPlayer.autoplay = true;
    this.audioPlayer.setAttribute('playsinline', '');
    Object.assign(this.audioPlayer.style, {
      position: 'fixed', width: '1px', height: '1px', opacity: '0',
      pointerEvents: 'none', left: '-2px', bottom: '-2px'
    });
    document.body.append(this.audioPlayer);
    this.provider = new InvidiousPlaybackClient({
      baseUrl: config.invidiousBaseUrl,
      player: this.audioPlayer,
      onPlaylistIndex: index => localStorage.setItem('community-playlist-playlist-index', String(index)),
      onPlaybackError: error => this.debugError('invidious-player', error)
    });
    this.playlistId = this.provider.extractPlaylistId(this.playlistUrl);
    this.playlistUri = 'invidious:playlist:' + this.playlistId;
    const debugRequested = new URLSearchParams(location.search).get('debug') === 'true';
    if (debugRequested) sessionStorage.setItem(DEBUG_SESSION_KEY, '1');
    this.debugEnabled = debugRequested || sessionStorage.getItem(DEBUG_SESSION_KEY) === '1';
    this.debugQueue = Promise.resolve();
    this.lastDebugMessageAt = 0;
    this.debugErrorKeys = new Set();
    this.coordinator = new PlaybackCoordinator({
      provider: this.provider,
      store: this.store,
      playlistUri: this.playlistUri,
      playlistId: this.playlistId,
      pollIntervalMs: Math.max(1000, Number(config.pollIntervalMs) || 2000),
      onError: error => this.debugError('invidious-runtime', error)
    });
    this.redemptionProcessor = new RedemptionProcessor({
      store: this.store,
      provider: this.provider,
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
      throw new Error('This browser does not support Web Locks, which are required to prevent multiple controller tabs from controlling the same audio player.');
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
      // A failed startup must not leave the coordinator polling after
      // the controller lock has been released. This also makes a later manual
      // start attempt begin from a clean lifecycle state.
      this.eventSub?.stop();
      this.eventSub = null;
      this.coordinator.stop();
      this.provider.stopPlayback();
      this.started = false;
      await this.debugError('startup-' + (this.startupStage || 'unknown'), error);
      await this.releaseControllerLock();
      throw error;
    }
  }

  async migrateLegacyRequests() {
    const initial = this.store.get();
    const legacyActive = initial.active?.uri?.startsWith('spotify:track:') ? initial.active : null;
    const legacyPending = initial.pending.filter(request => request?.uri?.startsWith('spotify:track:'));
    if (!legacyActive && !legacyPending.length) return;

    const previousQueueLimit = this.store.maxPending;
    this.store.maxPending = Math.max(previousQueueLimit, initial.pending.length + (legacyActive ? 1 : 0));
    try {
      this.store.update(state => {
        if (legacyActive && state.active?.id === legacyActive.id) {
          state.pending.unshift(state.active);
          state.active = null;
        }
        state.snapshot = null;
        state.mode = 'idle';
        state.lastRequestUri = null;
        state.lastError = null;
      });
    } finally {
      this.store.maxPending = previousQueueLimit;
    }
    localStorage.removeItem('community-playlist-playlist-index');

    for (const oldRequest of [...(legacyActive ? [legacyActive] : []), ...legacyPending]) {
      const query = [oldRequest.title, ...(Array.isArray(oldRequest.artists) ? oldRequest.artists : [])]
        .filter(Boolean).join(' ').trim();
      try {
        if (!query) {
          const error = new Error('The previous request did not contain searchable title/artist metadata.');
          error.status = 404;
          throw error;
        }
        const track = await this.provider.resolveTrack(query);
        this.store.update(state => {
          const index = state.pending.findIndex(request => request.id === oldRequest.id);
          if (index < 0) return;
          state.pending[index] = {
            ...state.pending[index],
            uri: track.uri,
            title: track.name,
            artists: track.artists,
            durationMs: track.durationMs,
            isrc: null
          };
        });
        console.info('[community-playlist] Re-resolved a queued request from the retired Spotify provider:', query);
      } catch (error) {
        if (![400, 403, 404, 422].includes(Number(error.status))) throw error;
        this.store.update(state => {
          state.pending = state.pending.filter(request => request.id !== oldRequest.id);
        });
        console.warn('[community-playlist] Removed an old request that could not be resolved through Invidious:', {
          requestId: oldRequest.id, query, error: error.message
        });
      }
    }
  }

  async startWithControllerLock() {
    this.startupStage = 'twitch-authentication';
    this.twitchIdentity = await this.twitchAuth.validate();
    // The Twitch account that completes OAuth is the channel identity. The
    // application owner/client ID is not a separate chat user or moderator.
    this.broadcasterId = this.twitchIdentity.user_id;

    this.startupStage = 'twitch-power-up-discovery';
    const powerUp = await this.discoverPowerUp();
    this.powerUp = powerUp;

    // Validate the public/unlisted YouTube playlist and start its first audio track.
    this.startupStage = 'invidious-playlist-validation';
    await this.coordinator.assertReady();
    await this.migrateLegacyRequests();
    const savedState = this.store.get();
    const lastPlaylistIndex = Math.max(0, this.provider.playlistTracks.length - 1);
    const savedIndex = Math.min(lastPlaylistIndex, Math.max(0, Number(localStorage.getItem('community-playlist-playlist-index')) || 0));
    const resumeIndex = !savedState.active && savedState.snapshot && savedState.mode === 'waiting-for-playlist'
      ? Math.min(lastPlaylistIndex, Math.max(0, (Number(savedState.snapshot.nextOffset) || 1) - 1))
      : savedIndex;
    await this.provider.startPlaylist(resumeIndex);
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
      this.provider.stopPlayback();
      throw error;
    }

    this.started = true;
    this.startupStage = null;
    await this.announceReady();
    console.info('[community-playlist] Controller is running. Power-up: ' + powerUp.title + '. YouTube playlist: ' + this.playlistUrl);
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
      await this.debugChat({ event: 'skip-command-result', skipped, playback: this.coordinator.status(), reason: skipped ? 'skip accepted' : 'YouTube playback/playlist context did not allow a skip' });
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
    this.provider.stopPlayback();
    this.started = false;
    await this.releaseControllerLock();
    console.info('[community-playlist] Controller stopped.');
  }

  async resume() {
    return this.coordinator.resume();
  }

  status() {
    return {
      running: this.started,
      channel: this.twitchIdentity?.login || null,
      powerUp: this.powerUp ? { id: this.powerUp.id, title: this.powerUp.title } : null,
      playlistUrl: this.playlistUrl,
      playback: this.coordinator.status()
    };
  }
}

function readProvisionedConfig() {
  localStorage.removeItem('community-playlist-spotify-token');
  sessionStorage.removeItem('community-playlist-spotify-token');
  sessionStorage.removeItem('community-playlist-spotify-pkce');
  let config = null;
  const match = location.hash.match(/^#cp=([A-Za-z0-9_-]+)$/);
  if (match) {
    const encoded = match[1].replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(encoded);
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    config = JSON.parse(new TextDecoder().decode(bytes));
    if (config.version !== 1 || config.provisioned !== true) throw new Error('Invalid OBS provisioning data.');
    history.replaceState({}, document.title, location.pathname + location.search);
    if (!config.invidiousBaseUrl || !config.playlistUrl) {
      localStorage.removeItem('community-playlist-provisioned-config');
      throw new Error('This OBS URL uses the retired Spotify setup. Complete hosted setup again to generate a new YouTube/Invidious OBS URL.');
    }
    delete config.spotifyToken;
    if (config.twitchToken) localStorage.setItem('community-playlist-twitch-token', JSON.stringify(config.twitchToken));
    delete config.twitchToken;
    localStorage.setItem('community-playlist-provisioned-config', JSON.stringify(config));
  }
  if (!config) {
    try { config = JSON.parse(localStorage.getItem('community-playlist-provisioned-config') || 'null'); }
    catch { config = null; }
  }
  if (config && (!config.invidiousBaseUrl || !config.playlistUrl)) {
    localStorage.removeItem('community-playlist-provisioned-config');
    throw new Error('This saved OBS setup uses the retired Spotify provider. Complete hosted setup again to generate a new YouTube/Invidious OBS URL.');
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
