import { phaseTiming } from '../../sources/phaseTiming.js';
import { DOT_HEIGHT_OFFSET, MAX_WAYPOINTS_PER_ROAD } from './policy.js';
import { heightsOf } from '../../queries/heights.js';
import { fromDegreesInto, toLonLatH } from '../../geo/ellipsoid.js';
import { distanceSquared } from '../../geo/vector.js';
import {
  approxDistanceKm,
  approxDistanceM,
} from '../../data/approxDistance.js';
import {
  canvasOf,
  findCamera,
  findFrame,
  findGlobe,
  findQuery,
} from '../../render/rendererOf.js';
/**
 * What heights are sampled against now: the globe port's surface identity,
 * which changes when the base, terrain or photoreal route is swapped or the
 * globe is shown or hidden, and never on camera moves or tile loads. A
 * renderer without one (`surfaceIdentity`) names a single surface (0), so
 * cached heights live as long as the layer's cache.
 * @param {object|undefined} viewer
 * @returns {number}
 */
export function trafficSurfaceKey(viewer) {
  return findGlobe(viewer)?.surfaceVersion?.() ?? 0;
}

/**
 * Whether the drawn surface has loaded what is in view: the globe's terrain
 * while it is shown, otherwise the shown 3D tiles (false with neither).
 * @param {object|undefined} viewer
 */
function surfaceTilesReady(viewer) {
  return findGlobe(viewer)?.isSettled('surface') === true;
}

/** Whether the globe surface is drawn (else tiles alone are). */
const globeShown = (viewer) => findGlobe(viewer)?.isGlobeVisible?.() === true;

/** The camera's view and projection now, when the renderer reports them. */
function cameraMatrices(viewer) {
  const camera = findCamera(viewer);
  return typeof camera?.matrices === 'function'
    ? (camera.matrices() ?? null)
    : null;
}

const sameMatrix = (a, b) =>
  a.length === b.length && a.every((value, i) => value === b[i]);

const renderedFrames = new WeakMap();
/** Observe completed frames only while an enabled traffic consumer owns them. */
export function observeTrafficSurface(viewer) {
  const frame = findFrame(viewer);
  if (!frame || !cameraMatrices(viewer)) return () => {};
  let rendered = renderedFrames.get(viewer);
  if (!rendered) {
    rendered = { view: null, projection: null, owners: 0 };
    renderedFrames.set(viewer, rendered);
    rendered.remove = frame.on('postRender', () => {
      const matrices = cameraMatrices(viewer);
      rendered.view = matrices?.view ?? null;
      rendered.projection = matrices?.projection ?? null;
      rendered.surface = trafficSurfaceKey(viewer);
      rendered.ready = surfaceTilesReady(viewer);
    });
  }
  rendered.owners++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--rendered.owners === 0) {
      rendered.remove();
      renderedFrames.delete(viewer);
    }
  };
}

/**
 * The completed frame drawn from the camera as it is now, of the surface
 * drawn now; null when the camera has moved or the surface changed since.
 * Without a frame port or camera matrices, the surface's readiness alone.
 */
function currentRenderedFrame(viewer) {
  if (!findFrame(viewer)) return { ready: surfaceTilesReady(viewer) };
  const matrices = cameraMatrices(viewer);
  if (!matrices) return { ready: surfaceTilesReady(viewer) };
  const frame = renderedFrames.get(viewer);
  return frame?.view &&
    frame.surface === trafficSurfaceKey(viewer) &&
    sameMatrix(frame.view, matrices.view) &&
    sameMatrix(frame.projection, matrices.projection)
    ? frame
    : null;
}

/**
 * Whether the frame being drawn has its surface loaded, read while it
 * finishes (from a frame-port `postRender` listener). It answers what the
 * rendered-frame observer is recording for this same frame, which a frame
 * listener may run before.
 */
function drawnSurfaceReady(viewer) {
  return surfaceTilesReady(viewer);
}

/** Only a completed render of this camera can certify cached surface heights. */
export function trafficSurfaceReady(viewer) {
  return currentRenderedFrame(viewer)?.ready === true;
}

/**
 * The surface reads here over what `viewer` draws, through its renderer's
 * ports.
 * @param {object|undefined} viewer
 */
export function viewerRoadSurface(viewer) {
  return {
    drawnReady: () => drawnSurfaceReady(viewer),
    ready: () => trafficSurfaceReady(viewer),
    prepare: (roads, ...rest) => prepareRoadSurfaces(roads, viewer, ...rest),
    loadedHeight: (location) => loadedSurfaceHeight(viewer, location),
  };
}

/**
 * Ground-floor reads for one synchronous loop: the ground service's
 * `floorReader()` when it has one, else each read asks the service.
 */
export function floorReaderOf(ground) {
  return (
    ground?.floorReader?.() ??
    ((lat, lon) => ground?.cachedGroundFloor?.(lat, lon))
  );
}

/** Preserve bends and insert height samples at most 150 m apart, splitting long roads. */
export function roadSurfaceChunks(coordinates) {
  const chunks = [];
  let chunk = [coordinates[0]];
  let chunkMetres = 0;
  for (let i = 1; i < coordinates.length; i++) {
    const a = coordinates[i - 1],
      b = coordinates[i];
    const metres = approxDistanceKm(a[1], a[0], b[1], b[0]) * 1000;
    const steps = Math.max(1, Math.ceil(metres / 150));
    for (let j = 1; j <= steps; j++) {
      const point =
        j === steps
          ? b
          : [
              a[0] + ((b[0] - a[0]) * j) / steps,
              a[1] + ((b[1] - a[1]) * j) / steps,
            ];
      const stepMetres = metres / steps;
      if (chunk.length > 1 && chunkMetres + stepMetres > 600) {
        chunks.push(chunk);
        chunk = [chunk.at(-1)];
        chunkMetres = 0;
      }
      chunk.push(point);
      chunkMetres += stepMetres;
      if (chunk.length === MAX_WAYPOINTS_PER_ROAD) {
        chunks.push(chunk);
        chunk = [point];
        chunkMetres = 0;
      }
    }
  }
  if (chunk.length > 1) chunks.push(chunk);
  return chunks;
}

