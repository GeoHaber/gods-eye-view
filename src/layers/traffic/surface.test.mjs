import test from 'node:test';
import assert from 'node:assert/strict';
import * as C from 'cesium';
import { surfaceViewer } from '../../testSupport/fakeSceneSurface.mjs';
import {
  detailBand,
  loadedSurfaceHeight,
  maxRoadGrade,
  renderedRoadHeight,
  prepareRoadSurfaces,
  reconcileRoadSeamHeights,
  roadSurfaceChunks,
  roadHeightStations,
  stabilizeRoadHeights,
  trafficSurfaceReady,
  trafficSurfaceKey,
  observeTrafficSurface,
} from './surface.js';
const road = (coords) => ({
  coords,
  waypoints: coords.map(() => new C.Cartesian3()),
  segmentDist: coords.slice(1).map(() => 0),
});
test('surface points preserve bends, bound spacing, and split rather than decimate long roads', () => {
  const chunks = roadSurfaceChunks([
    [0, 0],
    [0.2, 0],
    [0.2, 0.1],
  ]);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((c) => c.length <= 80));
  for (const chunk of chunks) {
    let length = 0;
    for (let i = 1; i < chunk.length; i++)
      length +=
        Math.hypot(
          (chunk[i][0] - chunk[i - 1][0]) *
            Math.cos((chunk[i - 1][1] * Math.PI) / 180),
          chunk[i][1] - chunk[i - 1][1],
        ) * 111320;
    assert.ok(
      length <= 600.01,
      'short chunks keep the population budget near the visible road',
    );
  }
  assert.ok(chunks.flat().some((p) => p[0] === 0.2 && p[1] === 0));
  for (const c of chunks)
    for (let i = 1; i < c.length; i++)
      assert.ok(
        Math.hypot(c[i][0] - c[i - 1][0], c[i][1] - c[i - 1][1]) * 111320 <=
          150.01,
      );
});
test('per-vertex mesh heights follow terrain, reject invalid samples, and leave shared cache unmodified', async () => {
  const heights = [100, 200, NaN, 9001, -9001];
  let samples = 0;
  const r = road([
    [0, 0],
    [0.001, 0],
    [0.002, 0],
    [0.003, 0],
    [0.004, 0],
  ]);
  const tileset = { show: true, tilesLoaded: true };
  const scene = {
    globe: { show: false },
    primitives: { length: 1, get: () => tileset },
    sampleHeightSupported: true,
    sampleHeight: () => heights[samples++],
  };
  const viewer = surfaceViewer(scene);
  const ground = {
    cachedGroundFloor: () => 50,
    reportMeshFloorCell: () => assert.fail('raw sample poisoned shared floor'),
  };
  let metrics;
  const prepared = await prepareRoadSurfaces([r], viewer, ground, null, {
    onMetrics: (value) => (metrics = value),
  });
  assert.equal(metrics.sampleCount, 5);
  assert.equal(prepared.pending.length, 1);
  assert.equal(samples, 5);
  const actual = r.waypoints.map((p) =>
    Math.round(C.Cartographic.fromCartesian(p).height),
  );
  assert.deepEqual(actual, [103, 203, 53, 53, 53]);
  tileset.tilesLoaded = false;
  assert.equal(trafficSurfaceReady(viewer), false);
  scene.sampleHeight = () => 75;
  const resumed = await prepareRoadSurfaces([r], viewer, ground);
  assert.equal(
    resumed.ready.length,
    1,
    'other loading tiles do not block a local mesh',
  );
  let picks = 0;
  scene.sampleHeight = () => {
    picks++;
    return 75;
  };
  await prepareRoadSurfaces([r], viewer, ground);
  assert.equal(picks, 0, 'validated coordinate heights survive cache hits');
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(prepareRoadSurfaces([r], viewer, ground, abort.signal), {
    name: 'AbortError',
  });
});
test('visible-globe roads floor each vertex without mesh picks', async () => {
  const r = road([
    [0, 0],
    [0.001, 0],
  ]);
  let calls = 0;
  await prepareRoadSurfaces(
    [r],
    surfaceViewer({
      globe: { show: true, tilesLoaded: true, getHeight: () => ++calls * 100 },
      sampleHeightSupported: true,
      sampleHeight: () => assert.fail('mesh sampled'),
    }),
    { cachedGroundFloor: () => 20 },
  );
  assert.equal(calls, 2);
  assert.deepEqual(
    r.waypoints.map((p) => Math.round(C.Cartographic.fromCartesian(p).height)),
    [103, 203],
  );
});

test('cached heights follow detail and provider; same-detail revisits sample nothing', async () => {
  const r = road([
    [0, 0],
    [0.001, 0],
  ]);
  const tileset = { show: true, tilesLoaded: true };
  let mesh = 40,
    samples = 0;
  const camera = (height) => ({
    positionCartographic: { longitude: 0, latitude: 0, height },
  });
  const scene = {
    globe: { show: false },
    primitives: { length: 1, get: () => tileset },
    sampleHeightSupported: true,
    sampleHeight: () => (samples++, mesh),
    camera: camera(3000),
  };
  const viewer = surfaceViewer(scene);
  const heightAt = () =>
    Math.round(C.Cartographic.fromCartesian(r.waypoints[0]).height);
  // Settled but coarse: sampled from 3 km.
  await prepareRoadSurfaces([r], viewer, null);
  assert.equal(samples, 2);
  assert.equal(heightAt(), 43);
  // Same detail band on a revisit: zero samples.
  await prepareRoadSurfaces([r], viewer, null);
  assert.equal(samples, 2);
  // Zooming out never re-samples a finer height either.
  scene.camera = camera(6000);
  await prepareRoadSurfaces([r], viewer, null);
  assert.equal(samples, 2);
  // Closer view, finer mesh: re-sampled and the waypoint follows it.
  mesh = 47;
  scene.camera = camera(250);
  await prepareRoadSurfaces([r], viewer, null);
  assert.equal(samples, 4);
  assert.equal(heightAt(), 50);
  await prepareRoadSurfaces([r], viewer, null);
  assert.equal(samples, 4, 'the finer sample is now the cached one');
  // A different photoreal tileset (map provider switch) invalidates all,
  // even from a coarser view that would otherwise reuse the finer sample.
  const other = { show: true, tilesLoaded: true };
  scene.primitives.get = () => other;
  scene.camera = camera(3000);
  mesh = 30;
  await prepareRoadSurfaces([r], viewer, null);
  assert.equal(samples, 6);
  assert.equal(heightAt(), 33);
  // A finer sample that fails keeps the coarser measured height.
  scene.camera = camera(250);
  mesh = NaN;
  const kept = await prepareRoadSurfaces([r], viewer, null);
  assert.equal(samples, 8);
  assert.equal(kept.ready.length, 1);
  assert.equal(heightAt(), 33);
});

