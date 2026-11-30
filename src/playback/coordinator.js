import { SerialExecutor } from '../lib/serial.js';
import { resolveNextPlaylistOffset } from './position.js';

function playlistIdFromUri(uri) {
  const value = String(uri || '');
  const match = value.match(/invidious:playlist:([A-Za-z0-9_-]+)/i);
  if (match) return match[1];
  try {
    const url = new URL(value);
    if (['youtube.com', 'www.youtube.com', 'music.youtube.com'].includes(url.hostname.toLowerCase())) {
      return url.searchParams.get('list') || '';
    }
  } catch {}
  return '';
}

function trackUri(state) {
  // Invidious can play a market-available replacement for the requested track.
  // In that case item.uri is the playable replacement and linked_from.uri is
  // the original URI supplied by the request/playlist.
  return state?.item?.linked_from?.uri || state?.item?.uri || null;
}



export class PlaybackCoordinator {
  constructor({
    provider,
    store,
    playlistUri,
    playlistId,
    deviceId = '',
    pollIntervalMs = 2000,
    playbackConfirmationTimeoutMs = 20000,
    playbackConfirmationPollMs = 400,
    logger = console,
    onError = () => {},
    timers = globalThis
  }) {
    this.provider = provider;
    this.store = store;
    this.playlistUri = playlistUri;
    this.playlistId = playlistId;
    this.configuredDeviceId = deviceId;
    this.pollIntervalMs = pollIntervalMs;
    this.playbackConfirmationTimeoutMs = Math.max(1000, Number(playbackConfirmationTimeoutMs) || 20000);
    this.playbackConfirmationPollMs = Math.max(100, Number(playbackConfirmationPollMs) || 400);
    this.logger = logger;
    this.onError = onError;
    this.timers = timers;
    this.serial = new SerialExecutor();
    this.instanceId = globalThis.crypto?.randomUUID?.() || ('controller-' + Date.now() + '-' + Math.random().toString(16).slice(2));
    this.operationSequence = 0;
    this.trackMetadataCache = new Map();
    this.pollTimer = null;
    this.started = false;
  }

  async start() {
    if (this.started) return;
    this.started = true;
    await this.serial.run(() => this.reconcile());
    this.pollTimer = this.timers.setInterval(() => {
      this.serial.run(() => this.poll()).catch(error => this.logError('Playback poll failed.', error));
    }, this.pollIntervalMs);
  }

  async assertReady() {
    const state = this.store.get();
    let playback = null;

    try {
      playback = await this.provider.getPlaybackState();
    } catch (error) {
      // Some playback providers report 403 when no player is active. Confirm that
      // no player is active before
      // treating that response as an idle player state; preserve other 403s.
      if (error.status !== 403 || typeof this.provider.getDevices !== 'function') throw error;
      const devices = await this.provider.getDevices();
      if (devices.some(device => device?.is_active)) throw error;
      playback = null;
    }

    const hasActivePlayer = Boolean(playback?.device?.id);
    if (!hasActivePlayer) {
      // A headless OBS controller must be allowed to start before Invidious is
      // opened. The first request will capture the playlist/device once a
      // player becomes active; pending requests remain queued in the meantime.
      const playlistId = this.playlistId || playlistIdFromUri(state.snapshot?.playlistUri);
      let playlistTrackCount = 0;
      if (playlistId) {
        const playlistTracks = await this.provider.getPlaylistItems(playlistId);
        if (!Array.isArray(playlistTracks) || playlistTracks.length === 0) {
          throw new Error('The Invidious playlist loaded no tracks and is not ready to receive requests.');
        }
        playlistTrackCount = playlistTracks.length;
      }
      return {
        deviceId: this.configuredDeviceId || null,
        playlistId: playlistId || null,
        playlistTrackCount,
        waitingForPlayer: true
      };
    }

    if (!playback.is_playing) {
      throw new Error('Invidious has an active player, but it is paused. Start the playlist before accepting requests.');
    }

    const expectedDeviceId = state.snapshot?.deviceId || this.configuredDeviceId || playback.device.id;
    if (playback.device.id !== expectedDeviceId) {
      throw new Error('Invidious playback is active on a different device than the controller is configured to use.');
    }

    const playlistId = this.playlistId || playlistIdFromUri(state.snapshot?.playlistUri) || playlistIdFromUri(playback.context?.uri);
    if (playlistId && !this.playlistId) {
      this.playlistId = playlistId;
      this.playlistUri = 'invidious:playlist:' + playlistId;
    }
    if (!playlistId) {
      throw new Error('No Invidious playlist is loaded. Start the playlist you want to return to after viewer requests.');
    }

    const playlistTracks = await this.provider.getPlaylistItems(playlistId);
    if (!Array.isArray(playlistTracks) || playlistTracks.length === 0) {
      throw new Error('The Invidious playlist loaded no tracks and is not ready to receive requests.');
    }

    if (!state.snapshot) {
      if (!this.matchesPlaylistContext(playback)) {
        throw new Error('The active Invidious player is not playing the configured playlist.');
      }
      if (playback.repeat_state !== 'off') {
        throw new Error('Turn Invidious repeat off before using viewer requests.');
      }
      const currentUri = trackUri(playback);
      if (!currentUri) throw new Error('Invidious did not report the current playlist track.');
      const currentTrackIsLoaded = playlistTracks.some(item =>
        (item?.linked_from?.uri || item?.uri) === currentUri
      );
      if (!currentTrackIsLoaded) {
        throw new Error('The active Invidious track was not found in the loaded playlist.');
      }
    }

    return { deviceId: expectedDeviceId, playlistId, playlistTrackCount: playlistTracks.length, waitingForPlayer: false };
  }

