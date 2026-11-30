import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStorage, QueueStore } from '../src/lib/queue-store.js';
import { PlaybackCoordinator } from '../src/playback/coordinator.js';

const playlistUri = 'invidious:playlist:playlist1';
const deviceId = 'device-1';
const tracks = ['a', 'b', 'c', 'd'].map(id => ({
  id,
  uri: 'youtube:video:' + id,
  name: id.toUpperCase(),
  duration_ms: 180000,
  durationMs: 180000
}));

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

class FakeInvidious {
  constructor() {
    this.current = {
      device: { id: deviceId },
      context: { type: 'playlist', uri: playlistUri },
      item: tracks[0],
      is_playing: true,
      shuffle_state: false,
      repeat_state: 'off',
      progress_ms: 12000
    };
    this.played = [];
    this.restored = [];
  }
  async getPlaybackState() { return clone(this.current); }
  async getPlaylistItems() { return tracks; }
  async getQueue() { return tracks.slice(1); }
  async playTrack(uri, targetDevice) {
    this.played.push({ uri, targetDevice });
    const item = tracks.find(track => track.uri === uri) || { uri, id: uri.split(':').at(-1), duration_ms: 180000 };
    this.current = {
      device: { id: targetDevice },
      context: null,
      item,
      is_playing: true,
      shuffle_state: this.current.shuffle_state ?? false,
      repeat_state: this.current.repeat_state ?? 'off',
      progress_ms: 0
    };
  }
  async playPlaylistAt(uri, offset, targetDevice) {
    this.restored.push({ uri, offset, targetDevice });
    this.current = {
      device: { id: targetDevice },
      context: { type: 'playlist', uri },
      item: tracks[offset],
      is_playing: true,
      shuffle_state: this.current.shuffle_state ?? false,
      repeat_state: this.current.repeat_state ?? 'off',
      progress_ms: 0
    };
  }
}

function createCoordinatorWithInvidious() {
  const provider = new FakeInvidious();
  const store = new QueueStore(new MemoryStorage());
  const timers = { setInterval: () => 1, clearInterval: () => {} };
  const logger = { info() {}, warn() {}, error() {} };
  const coordinator = new PlaybackCoordinator({
    provider: provider, store, playlistUri, playlistId: 'playlist1', deviceId, timers, logger
  });
  return { coordinator, provider, store };
}

test('assertReady allows headless startup without an active Invidious player or configured playlist', async () => {
  const provider = new FakeInvidious();
  provider.current = null;
  const store = new QueueStore(new MemoryStorage());
  const coordinator = new PlaybackCoordinator({
    provider: provider, store, playlistUri: '', playlistId: '',
    timers: { setInterval: () => 1, clearInterval: () => {} },
    logger: { info() {}, warn() {}, error() {} }
  });

  const ready = await coordinator.assertReady();
  assert.deepEqual(ready, {
    deviceId: null,
    playlistId: null,
    playlistTrackCount: 0,
    waitingForPlayer: true
  });

  await coordinator.start();
  assert.equal(coordinator.started, true);
  coordinator.stop();
});

test('assertReady treats a 403 player-state response as idle only when no Connect device is active', async () => {
  const { coordinator, provider } = createCoordinatorWithInvidious();
  const error = new Error('Invidious API /me/player failed (HTTP 403): no active player');
  error.status = 403;
  provider.getPlaybackState = async () => { throw error; };
  provider.getDevices = async () => [{ id: deviceId, is_active: false }];

  const ready = await coordinator.assertReady();
  assert.equal(ready.waitingForPlayer, true);
  assert.equal(ready.playlistId, 'playlist1');

  provider.getDevices = async () => [{ id: deviceId, is_active: true }];
  await assert.rejects(coordinator.assertReady(), /no active player/);
});

test('assertReady requires an active player and a loaded playlist', async () => {
  const { coordinator, provider } = createCoordinatorWithInvidious();
  const ready = await coordinator.assertReady();
  assert.deepEqual(ready, {
    deviceId,
    playlistId: 'playlist1',
    playlistTrackCount: tracks.length,
    waitingForPlayer: false
  });

  provider.current.device.id = 'wrong-device';
  await assert.rejects(coordinator.assertReady(), /different device/);

  provider.current.device.id = deviceId;
  provider.current.is_playing = false;
  await assert.rejects(coordinator.assertReady(), /Start the playlist/);

  provider.current.is_playing = true;
  provider.getPlaylistItems = async () => [];
  await assert.rejects(coordinator.assertReady(), /loaded no tracks/);
});