test('detail bands double with distance and ignore a missing camera', () => {
  assert.equal(detailBand(0, 0, NaN, 0, 0), 0);
  assert.equal(detailBand(0, 0, 150, 0, 0), 0);
  assert.equal(detailBand(0, 0, 250, 0, 0), 1);
  assert.equal(detailBand(0, 0, 3000, 0, 0), 4);
  assert.ok(detailBand(0, 0, 250, 0.02, 0) > detailBand(0, 0, 250, 0, 0));
});

test('a camera jump cannot certify old rendered depth or cache coarse heights as settled', async () => {
  const tileset = { show: true, tilesLoaded: true };
  let height = 20,
    samples = 0;
  const scene = {
    postRender: new C.Event(),
    camera: {
      viewMatrix: C.Matrix4.clone(C.Matrix4.IDENTITY),
      frustum: { projectionMatrix: C.Matrix4.clone(C.Matrix4.IDENTITY) },
    },
    globe: { show: false },
    primitives: { length: 1, get: () => tileset },
    sampleHeightSupported: true,
    sampleHeight: () => (samples++, height),
  };
  const viewer = surfaceViewer(scene);
  assert.equal(trafficSurfaceReady(viewer), false);
  const removeSurfaceObserver = observeTrafficSurface(viewer);
  scene.postRender.raiseEvent();
  assert.equal(trafficSurfaceReady(viewer), true);
  scene.camera.viewMatrix[12] = 100;
  assert.equal(
    trafficSurfaceReady(viewer),
    false,
    'old camera readiness is stale',
  );
  const r = road([
    [0, 0],
    [0.001, 0],
  ]);
  await prepareRoadSurfaces([r], viewer, null);
  assert.equal(r.surfaceSettled, false);
  height = 80;
  scene.postRender.raiseEvent();
  await prepareRoadSurfaces([r], viewer, null);
  assert.equal(samples, 4, 'the first fresh render revalidates coarse heights');
  assert.equal(r.surfaceSettled, true);
  assert.ok(
    Math.abs(C.Cartographic.fromCartesian(r.waypoints[0]).height - 83) < 0.01,
  );
  height = 100;
  await prepareRoadSurfaces([r, r], viewer, null, null, {
    revalidate: true,
  });
  assert.equal(
    samples,
    6,
    'the bounded refinement replaces initially settled coarse samples too',
  );
  removeSurfaceObserver();
  assert.ok(
    Math.abs(C.Cartographic.fromCartesian(r.waypoints[0]).height - 103) < 0.01,
  );
  await prepareRoadSurfaces([r], viewer, null);
  assert.equal(samples, 6, 'ordinary same-band revisits still reuse the cache');
  await prepareRoadSurfaces([r], viewer, null, null, { revalidate: true });
  assert.equal(
    samples,
    6,
    'already refined same-band coordinates are not sampled twice',
  );
});

test('height stations preserve bends while bounding sample spacing along the road', async () => {
  const coords = Array.from({ length: 31 }, (_, i) => [
    i * 0.0001,
    (i % 2) * 0.00001,
  ]);
  const { indices, distances } = roadHeightStations(coords);
  assert.ok(indices.length <= 4);
  for (let i = 1; i < indices.length; i++)
    assert.ok(distances[indices[i]] - distances[indices[i - 1]] <= 150.001);
  const r = road(coords);
  let picks = 0;
  await prepareRoadSurfaces(
    [r],
    surfaceViewer({
      globe: {
        show: true,
        tilesLoaded: true,
        getHeight: (c) => {
          picks++;
          return C.Math.toDegrees(c.longitude) * 1000;
        },
      },
    }),
    null,
  );
  assert.equal(picks, indices.length);
  for (let i = 0; i < coords.length; i++) {
    const c = C.Cartographic.fromCartesian(r.waypoints[i]);
    assert.ok(Math.abs(C.Math.toDegrees(c.longitude) - coords[i][0]) < 1e-9);
    assert.ok(Math.abs(C.Math.toDegrees(c.latitude) - coords[i][1]) < 1e-9);
    assert.ok(Math.abs(c.height - (coords[i][0] * 1000 + 3)) < 0.01);
  }
});

test('rendered road depth is geographically checked, bounded, and avoids mesh redraws', async (t) => {
  t.mock.method(
    C.SceneTransforms,
    'worldToWindowCoordinates',
    (scene, point, out) => {
      out.x = 100;
      out.y = 100;
      return out;
    },
  );
  const scene = {
    globe: { show: false },
    frameState: {},
    canvas: { clientWidth: 800, clientHeight: 600 },
    pickPositionSupported: true,
    sampleHeightSupported: true,
    pickPosition: () => C.Cartesian3.fromDegrees(-97, 30, 100),
    sampleHeight: () =>
      assert.fail('valid depth must not draw another pick frustum'),
  };
  const viewer = surfaceViewer(scene);
  assert.ok(Math.abs(renderedRoadHeight(viewer, -97, 30, 0) - 100) < 0.001);
  const r = road([
    [-97, 30],
    [-97, 30.000005],
  ]);
  r.waypoints = r.coords.map(([lon, lat]) =>
    C.Cartesian3.fromDegrees(lon, lat, 50),
  );
  const result = await prepareRoadSurfaces([r], viewer, null);
  assert.equal(result.metrics.depthHits, 2);
  assert.equal(result.metrics.sampleCount, 0);
  let calls = 0;
  scene.pickPosition = () => {
    calls++;
    return C.Cartesian3.fromDegrees(-97.001, 30, 150);
  };
  assert.equal(
    renderedRoadHeight(viewer, -97, 30, 0),
    undefined,
    'foreground roof is not the road coordinate',
  );
  assert.equal(calls, 4);
  scene.pickPosition = () => C.Cartesian3.fromDegrees(-97, 30, 10000);
  assert.equal(renderedRoadHeight(viewer, -97, 30, 0), undefined);
  scene.pickPosition = () => {
    throw new Error('depth unavailable');
  };
  assert.equal(renderedRoadHeight(viewer, -97, 30, 0), undefined);
  scene.pickPositionSupported = false;
  scene.pickPosition = () => C.Cartesian3.fromDegrees(-97, 30, 100);
  assert.equal(
    renderedRoadHeight(viewer, -97, 30, 0),
    undefined,
    'no depth pick, no depth height',
  );
});