/** Height stations remain at most 150 m apart without sampling every short bend. */
export function roadHeightStations(coords) {
  const distances = [0];
  const indices = [0];
  let anchor = 0;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1],
      b = coords[i];
    const metres = approxDistanceKm(a[1], a[0], b[1], b[0]) * 1000;
    distances.push(distances[i - 1] + metres);
    if (distances[i] - distances[anchor] > 150.001 && i - 1 > anchor) {
      anchor = i - 1;
      indices.push(anchor);
    }
  }
  if (indices.at(-1) !== coords.length - 1) indices.push(coords.length - 1);
  return { indices, distances };
}

const validHeight = (height) =>
  Number.isFinite(height) && Math.abs(height) <= 9000;

/**
 * Maximum plausible sustained road grade (vertical drop / horizontal span)
 * per OSM/TomTom highway class. Used strictly to reject oblique depth hits
 * through bridges/viaducts and coarse distant 3D-tile LOD gaps where sampling
 * plunges abruptly onto water or lower ground. Generous enough to preserve
 * real highway ramps (<= 10%) and steep hillside streets (up to ~30%).
 */
const MAX_ROAD_GRADE = Object.freeze({
  motorway: 0.14,
  trunk: 0.14,
  primary: 0.2,
  secondary: 0.2,
  tertiary: 0.32,
  residential: 0.32,
  unclassified: 0.32,
});
const BRIDGE_DROP_MIN_M = 10;
const BRIDGE_EDGE_DROP_MIN_M = 12;
const BRIDGE_DEPTH_VERIFY_MIN_M = 8;

export function maxRoadGrade(roadType) {
  return MAX_ROAD_GRADE[roadType] ?? 0.32;
}

/**
 * Repair abrupt vertical bridge/viaduct cliff dropouts and isolated roof
 * spikes along a resolved photorealistic 3D-tile road station profile.
 *
 * - Removes isolated upward spikes (e.g. a single station clipping a roof) so
 *   a ground street can never be lifted into the sky.
 * - Bridges interior downward cliff dropouts (e.g. coarse LOD gaps between
 *   bridge piers) linearly between grade-consistent deck anchors.
 * - Projects a gentle deck grade across trailing/leading cliff plunges (e.g.
 *   Bay Bridge distant span beyond a tower dropping to bay water) ONLY from a
 *   trusted deck anchor (`>= 2` mutually consistent stations or a cached
 *   neighbor-chunk deck endpoint).
 *
 * Returns a boolean array aligned with `indices` indicating which station
 * heights were repaired (callers mark those unsettled so finer tiles upgrade
 * them when streamed).
 *
 * @param {number[]} stationHeights Sparse array indexed by coord index.
 * @param {number[]} indices Station indices into `distances`.
 * @param {number[]} distances Cumulative horizontal distances along the road (m).
 * @param {string} [roadType] Road class (`motorway`, `primary`, etc.).
 * @param {boolean[]} [trustedAnchors] Station flags already anchored by a neighboring chunk.
 * @returns {{ repaired: boolean[], changed: boolean }}
 */
