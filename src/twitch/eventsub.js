const EVENTSUB_URL = 'wss://eventsub.wss.twitch.tv/ws';
const EVENTSUB_API = '/eventsub/subscriptions';

export function normalizeCustomPowerUpRedemption(event, broadcasterId, powerUpId) {
  if (!event || event.broadcaster_user_id !== broadcasterId) return null;
  if (event.custom_power_up?.id !== powerUpId || event.status === 'canceled') return null;
  return {
    id: event.id,
    input: event.user_input || '',
    requester: event.user_name || event.user_login || 'Viewer',
    requesterId: event.user_id
  };
}

export function isAuthorizedSkip(event, broadcasterId) {
  if (!event || String(event.broadcaster_user_id || '') !== String(broadcasterId)) return false;
  if (String(event.chatter_user_id || '') === String(broadcasterId)) return true;
  return (event.badges || []).some(badge => badge.set_id === 'moderator' || badge.set_id === 'broadcaster');
}

export function isSkipCommand(event) {
  return String(event?.message?.text || '').trim().toLowerCase() === '!skip';
}

export class TwitchEventSub {
  constructor({ twitchAuth, broadcasterId, powerUpId, onRedemption, onChatCommand, onDebug = () => {}, store, logger = console, WebSocketImpl = WebSocket, timers = globalThis }) {
    this.auth = twitchAuth;
    this.broadcasterId = broadcasterId;
    this.powerUpId = powerUpId;
    this.onRedemption = onRedemption;
    this.onChatCommand = onChatCommand;
    this.onDebug = onDebug;
    this.store = store;
    this.logger = logger;
    this.WebSocketImpl = WebSocketImpl;
    this.timers = timers;
    this.socket = null;
    this.oldSocket = null;
    this.sessionId = null;
    this.subscribedSessionId = null;
    this.stopped = true;
    this.reconnectTimer = null;
    this.keepaliveTimer = null;
    this.reconnectAttempts = 0;
    this.lastMessageAt = 0;
    this.connectionWarningSent = false;
    this.initialConnectPending = false;
  }

  async discoverPowerUp(configuredId) {
    const params = new URLSearchParams({ broadcaster_id: this.broadcasterId });
    const response = await this.auth.api('/bits/custom_power_ups?' + params.toString());
    const eligible = (response.data || []).filter(item =>
      item.is_enabled &&
      item.is_user_input_required &&
      !item.is_paused &&
      item.is_in_stock
    );

    const selected = configuredId
      ? eligible.find(item => item.id === configuredId)
      : eligible.length === 1 ? eligible[0] : null;

    if (!selected) {
      if (configuredId) throw new Error('Configured Twitch Power-up is not enabled, available, and configured for text input.');
      if (!eligible.length) throw new Error('No enabled, available Custom Power-up requiring viewer text input was found.');
      throw new Error('More than one eligible Custom Power-up exists. Set powerUpId in config.local.js.');
    }
    return selected;
  }

  async connect() {
    this.stopped = false;
    this.reconnectAttempts = 0;
    this.initialConnectPending = true;
    try {
      return await this.openSocket(EVENTSUB_URL, false);
    } finally {
      this.initialConnectPending = false;
    }
  }