function createCoordinator(options = {}) {
  const { autoAdvanceToNextTrack = true, ...coordinatorOptions } = options;
  const provider = new FakeInvidious();
  const store = new QueueStore(new MemoryStorage());
  const timers = { setInterval: () => 1, clearInterval: () => {} };
  const logger = { info() {}, warn() {}, error() {} };
  const coordinator = new PlaybackCoordinator({
    provider: provider, store, playlistUri, playlistId: 'playlist1', timers, logger, ...coordinatorOptions
  });
  // Most legacy coordinator tests exercise request playback after a natural
  // playlist boundary. Model that boundary explicitly rather than making
  // enqueue interrupt the currently playing track.
  const enqueue = coordinator.enqueue.bind(coordinator);
  coordinator.enqueue = async item => {
    const accepted = await enqueue(item);
    const state = store.get();
    if (autoAdvanceToNextTrack && state.mode === 'waiting-for-playlist' && state.snapshot?.nextTrackUri) {
      const nextTrack = tracks.find(track => track.uri === state.snapshot.nextTrackUri);
      if (nextTrack) {
        provider.current = {
          device: { id: deviceId },
          context: { type: 'playlist', uri: playlistUri },
          item: nextTrack,
          is_playing: true,
          shuffle_state: provider.current.shuffle_state ?? false,
          repeat_state: provider.current.repeat_state ?? 'off',
          progress_ms: 100
        };
        coordinator.started = true;
        try {
          await coordinator.poll();
        } finally {
          coordinator.started = false;
        }
      }
    }
    return accepted;
  };
  return { provider, store, coordinator };
}

const request = (id, track, requester = 'viewer') => ({
  id,
  uri: track.uri,
  title: track.name,
  artists: ['Artist'],
  durationMs: track.duration_ms,
  isrc: track.isrc || null,
  requester,
  queuedAt: Date.now()
});

test('discovers the broadcaster active playlist when no playlist is configured', async () => {
  const provider = new FakeInvidious();
  const store = new QueueStore(new MemoryStorage());
  const coordinator = new PlaybackCoordinator({
    provider: provider, store, playlistUri: '', playlistId: '',
    timers: { setInterval: () => 1, clearInterval: () => {} },
    logger: { info() {}, warn() {}, error() {} }
  });

  await coordinator.enqueue(request('discover-active-playlist', tracks[2]));

  assert.equal(coordinator.playlistId, 'playlist1');
  assert.equal(coordinator.playlistUri, playlistUri);
  assert.equal(store.get().mode, 'waiting-for-playlist');
  assert.equal(store.get().snapshot.playlistUri, playlistUri);
  assert.equal(store.get().snapshot.nextTrackUri, tracks[1].uri);
  assert.deepEqual(provider.played, []);
});

test('waits for the current playlist track to finish before starting the request FIFO', async () => {
  const { provider, store, coordinator } = createCoordinator({ autoAdvanceToNextTrack: false });
  const originalTrack = clone(provider.current.item);

  await coordinator.enqueue(request('wait-for-natural-end', tracks[2]));
  await coordinator.enqueue(request('second-waiting-request', tracks[3]));

  assert.equal(store.get().mode, 'waiting-for-playlist');
  assert.equal(store.get().active, null);
  assert.deepEqual(store.get().pending.map(item => item.id), ['wait-for-natural-end', 'second-waiting-request']);
  assert.deepEqual(provider.played, []);
  assert.equal(provider.current.item.uri, originalTrack.uri);
  assert.equal(provider.current.context.uri, playlistUri);

  // Invidious naturally advances to the saved next playlist item.
  provider.current = {
    ...provider.current,
    item: tracks[1],
    progress_ms: 100,
    is_playing: true
  };
  coordinator.started = true;
  await coordinator.poll();
  coordinator.started = false;

  assert.equal(store.get().mode, 'playing-request');
  assert.equal(store.get().active.id, 'wait-for-natural-end');
  assert.deepEqual(store.get().pending.map(item => item.id), ['second-waiting-request']);
  assert.deepEqual(provider.played.map(item => item.uri), [tracks[2].uri]);

  await coordinator.skip();
  assert.equal(store.get().active.id, 'second-waiting-request');
  assert.deepEqual(provider.played.map(item => item.uri), [tracks[2].uri, tracks[3].uri]);
  await coordinator.skip();
  assert.deepEqual(provider.restored, [{ uri: playlistUri, offset: 1, targetDevice: deviceId }]);
  assert.equal(provider.current.item.uri, tracks[1].uri);
});

test('waits for a duplicate current track URI to advance to its next playlist occurrence', async () => {
  const { provider, store, coordinator } = createCoordinator({ autoAdvanceToNextTrack: false });
  provider.getPlaylistItems = async () => [tracks[0], tracks[0], tracks[1], tracks[2]];
  provider.getQueue = async () => [tracks[0], tracks[1], tracks[2]];

  await coordinator.enqueue(request('duplicate-boundary', tracks[3]));
  assert.equal(store.get().mode, 'waiting-for-playlist');
  assert.equal(store.get().snapshot.nextTrackUri, tracks[0].uri);
  assert.deepEqual(provider.played, []);

  // The same URI is now the next occurrence, and its upcoming queue begins
  // with the track after that duplicate.
  provider.current = { ...provider.current, progress_ms: 100 };
  provider.getQueue = async () => [tracks[1], tracks[2]];
  coordinator.started = true;
  await coordinator.poll();
  coordinator.started = false;

  assert.equal(store.get().mode, 'playing-request');
  assert.equal(store.get().active.id, 'duplicate-boundary');
  assert.deepEqual(provider.played.map(item => item.uri), [tracks[3].uri]);
});