export function stabilizeRoadHeights(
  stationHeights,
  indices,
  distances,
  roadType,
  trustedAnchors = null,
) {
  const m = indices.length;
  const repaired = new Array(m).fill(false);
  if (m < 2) return { repaired, changed: false };
  const maxGrade = maxRoadGrade(roadType);
  const h = new Array(m);
  const d = new Array(m);
  for (let k = 0; k < m; k++) {
    h[k] = stationHeights[indices[k]];
    d[k] = distances[indices[k]];
    if (!validHeight(h[k])) return { repaired, changed: false };
  }
  let changed = false;

  const gradeConsistent = (a, b, minM = BRIDGE_DROP_MIN_M) => {
    const span = Math.abs(d[b] - d[a]);
    return Math.abs(h[b] - h[a]) <= Math.max(minM, span * maxGrade);
  };

  // Pass 1: Clamp isolated interior upward roof spikes so a single roof hit
  // never lifts a street or masquerades as an elevated bridge deck. Requires
  // BOTH adjacent segments to violate `maxGrade` so real steep hill crests
  // within grade stay completely untouched.
  for (let k = 1; k < m - 1; k++) {
    const leftSpan = d[k] - d[k - 1];
    const rightSpan = d[k + 1] - d[k];
    const span = d[k + 1] - d[k - 1];
    if (!(span > 0) || !gradeConsistent(k - 1, k + 1, BRIDGE_DROP_MIN_M))
      continue;
    if (
      h[k] - h[k - 1] > Math.max(BRIDGE_DROP_MIN_M, leftSpan * maxGrade) &&
      h[k] - h[k + 1] > Math.max(BRIDGE_DROP_MIN_M, rightSpan * maxGrade)
    ) {
      const t = leftSpan / span;
      h[k] = h[k - 1] + (h[k + 1] - h[k - 1]) * t;
      repaired[k] = true;
      changed = true;
    }
  }

  // Pass 2: Bridge interior downward cliff dropouts shortest-gap-first between
  // mutually grade-consistent elevated deck anchors BEFORE checking unanchored
  // endpoint roof spikes. Processing shortest gaps first guarantees palindrome
  // symmetry (reversing road coordinates yields identical heights) and repairs
  // narrow water dips (`[15, -31, 15]`) before a distant roof spike can bridge
  // across valid lower street stations (`[63, 15, 15, -31, 15]`).
  for (let gap = 2; gap < m; gap++) {
    for (let a = 0; a + gap < m; a++) {
      const b = a + gap;
      if (!gradeConsistent(a, b, BRIDGE_DROP_MIN_M)) continue;
      const entryDrop = h[a] - h[a + 1];
      const entryCliff = Math.max(
        BRIDGE_DROP_MIN_M,
        (d[a + 1] - d[a]) * maxGrade,
      );
      if (!(entryDrop > entryCliff)) continue;
      const exitClimb = h[b] - h[b - 1];
      const exitCliff = Math.max(
        BRIDGE_DROP_MIN_M,
        (d[b] - d[b - 1]) * maxGrade,
      );
      if (!(exitClimb > exitCliff)) continue;
      const span = d[b] - d[a];
      if (!(span > 0)) continue;
      let allBelow = true;
      for (let k = a + 1; k < b; k++) {
        const chord = h[a] + ((h[b] - h[a]) * (d[k] - d[a])) / span;
        if (chord - h[k] <= 0) {
          allBelow = false;
          break;
        }
      }
      if (allBelow) {
        for (let k = a + 1; k < b; k++) {
          h[k] = h[a] + ((h[b] - h[a]) * (d[k] - d[a])) / span;
          repaired[k] = true;
        }
        changed = true;
      }
    }
  }

  // Pass 3: Clamp unanchored leading/trailing endpoint roof spikes above a
  // consistent lower road run (after Pass 2 so genuine bridge endpoints
  // bracketing interior water dropouts are preserved).
  if (m >= 3) {
    if (
      !trustedAnchors?.[0] &&
      gradeConsistent(1, 2, BRIDGE_DROP_MIN_M) &&
      h[0] - h[1] > Math.max(BRIDGE_EDGE_DROP_MIN_M, (d[1] - d[0]) * maxGrade)
    ) {
      h[0] = h[1];
      repaired[0] = true;
      changed = true;
    }
    if (
      !trustedAnchors?.[m - 1] &&
      gradeConsistent(m - 3, m - 2, BRIDGE_DROP_MIN_M) &&
      h[m - 1] - h[m - 2] >
        Math.max(BRIDGE_EDGE_DROP_MIN_M, (d[m - 1] - d[m - 2]) * maxGrade)
    ) {
      h[m - 1] = h[m - 2];
      repaired[m - 1] = true;
      changed = true;
    }
  }

  // Pass 4: Hold the trusted deck elevation across trailing/leading cliff
  // plunges (e.g. a bridge deck entering coarse distant 3D tiles over water)
  // when backed by a trusted deck anchor (>= 2 consistent deck stations or a
  // neighboring chunk's verified deck endpoint). Continues scanning after a
  // repaired plunge so multi-span profiles stay symmetric in both directions.
  let runLen = 1;
  let runTrusted = Boolean(trustedAnchors?.[0]);
  for (let k = 1; k < m; k++) {
    const stepSpan = d[k] - d[k - 1];
    const drop = h[k - 1] - h[k];
    const cliff = Math.max(BRIDGE_EDGE_DROP_MIN_M, stepSpan * maxGrade);
    if (drop > cliff && (runLen >= 2 || runTrusted)) {
      const anchorH = h[k - 1];
      let j = k;
      for (; j < m; j++) {
        if (anchorH - h[j] > BRIDGE_DROP_MIN_M) {
          h[j] = anchorH;
          repaired[j] = true;
          changed = true;
        } else {
          break;
        }
      }
      k = j - 1;
      runLen = 1;
      runTrusted = false;
      continue;
    }
    if (gradeConsistent(k - 1, k, BRIDGE_DROP_MIN_M)) {
      runLen++;
      runTrusted = runTrusted || Boolean(trustedAnchors?.[k]);
    } else {
      runLen = 1;
      runTrusted = Boolean(trustedAnchors?.[k]);
    }
  }

  // Symmetric reverse pass for leading cliff plunges entering a trusted deck.
  runLen = 1;
  runTrusted = Boolean(trustedAnchors?.[m - 1]);
  for (let k = m - 2; k >= 0; k--) {
    const stepSpan = d[k + 1] - d[k];
    const drop = h[k + 1] - h[k];
    const cliff = Math.max(BRIDGE_EDGE_DROP_MIN_M, stepSpan * maxGrade);
    if (drop > cliff && (runLen >= 2 || runTrusted)) {
      const anchorH = h[k + 1];
      let j = k;
      for (; j >= 0; j--) {
        if (anchorH - h[j] > BRIDGE_DROP_MIN_M) {
          h[j] = anchorH;
          repaired[j] = true;
          changed = true;
        } else {
          break;
        }
      }
      k = j + 1;
      runLen = 1;
      runTrusted = false;
      continue;
    }
    if (gradeConsistent(k, k + 1, BRIDGE_DROP_MIN_M)) {
      runLen++;
      runTrusted = runTrusted || Boolean(trustedAnchors?.[k]);
    } else {
      runLen = 1;
      runTrusted = Boolean(trustedAnchors?.[k]);
    }
  }

  if (changed) {
    for (let k = 0; k < m; k++) {
      if (repaired[k]) stationHeights[indices[k]] = h[k];
    }
  }
  return { repaired, changed };
}