test('surface keys follow the globe port’s surface identity, building nothing on unchanged frames', (t) => {
  const tiles = [
    { show: true, tilesLoaded: true },
    { show: true, tilesLoaded: false },
  ];
  const scene = {
    globe: { show: false, terrainProvider: {} },
    primitives: {
      get: (i) => tiles[i],
      get length() {
        return tiles.length;
      },
    },
    camera: {
      viewMatrix: C.Matrix4.clone(C.Matrix4.IDENTITY),
      frustum: { projectionMatrix: C.Matrix4.clone(C.Matrix4.IDENTITY) },
    },
    postRender: new C.Event(),
  };
  const viewer = surfaceViewer(scene);
  const first = trafficSurfaceKey(viewer);
  const remove = observeTrafficSurface(viewer);
  const originalMap = Array.prototype.map;
  const originalJoin = Array.prototype.join;
  let maps = 0,
    joins = 0;
  Array.prototype.map = function (...args) {
    maps++;
    return originalMap.apply(this, args);
  };
  Array.prototype.join = function (...args) {
    joins++;
    return originalJoin.apply(this, args);
  };
  try {
    for (let i = 0; i < 1000; i++) {
      scene.postRender.raiseEvent();
      assert.equal(trafficSurfaceKey(viewer), first);
    }
  } finally {
    Array.prototype.map = originalMap;
    Array.prototype.join = originalJoin;
  }
  assert.equal(maps, 0);
  assert.equal(joins, 0);
  tiles[1].show = false;
  const hidden = trafficSurfaceKey(viewer);
  assert.notEqual(hidden, first);
  tiles[1] = { show: true, tilesLoaded: true };
  assert.notEqual(
    trafficSurfaceKey(viewer),
    first,
    'same-count tileset replacement is a new surface',
  );
  scene.globe.show = true;
  const terrain = trafficSurfaceKey(viewer);
  scene.globe.terrainProvider = {};
  assert.notEqual(trafficSurfaceKey(viewer), terrain);
  remove();
  remove();
  assert.equal(scene.postRender.numberOfListeners, 0);
  assert.equal(
    trafficSurfaceReady(viewer),
    false,
    'readiness cannot recreate a subscription',
  );
});

test('the view-height estimate reads terrain under a shown globe, else the drawn surface past the dots', () => {
  const at = { lon: -97.7431, lat: 30.2672 };
  const seen = [];
  const terrain = surfaceViewer({
    globe: { show: true, getHeight: (carto) => (seen.push(carto), 151) },
    // A shown globe wins even where the scene could sample what is drawn.
    sampleHeightSupported: true,
    sampleHeight: () => assert.fail('terrain, not the drawn surface'),
  });
  assert.equal(loadedSurfaceHeight(terrain, at), 151);
  assert.ok(Math.abs(C.Math.toDegrees(seen[0].longitude) - at.lon) < 1e-12);
  // The query port sees through draw sets (the dots among them) itself.
  const tiles = surfaceViewer({
    globe: { show: false },
    sampleHeightSupported: true,
    sampleHeight: () => 188,
  });
  assert.equal(loadedSurfaceHeight(tiles, at), 188);
  assert.equal(
    loadedSurfaceHeight(surfaceViewer({ globe: { show: false } }), at),
    undefined,
  );
  assert.equal(loadedSurfaceHeight(undefined, at), undefined);
});