test('plays viewer requests FIFO ahead of the saved playlist continuation', async () => {
  const { provider, store, coordinator } = createCoordinator();
  await coordinator.enqueue(request('request-1', { ...tracks[2], name: 'X' }));
  await coordinator.enqueue(request('request-2', { ...tracks[3], name: 'Y' }));

  assert.equal(store.get().active.id, 'request-1');
  assert.deepEqual(store.get().pending.map(item => item.id), ['request-2']);
  assert.deepEqual(provider.played.map(item => item.uri), [tracks[2].uri]);

  assert.equal(await coordinator.skip(), true);
  assert.equal(store.get().active.id, 'request-2');
  assert.deepEqual(provider.played.map(item => item.uri), [tracks[2].uri, tracks[3].uri]);

  assert.equal(await coordinator.skip(), true);
  assert.equal(store.get().active, null);
  assert.equal(store.get().snapshot, null);
  assert.deepEqual(provider.restored, [{ uri: playlistUri, offset: 1, targetDevice: deviceId }]);
  assert.equal(provider.current.item.uri, tracks[1].uri);
});


test('does not dispatch a pending request without an explicit completion or skip transition', async () => {
  const { provider, store, coordinator } = createCoordinator();
  await coordinator.enqueue(request('request-x', tracks[2]));

  store.update(state => {
    state.pending.push(request('request-y', tracks[3]));
    state.active = null;
    // Simulate an inconsistent state where the active request was cleared
    // without recording a skip/completion transition.
  });

  await coordinator.pump();

  assert.deepEqual(provider.played.map(item => item.uri), [tracks[2].uri]);
  assert.equal(store.get().mode, 'playing-request');
  assert.equal(store.get().pending[0].id, 'request-y');
});

test('restores the playlist URI captured in the snapshot even if the coordinator default changes', async () => {
  const { provider, store, coordinator } = createCoordinator();
  await coordinator.enqueue(request('request-x', tracks[2]));

  coordinator.playlistUri = 'invidious:playlist:challenge-run';
  assert.equal(await coordinator.skip(), true);

  assert.deepEqual(provider.restored, [{ uri: playlistUri, offset: 1, targetDevice: deviceId }]);
  assert.equal(store.get().snapshot, null);
});

test('restores the playlist after skipping a request that Invidious played through an ISRC relink', async () => {
  const { provider, store, coordinator } = createCoordinator();
  const requestedUri = 'youtube:video:requested-track-id';
  const playableUri = 'youtube:video:market-playable-track-id';
  const requestedIsrc = 'USRC17607839';
  const relinkedRequest = {
    id: 'relinked-request',
    uri: requestedUri,
    title: 'Relinked request',
    durationMs: 180000,
    isrc: requestedIsrc,
    requester: 'viewer',
    queuedAt: Date.now()
  };

  provider.playTrack = async (uri, targetDevice) => {
    provider.played.push({ uri, targetDevice });
    provider.current = {
      device: { id: targetDevice },
      context: null,
      item: { uri: playableUri, name: 'Relinked request', duration_ms: 180000 },
      is_playing: true,
      progress_ms: 0
    };
  };
  provider.getTrack = async uri => {
    assert.equal(uri, playableUri);
    return { uri: playableUri, isrc: requestedIsrc };
  };

  await coordinator.enqueue(relinkedRequest);

  assert.equal(store.get().active.id, relinkedRequest.id);
  assert.equal(store.get().active.lastPlaybackUri, playableUri);
  assert.equal(await coordinator.skip(), true);
  assert.equal(store.get().mode, 'idle');
  assert.equal(store.get().active, null);
  assert.equal(store.get().snapshot, null);
  assert.deepEqual(provider.restored, [{ uri: playlistUri, offset: 1, targetDevice: deviceId }]);
  assert.equal(provider.current.item.uri, tracks[1].uri);
});

test('does not confuse a stale playlist-context read with natural completion of the active viewer request', async () => {
  const { provider, store, coordinator } = createCoordinator();
  await coordinator.enqueue(request('request-x', { ...tracks[2], name: 'X' }));
  await coordinator.enqueue(request('request-y', { ...tracks[3], name: 'Y' }));
  coordinator.started = true;

  provider.current = {
    device: { id: deviceId },
    context: { type: 'playlist', uri: playlistUri },
    item: tracks[1],
    is_playing: true,
    shuffle_state: false,
    repeat_state: 'off',
    progress_ms: 0
  };
  await coordinator.poll();

  assert.equal(store.get().active.id, 'request-x');
  assert.deepEqual(store.get().pending.map(item => item.id), ['request-y']);
  assert.deepEqual(provider.played.map(item => item.uri), [tracks[2].uri]);
  assert.equal(provider.restored.length, 0);

  store.update(state => { state.active.lastProgressMs = tracks[2].duration_ms - 2000; });
  await coordinator.poll();

  assert.equal(store.get().active.id, 'request-y');
  assert.deepEqual(store.get().pending, []);
  assert.deepEqual(provider.played.map(item => item.uri), [tracks[2].uri, tracks[3].uri]);
});