/**
 * One loaded-surface height at a point, for the view-height estimate road
 * selection starts from: terrain while the globe is shown, otherwise what is
 * drawn where the renderer can sample it (draw sets, the layer's own dots
 * among them, are seen through). Undefined when it cannot say.
 * @param {object|undefined} viewer
 * @param {{lon: number, lat: number}} location Degrees.
 * @returns {number|null|undefined}
 */
export function loadedSurfaceHeight(viewer, location) {
  if (!viewer) return undefined;
  const heights = heightsOf(viewer);
  return globeShown(viewer)
    ? heights.now(location, { against: 'terrain' })
    : heights.supported().surface
      ? heights.now(location)
      : undefined;
}

/**
 * Reuse the rendered depth buffer instead of drawing a new pick frustum per
 * station. Iteration corrects the projection's height estimate. A depth hit
 * is accepted only at this road coordinate (2 m), never on a foreground roof
 * or hillside projected onto a different geographic point. The query port's
 * depth pick answers against tiles and terrain, never the translucent dots.
 * `rendered` is the completed frame of this camera, as `prepareRoadSurfaces`
 * read it for its current slice.
 */
export function renderedRoadHeight(
  viewer,
  lon,
  lat,
  estimate,
  rendered = currentRenderedFrame(viewer),
  maxAttempts = 4,
) {
  const query = findQuery(viewer);
  const canvas = canvasOf(viewer);
  if (!query || !rendered || !canvas?.clientWidth) return undefined;
  let height = validHeight(estimate) ? estimate : 0;
  const point = { x: 0, y: 0, z: 0 };
  const attempts = Math.max(1, Math.min(4, maxAttempts | 0));
  for (let attempt = 0; attempt < attempts; attempt++) {
    fromDegreesInto(lon, lat, height, point);
    const screen = query.project(point);
    if (
      !screen ||
      !(screen.x >= 0) ||
      !(screen.y >= 0) ||
      screen.x >= canvas.clientWidth ||
      screen.y >= canvas.clientHeight
    )
      return undefined;
    let hit;
    try {
      hit = query.pickPosition(screen.x, screen.y);
    } catch {
      return undefined;
    }
    if (!hit) return undefined;
    const location = toLonLatH(hit);
    if (!location || !validHeight(location.height)) return undefined;
    if (approxDistanceM(location, { lat, lon }) <= 2) return location.height;
    height = location.height;
  }
  return undefined;
}

// Per-viewer, coordinate-keyed LRU. Never writes raw samples into shared ground floors.
const sceneCaches = new WeakMap();

/**
 * Level-of-detail band for a point seen from the camera: log2 of the
 * camera-to-point distance in 100 m steps. Streamed meshes refine roughly
 * one level per halving of distance, so a sample taken from a higher band
 * came from coarser geometry than the view now shows.
 */
export function detailBand(cameraLon, cameraLat, cameraHeight, lon, lat) {
  if (!Number.isFinite(cameraHeight)) return 0;
  const dx = (lon - cameraLon) * Math.cos((lat * Math.PI) / 180) * 111320;
  const dy = (lat - cameraLat) * 111320;
  const distance = Math.sqrt(dx * dx + dy * dy + cameraHeight * cameraHeight);
  return Math.max(0, Math.floor(Math.log2(distance / 100)));
}
// Yield across a paint boundary when visible so dense G6 road-clamping batches
// never starve requestAnimationFrame / camera motion via continuation priority.
const nextSlice = () =>
  globalThis.document?.visibilityState === 'visible' &&
  typeof globalThis.requestAnimationFrame === 'function'
    ? new Promise((resolve) => globalThis.requestAnimationFrame(resolve))
    : new Promise((resolve) => setTimeout(resolve, 0));

function writeRoadWaypoints(road, indices, distances, stationHeights, ground) {
  let station = 1;
  for (let i = 0; i < road.coords.length; i++) {
    while (station < indices.length - 1 && i > indices[station]) station++;
    const a = indices[station - 1],
      b = indices[station];
    const span = distances[b] - distances[a];
    const t = span > 0 ? (distances[i] - distances[a]) / span : 0;
    const height =
      stationHeights[a] + (stationHeights[b] - stationHeights[a]) * t;
    const [lon, lat] = road.coords[i];
    const floor = ground?.cachedGroundFloor?.(lat, lon);
    fromDegreesInto(
      lon,
      lat,
      (validHeight(floor) ? Math.max(height, floor) : height) +
        DOT_HEIGHT_OFFSET,
      road.waypoints[i],
    );
  }
  for (let i = 0; i < road.segmentDist.length; i++)
    road.segmentDist[i] = Math.sqrt(
      distanceSquared(road.waypoints[i], road.waypoints[i + 1]),
    );
}

function stationSupportedByDeck(rec, k) {
  if (rec.trustedAnchors[k]) return true;
  const { indices, distances, stationHeights, roadGrade } = rec;
  const h = stationHeights[indices[k]];
  if (!validHeight(h)) return false;
  const d = distances[indices[k]];
  if (k > 0) {
    const ph = stationHeights[indices[k - 1]];
    const span = Math.abs(d - distances[indices[k - 1]]);
    if (
      validHeight(ph) &&
      Math.abs(h - ph) <= Math.max(BRIDGE_DROP_MIN_M, span * roadGrade)
    ) {
      return true;
    }
  }
  if (k + 1 < indices.length) {
    const nh = stationHeights[indices[k + 1]];
    const span = Math.abs(distances[indices[k + 1]] - d);
    if (
      validHeight(nh) &&
      Math.abs(nh - h) <= Math.max(BRIDGE_DROP_MIN_M, span * roadGrade)
    ) {
      return true;
    }
  }
  return false;
}