test('prepareRoadSurfaces yields after each synchronous sampleHeight fallback to avoid drag/zoom stalls', async () => {
  let samples = 0;
  let maxSamplesPerTurn = 0;
  let samplesThisTurn = 0;
  const origSetTimeout = globalThis.setTimeout;
  let yields = 0;
  globalThis.setTimeout = (fn, ms, ...args) => {
    yields++;
    maxSamplesPerTurn = Math.max(maxSamplesPerTurn, samplesThisTurn);
    samplesThisTurn = 0;
    return origSetTimeout(fn, ms, ...args);
  };
  try {
    const scene = {
      globe: { show: false },
      sampleHeightSupported: true,
      sampleHeight: () => {
        samples++;
        samplesThisTurn++;
        return 160;
      },
    };
    const viewer = surfaceViewer(scene);
    const r = road([
      [-97.74, 30.27],
      [-97.737, 30.27],
      [-97.734, 30.27],
    ]);
    const result = await prepareRoadSurfaces([r], viewer, null, null, {
      frameBudgetMs: 1000,
    });
    maxSamplesPerTurn = Math.max(maxSamplesPerTurn, samplesThisTurn);
    assert.equal(result.ready.length, 1);
    assert.ok(samples >= 3);
    assert.equal(
      maxSamplesPerTurn,
      1,
      'must yield between synchronous sampleHeight calls even inside a large frameBudgetMs',
    );
    assert.ok(yields >= 2);
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});

test('stabilizeRoadHeights bridges interior deck drops, holds trailing bay plunges, clamps roof spikes, and preserves hills', () => {
  const distances = [0, 120, 240, 360, 480];
  const indices = [0, 1, 2, 3, 4];

  // Interior coarse-LOD water drop between bridge piers is bridged linearly.
  const bridgeDip = [60, 62, -31, 64, 62];
  const rDip = stabilizeRoadHeights(bridgeDip, indices, distances, 'motorway');
  assert.equal(rDip.changed, true);
  assert.deepEqual(rDip.repaired, [false, false, true, false, false]);
  assert.equal(bridgeDip[2], 63);

  // Trailing Bay Bridge plunge beyond Tower A into open water holds deck height.
  const bayPlunge = [58, 63, -31, -31, -31];
  const rPlunge = stabilizeRoadHeights(
    bayPlunge,
    indices,
    distances,
    'motorway',
  );
  assert.equal(rPlunge.changed, true);
  assert.deepEqual(rPlunge.repaired, [false, false, true, true, true]);
  assert.deepEqual(bayPlunge, [58, 63, 63, 63, 63]);

  // Isolated upward skyscraper roof spike is clamped DOWN, never lifting the street.
  const leadRoof = [120, 15, 15, 14, 15];
  const rLead = stabilizeRoadHeights(leadRoof, indices, distances, 'primary');
  assert.equal(rLead.changed, true);
  assert.equal(leadRoof[0], 15);
  assert.equal(leadRoof[1], 15);

  const midRoof = [15, 16, 115, 18, 19];
  const rMid = stabilizeRoadHeights(midRoof, indices, distances, 'primary');
  assert.equal(rMid.changed, true);
  assert.equal(midRoof[2], 17);

  // Steep SF residential hill (25% grade) and motorway ramp (8% grade) stay untouched.
  const sfHill = [10, 40, 70, 100, 130]; // 30 m / 120 m = 25% < 32% residential cap
  assert.equal(
    stabilizeRoadHeights(sfHill, indices, distances, 'residential').changed,
    false,
  );
  assert.deepEqual(sfHill, [10, 40, 70, 100, 130]);

  const ramp = [10, 19, 28, 37, 46]; // 9 m / 120 m = 7.5% < 14% motorway cap
  assert.equal(
    stabilizeRoadHeights(ramp, indices, distances, 'motorway').changed,
    false,
  );
  assert.equal(maxRoadGrade('motorway'), 0.14);
  assert.equal(maxRoadGrade('residential'), 0.32);
});

test('prepareRoadSurfaces propagates bridge deck across sequential chunks and verifies abrupt oblique depth drops via top-down sampleHeight', async (t) => {
  // Two sequential 240 m motorway chunks sharing the Bay Bridge tower seam at -122.382.
  const chunk0 = {
    ...road([
      [-122.384, 37.795],
      [-122.383, 37.795],
      [-122.382, 37.795],
    ]),
    type: 'motorway',
  };
  const chunk1 = {
    ...road([
      [-122.382, 37.795],
      [-122.381, 37.795],
      [-122.38, 37.795],
    ]),
    type: 'motorway',
  };

  // Coarse distant tileset: chunk0 resolves deck at 60..63 m; chunk1 past tower hits water (-31 m).
  const tileset = { show: true, tilesLoaded: true };
  let coarseMode = true;
  const scene = {
    globe: { show: false },
    primitives: { length: 1, get: () => tileset },
    sampleHeightSupported: true,
    sampleHeight: (carto) => {
      const lon = C.Math.toDegrees(carto.longitude);
      if (!coarseMode) return 64;
      return lon <= -122.3819 ? 63 : -31;
    },
    camera: {
      positionCartographic: { longitude: -2.136, latitude: 0.659, height: 800 },
    },
  };
  const viewer = surfaceViewer(scene);
  const first = await prepareRoadSurfaces([chunk0, chunk1], viewer, null);
  assert.equal(first.ready.length, 2);
  // Every station on chunk1 holds the 63 m deck (+ 3 m DOT_HEIGHT_OFFSET = 66 m) instead of -31 m water.
  for (const wp of chunk1.waypoints) {
    assert.ok(
      Math.abs(C.Cartographic.fromCartesian(wp).height - 66) < 0.5,
      `expected bridge deck ~66m, got ${C.Cartographic.fromCartesian(wp).height}`,
    );
  }
  assert.equal(
    chunk1.surfaceSettled,
    false,
    'repaired distant span remains unsettled so finer tiles upgrade it',
  );

  // Once finer tiles stream in and camera moves closer, real 64 m deck replaces provisional 63 m.
  coarseMode = false;
  scene.camera = {
    positionCartographic: { longitude: -2.136, latitude: 0.659, height: 150 },
  };
  await prepareRoadSurfaces([chunk1], viewer, null);
  assert.ok(
    Math.abs(C.Cartographic.fromCartesian(chunk1.waypoints[2]).height - 67) <
      0.5,
  );

  // Oblique depth hit plunging to water under a deck triggers vertical top-down verification.
  t.mock.method(
    C.SceneTransforms,
    'worldToWindowCoordinates',
    (_scene, _point, out) => {
      out.x = 200;
      out.y = 200;
      return out;
    },
  );
  const deckScene = {
    globe: { show: false },
    frameState: {},
    canvas: { clientWidth: 800, clientHeight: 600 },
    pickPositionSupported: true,
    sampleHeightSupported: true,
    pickPosition: () => C.Cartesian3.fromDegrees(-122.37, 37.79, -31),
    sampleHeight: () => 62,
  };
  let pickCount = 0;
  deckScene.pickPosition = () => {
    pickCount++;
    // Station 0 hits deck (62 m); station 1 oblique pick punches through to water (-31 m).
    return pickCount === 1
      ? C.Cartesian3.fromDegrees(-122.371, 37.79, 62)
      : C.Cartesian3.fromDegrees(-122.37, 37.79, -31);
  };
  const bridge = {
    ...road([
      [-122.371, 37.79],
      [-122.37, 37.79],
    ]),
    type: 'motorway',
  };
  const deckRes = await prepareRoadSurfaces(
    [bridge],
    surfaceViewer(deckScene),
    null,
  );
  assert.equal(deckRes.ready.length, 1);
  assert.equal(
    deckRes.metrics.sampleCount,
    1,
    'abrupt downward depth hit triggers top-down sampleHeight cross-check',
  );
  assert.ok(
    Math.abs(C.Cartographic.fromCartesian(bridge.waypoints[1]).height - 65) <
      0.5,
    'top-down bridge deck wins over oblique under-bridge water hit',
  );
});

test('stabilizeRoadHeights preserves genuine asymmetric hills and valleys within maxGrade', () => {
  const distances = [0, 135, 165];
  const indices = [0, 1, 2];

  // +23.7% up, -30.0% down — both segments within 32% residential grade cap.
  const crest = [0, 32, 23];
  assert.equal(
    stabilizeRoadHeights(crest, indices, distances, 'residential').changed,
    false,
  );
  assert.deepEqual(crest, [0, 32, 23]);

  // Mirrored valley: -23.7% down, +30.0% up — also within 32% cap.
  const valley = [32, 0, 9];
  assert.equal(
    stabilizeRoadHeights(valley, indices, distances, 'residential').changed,
    false,
  );
  assert.deepEqual(valley, [32, 0, 9]);
});

test('prepareRoadSurfaces guards against roof-lift on revalidation, reversed chunk order, uphill false picks, and overhead canopies', async (t) => {
  // 1) Revalidation of [120, 15, 15] must NEVER promote the provisional cached endpoint into a roof-lifting anchor.
  const roofTileset = { show: true, tilesLoaded: true };
  const roofScene = {
    globe: { show: false },
    primitives: { length: 1, get: () => roofTileset },
    sampleHeightSupported: true,
    sampleHeight: (carto) =>
      C.Math.toDegrees(carto.longitude) < -122.4055 ? 120 : 15,
    camera: {
      positionCartographic: { longitude: -2.136, latitude: 0.659, height: 200 },
    },
  };
  const roofViewer = surfaceViewer(roofScene);
  const street = {
    ...road([
      [-122.406, 37.79],
      [-122.405, 37.79],
      [-122.404, 37.79],
    ]),
    type: 'primary',
  };
  await prepareRoadSurfaces([street], roofViewer, null);
  for (const wp of street.waypoints) {
    assert.ok(Math.abs(C.Cartographic.fromCartesian(wp).height - 18) < 0.5);
  }
  await prepareRoadSurfaces([street], roofViewer, null, null, {
    revalidate: true,
  });
  for (const wp of street.waypoints) {
    assert.ok(
      Math.abs(C.Cartographic.fromCartesian(wp).height - 18) < 0.5,
      `revalidation must keep street at ~18 m, got ${C.Cartographic.fromCartesian(wp).height}`,
    );
  }

  // 2) Reversed chunk order [waterChunk, deckChunk] must reconcile both chunks to the deck without a seam discontinuity.
  const deckChunk = {
    ...road([
      [-122.384, 37.795],
      [-122.383, 37.795],
      [-122.382, 37.795],
    ]),
    type: 'motorway',
  };
  const waterChunk = {
    ...road([
      [-122.382, 37.795],
      [-122.381, 37.795],
      [-122.38, 37.795],
    ]),
    type: 'motorway',
  };
  let seamSamples = 0;
  const revViewer = surfaceViewer({
    globe: { show: false },
    primitives: { length: 1, get: () => roofTileset },
    sampleHeightSupported: true,
    sampleHeight: (carto) => {
      const lon = C.Math.toDegrees(carto.longitude);
      if (lon < -122.3825) return lon < -122.3835 ? 60 : 62;
      if (Math.abs(lon - -122.382) < 1e-4) {
        // First query (waterChunk) misses deck (-31); second query (deckChunk) resolves deck (63).
        seamSamples++;
        return seamSamples === 1 ? -31 : 63;
      }
      return -31;
    },
    camera: {
      positionCartographic: { longitude: -2.136, latitude: 0.659, height: 800 },
    },
  });
  await prepareRoadSurfaces([waterChunk, deckChunk], revViewer, null);
  for (const wp of waterChunk.waypoints) {
    assert.ok(
      Math.abs(C.Cartographic.fromCartesian(wp).height - 66) < 0.5,
      `reversed waterChunk must match deck ~66 m, got ${C.Cartographic.fromCartesian(wp).height}`,
    );
  }

  // 3) Uphill road with a far pre-cached endpoint must NOT trigger synchronous top-down sampleHeight.
  t.mock.method(
    C.SceneTransforms,
    'worldToWindowCoordinates',
    (_scene, _point, out) => {
      out.x = 200;
      out.y = 200;
      return out;
    },
  );
  const uphillCoords = [
    [-122.42, 37.79],
    [-122.419, 37.79],
    [-122.418, 37.79],
  ];
  const uphillHeights = [0, 8, 16]; // ~9% uphill grade
  let uphillCalls = 0;
  const uphillScene = {
    globe: { show: false },
    frameState: {},
    canvas: { clientWidth: 800, clientHeight: 600 },
    pickPositionSupported: true,
    sampleHeightSupported: true,
    pickPosition: () => {
      const idx = Math.min(uphillCalls++, 1);
      return C.Cartesian3.fromDegrees(
        uphillCoords[idx][0],
        uphillCoords[idx][1],
        uphillHeights[idx],
      );
    },
    sampleHeight: () => 16,
  };
  const uphillViewer = surfaceViewer(uphillScene);
  // Pre-cache only the uphill far endpoint (-122.418) via a tiny seed road.
  await prepareRoadSurfaces(
    [{ ...road([uphillCoords[2], [-122.417, 37.79]]), type: 'primary' }],
    uphillViewer,
    null,
  );
  uphillCalls = 0;
  let extraSamples = 0;
  uphillScene.sampleHeight = () => {
    extraSamples++;
    return 16;
  };
  const uphillRes = await prepareRoadSurfaces(
    [{ ...road(uphillCoords), type: 'primary' }],
    uphillViewer,
    null,
  );
  assert.equal(uphillRes.ready.length, 1);
  assert.equal(
    extraSamples,
    0,
    'far cached uphill endpoint must not trigger spurious synchronous sampleHeight',
  );

  // 4) Overhead canopy/roof (100 m) above a 60 m deck must NOT be accepted over a 0 m oblique drop.
  let canopyPicks = 0;
  const canopyScene = {
    globe: { show: false },
    frameState: {},
    canvas: { clientWidth: 800, clientHeight: 600 },
    pickPositionSupported: true,
    sampleHeightSupported: true,
    pickPosition: () => {
      canopyPicks++;
      return canopyPicks === 1
        ? C.Cartesian3.fromDegrees(-122.361, 37.79, 60)
        : C.Cartesian3.fromDegrees(-122.36, 37.79, 0);
    },
    sampleHeight: () => 100,
  };
  const canopyRoad = {
    ...road([
      [-122.361, 37.79],
      [-122.36, 37.79],
    ]),
    type: 'motorway',
  };
  await prepareRoadSurfaces([canopyRoad], surfaceViewer(canopyScene), null);
  assert.ok(
    C.Cartographic.fromCartesian(canopyRoad.waypoints[1]).height < 10,
    'overhead 100 m canopy must be rejected rather than lifting a 60 m deck to 100 m',
  );
});

test('bridge continuity resists cached roof escalation, overpass bleed, multi-hit dips, long chains, cross-batch seams, 2-station seam climbs, and failed resamples', async () => {
  // A) Two consecutive interior water hits between two measured deck endpoints reconstruct the deck.
  const doubleDip = [63, -31, -31, 63];
  const rDouble = stabilizeRoadHeights(
    doubleDip,
    [0, 1, 2, 3],
    [0, 111, 222, 333],
    'motorway',
  );
  assert.equal(rDouble.changed, true);
  assert.deepEqual(doubleDip, [63, 63, 63, 63]);

  const settledTileset = { show: true, tilesLoaded: true };

  // B) Cached roof hit from a deferred retry [120, 15, missing] -> [120, 15, 15] stays at 18 m,
  // and a 2-station road [120, 15] never escalates to [120, 120] on revisit.
  let missLast = true;
  const retryViewer = surfaceViewer({
    globe: { show: false },
    primitives: { length: 1, get: () => settledTileset },
    sampleHeightSupported: true,
    sampleHeight: (carto) => {
      const lon = C.Math.toDegrees(carto.longitude);
      if (lon < -122.4355) return 120;
      if (lon > -122.4345 && missLast) return undefined;
      return 15;
    },
    camera: {
      positionCartographic: { longitude: -2.136, latitude: 0.659, height: 200 },
    },
  });
  const retryRoad = {
    ...road([
      [-122.436, 37.79],
      [-122.435, 37.79],
      [-122.434, 37.79],
    ]),
    type: 'primary',
  };
  await prepareRoadSurfaces([retryRoad], retryViewer, null);
  assert.equal(retryRoad.surfaceReady, false);
  missLast = false;
  await prepareRoadSurfaces([retryRoad], retryViewer, null);
  for (const wp of retryRoad.waypoints) {
    assert.ok(
      Math.abs(C.Cartographic.fromCartesian(wp).height - 18) < 0.5,
      `retry must clamp cached roof hit to ~18 m, got ${C.Cartographic.fromCartesian(wp).height}`,
    );
  }
  const twoStn = {
    ...road([
      [-122.438, 37.79],
      [-122.437, 37.79],
    ]),
    type: 'primary',
  };
  const twoViewer = surfaceViewer({
    globe: { show: false },
    primitives: { length: 1, get: () => settledTileset },
    sampleHeightSupported: true,
    sampleHeight: (carto) =>
      C.Math.toDegrees(carto.longitude) < -122.4375 ? 120 : 15,
    camera: {
      positionCartographic: { longitude: -2.136, latitude: 0.659, height: 200 },
    },
  });
  await prepareRoadSurfaces([twoStn], twoViewer, null);
  await prepareRoadSurfaces([twoStn], twoViewer, null);
  assert.ok(
    Math.abs(C.Cartographic.fromCartesian(twoStn.waypoints[1]).height - 18) <
      0.5,
    '2-station road revisit must never escalate ground station onto roof',
  );

  // C) Residential street ending at an interior station of a perpendicular 63 m motorway is NEVER lifted.
  const motorway = {
    ...road([
      [-122.452, 37.79],
      [-122.451, 37.79],
      [-122.45, 37.79],
    ]),
    type: 'motorway',
  };
  const underStreet = {
    ...road([
      [-122.451, 37.79],
      [-122.451, 37.791],
      [-122.451, 37.792],
    ]),
    type: 'residential',
  };
  let callIndex = 0;
  const overpassViewer = surfaceViewer({
    globe: { show: false },
    primitives: { length: 1, get: () => settledTileset },
    sampleHeightSupported: true,
    sampleHeight: (carto) => {
      callIndex++;
      // Under-street samples 15 m; motorway samples 63 m.
      const lat = C.Math.toDegrees(carto.latitude);
      if (lat > 37.7905) return 15;
      return callIndex <= 3 ? 15 : 63;
    },
    camera: {
      positionCartographic: { longitude: -2.136, latitude: 0.659, height: 200 },
    },
  });
  await prepareRoadSurfaces(
    [underStreet, motorway],
    overpassViewer,
    null,
    null,
    { revalidate: true },
  );
  for (const wp of underStreet.waypoints) {
    assert.ok(
      Math.abs(C.Cartographic.fromCartesian(wp).height - 18) < 0.5,
      `residential street under perpendicular overpass must stay ~18 m, got ${C.Cartographic.fromCartesian(wp).height}`,
    );
  }

  // D) Separate batch calls (water chunk in batch 1, deck chunk in batch 2) reconcile the water chunk in place,
  // AND a 2-station deck oriented seam->deck re-verifies its cached water endpoint.
  const bWater = {
    ...road([
      [-122.392, 37.795],
      [-122.391, 37.795],
      [-122.39, 37.795],
    ]),
    type: 'motorway',
  };
  const bDeck = {
    ...road([
      [-122.39, 37.795],
      [-122.389, 37.795],
    ]),
    type: 'motorway',
  };
  let bSeamQueries = 0;
  const batchViewer = surfaceViewer({
    globe: { show: false },
    primitives: { length: 1, get: () => settledTileset },
    sampleHeightSupported: true,
    sampleHeight: (carto) => {
      const lon = C.Math.toDegrees(carto.longitude);
      if (lon > -122.3895) return 63;
      if (Math.abs(lon - -122.39) < 1e-4) {
        bSeamQueries++;
        return bSeamQueries === 1 ? -31 : 63;
      }
      return -31;
    },
    camera: {
      positionCartographic: { longitude: -2.136, latitude: 0.659, height: 800 },
    },
  });
  await prepareRoadSurfaces([bWater], batchViewer, null);
  await prepareRoadSurfaces([bDeck], batchViewer, null);
  const liftedCrossBatch = reconcileRoadSeamHeights(
    [bDeck, bWater],
    null,
    batchViewer,
  );
  assert.deepEqual(liftedCrossBatch, [bWater]);
  assert.equal(bWater.surfaceSettled, false);
  for (const wp of [...bWater.waypoints, ...bDeck.waypoints]) {
    assert.ok(
      Math.abs(C.Cartographic.fromCartesian(wp).height - 66) < 0.5,
      `cross-batch water+deck seam must reconcile to ~66 m, got ${C.Cartographic.fromCartesian(wp).height}`,
    );
  }

  // E) 10-chunk connected water chain followed by 1 confirmed deck chunk reconciles ALL 10 chunks via BFS.
  const chain = [];
  for (let i = 0; i < 11; i++) {
    const x0 = -122.35 + i * 0.002;
    chain.push({
      ...road([
        [x0, 37.795],
        [x0 + 0.001, 37.795],
        [x0 + 0.002, 37.795],
      ]),
      type: 'motorway',
    });
  }
  const chainViewer = surfaceViewer({
    globe: { show: false },
    primitives: { length: 1, get: () => settledTileset },
    sampleHeightSupported: true,
    sampleHeight: (carto) =>
      C.Math.toDegrees(carto.longitude) >= -122.35 + 10 * 0.002 - 1e-5
        ? 63
        : -31,
    camera: {
      positionCartographic: { longitude: -2.136, latitude: 0.659, height: 800 },
    },
  });
  await prepareRoadSurfaces(chain, chainViewer, null);
  for (let i = 0; i < chain.length; i++) {
    for (const wp of chain[i].waypoints) {
      assert.ok(
        Math.abs(C.Cartographic.fromCartesian(wp).height - 66) < 0.5,
        `chain chunk ${i} must reach ~66 m, got ${C.Cartographic.fromCartesian(wp).height}`,
      );
    }
  }

  // F) Failed resample on provisional geometry must NOT flip surfaceSettled to true.
  let failAll = false;
  const failViewer = surfaceViewer({
    globe: { show: false },
    primitives: { length: 1, get: () => settledTileset },
    sampleHeightSupported: true,
    sampleHeight: (carto) => {
      if (failAll) return undefined;
      return C.Math.toDegrees(carto.longitude) < -122.4655 ? 120 : 15;
    },
    camera: {
      positionCartographic: { longitude: -2.136, latitude: 0.659, height: 200 },
    },
  });
  const provRoad = {
    ...road([
      [-122.466, 37.79],
      [-122.465, 37.79],
      [-122.464, 37.79],
    ]),
    type: 'primary',
  };
  await prepareRoadSurfaces([provRoad], failViewer, null);
  assert.equal(provRoad.surfaceSettled, false);
  failAll = true;
  await prepareRoadSurfaces([provRoad], failViewer, null, null, {
    revalidate: true,
  });
  assert.equal(
    provRoad.surfaceSettled,
    false,
    'failed resample fallback must keep provisional geometry unsettled',
  );
});

test('seam reconciliation is stateless, symmetric, class-isolated, abort-safe, and respects 1-sample frame budget', async () => {
  const settledTileset = { show: true, tilesLoaded: true };

  // 1) Palindrome symmetry: [63, 15, 15, -31, 15] and its reverse produce identical flat street [15..15].
  const fwd = [63, 15, 15, -31, 15];
  const rev = [...fwd].reverse();
  const d5 = [0, 110, 220, 330, 440];
  stabilizeRoadHeights(fwd, [0, 1, 2, 3, 4], d5, 'primary');
  stabilizeRoadHeights(rev, [0, 1, 2, 3, 4], d5, 'primary');
  assert.deepEqual(fwd, [15, 15, 15, 15, 15]);
  assert.deepEqual(rev.reverse(), fwd);

  // 2) Short 2-station continuation [63, -31] after [63, 63, 63] repairs trailing drop even when seam agrees.
  const deck3 = {
    ...road([
      [-122.34, 37.795],
      [-122.339, 37.795],
      [-122.338, 37.795],
    ]),
    type: 'motorway',
  };
  const cont2 = {
    ...road([
      [-122.338, 37.795],
      [-122.337, 37.795],
    ]),
    type: 'motorway',
  };
  const contViewer = surfaceViewer({
    globe: { show: false },
    primitives: { length: 1, get: () => settledTileset },
    sampleHeightSupported: true,
    sampleHeight: (carto) =>
      C.Math.toDegrees(carto.longitude) <= -122.3379 ? 63 : -31,
    camera: {
      positionCartographic: { longitude: -2.136, latitude: 0.659, height: 800 },
    },
  });
  await prepareRoadSurfaces([deck3, cont2], contViewer, null);
  for (const wp of cont2.waypoints) {
    assert.ok(
      Math.abs(C.Cartographic.fromCartesian(wp).height - 66) < 0.5,
      `2-station continuation must hold ~66 m, got ${C.Cartographic.fromCartesian(wp).height}`,
    );
  }

  // 3) Separate revalidation of two collinear chunks drops obsolete 63 m heights cleanly to 15 m.
  let targetH = 63;
  const revalViewer = surfaceViewer({
    globe: { show: false },
    primitives: { length: 1, get: () => settledTileset },
    sampleHeightSupported: true,
    sampleHeight: () => targetH,
    camera: {
      positionCartographic: { longitude: -2.136, latitude: 0.659, height: 200 },
    },
  });
  const segA = {
    ...road([
      [-122.33, 37.795],
      [-122.329, 37.795],
      [-122.328, 37.795],
    ]),
    type: 'motorway',
  };
  const segB = {
    ...road([
      [-122.328, 37.795],
      [-122.327, 37.795],
      [-122.326, 37.795],
    ]),
    type: 'motorway',
  };
  await prepareRoadSurfaces([segA, segB], revalViewer, null);
  targetH = 15;
  await prepareRoadSurfaces([segA], revalViewer, null, null, {
    revalidate: true,
  });
  await prepareRoadSurfaces([segB], revalViewer, null, null, {
    revalidate: true,
  });
  for (const wp of [...segA.waypoints, ...segB.waypoints]) {
    assert.ok(
      Math.abs(C.Cartographic.fromCartesian(wp).height - 18) < 0.5,
      `separate revalidation must drop obsolete 63 m to ~18 m, got ${C.Cartographic.fromCartesian(wp).height}`,
    );
  }

  // 4) Two perpendicular 63 m motorways cached at consecutive street stations never lift a 15 m residential street.
  const mw1 = {
    ...road([
      [-122.31, 37.789],
      [-122.31, 37.79],
      [-122.31, 37.791],
    ]),
    type: 'motorway',
  };
  const mw2 = {
    ...road([
      [-122.309, 37.789],
      [-122.309, 37.79],
      [-122.309, 37.791],
    ]),
    type: 'motorway',
  };
  const resStreet = {
    ...road([
      [-122.31, 37.79],
      [-122.309, 37.79],
      [-122.308, 37.79],
      [-122.307, 37.79],
    ]),
    type: 'residential',
  };
  let samplingRes = false;
  const isoViewer = surfaceViewer({
    globe: { show: false },
    primitives: { length: 1, get: () => settledTileset },
    sampleHeightSupported: true,
    sampleHeight: () => (samplingRes ? 15 : 63),
    camera: {
      positionCartographic: { longitude: -2.136, latitude: 0.659, height: 200 },
    },
  });
  await prepareRoadSurfaces([mw1, mw2], isoViewer, null, null, {
    revalidate: true,
  });
  samplingRes = true;
  await prepareRoadSurfaces([resStreet], isoViewer, null, null, {
    revalidate: true,
  });
  for (const wp of resStreet.waypoints) {
    assert.ok(
      Math.abs(C.Cartographic.fromCartesian(wp).height - 18) < 0.5,
      `residential street under two motorways must stay ~18 m, got ${C.Cartographic.fromCartesian(wp).height}`,
    );
  }

  // 5) Failed finer-detail sample (band < cached.band) with revalidate:false keeps road unsettled.
  let fineMiss = false;
  const detailScene = {
    globe: { show: false },
    primitives: { length: 1, get: () => settledTileset },
    sampleHeightSupported: true,
    sampleHeight: () => (fineMiss ? undefined : 20),
    camera: {
      positionCartographic: {
        longitude: C.Math.toRadians(-122.3),
        latitude: C.Math.toRadians(37.79),
        height: 4000,
      },
    },
  };
  const detailViewer = surfaceViewer(detailScene);
  const detailRoad = {
    ...road([
      [-122.3, 37.79],
      [-122.299, 37.79],
    ]),
    type: 'primary',
  };
  await prepareRoadSurfaces([detailRoad], detailViewer, null);
  assert.equal(detailRoad.surfaceSettled, true);
  detailScene.camera = {
    positionCartographic: {
      longitude: C.Math.toRadians(-122.3),
      latitude: C.Math.toRadians(37.79),
      height: 100,
    },
  };
  fineMiss = true;
  await prepareRoadSurfaces([detailRoad], detailViewer, null);
  assert.equal(
    detailRoad.surfaceSettled,
    false,
    'failed finer-detail resample must mark road unsettled so refinement retries',
  );

  // 6) Cached-station recheck yields before its second synchronous sampleHeight call (<= 1 per frame).
  const origSetTimeout = globalThis.setTimeout;
  let samplesInTurn = 0;
  let maxSamplesInTurn = 0;
  globalThis.setTimeout = (fn, ms, ...args) => {
    maxSamplesInTurn = Math.max(maxSamplesInTurn, samplesInTurn);
    samplesInTurn = 0;
    return origSetTimeout(fn, ms, ...args);
  };
  try {
    let seamPass = 0;
    const budgetViewer = surfaceViewer({
      globe: { show: false },
      primitives: { length: 1, get: () => settledTileset },
      sampleHeightSupported: true,
      sampleHeight: (carto) => {
        samplesInTurn++;
        const lon = C.Math.toDegrees(carto.longitude);
        if (lon > -122.2885) return 63;
        seamPass++;
        return seamPass === 1 ? -31 : 63;
      },
      camera: {
        positionCartographic: {
          longitude: -2.136,
          latitude: 0.659,
          height: 800,
        },
      },
    });
    const wSeed = {
      ...road([
        [-122.29, 37.795],
        [-122.289, 37.795],
      ]),
      type: 'motorway',
    };
    const dRecheck = {
      ...road([
        [-122.289, 37.795],
        [-122.288, 37.795],
      ]),
      type: 'motorway',
    };
    await prepareRoadSurfaces([wSeed], budgetViewer, null, null, {
      frameBudgetMs: 1000,
    });
    samplesInTurn = 0;
    maxSamplesInTurn = 0;
    await prepareRoadSurfaces([dRecheck], budgetViewer, null, null, {
      frameBudgetMs: 1000,
    });
    maxSamplesInTurn = Math.max(maxSamplesInTurn, samplesInTurn);
    assert.equal(
      maxSamplesInTurn,
      1,
      'cached-station recheck must yield so at most 1 synchronous sampleHeight runs per frame',
    );
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }

  // 7) Multi-span symmetry: [15, 15, -31, 63, 63, -31] and its reverse both yield six 63s.
  const multiFwd = [15, 15, -31, 63, 63, -31];
  const multiRev = [...multiFwd].reverse();
  const d6 = [0, 100, 200, 300, 400, 500];
  stabilizeRoadHeights(multiFwd, [0, 1, 2, 3, 4, 5], d6, 'motorway');
  stabilizeRoadHeights(multiRev, [0, 1, 2, 3, 4, 5], d6, 'motorway');
  assert.deepEqual(multiFwd, [63, 63, 63, 63, 63, 63]);
  assert.deepEqual(multiRev.reverse(), multiFwd);

  // 8) Shallow-angle (17°) motorway crossing under a 63 m motorway stays at 18 m,
  // while an at-grade 4-way street intersection shares a single cache entry (matching flow.js station cap).
  const overMw = {
    ...road([
      [-122.271, 37.7897],
      [-122.27, 37.79],
      [-122.269, 37.7903],
    ]),
    type: 'motorway',
  };
  const underMw = {
    ...road([
      [-122.271, 37.79],
      [-122.27, 37.79],
      [-122.269, 37.79],
    ]),
    type: 'motorway',
  };
  let samplingUnder = false;
  const crossViewer = surfaceViewer({
    globe: { show: false },
    primitives: { length: 1, get: () => settledTileset },
    sampleHeightSupported: true,
    sampleHeight: () => (samplingUnder ? 15 : 63),
    camera: {
      positionCartographic: { longitude: -2.136, latitude: 0.659, height: 200 },
    },
  });
  await prepareRoadSurfaces([overMw], crossViewer, null, null, {
    revalidate: true,
  });
  samplingUnder = true;
  await prepareRoadSurfaces([underMw], crossViewer, null, null, {
    revalidate: true,
  });
  for (const wp of underMw.waypoints) {
    assert.ok(
      Math.abs(C.Cartographic.fromCartesian(wp).height - 18) < 0.5,
      `shallow-angle lower motorway must bypass 63 m overpass cache and stay ~18 m, got ${C.Cartographic.fromCartesian(wp).height}`,
    );
  }
  const intViewer = surfaceViewer({
    globe: { show: false },
    primitives: { length: 1, get: () => settledTileset },
    sampleHeightSupported: true,
    sampleHeight: () => 15,
    camera: {
      positionCartographic: { longitude: -2.136, latitude: 0.659, height: 200 },
    },
  });
  const nsPrimary = {
    ...road([
      [-122.25, 37.789],
      [-122.25, 37.79],
      [-122.25, 37.791],
    ]),
    type: 'primary',
  };
  const ewSecondary = {
    ...road([
      [-122.251, 37.79],
      [-122.25, 37.79],
      [-122.249, 37.79],
    ]),
    type: 'secondary',
  };
  const intRes = await prepareRoadSurfaces(
    [nsPrimary, ewSecondary],
    intViewer,
    null,
  );
  assert.equal(
    intRes.metrics.sampleCount,
    5,
    'at-grade 4-way intersection shares 1 cache entry (5 unique stations, not 6)',
  );

  // 9) Two collinear motorway chunks repairing the same seam to 63 m and 55 m align C0 at the shared endpoint.
  const leftDeck = {
    ...road([
      [-122.262, 37.795],
      [-122.261, 37.795],
      [-122.26, 37.795],
    ]),
    type: 'motorway',
  };
  const rightDeck = {
    ...road([
      [-122.258, 37.795],
      [-122.259, 37.795],
      [-122.26, 37.795],
    ]),
    type: 'motorway',
  };
  const stepViewer = surfaceViewer({
    globe: { show: false },
    primitives: { length: 1, get: () => settledTileset },
    sampleHeightSupported: true,
    sampleHeight: (carto) => {
      const lon = C.Math.toDegrees(carto.longitude);
      if (Math.abs(lon - -122.26) < 1e-4) return -31;
      return lon < -122.26 ? 63 : 55;
    },
    camera: {
      positionCartographic: { longitude: -2.136, latitude: 0.659, height: 800 },
    },
  });
  await prepareRoadSurfaces([leftDeck], stepViewer, null);
  await prepareRoadSurfaces([rightDeck], stepViewer, null);
  const aligned = reconcileRoadSeamHeights(
    [leftDeck, rightDeck],
    null,
    stepViewer,
  );
  assert.deepEqual(aligned, [rightDeck]);
  const leftEndH = C.Cartographic.fromCartesian(leftDeck.waypoints[2]).height;
  const rightEndH = C.Cartographic.fromCartesian(rightDeck.waypoints[2]).height;
  assert.ok(
    Math.abs(leftEndH - rightEndH) < 0.5,
    `shared bridge seam must align within 0.5 m (got ${leftEndH} vs ${rightEndH})`,
  );
});