test('keeps a viewer request distinct when its URI matches the saved playlist continuation', async () => {
  const { provider, store, coordinator } = createCoordinator();
  await coordinator.enqueue(request('request-same-as-next', { ...tracks[1], name: 'Playlist-next recording' }));
  await coordinator.enqueue(request('request-after', { ...tracks[3], name: 'Y' }));
  coordinator.started = true;

  // Invidious may retain playlist context even while the same recording is
  // playing as a direct viewer request. The active request identity wins
  // until its observed progress establishes natural completion.
  provider.current.context = { type: 'playlist', uri: playlistUri };
  provider.current.progress_ms = 1000;
  await coordinator.poll();

  assert.equal(store.get().active.id, 'request-same-as-next');
  assert.deepEqual(store.get().pending.map(item => item.id), ['request-after']);
  assert.deepEqual(provider.played.map(item => item.uri), [tracks[1].uri]);

  store.update(state => { state.active.lastProgressMs = tracks[1].duration_ms - 2000; });
  provider.current.progress_ms = 0;
  await coordinator.poll();

  assert.equal(store.get().active.id, 'request-after');
  assert.deepEqual(store.get().pending, []);
  assert.deepEqual(provider.played.map(item => item.uri), [tracks[1].uri, tracks[3].uri]);
});

test('serializes a second redemption behind Invidious confirmation of the active request', async () => {
  const { provider, store, coordinator } = createCoordinator();
  let releaseConfirmation;
  let playStarted;
  const started = new Promise(resolve => { playStarted = resolve; });
  const confirmation = new Promise(resolve => { releaseConfirmation = resolve; });
  const originalGetPlaybackState = provider.getPlaybackState.bind(provider);
  let waitingForConfirmation = false;

  provider.playTrack = async (uri, targetDevice) => {
    provider.played.push({ uri, targetDevice });
    provider.current = {
      device: { id: targetDevice },
      context: null,
      item: tracks.find(track => track.uri === uri),
      is_playing: true,
      progress_ms: 0
    };
    waitingForConfirmation = true;
    playStarted();
  };
  provider.getPlaybackState = async () => {
    if (waitingForConfirmation) return confirmation;
    return originalGetPlaybackState();
  };

  const first = coordinator.enqueue(request('request-mozart', tracks[2]));
  await started;
  const second = coordinator.enqueue(request('request-sex-machina', tracks[3]));

  assert.deepEqual(provider.played.map(item => item.uri), [tracks[2].uri]);
  assert.equal(store.get().active.id, 'request-mozart');
  assert.deepEqual(store.get().pending, [], 'the second redemption must not mutate the queue during first-track confirmation');

  releaseConfirmation({
    device: { id: deviceId },
    context: null,
    item: tracks[2],
    is_playing: true,
    progress_ms: 100
  });
  await Promise.all([first, second]);

  assert.equal(store.get().active.id, 'request-mozart');
  assert.deepEqual(store.get().pending.map(item => item.id), ['request-sex-machina']);
  assert.deepEqual(provider.played.map(item => item.uri), [tracks[2].uri]);
});

test('captures the playlist continuation when the current Invidious URI is not in the playlist response', async () => {
  const { provider, store, coordinator } = createCoordinator();
  provider.current.item = { uri: 'youtube:video:provider-relinked-current', duration_ms: 180000 };
  provider.getQueue = async () => tracks.slice(1);

  await coordinator.enqueue(request('relinked-current', { ...tracks[3], name: 'X' }));

  assert.equal(store.get().snapshot.currentTrackUri, 'youtube:video:provider-relinked-current');
  assert.equal(store.get().snapshot.nextOffset, 1);
  assert.equal(store.get().snapshot.nextTrackUri, tracks[1].uri);
  assert.equal(provider.played[0].uri, tracks[3].uri);
});

test('captures the next playable playlist item after unavailable placeholders', async () => {
  const { provider, store, coordinator } = createCoordinator();
  provider.getPlaylistItems = async () => [tracks[0], null, tracks[1], tracks[2]];
  provider.getQueue = async () => [tracks[1], tracks[2]];

  await coordinator.enqueue(request('after-unavailable', { ...tracks[3], name: 'X' }));

  assert.equal(store.get().snapshot.nextOffset, 2);
  assert.equal(store.get().snapshot.nextTrackUri, tracks[1].uri);
  assert.equal(provider.played[0].uri, tracks[3].uri);
});

test('preserves the next shuffled playlist track and shuffle setting across requests', async () => {
  const { provider, store, coordinator } = createCoordinator();
  provider.current.shuffle_state = true;
  provider.getQueue = async () => [tracks[3], tracks[1], tracks[2]];

  await coordinator.enqueue(request('shuffled-request', { ...tracks[2], name: 'X' }));

  assert.equal(store.get().snapshot.nextOffset, 3);
  assert.equal(store.get().snapshot.nextTrackUri, tracks[3].uri);
  assert.equal(provider.current.shuffle_state, true);

  assert.equal(await coordinator.skip(), true);
  assert.deepEqual(provider.restored, [{ uri: playlistUri, offset: 3, targetDevice: deviceId }]);
  assert.equal(provider.current.item.uri, tracks[3].uri);
  assert.equal(provider.current.shuffle_state, true);
});