  stop() {
    this.started = false;
    if (this.pollTimer !== null) this.timers.clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  logError(message, error) {
    this.logger.error('[community-playlist] ' + message, error);
    try { this.onError(error, message); } catch (callbackError) {
      this.logger.warn('[community-playlist] Could not report playback error to diagnostics.', callbackError);
    }
    try {
      this.store.update(state => { state.lastError = error.message; });
    } catch (storageError) {
      this.logger.error('[community-playlist] Could not persist playback error.', storageError);
    }
  }

  async enqueue(request) {
    const operationId = ++this.operationSequence;
    this.logger.info('[community-playlist] Queue enqueue requested.', {
      controllerInstance: this.instanceId,
      operationId,
      requestId: request.id,
      uri: request.uri,
      state: this.queueDiagnosticState()
    });

    // Queue mutation belongs inside the same executor as playback transitions.
    // Otherwise a redemption can change persisted queue state while an earlier
    // play command is still awaiting Invidious confirmation.
    return this.serial.run(async () => {
      if (this.store.containsRequest(request.id)) {
        this.logger.info('[community-playlist] Duplicate queue request ignored.', {
          controllerInstance: this.instanceId, operationId, requestId: request.id
        });
        return false;
      }
      const accepted = this.store.enqueue(request);
      if (!accepted) throw new Error('The request queue is full. The redemption was not queued.');
      await this.pump();
      this.logger.info('[community-playlist] Queue enqueue completed.', {
        controllerInstance: this.instanceId, operationId, requestId: request.id,
        state: this.queueDiagnosticState()
      });
      return true;
    });
  }

  queueDiagnosticState() {
    const state = this.store.get();
    return {
      activeRequestId: state.active?.id || null,
      pendingRequestIds: state.pending.map(item => item.id),
      mode: state.mode
    };
  }

  hasNaturallyCompleted(active) {
    const durationMs = Number(active?.durationMs) || 0;
    const progressMs = Number(active?.lastProgressMs) || 0;
    if (!durationMs) return false;

    // A playlist-context player-state response is not enough to prove that a
    // viewer request ended: Invidious can briefly return a stale playlist item
    // after accepting a direct track play. Require progress observed on the
    // active request to be close to its duration before treating the saved
    // playlist continuation as a natural completion.
    const completionWindowMs = Math.max(5000, this.pollIntervalMs * 2);
    return progressMs >= durationMs - completionWindowMs;
  }

  async getTrackMetadata(uri) {
    if (!this.trackMetadataCache.has(uri)) {
      const lookup = Promise.resolve()
        .then(() => this.provider.getTrack(uri))
        .catch(error => {
          this.logger.warn('[community-playlist] Could not resolve Invidious playable-track metadata.', {
            playableUri: uri, error: error.message
          });
          throw error;
        });
      this.trackMetadataCache.set(uri, lookup);
    }
    return this.trackMetadataCache.get(uri);
  }

  async trackMatchesRequest(state, request) {
    if (!state?.item || !request) return false;
    if (trackUri(state) === request.uri) return true;

    const expectedIsrc = String(request.isrc || '').trim().toUpperCase();
    if (!expectedIsrc) return false;

    // The playback state does not include recording identifiers. Resolve the
    // playable URI through GET /tracks/{id}, and cache the result so polling
    // does not repeatedly hit the metadata endpoint.
    const playableUri = state.item.uri;
    if (!playableUri) return false;
    let playableTrack = null;
    try {
      playableTrack = await this.getTrackMetadata(playableUri);
    } catch {
      return false;
    }
    const observedIsrc = String(playableTrack?.isrc || '').trim().toUpperCase();
    return Boolean(observedIsrc && observedIsrc === expectedIsrc);
  }

  async skip() {
    return this.serial.run(async () => {
      const state = this.store.get();
      const current = await this.provider.getPlaybackState();
      if (!current || !current.device?.id) return false;

      if (!state.active) {
        // A moderator can also skip the broadcaster's ordinary playlist
        // track. Previously this returned false unless a viewer request was
        // active, leaving requests waiting for a natural track boundary.
        if (!['idle', 'waiting-for-playlist'].includes(state.mode) ||
            !this.matchesPlaylistContext(current)) {
          return false;
        }

        const expectedDeviceId = state.snapshot?.deviceId || this.configuredDeviceId || current.device.id;
        if (current.device.id !== expectedDeviceId) {
          this.handoff('Invidious changed playback devices before the playlist skip command could be applied.');
          return false;
        }

        if (state.mode === 'waiting-for-playlist' && state.snapshot) {
          const currentUri = trackUri(current);
          if (currentUri !== state.snapshot.currentTrackUri) {
            // The playlist may have advanced between the chat message and
            // this read. Reconcile that boundary rather than skipping a
            // second track accidentally.
            await this.pollWaitingForPlaylist();
            return true;
          }
        }

        if (typeof this.provider.skipToNext !== 'function') {
          throw new Error('Invidious skip-to-next is unavailable in this client.');
        }
        await this.provider.skipToNext(expectedDeviceId);
        this.logger.info('[community-playlist] Skipped the broadcaster playlist track.', {
          deviceId: expectedDeviceId,
          currentTrackUri: trackUri(current),
          pendingRequestIds: state.pending.map(item => item.id)
        });
        return true;
      }

      if (current.device?.id !== state.snapshot?.deviceId ||
          !(await this.trackMatchesRequest(current, state.active))) {
        this.handoff('Playback changed before the skip command could be applied.');
        return false;
      }

      this.store.update(next => {
        next.lastRequestUri = trackUri(current) || next.active.lastPlaybackUri || next.active.uri;
        next.active = null;
        next.mode = 'skipping';
      });
      await this.pump();
      return true;
    });
  }

  matchesPlaylistContext(playback) {
    if (playback?.context?.type !== 'playlist') return false;
    const contextId = playlistIdFromUri(playback.context.uri);
    if (!contextId || (this.playlistId && contextId !== this.playlistId)) return false;
    if (!this.playlistId) {
      this.playlistId = contextId;
      this.playlistUri = 'invidious:playlist:' + contextId;
    }
    return true;
  }

  async resume() {
    return this.serial.run(async () => {
      const state = this.store.get();
      if (state.mode !== 'handoff') return false;
      const current = await this.provider.getPlaybackState();
      if (!current || !this.matchesPlaylistContext(current) || !current.is_playing) {
        throw new Error('Resume requires the broadcaster\'s active Invidious playlist to be playing again.');
      }
      this.store.update(next => {
        next.mode = 'idle';
        next.active = null;
        next.snapshot = null;
      });
      await this.pump();
      return true;
    });
  }

  async captureSnapshot() {
    const playback = await this.provider.getPlaybackState();
    if (!playback || (!playback.is_playing && !(playback.context?.type === 'playlist' && Number(playback.item?.duration_ms) > 0 && Number(playback.progress_ms) >= Number(playback.item.duration_ms) - 2000))) {
      throw new Error('Start the configured YouTube playlist before accepting requests.');
    }
    if (!playback.device?.id) throw new Error('Invidious did not report an active playback device.');
    const deviceId = this.configuredDeviceId || playback.device.id;
    if (playback.device.id !== deviceId) {
      throw new Error('The configured Invidious device is not the active playback device.');
    }
    if (!this.matchesPlaylistContext(playback)) {
      throw new Error('An Invidious playlist must be the active playback context. Start the playlist you want to return to after viewer requests.');
    }
    if (playback.repeat_state !== 'off') {
      throw new Error('Turn Invidious repeat off before using viewer requests.');
    }
    const currentUri = trackUri(playback);
    if (!currentUri) throw new Error('Invidious did not report the current playlist track.');

    const [playlistTracks, upcoming] = await Promise.all([
      this.provider.getPlaylistItems(this.playlistId),
      this.provider.getQueue()
    ]);
    const playlistEnded = playback.context?.type === 'playlist' && Number(playback.context.index) >= playlistTracks.length;
    const position = playlistEnded
      ? { nextOffset: 0, nextTrackUri: playlistTracks[0]?.uri || null }
      : resolveNextPlaylistOffset({
        playlistTracks,
        currentTrackUri: currentUri,
        upcomingTracks: upcoming,
        shuffle: playback.shuffle_state === true
      });
    const followingTrackUri = upcoming[1]?.uri ||
      playlistTracks.slice(position.nextOffset + 1).find(item => item?.uri)?.uri || null;
    const nextTrackIsrc = null;

    return {
      playlistUri: this.playlistUri,
      deviceId,
      currentTrackUri: currentUri,
      currentTrackProgressMs: Number(playback.progress_ms) || 0,
      currentTrackDurationMs: Number(playback.item?.duration_ms) || 0,
      shuffle: playback.shuffle_state === true,
      nextOffset: position.nextOffset,
      nextTrackUri: position.nextTrackUri,
      nextTrackIsrc,
      followingTrackUri,
      playlistLength: playlistTracks.length,
      capturedAt: Date.now()
    };
  }

  async pump() {
    const state = this.store.get();
    // While waiting for the broadcaster's current playlist track to finish,
    // new redemptions only extend the pending FIFO; they must not interrupt it.
    if (state.mode === 'waiting-for-playlist') return;
    // Dispatch is allowed only at a known queue boundary. If an active request
    // disappears without an explicit skip/completion transition, do not let a
    // later redemption overwrite Invidious playback.
    const dispatchableModes = ['idle', 'request-complete', 'skipping'];
    if (state.active || !dispatchableModes.includes(state.mode)) {
      if (state.pending.length) {
        this.logger.warn('[community-playlist] Pending request dispatch blocked because the queue is not at a confirmed transition boundary.', {
          mode: state.mode,
          activeRequestId: state.active?.id || null,
          pendingRequestIds: state.pending.map(item => item.id)
        });
      }
      return;
    }

    if (!state.pending.length) {
      if (state.snapshot) await this.restorePlaylist();
      else this.store.update(next => { next.mode = 'idle'; });
      return;
    }

    let snapshot = state.snapshot;
    if (!snapshot) {
      snapshot = await this.captureSnapshot();
      this.store.update(next => {
        next.snapshot = snapshot;
        next.mode = 'waiting-for-playlist';
      });
      this.logger.info('[community-playlist] Requests are waiting for the current playlist track to finish naturally.', {
        currentTrackUri: snapshot.currentTrackUri,
        nextTrackUri: snapshot.nextTrackUri,
        pendingRequestIds: this.store.get().pending.map(item => item.id)
      });
      return;
    }

    const request = this.store.get().pending[0];
    this.store.update(next => {
      next.pending.shift();
      next.active = { ...request, lastProgressMs: 0, startedAt: Date.now() };
      next.mode = 'starting';
      next.lastError = null;
    });

    const playAttemptId = this.instanceId + ':' + (++this.operationSequence);
    this.logger.info('[community-playlist] Issuing Invidious play command.', {
      controllerInstance: this.instanceId,
      playAttemptId,
      requestId: request.id,
      uri: request.uri,
      deviceId: snapshot.deviceId,
      state: this.queueDiagnosticState()
    });
    try {
      await this.provider.playTrack(request.uri, snapshot.deviceId);
      this.logger.info('[community-playlist] Invidious accepted play command; beginning playback confirmation.', {
        controllerInstance: this.instanceId, playAttemptId, requestId: request.id
      });
      const confirmed = await this.waitForTrack(request.uri, snapshot.deviceId, { requestId: request.id, playAttemptId, expectedIsrc: request.isrc });
      if (!confirmed) throw new Error('Invidious accepted the play command but the requested track was not confirmed.');
      this.store.update(next => {
        if (next.active?.id === request.id) {
          next.active.lastPlaybackUri = trackUri(confirmed) || request.uri;
          next.active.lastProgressMs = confirmed.progress_ms || 0;
          next.active.durationMs = confirmed.item?.duration_ms || request.durationMs || 0;
          next.mode = 'playing-request';
        }
      });
      this.logger.info('[community-playlist] Playback confirmed.', {
        controllerInstance: this.instanceId, playAttemptId, requestId: request.id,
        uri: request.uri, observedUri: trackUri(confirmed), deviceId: confirmed.device?.id,
        item: confirmed.item?.name || null
      });
      this.logger.info('[community-playlist] Playing request: ' + request.title + ' (' + request.requester + ').');
    } catch (error) {
      this.handoff('Could not confirm whether Invidious started the request. The request was preserved for manual recovery. ' + error.message);
      throw error;
    }
  }

  async waitForTrack(uri, deviceId, context = {}) {
    const {
      requestId = null,
      playAttemptId = null,
      expectedIsrc = null,
      expectedContextUri = null,
      expectedFollowingUri = null,
      allowAnyPlaylistTrack = false
    } = context;
    this.logger.info('[community-playlist] Playback confirmation started.', {
      controllerInstance: this.instanceId, playAttemptId, requestId, expectedUri: uri, deviceId
    });
    const deadline = Date.now() + this.playbackConfirmationTimeoutMs;
    let lastState = null;
    let lastObservedIsrc = null;
    let lastMetadataError = null;
    let lastQueueError = null;
    let nextQueueCheckAt = 0;
    let lastError = null;

    while (Date.now() < deadline) {
      try {
        const state = await this.provider.getPlaybackState();
        if (state?.error) { lastError = new Error(state.error); break; }
        const observedIsrc = state?.item?.external_ids?.isrc || null;
        const matchedByIsrc = Boolean(expectedIsrc && state?.item?.uri !== uri &&
          await this.trackMatchesRequest(state, { uri, isrc: expectedIsrc }));
        if (state?.item?.uri && state.item.uri !== uri) {
          try {
            const metadata = await this.getTrackMetadata(state.item.uri);
            lastObservedIsrc = metadata?.isrc || observedIsrc;
          } catch (error) {
            lastMetadataError = error.message;
          }
        } else {
          lastObservedIsrc = observedIsrc;
        }
        let matchedByFollowingQueue = false;
        if (expectedContextUri && expectedFollowingUri &&
            state?.device?.id === deviceId && this.matchesPlaylistContext(state) &&
            state?.is_playing === true && Date.now() >= nextQueueCheckAt) {
          nextQueueCheckAt = Date.now() + Math.max(1000, this.playbackConfirmationPollMs);
          try {
            const queue = await this.provider.getQueue();
            matchedByFollowingQueue = queue?.[0]?.uri === expectedFollowingUri;
          } catch (error) {
            lastQueueError = error.message;
          }
        }
        const matchedByPlaylistContext = allowAnyPlaylistTrack && Boolean(trackUri(state)) &&
          state?.device?.id === deviceId && this.matchesPlaylistContext(state);
        if (state?.device?.id === deviceId &&
            (trackUri(state) === uri || matchedByIsrc || matchedByFollowingQueue || matchedByPlaylistContext) &&
            state.is_playing === true) {
          this.logger.info('[community-playlist] Playback confirmation matched.', {
            controllerInstance: this.instanceId, playAttemptId, requestId,
            expectedUri: uri, observedUri: trackUri(state), deviceId,
            matchedBy: matchedByPlaylistContext ? 'playlist-context-shuffle-resume' :
              matchedByFollowingQueue ? 'playlist-context-and-following-queue' :
                matchedByIsrc && trackUri(state) !== uri ? 'isrc' : 'uri',
            expectedIsrc, observedIsrc: lastObservedIsrc,
            expectedContextUri, expectedFollowingUri,
            progressMs: state.progress_ms ?? null
          });
          return state;
        }
        lastState = state || null;
      } catch (error) {
        // Invidious can briefly return an unavailable/stale player state after
        // accepting a play command. Keep polling until the bounded deadline.
        lastError = error;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs > 0) {
        await new Promise(resolve => setTimeout(
          resolve,
          Math.min(this.playbackConfirmationPollMs, remainingMs)
        ));
      }
    }

    const observedUri = trackUri(lastState) || 'none';
    const playableUri = lastState?.item?.uri || 'none';
    const observedDevice = lastState?.device?.id || 'none';
    const diagnostic = 'Expected track ' + uri + ' (ISRC ' + String(expectedIsrc || 'unknown') + ') on device ' + deviceId +
      '; last observed track ' + observedUri + ' (playable URI ' + playableUri +
      ') on device ' + observedDevice +
      '; observed_isrc=' + String(lastObservedIsrc || lastState?.item?.external_ids?.isrc || 'unresolved') +
      '; observed_metadata_error=' + String(lastMetadataError || 'none') +
      '; following_queue_error=' + String(lastQueueError || 'none') +
      '; is_playing=' + String(lastState?.is_playing ?? 'unknown') +
      '; progress_ms=' + String(lastState?.progress_ms ?? 'unknown') +
      '; context=' + String(lastState?.context?.uri || 'none') +
      '; item=' + String(lastState?.item?.name || 'unknown') +
      '; restriction=' + String(lastState?.item?.restrictions?.reason || 'none') + '.' +
      (lastError ? ' Last playback-state API error: ' + lastError.message : '');
    this.logger.warn('[community-playlist] Invidious playback confirmation timed out. ' + diagnostic, {
      controllerInstance: this.instanceId, playAttemptId, requestId,
      expectedUri: uri, deviceId, queueState: this.queueDiagnosticState()
    });
    return null;
  }

  async pollWaitingForPlaylist() {
    const state = this.store.get();
    const snapshot = state.snapshot;
    if (!snapshot || !state.pending.length || state.mode !== 'waiting-for-playlist') return;

    const playback = await this.provider.getPlaybackState();
    if (!playback) return;
    if (playback.error) {
      this.handoff('Invidious audio playback failed while waiting for the playlist: ' + playback.error);
      return;
    }
    if (playback.device?.id !== snapshot.deviceId) {
      this.handoff('Invidious changed playback devices while waiting for the current playlist track to finish.');
      return;
    }

    const snapshotPlaylistUri = snapshot.playlistUri || this.playlistUri;
    if (!this.matchesPlaylistContext(playback)) {
      this.handoff('Invidious playback left the saved playlist before the current track finished. Requests were preserved.');
      return;
    }

    const currentUri = trackUri(playback);
    let sameUriPlaylistAdvance = false;
    if (snapshot.nextTrackUri &&
        snapshot.nextTrackUri === snapshot.currentTrackUri &&
        currentUri === snapshot.currentTrackUri &&
        playback.is_playing === true) {
      // URI equality cannot distinguish consecutive duplicate playlist items.
      // Compare the upcoming item after the candidate next track instead.
      try {
        const queue = await this.provider.getQueue();
        sameUriPlaylistAdvance = (queue?.[0]?.uri || null) === (snapshot.followingTrackUri || null);
      } catch (error) {
        this.logger.warn('[community-playlist] Could not verify a duplicate-track playlist boundary yet.', {
          error: error.message
        });
      }
    }
    const matchesNextTrack = Boolean(snapshot.nextTrackUri && (
      (currentUri === snapshot.nextTrackUri &&
        (currentUri !== snapshot.currentTrackUri || sameUriPlaylistAdvance)) ||
      (currentUri !== snapshot.currentTrackUri &&
        await this.trackMatchesRequest(playback, {
          uri: snapshot.nextTrackUri,
          isrc: snapshot.nextTrackIsrc || null
        }))
    ));
    const skippedUnavailableEntries = playback.context?.type === 'playlist' &&
      Number.isInteger(Number(playback.context.index)) && Number(playback.context.index) > snapshot.nextOffset;
    const naturallyAdvanced = Boolean((matchesNextTrack || skippedUnavailableEntries) && playback.is_playing === true);
    const naturallyEndedAtPlaylistEnd = Boolean(
      (!snapshot.nextTrackUri || skippedUnavailableEntries) &&
      currentUri === snapshot.currentTrackUri &&
      playback.is_playing === false &&
      Number(snapshot.currentTrackDurationMs) > 0 &&
      Number(playback.progress_ms) >= Number(snapshot.currentTrackDurationMs) - 2000
    );
    if (currentUri === snapshot.currentTrackUri && !naturallyEndedAtPlaylistEnd && !sameUriPlaylistAdvance && !skippedUnavailableEntries) return;
    // If Invidious has advanced to the intended next item but it is paused,
    // preserve that position and wait for playback to resume before dispatch.
    if (matchesNextTrack && !playback.is_playing) return;
    if (!naturallyAdvanced && !naturallyEndedAtPlaylistEnd) {
      this.handoff('Invidious moved away from the expected playlist boundary while waiting for the current track to finish. Requests were preserved.');
      return;
    }

    this.logger.info('[community-playlist] The original playlist track finished naturally; starting the queued viewer requests.', {
      previousTrackUri: snapshot.currentTrackUri,
      nextTrackUri: snapshot.nextTrackUri,
      pendingRequestIds: state.pending.map(item => item.id)
    });
    this.store.update(next => { next.mode = 'request-complete'; });
    await this.pump();
  }

  async poll() {
    if (!this.started) return;
    const currentState = this.store.get();
    if (!currentState.active) {
      if (currentState.mode === 'waiting-for-playlist') {
        await this.pollWaitingForPlaylist();
      } else if (currentState.mode !== 'handoff' && currentState.pending.length) {
        await this.pump();
      }
      return;
    }

    const playback = await this.provider.getPlaybackState();
    const state = this.store.get();
    const active = state.active;
    const snapshot = state.snapshot;
    if (!active || !snapshot) return;
    if (playback?.error) {
      this.handoff('Invidious audio playback failed during a viewer request: ' + playback.error);
      return;
    }

    if (!playback) {
      const duration = Number(active.durationMs) || 0;
      if (duration > 0 && active.lastProgressMs >= duration - 2000) {
        await this.completeActive();
      }
      return;
    }

    if (playback.device?.id !== snapshot.deviceId) {
      this.handoff('Invidious changed playback devices; the controller stopped controlling playback.');
      return;
    }

    const currentUri = trackUri(playback);
    const returnedToPlaylist = snapshot.nextTrackUri &&
      currentUri === snapshot.nextTrackUri &&
      this.matchesPlaylistContext(playback);
    const matchesActiveRequest = await this.trackMatchesRequest(playback, active);

    // A viewer may request the same recording that is next in the playlist.
    // If Invidious still reports that recording as the active item but progress
    // has not reached its end, keep it classified as the viewer request rather
    // than mistaking its matching URI/context for a playlist handoff.
    if (returnedToPlaylist && !(matchesActiveRequest && !this.hasNaturallyCompleted(active))) {
      if (!this.hasNaturallyCompleted(active)) {
        const staleReadGraceMs = Math.max(10000, this.pollIntervalMs * 3);
        if (Date.now() - (Number(active.startedAt) || Date.now()) <= staleReadGraceMs) {
          this.logger.warn('[community-playlist] Ignoring a playlist-state read that does not prove the active viewer request completed naturally.', {
            requestId: active.id,
            lastProgressMs: active.lastProgressMs || 0,
            durationMs: active.durationMs || 0
          });
          return;
        }
        this.handoff('Invidious left the active viewer request before its natural completion could be confirmed. Remaining requests were preserved.');
        return;
      }

      const hasPending = state.pending.length > 0;
      this.logger.info('[community-playlist] Active viewer request completed; Invidious returned to the expected playlist continuation.');
      this.store.update(next => {
        next.lastRequestUri = next.active.lastPlaybackUri || next.active.uri;
        next.active = null;
        if (!hasPending) next.snapshot = null;
        next.mode = 'request-complete';
      });
      await this.pump();
      return;
    }

    if (matchesActiveRequest) {
      const progress = Number(playback.progress_ms) || 0;
      const duration = Number(playback.item?.duration_ms) || active.durationMs || 0;
      this.store.update(next => {
        if (!next.active || next.active.id !== active.id) return;
        next.active.lastPlaybackUri = currentUri || next.active.lastPlaybackUri || next.active.uri;
        next.active.lastProgressMs = Math.max(next.active.lastProgressMs || 0, progress);
        next.active.durationMs = duration;
        next.mode = playback.is_playing ? 'playing-request' : 'paused-request';
      });
      if (!playback.is_playing && duration > 0 && progress >= duration - 2000) {
        await this.completeActive();
      }
      return;
    }

    this.handoff('Invidious playback changed outside the request controller. Remaining requests were preserved.');
  }

  async completeActive() {
    this.store.update(state => {
      state.lastRequestUri = state.active?.lastPlaybackUri || state.active?.uri || state.lastRequestUri;
      state.active = null;
      state.mode = 'request-complete';
    });
    await this.pump();
  }

  async restorePlaylist() {
    const state = this.store.get();
    const snapshot = state.snapshot;
    if (!snapshot) return;

    const playlistItems = await this.provider.getPlaylistItems(this.playlistId);
    const restartAtBeginning = snapshot.nextOffset >= snapshot.playlistLength;
    const restoreOffset = restartAtBeginning ? 0 : snapshot.nextOffset;
    const restoreTrackUri = restartAtBeginning ? playlistItems[0]?.uri : snapshot.nextTrackUri;
    const followingTrackUri = restartAtBeginning ? playlistItems[1]?.uri || null : snapshot.followingTrackUri || null;
    if (!restoreTrackUri) {
      this.store.update(next => { next.snapshot = null; next.mode = 'idle'; });
      return;
    }

    const playback = await this.provider.getPlaybackState();
    if (playback && playback.device?.id !== snapshot.deviceId) {
      this.handoff('Invidious changed playback devices before playlist restoration.');
      return;
    }
    const currentUri = trackUri(playback);
    const allowedRequestUri = state.active?.lastPlaybackUri || state.active?.uri || state.lastRequestUri;
    if (currentUri && currentUri !== allowedRequestUri && currentUri !== restoreTrackUri && currentUri !== snapshot.nextTrackUri) {
      this.handoff('Playback changed manually before playlist restoration; leaving it untouched.');
      return;
    }
    const snapshotPlaylistUri = snapshot.playlistUri || this.playlistUri;
    if (currentUri === restoreTrackUri && this.matchesPlaylistContext(playback)) {
      this.store.update(next => {
        next.snapshot = null;
        next.mode = 'idle';
      });
      return;
    }

    try {
      await this.provider.playPlaylistAt(snapshotPlaylistUri, restoreOffset, snapshot.deviceId);
    } catch (error) {
      if (![400, 403, 404, 422].includes(Number(error.status)) || typeof this.provider.advancePlaylist !== 'function') throw error;
      this.provider.currentIndex = restoreOffset - 1;
      this.provider.currentContext = 'playlist';
      await this.provider.advancePlaylist();
    }
    const advancedPastUnavailable = Number(this.provider.currentIndex) > restoreOffset;
    const endedAfterUnavailable = Number(this.provider.currentIndex) >= snapshot.playlistLength;
    const currentPlayback = await this.provider.getPlaybackState();
    if (advancedPastUnavailable && currentPlayback?.context?.type === 'playlist' && currentPlayback.is_playing) {
      this.store.update(next => { next.snapshot = null; next.mode = 'idle'; next.lastError = null; });
      this.logger.info('[community-playlist] Restored playlist after skipping an unavailable video.');
      return;
    }
    if (endedAfterUnavailable && currentPlayback?.context?.type === 'playlist' && !currentPlayback.is_playing) {
      this.store.update(next => { next.snapshot = null; next.mode = 'idle'; next.lastError = null; });
      this.logger.info('[community-playlist] Playlist continuation ended because no later videos were playable.');
      return;
    }
    const restored = await this.waitForTrack(restoreTrackUri, snapshot.deviceId, {
      expectedIsrc: snapshot.nextTrackIsrc || null,
      expectedContextUri: snapshotPlaylistUri,
      expectedFollowingUri: followingTrackUri,
      allowAnyPlaylistTrack: snapshot.shuffle === true
    });
    if (!restored) throw new Error('Invidious did not confirm the expected playlist continuation.');
    this.store.update(next => {
      next.snapshot = null;
      next.mode = 'idle';
      next.lastError = null;
    });
    this.logger.info('[community-playlist] Restored playlist at offset ' + restoreOffset + '.');
  }

  handoff(reason) {
    this.store.update(state => {
      if (state.active) state.pending.unshift(state.active);
      state.active = null;
      state.snapshot = null;
      state.mode = 'handoff';
      state.lastError = reason;
    });
    this.logger.warn('[community-playlist] ' + reason);
  }

  async reconcile() {
    const state = this.store.get();
    if (!this.playlistId && state.snapshot?.playlistUri) {
      this.playlistId = playlistIdFromUri(state.snapshot.playlistUri);
      if (this.playlistId) this.playlistUri = 'invidious:playlist:' + this.playlistId;
    }
    if (!state.active) {
      if (state.snapshot && state.mode === 'waiting-for-playlist' && state.pending.length) {
        // A restart must preserve the wait rather than discard the captured
        // playlist position or begin requests by interrupting the current item.
        await this.pollWaitingForPlaylist();
        return;
      }
      if (state.snapshot) {
        this.store.update(next => {
          next.snapshot = null;
          next.mode = 'handoff';
          next.lastError = 'A previous session left a playlist snapshot without an active request. Resume the playlist and retry.';
        });
        return;
      }
      if (state.pending.length) {
        await this.pump();
        return;
      }
      return;
    }

    if (!state.snapshot) {
      this.store.update(next => {
        next.pending.unshift(next.active);
        next.active = null;
        next.mode = 'handoff';
        next.lastError = 'Recovered an incomplete request without its playlist snapshot. Resume manually before retrying.';
      });
      return;
    }

    const playback = await this.provider.getPlaybackState();
    const returnedToPlaylist = playback?.device?.id === state.snapshot.deviceId &&
      trackUri(playback) === state.snapshot.nextTrackUri &&
      this.matchesPlaylistContext(playback);
    const matchesActiveRequest = playback?.device?.id === state.snapshot.deviceId &&
      await this.trackMatchesRequest(playback, state.active);

    if (matchesActiveRequest && !(returnedToPlaylist && this.hasNaturallyCompleted(state.active))) {
      this.store.update(next => {
        next.active.lastPlaybackUri = trackUri(playback) || next.active.lastPlaybackUri || next.active.uri;
        next.active.lastProgressMs = Math.max(next.active.lastProgressMs || 0, Number(playback.progress_ms) || 0);
        next.active.durationMs = Number(playback.item?.duration_ms) || next.active.durationMs || 0;
        next.mode = playback.is_playing ? 'playing-request' : 'paused-request';
      });
      return;
    }

    if (returnedToPlaylist) {
      if (!this.hasNaturallyCompleted(state.active)) {
        this.handoff('The previous session reached the playlist continuation without persisted evidence that the active viewer request completed naturally. Requests were preserved for manual recovery.');
        return;
      }
      const hasPending = state.pending.length > 0;
      this.store.update(next => {
        next.lastRequestUri = next.active.lastPlaybackUri || next.active.uri;
        next.active = null;
        if (!hasPending) next.snapshot = null;
        next.mode = 'request-complete';
      });
      await this.pump();
      return;
    }

    this.handoff('The previous browser session could not confirm its active request. Requests were preserved for manual recovery.');
  }

  status() {
    const state = this.store.get();
    return {
      mode: state.mode,
      active: state.active ? { title: state.active.title, requester: state.active.requester } : null,
      pending: state.pending.length,
      lastError: state.lastError
    };
  }
}