  async openSocket(url, migrating) {
    if (this.stopped) return;
    const socket = new this.WebSocketImpl(url);
    const oldSocket = this.socket;
    let welcomeResolve;
    let welcomeReject;
    const welcomed = new Promise((resolve, reject) => {
      welcomeResolve = resolve;
      welcomeReject = reject;
    });
    const timeout = this.timers.setTimeout(() => welcomeReject(new Error('Timed out waiting for Twitch EventSub welcome.')), 15000);

    socket.addEventListener('open', () => {
      this.logger.info('[community-playlist] Twitch EventSub WebSocket connected.');
    });

    socket.addEventListener('message', event => {
      this.lastMessageAt = Date.now();
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        this.logger.warn('[community-playlist] Ignored invalid EventSub JSON message.');
        return;
      }

      const type = message.metadata?.message_type;
      if (type === 'session_welcome') {
        this.timers.clearTimeout(timeout);
        const sessionId = message.payload?.session?.id;
        if (!sessionId) {
          welcomeReject(new Error('Twitch EventSub welcome did not include a session ID.'));
          return;
        }
        this.socket = socket;
        this.sessionId = sessionId;
        if (this.connectionWarningSent) {
          this.onDebug({ event: 'eventsub-connection-restored', sessionId });
          this.connectionWarningSent = false;
        }
        if (oldSocket && oldSocket !== socket && oldSocket.readyState < 2) {
          oldSocket.close(1000, migrating ? 'Session migrated' : 'Replaced after reconnect');
        }
        if (migrating) {
          this.oldSocket = null;
          this.logger.info('[community-playlist] Twitch EventSub session migrated.');
        } else {
          this.reconnectAttempts = 0;
        }
        const timeoutSeconds = Number(message.payload?.session?.keepalive_timeout_seconds) || 10;
        this.startKeepaliveWatch(timeoutSeconds);
        welcomeResolve(sessionId);
        return;
      }

      if (type === 'session_reconnect') {
        const reconnectUrl = message.payload?.session?.reconnect_url;
        if (reconnectUrl) {
          this.oldSocket = socket;
          this.openSocket(reconnectUrl, true).catch(error => {
            this.logger.warn('[community-playlist] EventSub migration failed.', error);
            this.onDebug({ event: 'eventsub-migration-failed', error: error.message });
            this.scheduleReconnect();
          });
        }
        return;
      }

      if (type === 'revocation') {
        const status = message.payload?.subscription?.status || 'unknown';
        this.logger.error('[community-playlist] Twitch revoked an EventSub subscription:', status);
        this.onDebug({ event: 'eventsub-subscription-revoked', status, subscriptionType: message.payload?.subscription?.type || null });
        return;
      }

      if (type === 'notification') {
        this.handleNotification(message).catch(error => this.logger.error('[community-playlist] EventSub handler failed.', error));
      }
    });

    socket.addEventListener('close', () => {
      this.timers.clearTimeout(timeout);
      if (socket === this.socket) this.scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      welcomeReject(new Error('Twitch EventSub WebSocket connection failed.'));
    });