test('still refuses repeat mode even when shuffle-aware position resolution is available', async () => {
  const { provider, store, coordinator } = createCoordinator();
  provider.current.shuffle_state = true;
  provider.current.repeat_state = 'context';

  await assert.rejects(
    coordinator.enqueue(request('repeat-enabled-request', { ...tracks[2], name: 'X' })),
    /Turn Invidious repeat off/
  );
  assert.equal(provider.played.length, 0);
  assert.equal(store.get().active, null);
  assert.equal(store.get().pending[0].id, 'repeat-enabled-request');
});

test('keeps the original next-track offset when Invidious advances before pending requests finish', async () => {
  const { provider, store, coordinator } = createCoordinator();
  await coordinator.enqueue(request('request-1', { ...tracks[2], name: 'X' }));
  await coordinator.enqueue(request('request-2', { ...tracks[3], name: 'Y' }));
  store.update(state => { state.active.lastProgressMs = tracks[2].duration_ms - 2000; });
  coordinator.started = true;

  provider.current = {
    device: { id: deviceId },
    context: { type: 'playlist', uri: playlistUri },
    item: tracks[1],
    is_playing: true,
    shuffle_state: false,
    repeat_state: 'off',
    progress_ms: 0
  };
  await coordinator.poll();

  assert.equal(store.get().active.id, 'request-2');
  assert.equal(store.get().snapshot.nextOffset, 1);
  assert.equal(provider.restored.length, 0);
  assert.equal(provider.played.at(-1).uri, tracks[3].uri);

  await coordinator.skip();
  assert.deepEqual(provider.restored, [{ uri: playlistUri, offset: 1, targetDevice: deviceId }]);
});

test('does not advance a manually paused request', async () => {
  const { provider, store, coordinator } = createCoordinator();
  await coordinator.enqueue(request('request-1', { ...tracks[2], name: 'X' }));
  provider.current.is_playing = false;
  provider.current.progress_ms = 45000;
  coordinator.started = true;

  await coordinator.poll();

  assert.equal(store.get().active.id, 'request-1');
  assert.equal(store.get().mode, 'paused-request');
  assert.equal(provider.restored.length, 0);
});

test('hands control back on an unexpected manual track change and preserves the request', async () => {
  const { provider, store, coordinator } = createCoordinator();
  await coordinator.enqueue(request('request-1', { ...tracks[2], name: 'X' }));
  provider.current = {
    device: { id: deviceId },
    context: null,
    item: { id: 'manual', uri: 'youtube:video:manual', duration_ms: 180000 },
    is_playing: true
  };
  coordinator.started = true;

  await coordinator.poll();

  assert.equal(store.get().mode, 'handoff');
  assert.equal(store.get().active, null);
  assert.deepEqual(store.get().pending.map(item => item.id), ['request-1']);
  assert.equal(provider.restored.length, 0);
});

test('refuses to interrupt a playlist when a manual queue entry precedes its next track', async () => {
  const { provider, store, coordinator } = createCoordinator();
  provider.getQueue = async () => [{ uri: 'youtube:video:manual' }, tracks[1]];
  await assert.rejects(
    coordinator.enqueue(request('request-1', { ...tracks[2], name: 'X' })),
    /does not match/
  );
  assert.equal(provider.played.length, 0);
  assert.equal(store.get().active, null);
  assert.equal(store.get().pending[0].id, 'request-1');
});

test('waits for delayed Invidious playback-state updates after play is accepted', async () => {
  const { provider, coordinator } = createCoordinator({
    playbackConfirmationTimeoutMs: 2000,
    playbackConfirmationPollMs: 100
  });
  const previous = clone(provider.current);
  let reads = 0;
  provider.getPlaybackState = async () => {
    reads += 1;
    if (reads <= 8) return previous;
    return {
      ...previous,
      item: tracks[2],
      is_playing: true,
      progress_ms: 0
    };
  };

  const confirmed = await coordinator.waitForTrack(tracks[2].uri, deviceId);

  assert.equal(confirmed.item.uri, tracks[2].uri);
  assert.ok(reads > 6, 'confirmation should continue beyond the old six-read limit');
});


test('does not confirm a matching Invidious track until playback is actually running', async () => {
  const { coordinator } = createCoordinator({
    playbackConfirmationTimeoutMs: 2000,
    playbackConfirmationPollMs: 100
  });
  const paused = {
    device: { id: deviceId },
    context: null,
    item: tracks[2],
    is_playing: false,
    progress_ms: 0
  };
  let reads = 0;
  coordinator.provider.getPlaybackState = async () => {
    reads += 1;
    return reads <= 3 ? paused : { ...paused, is_playing: true, progress_ms: 100 };
  };

  const confirmed = await coordinator.waitForTrack(tracks[2].uri, deviceId);

  assert.equal(confirmed.is_playing, true);
  assert.ok(reads > 3, 'confirmation must wait until Invidious reports active playback');
});