const SEAM_TANGENT_COS_MAX = -0.7; // <= ~45° bend for continuous corridor seams
const SEAM_ALIGN_TOLERANCE_M = 0.5; // C0 seam alignment tolerance at shared endpoints

function endpointInwardTangent(coords, atStart) {
  if (!coords || coords.length < 2) return null;
  const a = atStart ? coords[0] : coords[coords.length - 1];
  const step = atStart ? 1 : -1;
  const startIdx = atStart ? 1 : coords.length - 2;
  const cosLat = Math.cos((a[1] * Math.PI) / 180);
  for (let i = startIdx; i >= 0 && i < coords.length; i += step) {
    const b = coords[i];
    const dx = (b[0] - a[0]) * cosLat * 111320;
    const dy = (b[1] - a[1]) * 111320;
    const len = Math.hypot(dx, dy);
    if (len > 0.5) return { tx: dx / len, ty: dy / len };
  }
  return null;
}

function buildEndpoints(coords, indices, coordKeys) {
  const endpoints = [];
  const startTan = endpointInwardTangent(coords, true);
  if (startTan) {
    endpoints.push({
      k: 0,
      coordKey: coordKeys[0],
      tx: startTan.tx,
      ty: startTan.ty,
    });
  }
  const endTan = endpointInwardTangent(coords, false);
  if (endTan && indices.length > 1) {
    const last = indices.length - 1;
    endpoints.push({
      k: last,
      coordKey: coordKeys[last],
      tx: endTan.tx,
      ty: endTan.ty,
    });
  }
  return endpoints;
}