    try {
      const sessionId = await welcomed;
      this.timers.clearTimeout(timeout);
      if (!migrating) {
        try {
          await this.subscribe(sessionId);
        } catch (error) {
          socket.close();
          throw error;
        }
      }
      this.subscribedSessionId = sessionId;
      return sessionId;
    } catch (error) {
      this.timers.clearTimeout(timeout);
      if (socket.readyState < 2) socket.close();
      throw error;
    }
  }

  startKeepaliveWatch(timeoutSeconds) {
    this.timers.clearInterval(this.keepaliveTimer);
    this.lastMessageAt = Date.now();
    this.keepaliveTimer = this.timers.setInterval(() => {
      if (this.stopped || !this.socket) return;
      if (Date.now() - this.lastMessageAt > timeoutSeconds * 1000 + 1000) {
        this.logger.warn('[community-playlist] Twitch EventSub keepalive timed out.');
        this.socket.close();
      }
    }, Math.max(2000, timeoutSeconds * 500));
  }

  async subscribe(sessionId) {
    const common = { broadcaster_user_id: this.broadcasterId };
    const subscriptions = [
      {
        type: 'channel.custom_power_up_redemption.add',
        version: '1',
        condition: { ...common, reward_id: this.powerUpId }
      },
      {
        type: 'channel.chat.message',
        version: '1',
        condition: { ...common, user_id: this.broadcasterId }
      }
    ];

    for (const subscription of subscriptions) {
      await this.auth.api(EVENTSUB_API, {
        method: 'POST',
        body: {
          ...subscription,
          transport: { method: 'websocket', session_id: sessionId }
        }
      });
    }
    this.logger.info('[community-playlist] Twitch redemption and chat subscriptions enabled.');
  }

  async emitDebug(details) {
    try {
      await this.onDebug(details);
    } catch (error) {
      this.logger.warn('[community-playlist] Could not emit EventSub diagnostics.', error);
    }
  }

  async handleNotification(message) {
    const event = message.payload?.event;
    const type = message.payload?.subscription?.type;
    const messageId = message.metadata?.message_id;
    if (type === 'channel.custom_power_up_redemption.add') {
      const redemption = normalizeCustomPowerUpRedemption(event, this.broadcasterId, this.powerUpId);
      if (!redemption || !redemption.id) return;
      await this.onRedemption(redemption);
      return;
    }

    if (type === 'channel.chat.message') {
      const messageText = String(event?.message?.text || '');
      // Our own diagnostics are delivered back through the same EventSub
      // subscription. Ignore them to prevent a self-amplifying chat loop.
      if (String(event?.chatter_user_id || '') === String(this.broadcasterId) && messageText.startsWith('[CP debug]')) return;
      const command = isSkipCommand(event);
      const authorized = isAuthorizedSkip(event, this.broadcasterId);
      await this.emitDebug({ event: 'chat-message-received', broadcasterId: event?.broadcaster_user_id || null, chatterId: event?.chatter_user_id || null, chatter: event?.chatter_user_login || event?.chatter_user_name || null, text: String(event?.message?.text || '').slice(0, 120), badges: (event?.badges || []).map(badge => badge.set_id), isSkipCommand: command, isAuthorized: authorized });
      if (command) {
        await this.emitDebug({
          event: 'skip-command-observed',
          messageId: messageId || event?.message_id || null,
          chatter: event?.chatter_user_login || event?.chatter_user_name || null,
          chatterId: event?.chatter_user_id || null,
          broadcasterId: event?.broadcaster_user_id || null,
          badges: (event?.badges || []).map(badge => badge.set_id),
          authorized
        });
      }
      if (!command) return;
      if (!authorized) {
        this.logger.warn('[community-playlist] Ignored unauthorized !skip command.', { broadcasterId: event?.broadcaster_user_id || null, expectedBroadcasterId: this.broadcasterId, chatterId: event?.chatter_user_id || null, badges: (event?.badges || []).map(badge => badge.set_id) });
        await this.emitDebug({ event: 'skip-command-rejected', reason: 'sender is not broadcaster or moderator', chatterId: event?.chatter_user_id || null, badges: (event?.badges || []).map(badge => badge.set_id) });
        return;
      }
      if (!this.store.rememberMessage(messageId || event.message_id)) {
        await this.emitDebug({ event: 'skip-command-duplicate', messageId: messageId || event.message_id || null });
        return;
      }
      this.logger.info('[community-playlist] Authorized !skip command received.', { chatter: event.chatter_user_login || event.chatter_user_name || null, chatterId: event.chatter_user_id, broadcasterId: event.broadcaster_user_id });
      await this.emitDebug({ event: 'skip-command-authorized', chatter: event.chatter_user_login || event.chatter_user_name || null });
      try {
        await this.onChatCommand({ command: 'skip', user: event.chatter_user_name || event.chatter_user_login });
      } catch (error) {
        await this.emitDebug({ event: 'skip-command-handler-failed', error: error.message });
        throw error;
      }
    }
  }

  scheduleReconnect() {
    if (this.stopped || this.initialConnectPending || this.reconnectTimer) return;
    this.timers.clearInterval(this.keepaliveTimer);
    this.reconnectAttempts += 1;
    const wait = Math.min(30000, 1000 * (2 ** Math.min(this.reconnectAttempts, 5)));
    this.logger.warn('[community-playlist] Reconnecting Twitch EventSub in ' + wait + 'ms.');
    if (!this.connectionWarningSent) {
      this.connectionWarningSent = true;
      this.onDebug({ event: 'eventsub-connection-lost', reconnectAttempt: this.reconnectAttempts, reconnectInMs: wait });
    }
    this.reconnectTimer = this.timers.setTimeout(async () => {
      this.reconnectTimer = null;
      try {
        await this.openSocket(EVENTSUB_URL, false);
      } catch (error) {
        this.logger.warn('[community-playlist] Twitch EventSub reconnect failed.', error);
        this.onDebug({ event: 'eventsub-reconnect-failed', error: error.message, reconnectAttempt: this.reconnectAttempts });
        this.scheduleReconnect();
      }
    }, wait);
  }

  stop() {
    this.stopped = true;
    this.timers.clearTimeout(this.reconnectTimer);
    this.timers.clearInterval(this.keepaliveTimer);
    this.reconnectTimer = null;
    this.keepaliveTimer = null;
    if (this.socket && this.socket.readyState < 2) this.socket.close(1000, 'Controller stopped');
    if (this.oldSocket && this.oldSocket.readyState < 2) this.oldSocket.close(1000, 'Controller stopped');
    this.socket = null;
    this.oldSocket = null;
    this.sessionId = null;
    this.subscribedSessionId = null;
  }
}