test('confirms Invidious-relinked playback using the original linked_from URI', async () => {
  const { provider, coordinator } = createCoordinator();
  const requestedUri = tracks[2].uri;
  provider.current = {
    ...provider.current,
    item: {
      ...tracks[3],
      linked_from: {
        id: tracks[2].id,
        uri: requestedUri
      }
    }
  };

  const confirmed = await coordinator.waitForTrack(requestedUri, deviceId);

  assert.equal(confirmed.item.uri, tracks[3].uri);
  assert.equal(confirmed.item.linked_from.uri, requestedUri);
});

test('confirms a relinked Invidious playback URI using matching ISRC when linked_from is absent', async () => {
  const { coordinator } = createCoordinator();
  const requestedIsrc = 'USRC17607839';
  const requestedUri = 'youtube:video:requested-track-id';
  const playableUri = 'youtube:video:market-playable-track-id';
  coordinator.provider.getPlaybackState = async () => ({
    device: { id: deviceId },
    context: null,
    item: {
      uri: playableUri,
      name: 'SEX MACHINA'
    },
    is_playing: true,
    progress_ms: 250
  });
  let metadataLookups = 0;
  coordinator.provider.getTrack = async uri => {
    metadataLookups += 1;
    assert.equal(uri, playableUri);
    return { uri: playableUri, isrc: requestedIsrc };
  };

  const confirmed = await coordinator.waitForTrack(requestedUri, deviceId, {
    expectedIsrc: requestedIsrc
  });

  assert.equal(confirmed.item.uri, playableUri);
  assert.equal(metadataLookups, 1, 'playable track metadata should be resolved once and cached');
});

test('keeps waiting through transient playback-state API errors', async () => {
  const { coordinator } = createCoordinator({
    playbackConfirmationTimeoutMs: 2000,
    playbackConfirmationPollMs: 100
  });
  const previous = clone({
    device: { id: deviceId },
    context: { type: 'playlist', uri: playlistUri },
    item: tracks[0],
    is_playing: true,
    shuffle_state: false,
    repeat_state: 'off',
    progress_ms: 12000
  });
  let reads = 0;
  coordinator.provider.getPlaybackState = async () => {
    reads += 1;
    if (reads <= 2) throw new Error('temporary Invidious player-state outage');
    if (reads <= 5) return null;
    return { ...previous, item: tracks[2], is_playing: true, progress_ms: 0 };
  };

  const confirmed = await coordinator.waitForTrack(tracks[2].uri, deviceId);

  assert.equal(confirmed.item.uri, tracks[2].uri);
  assert.ok(reads > 5);
});

test('hands off instead of retrying when Invidious play cannot be confirmed', async () => {
  const { provider, store, coordinator } = createCoordinator({
    playbackConfirmationTimeoutMs: 1000,
    playbackConfirmationPollMs: 100
  });
  provider.playTrack = async () => {};
  await assert.rejects(
    coordinator.enqueue(request('uncertain-request', { ...tracks[2], name: 'X' })),
    /not confirmed/
  );
  assert.equal(store.get().mode, 'handoff');
  assert.equal(store.get().active, null);
  assert.equal(store.get().snapshot, null);
  assert.deepEqual(store.get().pending.map(item => item.id), ['uncertain-request']);
});


test('does not replay a request when an EventSub redemption is delivered twice', async () => {
  const { provider, store, coordinator } = createCoordinator();
  const duplicate = request('redemption-duplicate', { ...tracks[2], name: 'X' });

  assert.equal(await coordinator.enqueue(duplicate), true);
  assert.equal(await coordinator.enqueue(duplicate), false);

  assert.equal(store.get().active.id, 'redemption-duplicate');
  assert.equal(store.get().pending.length, 0);
  assert.equal(provider.played.length, 1);
});


test('recovers an active request after reload when Invidious still plays that request', async () => {
  const storage = new MemoryStorage();
  const provider = new FakeInvidious();
  const firstStore = new QueueStore(storage);
  const firstCoordinator = new PlaybackCoordinator({
    provider: provider, store: firstStore, playlistUri, playlistId: 'playlist1',
    timers: { setInterval: () => 1, clearInterval() {} },
    logger: { info() {}, warn() {}, error() {} }
  });
  const activeRequest = request('reload-active', { ...tracks[2], name: 'X' });
  await firstCoordinator.enqueue(activeRequest);
  provider.current = {
    device: { id: deviceId }, context: { type: 'playlist', uri: playlistUri },
    item: tracks[1], is_playing: true, shuffle_state: false, repeat_state: 'off', progress_ms: 100
  };
  firstCoordinator.started = true;
  await firstCoordinator.poll();
  firstCoordinator.started = false;
  const reloadedStore = new QueueStore(storage);
  const reloadedCoordinator = new PlaybackCoordinator({
    provider: provider, store: reloadedStore, playlistUri, playlistId: 'playlist1',
    timers: { setInterval: () => 2, clearInterval() {} },
    logger: { info() {}, warn() {}, error() {} }
  });

  await reloadedCoordinator.start();

  assert.equal(reloadedStore.get().active.id, 'reload-active');
  assert.equal(reloadedStore.get().mode, 'playing-request');
  assert.deepEqual(reloadedStore.get().pending, []);
  assert.equal(provider.played.length, 1);
  reloadedCoordinator.stop();
});