function hasUnresolvedCliff(rec) {
  const { indices, distances, stationHeights, roadGrade } = rec;
  for (let k = 1; k < indices.length; k++) {
    const prevH = stationHeights[indices[k - 1]];
    const currH = stationHeights[indices[k]];
    if (!validHeight(prevH) || !validHeight(currH)) continue;
    const span = Math.abs(distances[indices[k]] - distances[indices[k - 1]]);
    if (
      Math.abs(currH - prevH) >
      Math.max(BRIDGE_EDGE_DROP_MIN_M, span * roadGrade)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Pure O(V+E) BFS bridge seam reconciliation over a finite set of road records.
 * Propagates supported deck elevations strictly across collinear, same-class
 * endpoint-to-endpoint seams (never matching perpendicular overpasses or
 * interior crossing stations). Also propagates `trustedAnchors` when two
 * collinear deck endpoints already agree so short 2-station continuations
 * (`[63, -31]`) repair trailing water drops.
 */
function reconcileSeamRecords(records, ground, cache) {
  if (records.length < 2) return [];
  const seamIndex = new Map();
  for (const rec of records) {
    for (const ep of rec.endpoints) {
      let bucket = seamIndex.get(ep.coordKey);
      if (!bucket) {
        bucket = [];
        seamIndex.set(ep.coordKey, bucket);
      }
      bucket.push(rec);
    }
  }
  const queue = [];
  const inQueue = new Set();
  const modified = new Set();
  const enqueue = (rec) => {
    if (inQueue.has(rec)) return;
    inQueue.add(rec);
    queue.push(rec);
  };
  for (const rec of records) enqueue(rec);
  const maxPops = records.length * 4;
  let pops = 0;
  for (let head = 0; head < queue.length && pops < maxPops; head++, pops++) {
    const src = queue[head];
    inQueue.delete(src);
    for (const epA of src.endpoints) {
      if (!stationSupportedByDeck(src, epA.k)) continue;
      const srcH = src.stationHeights[src.indices[epA.k]];
      if (!validHeight(srcH)) continue;
      const peers = seamIndex.get(epA.coordKey);
      if (!peers || peers.length < 2) continue;
      for (const dst of peers) {
        if (dst === src || dst.road.type !== src.road.type) continue;
        let lifted = false;
        let anchored = false;
        for (const epB of dst.endpoints) {
          if (epB.coordKey !== epA.coordKey) continue;
          // Require collinear continuation (opposing inward tangents, <= ~45° bend).
          if (epA.tx * epB.tx + epA.ty * epB.ty > SEAM_TANGENT_COS_MAX)
            continue;
          const dstH = dst.stationHeights[dst.indices[epB.k]];
          if (!validHeight(dstH)) continue;
          if (srcH - dstH > SEAM_ALIGN_TOLERANCE_M) {
            dst.stationHeights[dst.indices[epB.k]] = srcH;
            dst.trustedAnchors[epB.k] = true;
            lifted = true;
            if (cache) {
              const ckey = dst.cacheKeys[epB.k];
              cache.heights.delete(ckey);
              cache.heights.set(ckey, {
                height: srcH,
                settled: false,
                band: dst.stationBands?.[epB.k] ?? 0,
                refined: false,
                roadType: dst.road.type || '',
              });
            }
          } else if (
            Math.abs(srcH - dstH) <= BRIDGE_DROP_MIN_M &&
            !dst.trustedAnchors[epB.k]
          ) {
            dst.trustedAnchors[epB.k] = true;
            anchored = true;
          }
        }
        if (lifted || anchored) {
          const { repaired, changed } = stabilizeRoadHeights(
            dst.stationHeights,
            dst.indices,
            dst.distances,
            dst.road.type,
            dst.trustedAnchors,
          );
          if (lifted || changed) {
            if (cache) {
              for (let k = 0; k < dst.indices.length; k++) {
                if (!repaired[k]) continue;
                const ckey = dst.cacheKeys[k];
                cache.heights.delete(ckey);
                cache.heights.set(ckey, {
                  height: dst.stationHeights[dst.indices[k]],
                  settled: false,
                  band: dst.stationBands?.[k] ?? 0,
                  refined: false,
                  roadType: dst.road.type || '',
                });
              }
            }
            writeRoadWaypoints(
              dst.road,
              dst.indices,
              dst.distances,
              dst.stationHeights,
              ground,
            );
            dst.road.surfaceSettled = false;
            modified.add(dst.road);
            enqueue(dst);
          }
        }
      }
    }
  }
  return [...modified];
}

/**
 * Pure stateless cross-batch bridge seam reconciliation for an active set of
 * prepared photoreal roads (e.g. combining newly prepared chunks with retained
 * roads from earlier `Loaded tile` batches). Mutates lifted roads in place and
 * returns the lifted roads so callers can republish them to retention/animation.
 *
 * @param {object[]} roads
 * @param {object|null} ground
 * @param {object|undefined} viewer
 * @returns {object[]} Roads whose waypoints were lifted.
 */
export function reconcileRoadSeamHeights(roads, ground, viewer) {
  if (!roads || roads.length < 2 || (viewer && globeShown(viewer))) return [];
  // Fast pre-index by endpoint coordKey so non-connecting roads pay zero trig.
  const endpointCounts = new Map();
  const roadMeta = [];
  for (const road of roads) {
    if (!road?.surfaceReady || !road.coords || road.coords.length < 2) continue;
    const first = road.coords[0];
    const last = road.coords[road.coords.length - 1];
    const k0 = `${first[0].toFixed(6)},${first[1].toFixed(6)}`;
    const k1 = `${last[0].toFixed(6)},${last[1].toFixed(6)}`;
    endpointCounts.set(k0, (endpointCounts.get(k0) || 0) + 1);
    if (k1 !== k0) endpointCounts.set(k1, (endpointCounts.get(k1) || 0) + 1);
    roadMeta.push({ road, k0, k1 });
  }
  const records = [];
  for (const { road, k0, k1 } of roadMeta) {
    if (
      (endpointCounts.get(k0) || 0) < 2 &&
      (endpointCounts.get(k1) || 0) < 2
    ) {
      continue;
    }
    const { indices, distances } = roadHeightStations(road.coords);
    if (indices.length < 2) continue;
    const stationHeights = new Array(road.coords.length);
    const coordKeys = new Array(indices.length);
    const cacheKeys = new Array(indices.length);
    const roadType = road.type || '';
    let ok = true;
    for (let k = 0; k < indices.length; k++) {
      const idx = indices[k];
      const [lon, lat] = road.coords[idx];
      const ckey = `${lon.toFixed(6)},${lat.toFixed(6)}`;
      coordKeys[k] = ckey;
      cacheKeys[k] = ckey;
      const loc = toLonLatH(road.waypoints[idx]);
      if (!loc || !validHeight(loc.height)) {
        ok = false;
        break;
      }
      stationHeights[idx] = loc.height - DOT_HEIGHT_OFFSET;
    }
    if (!ok) continue;
    records.push({
      road,
      indices,
      distances,
      stationHeights,
      coordKeys,
      cacheKeys,
      stationBands: null,
      trustedAnchors: new Array(indices.length).fill(false),
      roadGrade: maxRoadGrade(road.type),
      endpoints: buildEndpoints(road.coords, indices, coordKeys),
    });
  }
  if (records.length < 2) return [];
  const cache = viewer ? sceneCaches.get(viewer) : null;
  const activeCache =
    cache && cache.surface === trafficSurfaceKey(viewer) ? cache : null;
  return reconcileSeamRecords(records, ground, activeCache);
}

/** Prepare only admitted roads in bounded slices; locally missing surfaces defer that road. */
export async function prepareRoadSurfaces(
  roads,
  viewer,
  ground,
  signal,
  {
    onReady,
    onMetrics,
    frameBudgetMs = 4,
    revalidate = false,
    maxAttempts = 4,
  } = {},
) {
  // Cached heights are only as good as the surface and detail they came
  // from: a provider switch drops them all, and a point now seen from a
  // closer band than its sample is re-sampled against the finer mesh.
  const surface = trafficSurfaceKey(viewer);
  let cache = sceneCaches.get(viewer);
  if (!cache || cache.surface !== surface) {
    cache = { surface, heights: new Map() };
    sceneCaches.set(viewer, cache);
  }
  const eye = findCamera(viewer)?.pose()?.position;
  const cameraAt = eye ? toLonLatH(eye) : null;
  const cameraLon = cameraAt ? cameraAt.lon : 0;
  const cameraLat = cameraAt ? cameraAt.lat : 0;
  const cameraHeight = cameraAt ? cameraAt.height : NaN;
  const heights = heightsOf(viewer);
  const start = performance.now();
  const metrics = {
    sampleCount: 0,
    sampleMs: 0,
    cacheHits: 0,
    depthHits: 0,
    roads: roads.length,
    pending: 0,
    maxSliceMs: 0,
  };
  let sliceStart = performance.now();
  let sliceSamples = 0;
  // What the view holds can only change between slices (no frame draws
  // within one), so each slice reads it once.
  let rendered, settled, globe;
  const readView = () => {
    rendered = currentRenderedFrame(viewer);
    settled = rendered?.ready === true;
    globe = globeShown(viewer);
  };
  const yieldSlice = async () => {
    metrics.maxSliceMs = Math.max(
      metrics.maxSliceMs,
      performance.now() - sliceStart,
    );
    await nextSlice();
    readView();
    sliceStart = performance.now();
    sliceSamples = 0;
    signal?.throwIfAborted();
  };
  readView();
  const location = { lon: 0, lat: 0 };
  // Hints elevated deck elevations as oblique depth-pick estimates across
  // sequential chunks of the same road class within this batch.
  const batchAnchors = new Map();
  const batchRecords = [];
  const ready = [],
    pending = [];
  for (const road of roads) {
    let resolved = true;
    let settledRoad = true;
    const { indices, distances } = roadHeightStations(road.coords);
    const stationHeights = new Array(road.coords.length);
    const coordKeys = new Array(indices.length);
    const cacheKeys = new Array(indices.length);
    const stationBands = new Array(indices.length);
    const fromCache = new Array(indices.length).fill(false);
    // `trustedAnchors` is ONLY set by verified collinear same-type bridge seam
    // propagation — NEVER from raw cached single-point hits.
    const trustedAnchors = new Array(indices.length).fill(false);
    const roadType = road.type || '';
    const roadGrade = maxRoadGrade(road.type);
    // Pre-seed an initial depth-pick estimate from any same-class cached or
    // anchored station on this road so elevated bridge chunks never start
    // oblique picks at sea level. Kept separate from `prevHeight`/`prevDist`
    // so uphill roads never mistake a far cached endpoint for a cliff drop.
    let seedEstimate;
    for (let k = 0; k < indices.length; k++) {
      const idx = indices[k];
      const [slon, slat] = road.coords[idx];
      const ckey = `${slon.toFixed(6)},${slat.toFixed(6)}`;
      coordKeys[k] = ckey;
      cacheKeys[k] = ckey;
      if (seedEstimate === undefined) {
        const anchored = batchAnchors.get(ckey);
        if (anchored !== undefined) seedEstimate = anchored;
        else {
          const cached = cache.heights.get(ckey);
          if (
            cached &&
            !(
              cached.roadType === 'motorway' &&
              roadType &&
              roadType !== 'motorway'
            )
          )
            seedEstimate = cached.height;
        }
      }
    }
    let prevHeight;
    let prevDist = 0;
    const sampleStationHeight = (
      lon,
      lat,
      estimate,
      referenceH,
      referenceSpanM,
    ) => {
      location.lon = lon;
      location.lat = lat;
      if (globe) return heights.now(location, { against: 'terrain' });
      let sampled = renderedRoadHeight(
        viewer,
        lon,
        lat,
        estimate,
        rendered,
        maxAttempts,
      );
      const abruptDrop =
        validHeight(sampled) &&
        referenceH !== undefined &&
        referenceH - sampled >
          Math.max(BRIDGE_DEPTH_VERIFY_MIN_M, referenceSpanM * roadGrade);
      if (abruptDrop && heights.supported().surface) {
        const sampleStart = performance.now();
        metrics.sampleCount++;
        sliceSamples++;
        const topDown = heights.now(location);
        metrics.sampleMs += performance.now() - sampleStart;
        const maxAllowedClimb = Math.max(
          BRIDGE_DROP_MIN_M,
          referenceSpanM * roadGrade,
        );
        if (
          validHeight(topDown) &&
          topDown > sampled &&
          topDown - referenceH <= maxAllowedClimb &&
          Math.abs(topDown - referenceH) < Math.abs(sampled - referenceH)
        ) {
          sampled = topDown;
        } else {
          metrics.depthHits++;
        }
      } else if (validHeight(sampled)) {
        metrics.depthHits++;
      }
      if (!validHeight(sampled) && heights.supported().surface) {
        const sampleStart = performance.now();
        metrics.sampleCount++;
        sliceSamples++;
        // A miss is the local mesh still missing. Draw sets, the dots
        // among them, are seen through.
        sampled = heights.now(location);
        metrics.sampleMs += performance.now() - sampleStart;
      }
      return sampled;
    };
    for (let k = 0; k < indices.length; k++) {
      const i = indices[k];
      signal?.throwIfAborted();
      const [lon, lat] = road.coords[i];
      const key = cacheKeys[k];
      const cached = cache.heights.get(key);
      const band = detailBand(cameraLon, cameraLat, cameraHeight, lon, lat);
      stationBands[k] = band;
      const spanM =
        prevHeight !== undefined ? Math.max(0, distances[i] - prevDist) : 0;
      const cachedGradeSeparated =
        !globe &&
        cached &&
        ((cached.roadType === 'motorway' &&
          roadType &&
          roadType !== 'motorway') ||
          (prevHeight !== undefined &&
            Math.abs(cached.height - prevHeight) >
              Math.max(BRIDGE_DEPTH_VERIFY_MIN_M, spanM * roadGrade)));
      let height =
        cached &&
        !cachedGradeSeparated &&
        (!revalidate || cached.refined) &&
        (cached.settled || !settled) &&
        band >= cached.band
          ? cached.height
          : undefined;
      if (height !== undefined) {
        fromCache[k] = true;
        if (!cached.settled) settledRoad = false;
        metrics.cacheHits++;
        cache.heights.delete(key);
        cache.heights.set(key, cached);
      } else {
        if (!settled) settledRoad = false;
        const floor = ground?.cachedGroundFloor?.(lat, lon);
        const anchorEst = batchAnchors.get(key);
        const waypointEst = toLonLatH(road.waypoints[i])?.height;
        const estimate =
          anchorEst !== undefined
            ? anchorEst
            : prevHeight !== undefined
              ? prevHeight
              : seedEstimate !== undefined
                ? seedEstimate
                : waypointEst;
        const sampled = sampleStationHeight(
          lon,
          lat,
          estimate,
          prevHeight,
          spanM,
        );
        // A shared floor is a safe provisional waypoint, but not permission to
        // display a photoreal road: only local measured mesh heights admit it.
        if (!validHeight(sampled)) {
          // A coarser measured height still beats an unresolved road, but any
          // fallback after a failed fresh sample must remain unsettled so the
          // finer detail or revalidation pass retries it.
          if (cached) {
            height = cached.height;
            fromCache[k] = true;
            settledRoad = false;
          } else {
            resolved = false;
            height = validHeight(floor) ? floor : 0;
          }
        } else {
          height = validHeight(floor) ? Math.max(sampled, floor) : sampled;
          cache.heights.delete(key);
          cache.heights.set(key, {
            height,
            settled,
            band,
            refined: revalidate,
            roadType,
          });
          while (cache.heights.size > 40000)
            cache.heights.delete(cache.heights.keys().next().value);
        }
      }
      stationHeights[i] = height;
      // If a road starts at a cached water dropout and immediately climbs onto
      // a bridge deck (e.g. a 2-station deck oriented from seam -> deck),
      // re-verify the cached previous station with the deck elevation estimate,
      // yielding first if this slice already spent its 1-sample GPU budget.
      if (
        !globe &&
        k > 0 &&
        fromCache[k - 1] &&
        validHeight(height) &&
        validHeight(stationHeights[indices[k - 1]])
      ) {
        const pi = indices[k - 1];
        const stepSpanM = Math.max(0, distances[i] - distances[pi]);
        const prevH = stationHeights[pi];
        if (
          height - prevH >
          Math.max(BRIDGE_DEPTH_VERIFY_MIN_M, stepSpanM * roadGrade)
        ) {
          if (sliceSamples >= 1) await yieldSlice();
          const [plon, plat] = road.coords[pi];
          const recheck = sampleStationHeight(
            plon,
            plat,
            height,
            height,
            stepSpanM,
          );
          const maxAllowedClimb = Math.max(
            BRIDGE_DROP_MIN_M,
            stepSpanM * roadGrade,
          );
          if (
            validHeight(recheck) &&
            recheck > prevH &&
            recheck - height <= maxAllowedClimb &&
            Math.abs(recheck - height) < Math.abs(prevH - height)
          ) {
            const pfloor = ground?.cachedGroundFloor?.(plat, plon);
            const verifiedH = validHeight(pfloor)
              ? Math.max(recheck, pfloor)
              : recheck;
            stationHeights[pi] = verifiedH;
            fromCache[k - 1] = false;
            const pkey = cacheKeys[k - 1];
            cache.heights.delete(pkey);
            cache.heights.set(pkey, {
              height: verifiedH,
              settled,
              band: stationBands[k - 1],
              refined: revalidate,
              roadType,
            });
          }
        }
      }
      if (validHeight(height)) {
        prevHeight = height;
        prevDist = distances[i];
      }
      // Yield immediately after a synchronous 3D-tile `sampleHeight` mini-render
      // so interactive camera drag/zoom never chains multiple pick passes in one frame.
      if (
        performance.now() - sliceStart >= frameBudgetMs ||
        sliceSamples >= 1
      ) {
        await yieldSlice();
      }
    }
    // Bridge/viaduct elevation continuity: repair coarse-LOD dropouts and
    // roof spikes on resolved photoreal roads, keeping repaired stations
    // unsettled so finer tiles upgrade them on zoom-in.
    if (!globe && resolved && indices.length >= 2) {
      const { repaired, changed } = stabilizeRoadHeights(
        stationHeights,
        indices,
        distances,
        road.type,
        trustedAnchors,
      );
      if (changed) settledRoad = false;
      const rec = {
        road,
        indices,
        distances,
        stationHeights,
        coordKeys,
        cacheKeys,
        stationBands,
        trustedAnchors,
        roadGrade,
        endpoints: buildEndpoints(road.coords, indices, coordKeys),
      };
      if (hasUnresolvedCliff(rec)) settledRoad = false;
      batchRecords.push(rec);
      for (let k = 0; k < indices.length; k++) {
        const key = cacheKeys[k];
        const h = stationHeights[indices[k]];
        if (!validHeight(h)) continue;
        if (stationSupportedByDeck(rec, k)) {
          const prevHint = batchAnchors.get(key);
          if (prevHint === undefined || h > prevHint) batchAnchors.set(key, h);
        }
        if (repaired[k]) {
          // Replace the raw dropout in cache as an unsettled provisional
          // height so sequential chunks inherit the deck while refinement/zoom
          // still re-samples against newly streamed fine 3D tiles.
          cache.heights.delete(key);
          cache.heights.set(key, {
            height: h,
            settled: false,
            band: stationBands[k],
            refined: false,
            roadType,
          });
        }
      }
    }
    writeRoadWaypoints(road, indices, distances, stationHeights, ground);
    road.surfaceReady = resolved;
    road.surfaceSettled = settledRoad;
    if (resolved) {
      ready.push(road);
      onReady?.(road);
    } else pending.push(road);
  }
  signal?.throwIfAborted();
  // Order-independent bridge seam reconciliation strictly over this batch
  // (never mutates roads from earlier batches or aborted runs).
  if (!globe && batchRecords.length > 1) {
    reconcileSeamRecords(batchRecords, ground, cache);
  }
  metrics.pending = pending.length;
  metrics.maxSliceMs = Math.max(
    metrics.maxSliceMs,
    performance.now() - sliceStart,
  );
  phaseTiming('surface', start, metrics);
  onMetrics?.(metrics);
  return { ready, pending, metrics };
}