test('recovers by advancing to the next viewer request if Invidious already resumed the saved playlist track', async () => {
  const storage = new MemoryStorage();
  const provider = new FakeInvidious();
  const firstStore = new QueueStore(storage);
  const firstCoordinator = new PlaybackCoordinator({
    provider: provider, store: firstStore, playlistUri, playlistId: 'playlist1',
    timers: { setInterval: () => 1, clearInterval() {} },
    logger: { info() {}, warn() {}, error() {} }
  });
  await firstCoordinator.enqueue(request('reload-complete-x', { ...tracks[2], name: 'X' }));
  await firstCoordinator.enqueue(request('reload-pending-y', { ...tracks[3], name: 'Y' }));
  provider.current = {
    device: { id: deviceId },
    context: { type: 'playlist', uri: playlistUri },
    item: tracks[1],
    is_playing: true,
    shuffle_state: false,
    repeat_state: 'off',
    progress_ms: 100
  };
  firstCoordinator.started = true;
  await firstCoordinator.poll();
  firstCoordinator.started = false;
  firstStore.update(state => { state.active.lastProgressMs = tracks[2].duration_ms - 2000; });

  provider.current = {
    device: { id: deviceId },
    context: { type: 'playlist', uri: playlistUri },
    item: tracks[1],
    is_playing: true,
    shuffle_state: false,
    repeat_state: 'off',
    progress_ms: 0
  };

  const reloadedStore = new QueueStore(storage);
  const reloadedCoordinator = new PlaybackCoordinator({
    provider: provider, store: reloadedStore, playlistUri, playlistId: 'playlist1',
    timers: { setInterval: () => 2, clearInterval() {} },
    logger: { info() {}, warn() {}, error() {} }
  });

  await reloadedCoordinator.start();

  assert.equal(reloadedStore.get().active.id, 'reload-pending-y');
  assert.equal(reloadedStore.get().snapshot.nextOffset, 1);
  assert.equal(provider.current.item.uri, tracks[3].uri);
  assert.deepEqual(provider.played.map(item => item.uri), [tracks[2].uri, tracks[3].uri]);
  reloadedCoordinator.stop();
});

test('hands off an active request with no persisted playlist snapshot after reload', async () => {
  const storage = new MemoryStorage();
  const provider = new FakeInvidious();
  const store = new QueueStore(storage);
  store.update(state => {
    state.active = { ...request('missing-snapshot', tracks[2]), lastProgressMs: 0, startedAt: Date.now() };
    state.mode = 'starting';
  });

  const reloadedStore = new QueueStore(storage);
  const coordinator = new PlaybackCoordinator({
    provider: provider, store: reloadedStore, playlistUri, playlistId: 'playlist1',
    timers: { setInterval: () => 1, clearInterval() {} },
    logger: { info() {}, warn() {}, error() {} }
  });

  await coordinator.start();

  assert.equal(reloadedStore.get().mode, 'handoff');
  assert.equal(reloadedStore.get().active, null);
  assert.deepEqual(reloadedStore.get().pending.map(item => item.id), ['missing-snapshot']);
  assert.equal(provider.played.length, 0);
  assert.equal(provider.restored.length, 0);
  coordinator.stop();
});

test('hands off without replay when reload finds an unrelated Invidious track or device', async () => {
  for (const changedDevice of [false, true]) {
    const storage = new MemoryStorage();
    const provider = new FakeInvidious();
    const store = new QueueStore(storage);
    store.update(state => {
      state.active = { ...request('manual-change-' + changedDevice, tracks[2]), lastProgressMs: 0, startedAt: Date.now() };
      state.snapshot = {
        playlistUri,
        deviceId,
        currentTrackUri: tracks[0].uri,
        nextOffset: 1,
        nextTrackUri: tracks[1].uri,
        playlistLength: tracks.length,
        capturedAt: Date.now()
      };
      state.mode = 'playing-request';
    });
    provider.current = {
      device: { id: changedDevice ? 'other-device' : deviceId },
      context: null,
      item: { uri: 'youtube:video:manually-selected', duration_ms: 180000 },
      is_playing: true
    };

    const reloadedStore = new QueueStore(storage);
    const coordinator = new PlaybackCoordinator({
    provider: provider, store: reloadedStore, playlistUri, playlistId: 'playlist1',
      timers: { setInterval: () => 1, clearInterval() {} },
      logger: { info() {}, warn() {}, error() {} }
    });

    await coordinator.start();

    assert.equal(reloadedStore.get().mode, 'handoff');
    assert.equal(reloadedStore.get().active, null);
    assert.equal(reloadedStore.get().pending.length, 1);
    assert.equal(provider.played.length, 0);
    assert.equal(provider.restored.length, 0);
    coordinator.stop();
  }
});

test('restores the exact YouTube playlist video without an ISRC metadata lookup', async () => {
  const { provider, store, coordinator } = createCoordinator();
  const expectedUri = tracks[1].uri;

  provider.getPlaylistItems = async () => [tracks[0], tracks[1], tracks[2], tracks[3]];
  provider.getQueue = async () => [tracks[1], tracks[2], tracks[3]];
  provider.getTrack = async () => {
    throw new Error('YouTube video IDs do not require an ISRC metadata lookup.');
  };
  provider.playPlaylistAt = async (uri, offset, targetDevice) => {
    provider.restored.push({ uri, offset, targetDevice });
    provider.current = {
      device: { id: targetDevice },
      context: { type: 'playlist', uri },
      item: { uri: expectedUri, name: 'Restored YouTube playlist video', duration_ms: 180000 },
      is_playing: true,
      progress_ms: 0
    };
  };

  await coordinator.enqueue(request('request-before-playlist-restore', tracks[2]));

  assert.equal(store.get().snapshot.nextTrackUri, expectedUri);
  assert.equal(store.get().snapshot.nextTrackIsrc, null);
  assert.equal(await coordinator.skip(), true);
  assert.equal(store.get().mode, 'idle');
  assert.equal(store.get().snapshot, null);
  assert.deepEqual(provider.restored, [{ uri: playlistUri, offset: 1, targetDevice: deviceId }]);
  assert.equal(provider.current.item.uri, expectedUri);
});

test('confirms playlist restoration using exact YouTube video IDs and the following playlist item', async () => {
  const { provider, store, coordinator } = createCoordinator();
  const expectedUri = tracks[1].uri;

  provider.getPlaylistItems = async () => [tracks[0], tracks[1], tracks[2], tracks[3]];
  provider.playPlaylistAt = async (uri, offset, targetDevice) => {
    provider.restored.push({ uri, offset, targetDevice });
    provider.current = {
      device: { id: targetDevice },
      context: { type: 'playlist', uri },
      item: { uri: expectedUri, name: 'Restored YouTube video', duration_ms: 180000 },
      is_playing: true,
      progress_ms: 12000
    };
  };
  provider.getQueue = async () => provider.restored.length
    ? [tracks[2], tracks[3]]
    : tracks.slice(1);

  await coordinator.enqueue(request('request-before-exact-video-restore', tracks[3]));

  assert.equal(store.get().snapshot.nextTrackUri, expectedUri);
  assert.equal(store.get().snapshot.nextTrackIsrc, null);
  assert.equal(store.get().snapshot.followingTrackUri, tracks[2].uri);

  assert.equal(await coordinator.skip(), true);
  assert.equal(store.get().mode, 'idle');
  assert.equal(store.get().snapshot, null);
  assert.equal(store.get().active, null);
  assert.deepEqual(provider.restored, [{ uri: playlistUri, offset: 1, targetDevice: deviceId }]);
  assert.equal(provider.current.item.uri, expectedUri);
});


test('matches the active playlist by Invidious ID when its context is reported as a web URL', async () => {
  const { provider, store, coordinator } = createCoordinator({ autoAdvanceToNextTrack: false });
  const playlistUrl = 'https://www.youtube.com/playlist?list=playlist1&si=live-session';
  provider.current.context.uri = playlistUrl;

  await coordinator.enqueue(request('playlist-id-context', tracks[2]));

  assert.equal(store.get().mode, 'waiting-for-playlist');
  assert.equal(store.get().snapshot.playlistUri, playlistUri);
  assert.equal(store.get().snapshot.nextTrackUri, tracks[1].uri);

  provider.current = {
    ...provider.current,
    context: { type: 'playlist', uri: playlistUrl },
    item: tracks[1],
    is_playing: true,
    progress_ms: 100
  };
  coordinator.started = true;
  try {
    await coordinator.poll();
  } finally {
    coordinator.started = false;
  }

  assert.equal(store.get().active.id, 'playlist-id-context');
  assert.equal(store.get().mode, 'playing-request');
  assert.equal(provider.played[0].uri, tracks[2].uri);
});


test('restores any playing track in the same playlist when shuffle selects a different continuation', async () => {
  const { provider, store, coordinator } = createCoordinator({
    playbackConfirmationTimeoutMs: 1000,
    playbackConfirmationPollMs: 100
  });
  provider.current.shuffle_state = true;
  provider.playPlaylistAt = async (uri, offset, targetDevice) => {
    provider.restored.push({ uri, offset, targetDevice });
    // Invidious shuffle is free to resume a different item from the same playlist.
    provider.current = {
      device: { id: targetDevice },
      context: { type: 'playlist', uri },
      item: tracks[3],
      is_playing: true,
      shuffle_state: true,
      repeat_state: 'off',
      progress_ms: 250
    };
  };

  await coordinator.enqueue(request('shuffle-restore', tracks[2]));
  assert.equal(store.get().snapshot.shuffle, true, 'the snapshot must retain the shuffle state captured before requests');
  assert.equal(store.get().active.id, 'shuffle-restore');

  assert.equal(await coordinator.skip(), true);
  assert.deepEqual(provider.restored, [{ uri: playlistUri, offset: 1, targetDevice: deviceId }]);
  assert.equal(provider.current.item.uri, tracks[3].uri);
  assert.equal(provider.current.context.uri, playlistUri);
  assert.equal(provider.current.is_playing, true);
  assert.equal(store.get().mode, 'idle');
  assert.equal(store.get().snapshot, null);
});
