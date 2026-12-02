// BLOCKO3D runtime. createEngine() returns the global API a cart runs against.
import * as THREE from 'three';
import {
  DEFAULT_PALETTE, NCOLORS, TURN, hexColor,
  createAtlas, writeAtlas, writeAtlasTile, createMap, mapGet, mapSet, updateTransform, ensureChunks, markBox, disposeMap,
  createPaletteUniform, syncPaletteUniform, identityRemap, noTransparency,
  createVoxelMaterial, createBatchMaterial, BATCH_ATTRS, setupRenderer, mapsFromCart, tilesFromCart,
  createSceneTarget, createOutlinePass, createMaskTarget, createGrowPasses,
  voxFromCart, ensureVoxGeometry, voxMatrix, MAX_VOX, MAX_TILES, createSkyMesh, skyFade, SKY_FADE, faceDirMap, DIR_IDENTITY, createCurveUniforms, createTorchUniforms,
} from './core.js';
import { drawText, LINE_H, textWidth } from './font.js';
import { SfxPlayer, MAX_SFX, CHANNELS, decodeSfx, decodePattern, MAX_PATTERNS, warmSounds } from './audio.js';
import { GifWriter } from './gif.js';

export const SCREEN = 256;          // square render target, scaled up with crisp pixels
const STEP = 1000 / 60;             // _update runs at a fixed 60 per second

// Keyboard -> PICO-8 style buttons: 0 left, 1 right, 2 up, 3 down, 4 O, 5 X
const KEYMAP = {
  ArrowLeft: 0, KeyA: 0, ArrowRight: 1, KeyD: 1, ArrowUp: 2, KeyW: 2, ArrowDown: 3, KeyS: 3,
  KeyZ: 4, KeyC: 4, KeyN: 4, Space: 4, KeyX: 5, KeyV: 5, KeyM: 5,
  Enter: 6, NumpadEnter: 6, KeyP: 6,   // 6 = pause (handled by the engine, like PICO-8)
};

const SAVE_LIMIT = 64 * 1024;   // characters of JSON per game

const slug = (name) => String(name || 'game').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'game';

const vec = (a, b, c) => (Array.isArray(a) ? [+a[0] || 0, +a[1] || 0, +a[2] || 0] : [+a || 0, +b || 0, +c || 0]);

export function createEngine({
  canvas, overlay, cart, onError = console.error, onLog = console.log,
  onRestart = () => location.reload(), onSave = () => {},   // boot passes a soft restart (see reset)
  onCover = null,   // the IDE passes this: the pause menu gets 'Capture cover' (never in exports)
  // Tools that read the screen long after drawing it (b3d shot, render) ask for the last frame to
  // be kept. Games never do: keeping it (preserveDrawingBuffer) slows tablet GPUs a lot, so the
  // pause menu's Screenshot and Capture cover draw the frame again and read it straight away, and
  // Capture GIF reads each frame right after it's drawn.
  keepFrame = false,
}) {
  const renderer = setupRenderer(canvas, SCREEN, { preserve: keepFrame });
  canvas = renderer.domElement;   // a fresh copy if the first try failed (see setupRenderer)
  // The player's speed settings, in the pause menu of every game and kept per device (like
  // Resolution and mute): GIF recording (off by default: recording for Capture GIF costs a lot on
  // slow devices), Outlines (on) and an FPS readout (off).
  const PERF_KEY = 'blocko3d.perf';
  const perf = { capture: false, outlines: true, fps: false };
  try { Object.assign(perf, JSON.parse(localStorage.getItem(PERF_KEY)) || {}); } catch { /* storage blocked or bad */ }
  const savePerf = () => { try { localStorage.setItem(PERF_KEY, JSON.stringify(perf)); } catch { /* storage blocked */ } };
  // Resolution: the 3D view renders at SCREEN * scale (1x, 2x or 3x); text and rectangles stay on
  // the SCREEN-sized overlay. 2x and 3x need float render targets for the outline mask.
  const canHires = renderer.extensions.has('EXT_color_buffer_float');
  const RES_KEY = 'blocky3d.res';   // the player's choice, remembered on this device
  let scale = 1;
  try { scale = canHires ? Math.min(3, Math.max(1, parseInt(localStorage.getItem(RES_KEY), 10) || 1)) : 1; } catch { /* storage blocked */ }
  const scene = new THREE.Scene();
  const perspCam = new THREE.PerspectiveCamera(90, 1, 0.05, 2000);
  const orthoCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.05, 2000);   // cam_set_ortho
  let camera = perspCam;
  let target = createSceneTarget(SCREEN * scale);
  let masks = null;   // two float targets for growing outlines at 2x / 3x
  const camPos = [0, 6, -10], camLook = [0, 0, 0];
  const ctx = overlay.getContext('2d');
  overlay.width = overlay.height = SCREEN;

  let palette = Array.isArray(cart.palette) && cart.palette.length === NCOLORS ? [...cart.palette] : [...DEFAULT_PALETTE];
  const palU = createPaletteUniform(palette);
  const outlinePass = createOutlinePass(target, palU);
  outlinePass.uniforms.uNear.value = camera.near;
  outlinePass.uniforms.uFar.value = camera.far;
  const growPasses = createGrowPasses(palU);
  growPasses.paint.uNear.value = camera.near;
  growPasses.paint.uFar.value = camera.far;

  function setScale(k) {
    scale = canHires ? Math.min(3, Math.max(1, k | 0)) : 1;
    try { localStorage.setItem(RES_KEY, String(scale)); } catch { /* storage blocked */ }
    const size = SCREEN * scale;
    renderer.setSize(size, size, false);
    target.dispose();
    target = createSceneTarget(size);
    if (masks) { masks[0].dispose(); masks[1].dispose(); masks = null; }
    if (scale > 1) masks = [createMaskTarget(size), createMaskTarget(size)];
    const u = outlinePass.uniforms;
    u.tColor.value = target.textures[0]; u.tInfo.value = target.textures[1]; u.tDepth.value = target.depthTexture;
  }
  setScale(scale);
  const sky = createSkyMesh(palU);
  scene.add(sky);
  const atlas = createAtlas();
  const cartTiles = tilesFromCart(cart);
  writeAtlas(atlas, cartTiles);
  // tile_sub: which cart tile's picture each tile number shows (itself unless substituted)
  const tileSubs = Uint8Array.from({ length: MAX_TILES }, (_, i) => i);
  function subTile(t, src) {
    if (tileSubs[t] === src) return;
    tileSubs[t] = src;
    writeAtlasTile(atlas, t, cartTiles[src]);
    atlas.needsUpdate = true;
  }
  const tileNum = (v, what) => {
    if (!Number.isInteger(v) || v < 1 || v >= MAX_TILES) throw new Error(`tile_sub: ${what} must be a tile number from 1 to ${MAX_TILES - 1} (got ${v})`);
    return v;
  };
  const maps = mapsFromCart(cart);
  const sounds = Array.from({ length: MAX_SFX }, (_, i) => (cart.sfx && cart.sfx[i]) || null);
  const decodedSounds = sounds.map((str) => (str ? decodeSfx(str) : null));
  const patterns = Array.from({ length: MAX_PATTERNS }, (_, i) => decodePattern(cart.music && cart.music[i]));
  const audio = new SfxPlayer();
  // make the cart's sounds and music ahead of time, in idle moments (not for the headless tools,
  // which never play sound), so the first sfx() or music() doesn't stall a frame
  if (!keepFrame) warmSounds(cart.sfx || [], cart.music || []);
  // the storage keys (save, res, mute) keep the pre-BLOCKO3D name, so saves made before still load
  const saveKey = 'blocky3d.save.' + slug(cart.name);
  const voxels = voxFromCart(cart);

  // ---- draw state (PICO-8 style: persists until changed)
  let remap = identityRemap();
  let trans = noTransparency();
  let bgColor = 0;
  let bgHorizon = -1;   // bg(sky, horizon): the horizon color, or -1 for a plain background
  let bgFade = SKY_FADE;   // bg(sky, horizon, center, range): the fade, as the sky shader takes it
  let outlineColor = -1;   // -1 = no outline (the default)
  let outlineInner = true; // false: outline(c, false), only the outer outline, no inner edges
  let repeatState = null;    // repeat(x, y, z, n): [period x, y, z (0 = not that axis), n], or null
  let fillN = 0, fillC = 0;  // fillp(n, c): fraction of pixels (0-1) and palette index
  let fogState = null;     // fog(c, near, far): [palette index, near, far], or null for none (the default)
  let cursorY = 0;
  let drawId = 0, anyOutline = false;
  // clip(): a rectangle of the screen (inclusive corners, screen pixels) or null for all of it.
  // Each clip() starts a new view; a view keeps the 3D draws made while it's current and is drawn
  // in its rectangle with the camera, fov and bg as they are when the view ends (the next clip()
  // or the end of _draw). A game that never calls clip() has one full-screen view, as before.
  let clipRect = null, fovDeg = 90, orthoW = 0;   // orthoW: cam_set_ortho's width, 0 = perspective
  let curve = [0, 'view', 'down'];      // cam_set_curve(k, along, push)
  const curveU = createCurveUniforms();   // shared by every draw's material, set per view
  const torchU = createTorchUniforms();   // likewise: this frame's torches, from each view's camera
  let torches = [];                       // torch(x, y, z, near, far) this frame: [x, y, z, near, far]
  const MAX_TORCHES = 64, TORCHES_SHOWN = 8;   // a frame may add 64; each view uses its 8 nearest
  const _tv = new THREE.Vector3();
  let views = [], curView = null, lastViews = [], inDraw = false;
  const FULL = [0, 0, SCREEN - 1, SCREEN - 1];

  // ---- per-frame object pools (immediate mode: everything is re-submitted each _draw)
  const cubeGeo = new THREE.BoxGeometry(1, 1, 1);
  // Spheres: n segments around and n / 2 from pole to pole, one shared geometry per n (made on
  // first use). The default 12 is low-poly (about 130 triangles), fine for particles and flashes;
  // a big, close sphere looks smooth from about 24.
  const SPHERE_N = 12, sphereGeos = new Map();
  const sphereGeo = (n) => {
    let g = sphereGeos.get(n);
    if (!g) { g = new THREE.SphereGeometry(1, n, Math.max(2, Math.round(n / 2))); sphereGeos.set(n, g); }
    return g;
  };
  // Maps (map chunks) are one object each, from this pool. vox, cube, sphere and line3 are batched
  // instead (see below).
  const pools = { map: [] };
  const used = { map: 0 };

  function take(kind) {
    const pool = pools[kind];
    let o = pool[used[kind]];
    if (!o) {
      o = new THREE.Mesh(undefined, createVoxelMaterial(atlas, palU));
      o.matrixAutoUpdate = false;
      Object.assign(o.material.uniforms, curveU, torchU);   // the shared curve and torches, not copies per draw
      pool.push(o);
      scene.add(o);
    }
    used[kind]++;
    o.visible = true;
    // bake the current draw palette into this draw
    const u = o.material.uniforms;
    for (let i = 0; i < NCOLORS; i++) { u.uRemap.value[i] = remap[i]; u.uTrans.value[i] = trans[i]; }
    u.uOutline.value = outlineColor < 0 ? -1 : remap[outlineColor];
    u.uInner.value = outlineInner ? 1 : 0;
    if (fogState) u.uFog.value.set(fogState[0], fogState[1], fogState[2], 1); else u.uFog.value.w = 0;
    u.uPix.value = scale;
    u.uFill.value.set(fillN, fillC);
    u.uId.value = ++drawId;
    if (outlineColor >= 0 && perf.outlines) anyOutline = true;   // the player can turn outlines off
    o.userData.view = curView ? curView.i : 0;
    if (curView) curView.n++;
    return o;
  }

  // ---- batched draws. A GPU draw has a fixed cost (the CPU sets up its material and settings and
  // issues it), which added up to most of a frame on slow devices with a few hundred vox models,
  // cubes, spheres and lines. So those calls only record what to draw (recs), and each view draws
  // the records of one shape (a vox model, the cube, a sphere size, the line) in one GPU draw: a
  // batch, with every copy's placement and settings in per-copy attributes (createBatchMaterial in
  // core.js). Same pixels as one draw per call; the API stays immediate.
  const recs = [];
  let nRecs = 0;
  // pal() / palt() settings used this frame, one 64-byte row each (32 remapped colors, then 32
  // transparency flags); a draw points at its row. palVer changes whenever the setting does.
  let palCap = 64, palData = new Uint8Array(64 * palCap);
  const makePalTex = () => {
    const t = new THREE.DataTexture(palData, 64, palCap, THREE.RedFormat, THREE.UnsignedByteType);
    t.minFilter = t.magFilter = THREE.NearestFilter; t.unpackAlignment = 1; t.needsUpdate = true;
    return t;
  };
  const batchShared = { uPalStates: { value: makePalTex() }, uPix: { value: 1 } };
  let palRows = 0, palVer = 0, palRowVer = -1, palRowCur = 0;
  function palRow() {
    if (palRowVer === palVer) return palRowCur;
    if (palRows >= palCap) {
      const old = palData;
      palCap *= 2; palData = new Uint8Array(64 * palCap); palData.set(old);
      batchShared.uPalStates.value.dispose();
      batchShared.uPalStates.value = makePalTex();
    }
    const o = palRows * 64;
    for (let i = 0; i < NCOLORS; i++) { palData[o + i] = remap[i]; palData[o + 32 + i] = trans[i] ? 1 : 0; }
    palRowVer = palVer;
    return (palRowCur = palRows++);
  }
  // one draw call's record: what (kind: 'vox', 'solid' or 'line', and the shape) and its settings,
  // as the batch attributes want them; the caller fills in the placement (m) and color
  function record(kind, geo) {
    let r = recs[nRecs];
    if (!r) recs[nRecs] = r = { m: new Float64Array(16), misc: new Float32Array(4), fog: new Float32Array(4), x: new Float32Array(3) };   // m in double, as three.js keeps a matrix
    nRecs++;
    r.kind = kind; r.geo = geo;
    r.misc[0] = 0; r.misc[1] = ++drawId;
    r.misc[2] = outlineColor < 0 ? -1 : remap[outlineColor]; r.misc[3] = outlineInner ? 1 : 0;
    if (fogState) { r.fog[0] = fogState[0]; r.fog[1] = fogState[1]; r.fog[2] = fogState[2]; r.fog[3] = 1; } else r.fog.fill(0);
    r.x[0] = fillN; r.x[1] = fillC; r.x[2] = palRow();
    if (outlineColor >= 0 && perf.outlines) anyOutline = true;   // the player can turn outlines off
    r.view = curView ? curView.i : 0;
    if (curView) curView.n++;
    return r;
  }
  const _mv = new THREE.Matrix4(), _mvM = new THREE.Matrix4();
  const lineGeo = new THREE.BufferGeometry();   // a line's two ends: position.x 0 and 1 (see the line shader)
  lineGeo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0], 3));
  // the batches, one per shape, made on first use and kept
  const batches = new Map();
  function setBatchCap(b, cap) {
    const old = b.arrays;
    if (b.cap) b.ig.dispose();   // frees the old per-copy buffers on the GPU
    b.cap = cap; b.arrays = {}; b.attrs = {};
    for (const [name, size] of Object.entries(BATCH_ATTRS)) {
      const arr = new Float32Array(cap * size);
      if (old) arr.set(old[name]);
      const a = new THREE.InstancedBufferAttribute(arr, size);
      a.setUsage(THREE.DynamicDrawUsage);
      b.ig.setAttribute(name, a);
      b.arrays[name] = arr; b.attrs[name] = a;
    }
  }
  function batchFor(kind, base) {
    let b = batches.get(base);
    if (b) return b;
    const ig = new THREE.InstancedBufferGeometry();
    ig.index = base.index;
    for (const [name, a] of Object.entries(base.attributes)) ig.setAttribute(name, a);
    const material = createBatchMaterial(kind, palU, batchShared);
    Object.assign(material.uniforms, curveU, torchU);
    const mesh = kind === 'line' ? new THREE.LineSegments(ig, material) : new THREE.Mesh(ig, material);
    mesh.frustumCulled = false;   // culled per copy instead (drawBatches)
    mesh.visible = false;
    scene.add(mesh);
    b = { mesh, ig, cap: 0, n: 0 };
    setBatchCap(b, 64);
    batches.set(base, b);
    return b;
  }
  // Fill and show the batches with this view's records; skip(r) culls one.
  function drawBatches(v, several, skip) {
    for (const b of batches.values()) b.n = 0;
    batchShared.uPix.value = scale;
    let culled = 0;
    for (let i = 0; i < nRecs; i++) {
      const r = recs[i];
      if (several && r.view !== v.i) continue;
      if (skip && r.kind !== 'line' && skip(r)) { culled++; continue; }   // lines are never culled
      const b = batchFor(r.kind, r.geo);
      if (b.n >= b.cap) setBatchCap(b, b.cap * 2);
      const k = b.n++, A = b.arrays;
      A.iM0.set(r.m.subarray(0, 4), k * 4); A.iM1.set(r.m.subarray(4, 8), k * 4);
      A.iM2.set(r.m.subarray(8, 12), k * 4); A.iM3.set(r.m.subarray(12, 16), k * 4);
      if (r.kind !== 'line') {   // the camera-combined matrix, made exactly as three.js makes modelViewMatrix
        const e = _mv.multiplyMatrices(camera.matrixWorldInverse, _mvM.fromArray(r.m)).elements;
        A.iV0.set(e.slice(0, 4), k * 4); A.iV1.set(e.slice(4, 8), k * 4);
        A.iV2.set(e.slice(8, 12), k * 4); A.iV3.set(e.slice(12, 16), k * 4);
      }
      A.iMisc.set(r.misc, k * 4); A.iFog.set(r.fog, k * 4); A.iX.set(r.x, k * 3);
    }
    for (const b of batches.values()) {
      b.ig.instanceCount = b.n;
      b.mesh.visible = b.n > 0;
      if (b.n) for (const [name, a] of Object.entries(b.attrs)) { a.clearUpdateRanges(); a.addUpdateRange(0, b.n * BATCH_ATTRS[name]); a.needsUpdate = true; }
    }
    if (palRows) batchShared.uPalStates.value.needsUpdate = true;
    return culled;
  }

  // repeat(): the offsets each 3D draw is made at. [0, 0, 0] comes first and is drawn exactly as
  // without repeat; the others are whole periods away in each repeating axis, up to n each way.
  const NO_REPEAT = [[0, 0, 0]];
  function repeatOffsets() {
    if (!repeatState) return NO_REPEAT;
    const [px, py, pz, n] = repeatState;
    const steps = (p) => (p > 0 ? Array.from({ length: 2 * n + 1 }, (_, i) => (i - n) * p) : [0]);
    const out = [[0, 0, 0]];
    for (const dx of steps(px)) for (const dy of steps(py)) for (const dz of steps(pz)) if (dx || dy || dz) out.push([dx, dy, dz]);
    return out;
  }
  // a cube or sphere record: centered at (x, y, z), scaled by s, color c
  const _vm = new THREE.Matrix4();
  function placeSolid(r, x, y, z, s, c) {
    const m = r.m;
    m.fill(0); m[0] = m[5] = m[10] = +s; m[12] = +x; m[13] = +y; m[14] = +z; m[15] = 1;
    r.misc[0] = c & 31;
  }
  // move a draw's world matrix by an offset (its translation is the last column)
  function shiftMatrix(m, [dx, dy, dz]) { const e = m.elements; e[12] += dx; e[13] += dy; e[14] += dz; }

  // 2D overlay helpers: palette index -> CSS color (through pal), and sorted whole-pixel corners
  const uiColor = (i) => hexColor(palette[remap[(i | 0) & 31]] ?? 0);
  function rectBounds(x0, y0, x1, y1) {
    x0 = Math.floor(x0); y0 = Math.floor(y0); x1 = Math.floor(x1); y1 = Math.floor(y1);
    return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
  }

  function getMap(m) {
    const map = maps[m];
    if (!map) {
      if (map === null) throw new Error(`map ${m} belonged to a scene that has since been replaced by scene_load`);
      throw new Error(`map ${m} does not exist (there are ${maps.length} maps)`);
    }
    return map;
  }
  // A new map with the same blocks, pivot, position and angle as map (its own copy of the blocks).
  function cloneMap(map) {
    const c = createMap(map.w, map.h, map.d, map.origin, map.data.slice());
    c.name = map.name || '';
    c.pos = [...map.pos]; c.angle = [...map.angle];
    return c;
  }

  // ---- scenes: arrangements of map copies and vox markers, made in the Scene editor.
  // scene_load copies its maps from the cart's maps as they were at the start (templates), so a
  // level always loads undamaged. The copies made by the previous scene_load are thrown away.
  const templates = mapsFromCart(cart);
  let sceneMaps = [];   // map numbers made by the last scene_load
  function freeSceneMaps() {
    for (const i of sceneMaps) {
      if (maps[i]) disposeMap(maps[i]);
      maps[i] = null;
    }
    sceneMaps = [];
    while (maps.length && maps[maps.length - 1] === null) maps.pop();   // so a reload reuses the same numbers
  }

  // world point -> map-space point
  const _v = new THREE.Vector3();
  function toLocal(map, x, y, z) {
    updateTransform(map);
    return _v.set(x, y, z).applyMatrix4(map._inv);
  }

  // ---- input
  // Up to 4 players, PICO-8 style. Player 0 = the keyboard plus the first gamepad; the 2nd, 3rd
  // and 4th connected gamepads are players 1-3. Buttons:
  //   0 left, 1 right, 2 up, 3 down, 4 O, 5 X        (keyboard and gamepad)
  //   6 Start / pause (handled by the engine; Enter or P on the keyboard)
  //   7 A, 8 B, 9 X, 10 Y, 11 LB, 12 RB, 13 LT, 14 RT, 15 Select, 16 L3, 17 R3, 18 Home   (gamepad only)
  //   19 mouse left (or a tap), 20 mouse right, 21 mouse middle   (player 0, mouse modes 1 and 2)
  const PLAYERS = 4, NBTN = 22;
  const down = new Array(NBTN).fill(false);                                  // keyboard (player 0)
  const prevP = Array.from({ length: PLAYERS }, () => new Array(NBTN).fill(false));
  const nowP = Array.from({ length: PLAYERS }, () => new Array(NBTN).fill(false));
  const sticks = Array.from({ length: PLAYERS }, () => [[0, 0], [0, 0]]);   // raw left / right sticks

  // Browser "standard" gamepad layout: face buttons 0 A, 1 B, 2 X, 3 Y; 4 LB, 5 RB, 6 LT, 7 RT,
  // 8 Select, 9 Start, 10 L3, 11 R3, 12-15 d-pad up/down/left/right, 16 Home; axes 0/1 left
  // stick, 2/3 right stick.
  const DEAD = 0.5;
  const EXTRA = [[7, 0], [8, 1], [9, 2], [10, 3], [11, 4], [12, 5], [13, 6], [14, 7], [15, 8], [16, 10], [17, 11], [18, 16]];
  function readPad(pad, out, st) {
    const b = (i) => !!(pad.buttons[i] && pad.buttons[i].pressed);
    const ax = (i) => (Number.isFinite(pad.axes[i]) ? pad.axes[i] : 0);
    out[0] = b(14) || ax(0) < -DEAD;
    out[1] = b(15) || ax(0) > DEAD;
    out[2] = b(12) || ax(1) < -DEAD;
    out[3] = b(13) || ax(1) > DEAD;
    out[4] = b(0) || b(2);          // O: A or X
    out[5] = b(1) || b(3);          // X: B or Y
    out[6] = b(9);                  // Start: pause
    for (const [i, j] of EXTRA) out[i] = b(j);
    st[0][0] = ax(0); st[0][1] = ax(1);
    st[1][0] = ax(2); st[1][1] = ax(3);
  }

  const padState = Array.from({ length: PLAYERS }, () => new Array(NBTN).fill(false));
  function pollInput() {
    takeMouse();
    for (const s of padState) s.fill(false);
    for (const st of sticks) { st[0][0] = st[0][1] = st[1][0] = st[1][1] = 0; }
    let pads = [];
    try { pads = navigator.getGamepads ? [...navigator.getGamepads()] : []; } catch { pads = []; }
    pads.filter((pd) => pd && pd.connected).sort((a, c) => a.index - c.index).slice(0, PLAYERS)
      .forEach((pd, p) => readPad(pd, padState[p], sticks[p]));
    // the on-screen analog circles (touch_set_mode) are player 0's sticks when the pad's are centered
    for (let i = 0; i < 2; i++) {
      const t = touchSticks[i], s = sticks[0][i];
      if (Math.hypot(t[0], t[1]) > 0 && Math.hypot(s[0], s[1]) <= STICK_DEAD) { s[0] = t[0]; s[1] = t[1]; }
    }
    for (let p = 0; p < PLAYERS; p++) {
      for (let i = 0; i < NBTN; i++) {
        prevP[p][i] = nowP[p][i];
        nowP[p][i] = padState[p][i] || (p === 0 && (down[i] || held[i] || tapped[i]));
      }
    }
    tapped.fill(false);
  }

  // A stick as [x, y], each -1..1 (right and down are positive). A small round dead zone reads as
  // exactly 0, and the rest is rescaled so the edge of the dead zone is 0. If the left stick is
  // centered, it falls back to the d-pad / arrow keys, so analog code also works on a keyboard.
  const STICK_DEAD = 0.15;
  function readStick(i, p) {
    const pl = nowP[p];
    if (!pl) return [0, 0];
    const [x, y] = sticks[p][i ? 1 : 0];
    const m = Math.hypot(x, y);
    if (m > STICK_DEAD) {
      const k = Math.min(1, (m - STICK_DEAD) / (1 - STICK_DEAD)) / m;
      return [x * k, y * k];
    }
    if (i) return [0, 0];
    const dx = (pl[1] ? 1 : 0) - (pl[0] ? 1 : 0), dy = (pl[3] ? 1 : 0) - (pl[2] ? 1 : 0);
    const n = dx && dy ? Math.SQRT1_2 : 1;   // diagonals have length 1 too
    return [dx * n, dy * n];
  }
  // ---- mouse and touch, by mode: 0 off (default), 1 click (position + buttons), 2 capture
  // (pointer lock: movement for camera control; locks on the next click, and losing it pauses)
  let mouseMode = 0;
  let mx = 0, my = 0;                  // position in screen pixels (0-255 on the screen)
  let dxAcc = 0, dyAcc = 0, wheelAcc = 0;
  let mdx = 0, mdy = 0, mwheel = 0;    // what the game sees, captured once per update
  let touchId = null, tlx = 0, tly = 0;
  let menuHover = -1, menuClick = -1, menuRects = [];
  const MBTN = { 0: 19, 2: 20, 1: 21 };   // DOM mouse button -> engine button
  const tapped = new Array(NBTN).fill(false);   // a click shorter than one update still counts once
  const held = new Array(NBTN).fill(false);     // on-screen touch buttons (player 0)
  // the on-screen analog circles, -1..1, right and down positive: [0] left (stick(0)), [1] right (stick(1))
  const touchSticks = [[0, 0], [0, 0]];
  // Which touch controls the page shows. Left: 0 d-pad, 1 analog circle, 2 left/right, 3 up/down.
  // Right: 0 the O and X buttons, 1 an analog circle (stick(1)) with a small O button, 2 a touchpad
  // (finger movement goes to mouse_delta(), in any mouse mode) with a small O button.
  // The page (js/shell.js) listens through onTouchMode(left, right); while paused it always shows
  // the d-pad and both buttons, for the menu.
  let touchMode = 0, touchRight = 0, onTouchMode = null;
  const showTouchMode = () => { if (onTouchMode) onTouchMode(paused ? 0 : touchMode, paused ? 0 : touchRight); };
  const press = (b) => { down[b] = tapped[b] = true; };

  const locked = () => document.pointerLockElement === overlay;
  // What the player last pressed with: 'mouse', 'touch' or 'pen'. Resuming only captures the mouse
  // again after a mouse press. On a phone, a capture granted by the Resume tap sends every touch to
  // the game screen, so the d-pad and drag-to-look went dead (a reported bug).
  let lastPointer = 'mouse';
  window.addEventListener('pointerdown', (e) => { lastPointer = e.pointerType || 'mouse'; }, true);
  function toScreen(e) {
    const r = overlay.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * SCREEN, ((e.clientY - r.top) / r.height) * SCREEN];
  }
  function requestLock() {
    try { const pr = overlay.requestPointerLock(); if (pr && pr.catch) pr.catch(() => {}); } catch { /* not allowed now: the next click tries again */ }
  }
  function takeMouse() {   // once per update step
    mdx = dxAcc; mdy = dyAcc; mwheel = wheelAcc;
    dxAcc = dyAcc = wheelAcc = 0;
  }
  function setMouseMode(m) {
    mouseMode = [0, 1, 2].includes(m | 0) ? m | 0 : 0;
    overlay.style.touchAction = mouseMode ? 'none' : '';
    for (const b of [19, 20, 21]) down[b] = false;
    touchId = null;
    if (mouseMode !== 2 && locked()) document.exitPointerLock();
  }
  // which pause menu item is under a screen point, or -1
  const menuItemAt = (x, y) => menuRects.findIndex((r) => x >= r[0] && x < r[0] + r[2] && y >= r[1] && y < r[1] + r[3]);

  overlay.addEventListener('contextmenu', (e) => { if (mouseMode) e.preventDefault(); });
  overlay.addEventListener('mousedown', (e) => {
    if (!mouseMode) return;
    if (!locked()) [mx, my] = toScreen(e);
    if (paused) { const i = menuItemAt(mx, my); if (i >= 0 && e.button === 0) menuClick = i; return; }
    if (mouseMode === 2 && !locked()) { requestLock(); return; }   // the click that captures doesn't count
    if (MBTN[e.button] !== undefined) press(MBTN[e.button]);
  });
  window.addEventListener('mouseup', (e) => { if (MBTN[e.button] !== undefined) down[MBTN[e.button]] = false; });
  window.addEventListener('mousemove', (e) => {
    if (!mouseMode) return;
    if (!locked()) {
      [mx, my] = toScreen(e);
      if (paused) { const i = menuItemAt(mx, my); if (i >= 0) menuHover = i; }
    }
    // in capture mode, a mouse that isn't captured yet doesn't turn anything (moving it to the game
    // to click would spin the view); touch drags still count, they come through pointermove
    if (!paused && (mouseMode !== 2 || locked())) { dxAcc += e.movementX || 0; dyAcc += e.movementY || 0; }
  });
  overlay.addEventListener('wheel', (e) => {
    if (!mouseMode) return;
    e.preventDefault();
    wheelAcc += e.deltaMode === 1 ? e.deltaY / 3 : e.deltaMode === 2 ? e.deltaY : e.deltaY / 100;   // in notches, down positive
  }, { passive: false });

  // Touch: in mode 1 a tap is a left click at that spot; in mode 2 dragging gives movement.
  overlay.addEventListener('pointerdown', (e) => {
    if (!mouseMode || e.pointerType === 'mouse' || touchId !== null) return;
    e.preventDefault();             // no emulated mouse events after this
    touchId = e.pointerId;
    try { overlay.setPointerCapture(e.pointerId); } catch { /* the pointer is already gone */ }
    if (mouseMode === 1 || paused) [mx, my] = toScreen(e);
    tlx = e.clientX; tly = e.clientY;
    if (paused) { const i = menuItemAt(mx, my); if (i >= 0) menuClick = i; return; }
    if (mouseMode === 1) press(19);
  });
  overlay.addEventListener('pointermove', (e) => {
    if (e.pointerId !== touchId) return;
    if (mouseMode === 1) [mx, my] = toScreen(e);
    if (!paused) { dxAcc += e.clientX - tlx; dyAcc += e.clientY - tly; }
    tlx = e.clientX; tly = e.clientY;
  });
  const touchEnd = (e) => { if (e.pointerId === touchId) { touchId = null; down[19] = false; } };
  overlay.addEventListener('pointerup', touchEnd);
  overlay.addEventListener('pointercancel', touchEnd);

  // Losing capture (Esc, switching windows) pauses the game, like most mouse-look games.
  document.addEventListener('pointerlockchange', () => {
    if (!locked() && mouseMode === 2 && running && !paused) setPaused(true);
  });

  const pauseTapped = () => nowP.some((pl, p) => pl[6] && !prevP[p][6]);

  // ---- timing
  let frames = 0;
  // rnd's numbers: the browser's, or after srand(n) a seeded mulberry32 (same n, same sequence)
  let seed = null;
  function random() {
    if (seed === null) return Math.random();
    seed = (seed + 0x6d2b79f5) >>> 0;
    let x = seed;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  }

  // ================================================================= API
  const api = {
    // --- palette
    get palette() { return palette; },
    set palette(v) { palette = v; },
    pal(a, b) {
      palVer++;
      if (a === undefined) { remap = identityRemap(); trans = noTransparency(); return; }
      remap[a & 31] = (b ?? a) & 31;
    },
    // tile_sub(t, src): blocks of tile t show tile src's picture (all three faces), in every map,
    // until changed; tile_sub(t) puts t's own picture back, tile_sub() all of them. Not per-draw
    // state: the atlas is what the whole frame is drawn with. Always from the cart's pictures, so
    // substitutions never chain. For animated tiles (water, lava, torches) without touching maps.
    tile_sub(t, src) {
      if (t === undefined || t === null) { for (let i = 1; i < MAX_TILES; i++) subTile(i, i); return; }
      tileNum(t, 't');
      subTile(t, src === undefined || src === null ? t : tileNum(src, 'src'));
    },
    palt(i, on = true) {
      palVer++;
      if (i === undefined) { trans = noTransparency(); return; }
      trans[i & 31] = on ? 1 : 0;
    },
    // bg(c): a plain background; bg(sky, horizon, center, range): sky overhead, dithering down to
    // horizon; center and range (0-1) place the fade (see skyFade in core.js)
    bg(c, h, center, range) {
      bgColor = remap[(c | 0) & 31];
      bgHorizon = h === undefined || h === null || h === false ? -1 : remap[(h | 0) & 31];
      bgFade = skyFade(center, range);
    },
    // outline(c): outlines in color c, inner edges included; outline(c, false): only around the
    // outside of each draw; outline(): none
    outline(c, inner = true) {
      outlineColor = c === undefined || c === null || c === false ? -1 : (c | 0) & 31;
      outlineInner = outlineColor < 0 || inner !== false;
    },
    // repeat(x, y, z, n): the 3D draws after this are also drawn at whole periods away, n each way
    // (default 1, at most 3), in each axis with a period above 0 (-1 or 0: not that axis). Only the
    // picture repeats: collision and positions don't. repeat() turns it off. Draw state, like pal.
    repeat(x, y, z, n = 1) {
      const per = (v) => (+v > 0 ? +v : 0);
      const p = [per(x), per(y), per(z)];
      const k = Math.max(0, Math.min(3, Math.floor(+n) || 0));
      repeatState = p.some((v) => v > 0) && k > 0 ? [...p, k] : null;
    },
    // fillp(n, c): the 3D draws after this have the fraction n (0 none, 1 all) of their pixels, in a
    // dither pattern, drawn in color c (through pal), or not drawn at all for c = -1 (see-through).
    // fillp() turns it off. Draw state, like pal.
    fillp(n, c = 0) {
      fillN = n === undefined || n === null || n === false ? 0 : Math.max(0, Math.min(1, +n || 0));
      fillC = c === -1 ? -1 : remap[(c | 0) & 31];   // -1: see-through
    },
    // torch(x, y, z, near, far): a light that punches a hole in the fog for this frame: within near
    // blocks of it nothing is fogged, then it dithers back to the fog by far. Each view uses the 8
    // nearest to its camera (of up to 64 a frame). They're cleared at the start of each _draw
    // (torch() clears them now). Without fog, torches do nothing.
    torch(x, y, z, near = 2, far = 5) {
      if (x === undefined) { torches = []; return; }
      if (torches.length >= MAX_TORCHES) return;
      torches.push([+x || 0, +y || 0, +z || 0, Math.max(0, +near || 0), Math.max(0, +far || 0)]);
    },
    // fog(c, near, far): from near to far blocks away from the camera, 3D draws dither into color c
    // (through pal, like bg). Draw state, like pal and outline: it applies to the draws after it.
    // fog() turns it off.
    fog(c, near = 8, far = 24) {
      if (c === undefined || c === null || c === false) { fogState = null; return; }
      fogState = [remap[(c | 0) & 31], Math.max(0, +near || 0), Math.max(0, +far || 0)];
    },

    // --- camera
    cam_set_pos(x, y, z) { camPos.splice(0, 3, ...vec(x, y, z)); },
    cam_set_lookat(x, y, z) { camLook.splice(0, 3, ...vec(x, y, z)); },
    // fov in turns, across the longer side of the view (on the square screen: both ways)
    cam_set_fov(f) { fovDeg = Math.max(0.01, Math.min(0.49, +f || 0.25)) * 360; },
    // cam_set_ortho(w): orthographic: w blocks across the longer side of the view at any distance, so
    // nothing shrinks with distance (256 / w pixels per block on the full screen). The camera's
    // position and target still place it: things behind it aren't drawn. cam_set_ortho(0) or
    // cam_set_ortho(): back to perspective, with the fov as set.
    cam_set_ortho(w) { orthoW = Math.max(0, +w || 0); },
    // cam_set_curve(k, along, push): bend the picture (not collision): a point moves along push by
    // k * d^2, d its distance from the camera's target measured along `along`. along: 'view' or
    // 'side' (the camera's forward or sideways direction across the ground), 'x', 'y', 'z', or two of
    // them ('xz': a planet). push: 'down' (default), 'away' (from the camera across the ground) or
    // '+x', '-x', '+y', '-y', '+z', '-z'. Negative k pushes the other way. cam_set_curve(0): flat.
    cam_set_curve(k, along = 'view', push = 'down') {
      if (along === true) along = 'xz';        // the first version's cam_set_curve(k, true)
      if (along === false || along === undefined || along === null) along = 'view';
      along = String(along); push = String(push);
      if (!['view', 'side'].includes(along) && !/^(?!(.)\1)[xyz]{1,2}$/.test(along))
        throw new Error(`cam_set_curve: along is 'view', 'side', 'x', 'y', 'z' or two of x, y, z like 'xz'; got '${along}'`);
      if (!['down', 'away'].includes(push) && !/^[+-][xyz]$/.test(push))
        throw new Error(`cam_set_curve: push is 'down', 'away' or a direction like '+z' or '-x'; got '${push}'`);
      curve = [+k || 0, along, push];
    },
    // clip(x0, y0, x1, y1): only draw inside this rectangle (corners included, screen pixels), 3D
    // and 2D alike; clip() draws everywhere again. Each clip() starts a new 3D view, centered in
    // its rectangle, drawn with the camera as set by the time the view ends.
    clip(x0, y0, x1, y1) {
      if (x0 === undefined) clipRect = null;
      else {
        const [l, t, r, b] = rectBounds(x0, y0, x1, y1);
        clipRect = [Math.max(0, l), Math.max(0, t), Math.min(SCREEN - 1, r), Math.min(SCREEN - 1, b)];
      }
      if (inDraw) { endView(); startView(); }
      apply2dClip();
    },

    // --- maps
    map_new(w, h, d, origin = [0, 0, 0]) {
      maps.push(createMap(w | 0, h | 0, d | 0, vec(origin)));
      return maps.length - 1;
    },
    // map_copy(m): a new map with its own copy of map m's blocks, pivot, position and angle;
    // returns its number. Change or move it without touching the original.
    map_copy(m) {
      maps.push(cloneMap(getMap(m)));
      return maps.length - 1;
    },
    // map_reload(m): put cart map m's blocks back the way the cart has them (undo digging,
    // crumbling, opened doors). Only blocks: position, angle and origin stay as they are.
    // map_reload() does every cart map. Copies and map_new maps aren't cart maps.
    map_reload(m) {
      if (m === undefined || m === null) {
        templates.forEach((t, i) => { maps[i].data.set(t.data); maps[i].dirty = true; });
        return;
      }
      const t = templates[m];
      if (!Number.isInteger(m) || !t) {
        const which = templates.length ? `0-${templates.length - 1}` : 'this cart has none';
        throw new Error(`map_reload(${m}): only the cart's maps can be reloaded (${which}); copies and map_new maps have no cart data`);
      }
      maps[m].data.set(t.data);
      maps[m].dirty = true;
    },
    // map_stamp(src, dst, x, y, z): copy map src's solid blocks into map dst, with src's block
    // (0, 0, 0) landing on dst's block (x, y, z). Empty blocks in src leave dst as it is.
    map_stamp(src, dst, x, y, z) {
      const s = getMap(src), d = getMap(dst);
      const ox = Math.floor(+x || 0), oy = Math.floor(+y || 0), oz = Math.floor(+z || 0);
      for (let k = 0; k < s.d; k++) for (let j = 0; j < s.h; j++) for (let i = 0; i < s.w; i++) {
        const t = s.data[i + s.w * (j + s.h * k)];
        if (t) mapSet(d, ox + i, oy + j, oz + k, t);
      }
    },
    // map_box(m, x0, y0, z0, x1, y1, z1, t): fill the box of grid cells between two corners
    // (both included, in either order, like rect) with tile t; t = 0 carves it out. Cells past
    // the map's edge are skipped.
    map_box(m, x0, y0, z0, x1, y1, z1, t) {
      const map = getMap(m);
      const lo = (a, b) => Math.max(0, Math.floor(Math.min(+a || 0, +b || 0)));
      const hi = (a, b, n) => Math.min(n - 1, Math.floor(Math.max(+a || 0, +b || 0)));
      const ax = lo(x0, x1), bx = hi(x0, x1, map.w), ay = lo(y0, y1), by = hi(y0, y1, map.h), az = lo(z0, z1), bz = hi(z0, z1, map.d);
      const v = (t | 0) & 255;
      for (let z = az; z <= bz; z++) for (let y = ay; y <= by; y++) for (let x = ax; x <= bx; x++) map.data[x + map.w * (y + map.h * z)] = v;
      if (ax <= bx && ay <= by && az <= bz) markBox(map, ax, ay, az, bx, by, bz);   // only the chunks it touches
    },
    // scene_load(n): build scene n from the Scene editor. Returns { maps, named, things }:
    // maps = the numbers of fresh map copies, already placed (draw and collide with them),
    // named = { name: map number } for placements given a name, things = [[v, x, y, z, yaw], ...]
    // for the vox markers (the game decides what each one is). Loading a scene throws away the
    // map copies of the scene loaded before it.
    scene_load(n) {
      const list = Array.isArray(cart.scenes) ? cart.scenes : [];
      const sc = list[n];
      if (!sc) throw new Error(`scene ${n} does not exist (there are ${list.length} scenes)`);
      freeSceneMaps();
      const out = { maps: [], named: {}, things: [] };
      for (const p of sc.maps || []) {
        const t = templates[p.m];
        if (!t) continue;
        const c = cloneMap(t);
        c.pos = vec(p.pos); c.angle = vec(p.angle);
        maps.push(c);
        const i = maps.length - 1;
        sceneMaps.push(i); out.maps.push(i);
        if (p.name) out.named[p.name] = i;
      }
      for (const v of sc.vox || []) out.things.push([v.v | 0, ...vec(v.pos), +v.yaw || 0]);
      return out;
    },
    map_set_pos(m, x, y, z) { const map = getMap(m); map.pos = vec(x, y, z); map._xfDirty = true; },
    map_set_angle(m, p, y, r) { const map = getMap(m); map.angle = vec(p, y, r); map._xfDirty = true; },
    map_set_origin(m, x, y, z) {
      // keep the map where it is on screen: only the pivot moves
      const map = getMap(m);
      const o = vec(x, y, z);
      updateTransform(map);
      const d = new THREE.Vector3(o[0] - map.origin[0], o[1] - map.origin[1], o[2] - map.origin[2]).applyMatrix4(map._rot);
      map.pos = [map.pos[0] + d.x, map.pos[1] + d.y, map.pos[2] + d.z];
      map.origin = o;
      map._xfDirty = true;
    },
    // map(m, backs): backs true also draws each face's back, so through a block's transparent
    // pixels (palt) you see the inside of its far faces instead of straight through it.
    // map([a, b, ...], backs): the maps are drawn as one surface for outlines (one draw id), so no
    // line appears where they meet flat; quarter-turned maps write world face directions so their
    // creases agree (faceDirMap).
    map(m, backs = false) {
      const join = Array.isArray(m);
      const list = join ? m.map(getMap) : [getMap(m)];
      let id0 = 0;
      for (const map of list) {
        const chunks = ensureChunks(map);    // 32-block pieces; only edited ones are remade
        updateTransform(map);
        const dirs = (join && faceDirMap(map._rot)) || DIR_IDENTITY;
        for (const off of repeatOffsets()) for (const ch of chunks) {
          if (!ch.geometry) continue;        // a piece with nothing to show
          const o = take('map');
          // the pieces of a map, and repeat copies of it, share one draw id, so the outline pass treats
          // them as one surface: no outline along the seams where they meet
          if (!id0) id0 = o.material.uniforms.uId.value;
          else { o.material.uniforms.uId.value = id0; drawId--; }
          o.material.uniforms.uDirMap.value = dirs;
          o.geometry = ch.geometry;
          o.matrix.copy(map._m);
          if (off !== NO_REPEAT[0]) shiftMatrix(o.matrix, off);
          o.material.side = backs ? THREE.DoubleSide : THREE.FrontSide;
        }
      }
    },
    mget(m, x, y, z) { return mapGet(getMap(m), Math.floor(x), Math.floor(y), Math.floor(z)); },
    mset(m, x, y, z, t) { mapSet(getMap(m), Math.floor(x), Math.floor(y), Math.floor(z), t | 0); },
    msetw(m, x, y, z, t) {
      const map = getMap(m), p = toLocal(map, x, y, z);
      mapSet(map, Math.floor(p.x), Math.floor(p.y), Math.floor(p.z), t | 0);
    },
    // first block hit along a ray: [t, xi, yi, zi, nx, ny, nz, d]; n is the face hit as a grid
    // direction, so mset(m, xi + nx, yi + ny, zi + nz, t) places a block on it
    mray(m, ox, oy, oz, dx, dy, dz, maxd = 100) {
      return rayQuery(getMap(m), +ox || 0, +oy || 0, +oz || 0, +dx || 0, +dy || 0, +dz || 0, +maxd || 0);
    },
    // a point in map m's own grid -> where it is in the world now, and back (not rounded to cells,
    // unlike mgetw). Both use the map's current pos, origin and angle, like map() and mgetw().
    mtow(m, x, y, z) {
      const map = getMap(m);
      updateTransform(map);
      _v.set(+x || 0, +y || 0, +z || 0).applyMatrix4(map._m);
      return [_v.x, _v.y, _v.z];
    },
    wtom(m, x, y, z) {
      const p = toLocal(getMap(m), +x || 0, +y || 0, +z || 0);
      return [p.x, p.y, p.z];
    },
    mgetw(m, x, y, z, r) {
      const map = getMap(m), p = toLocal(map, x, y, z);
      if (r === undefined) {
        const xi = Math.floor(p.x), yi = Math.floor(p.y), zi = Math.floor(p.z);
        return [mapGet(map, xi, yi, zi), xi, yi, zi];
      }
      return sphereQuery(map, p.x, p.y, p.z, +r);
    },

    // --- vox models: 8 x 8 x 8 voxels = 1 block, placed by their pivot
    vox(n, x, y, z, pitch = 0, yaw = 0, roll = 0, sx = 1, sy = sx, sz = sx) {
      const i = n | 0;
      if (i < 0 || i >= MAX_VOX) throw new Error(`vox ${n} does not exist (models are 0-${MAX_VOX - 1})`);
      const v = voxels[i];
      if (!v) return;                     // an unused slot draws nothing
      const geometry = ensureVoxGeometry(v);
      voxMatrix(v, [+x || 0, +y || 0, +z || 0], [+pitch || 0, +yaw || 0, +roll || 0], [+sx, +sy, +sz], _vm);
      for (const [dx, dy, dz] of repeatOffsets()) {
        const r = record('vox', geometry);
        r.m.set(_vm.elements); r.m[12] += dx; r.m[13] += dy; r.m[14] += dz;
      }
    },

    // --- primitives (color is a palette index)
    cube(x, y, z, s = 1, c = 7) {
      for (const [dx, dy, dz] of repeatOffsets()) placeSolid(record('solid', cubeGeo), x + dx, y + dy, z + dz, s, c);
    },
    // sphere(x, y, z, r, c, n): n segments around (3-64, default 12), n / 2 from pole to pole
    sphere(x, y, z, r = 0.5, c = 7, n = SPHERE_N) {
      const g = sphereGeo(Math.max(3, Math.min(64, Math.round(+n) || SPHERE_N)));
      for (const [dx, dy, dz] of repeatOffsets()) placeSolid(record('solid', g), x + dx, y + dy, z + dz, r, c);
    },
    line3(x1, y1, z1, x2, y2, z2, c = 7) {
      for (const [dx, dy, dz] of repeatOffsets()) {
        const r = record('line', lineGeo), m = r.m;
        m[0] = x1 + dx; m[1] = y1 + dy; m[2] = z1 + dz; m[4] = x2 + dx; m[5] = y2 + dy; m[6] = z2 + dz;
        r.misc[0] = c & 31;
      }
    },

    // --- 2D overlay text (screen is 256 x 256; 7 x 10 pixel character cells)
    // oc: outline color (omit, null or -1 for none); sx, sy: whole-number scale (sy defaults to sx)
    print(str, x, y, c = 7, oc = null, sx = 1, sy = sx) {
      if (x === undefined) { x = 0; y = cursorY; }
      sx = Math.max(1, Math.round(+sx || 1)); sy = Math.max(1, Math.round(+sy || sx));
      const outlined = oc !== undefined && oc !== null && oc !== false && oc >= 0;
      const end = drawText(ctx, str, x | 0, y | 0, uiColor(c), outlined ? uiColor(oc) : null, sx, sy);
      cursorY = (y | 0) + LINE_H * sy * (String(str).split('\n').length);
      return end;
    },
    // 2D rectangles on the same layer as print; both corners included, like PICO-8
    rect(x0, y0, x1, y1, c = 7) {
      const [l, t, r, b] = rectBounds(x0, y0, x1, y1);
      ctx.fillStyle = uiColor(c);
      ctx.fillRect(l, t, r - l + 1, 1);
      ctx.fillRect(l, b, r - l + 1, 1);
      ctx.fillRect(l, t, 1, b - t + 1);
      ctx.fillRect(r, t, 1, b - t + 1);
    },
    rectfill(x0, y0, x1, y1, c = 7) {
      const [l, t, r, b] = rectBounds(x0, y0, x1, y1);
      ctx.fillStyle = uiColor(c);
      ctx.fillRect(l, t, r - l + 1, b - t + 1);
    },
    printh(...args) { onLog(args.map(String).join(' ')); },

    // --- sound: n is a sound number (0-63) or a sound string from the Sfx tab
    // sfx(n) plays on a free channel; sfx(n, ch) on channel ch (0-3);
    // sfx(-1) stops everything, sfx(-1, ch) stops a channel, sfx(-2, ch) lets a loop finish.
    sfx(n, channel = -1, offset = 0, length = 32) {
      if (n === -1) { audio.stop(channel); return; }
      if (n === -2) { audio.release(channel); return; }
      const str = typeof n === 'string' ? n : sounds[n | 0];
      if (typeof n === 'string' && !decodeSfx(n)) throw new Error('sfx: that string is not a sound from the Sfx tab');
      if (!str) return;                  // an empty slot plays nothing
      audio.play(str, channel < CHANNELS ? channel : -1, offset, length);
    },

    // music(n) plays from pattern n of the Music tab; music(-1) stops.
    // fade: milliseconds to fade in (or out, with -1).
    music(n, fade = 0) {
      if (n < 0) { audio.musicStop(fade); return; }
      if ((n | 0) >= MAX_PATTERNS) throw new Error(`music ${n} does not exist (patterns are 0-${MAX_PATTERNS - 1})`);
      audio.music(() => patterns, () => decodedSounds, n | 0, fade);
    },

    // --- persistent data: any JSON value, kept in this browser, per game name
    save(value) {
      try {
        if (value === undefined || value === null) { localStorage.removeItem(saveKey); onSave(null); return true; }
        const json = JSON.stringify(value);
        if (json.length > SAVE_LIMIT) throw new Error(`save: data is too big (${json.length} characters, the limit is ${SAVE_LIMIT})`);
        localStorage.setItem(saveKey, json);
        onSave(json);
        return true;
      } catch (e) {
        if (e.message.startsWith('save:')) throw e;
        return false;                    // storage blocked (private window, etc.)
      }
    },
    load() {
      try { const json = localStorage.getItem(saveKey); return json === null ? null : JSON.parse(json); }
      catch { return null; }
    },

    // --- input
    // p: player 0-3 (0 = keyboard + first gamepad)
    btn(i, p = 0) { const pl = nowP[p | 0]; return !!(pl && pl[i | 0]); },

    // --- mouse and touch: mouse_set_mode(0 off | 1 click | 2 capture)
    mouse_set_mode(m) { setMouseMode(m); },
    mouse_pos() { return [mx, my]; },                 // screen pixels, like print and rect
    mouse_delta() { return [mdx, mdy]; },             // movement since the last update, in pixels
    mouse_wheel() { return mwheel; },                 // scroll since the last update, in notches (down +)
    mouse_locked() { return locked(); },              // is the mouse captured (mode 2)?
    // the ray from the camera through the cursor (the screen center in capture mode):
    // [ox, oy, oz, dx, dy, dz], d of length 1
    // the view under the cursor (with mouse capture: the middle of the first view, like a crosshair)
    mouse_ray() {
      if (mouseMode !== 2) return screenRay(mx, my);
      const r = lastViews.length ? lastViews[0].rect : FULL;
      return screenRay((r[0] + r[2] + 1) / 2, (r[1] + r[3] + 1) / 2);
    },
    // stick(0) = left, stick(1) = right: [x, y], -1..1, right and down positive
    stick(i = 0, p = 0) { return readStick(i | 0, p | 0); },
    btnp(i, p = 0) { const pl = nowP[p | 0]; return !!(pl && pl[i | 0] && !prevP[p | 0][i | 0]); },

    // --- time + math helpers (angles in turns, like PICO-8)
    time() { return frames / 60; },
    // touch_set_mode(left, right): the touch controls of a phone screen. left: 0 d-pad (default),
    // 1 analog circle (feeds stick(0), and the arrow buttons past halfway), 2 left/right, 3 up/down.
    // right: 0 the O and X buttons (default), 1 an analog circle (feeds stick(1) only, no buttons),
    // 2 a touchpad (feeds mouse_delta(), for looking around); 1 and 2 have a small O button beside
    // them. Leaving right out means 0.
    // menuitem(i, label, fn): the game's own pause menu item in slot i (1-5), after Resume. label is
    // cut to 16 characters; menuitem(i) removes the item; leaving fn out keeps the item's function.
    // fn(b) gets the button that chose it: 4 O (or Enter, a click, a tap), 5 X, 0 left, 1 right.
    // The game resumes afterwards unless fn returns true (the menu stays, e.g. for a toggle).
    menuitem(i, label, fn) {
      const n = Number(i);
      if (!Number.isInteger(n) || n < 1 || n > 5) throw new Error(`menuitem(${i}, ...): the slot is 1 to 5`);
      if (label === undefined || label === null) { customItems[n] = null; return; }
      const old = customItems[n];
      customItems[n] = { label: String(label).slice(0, 16), fn: typeof fn === 'function' ? fn : old ? old.fn : null };
    },
    touch_set_mode(n, r = 0) {
      touchMode = [0, 1, 2, 3].includes(n | 0) ? n | 0 : 0;
      touchRight = [0, 1, 2].includes(r | 0) ? r | 0 : 0;
      if (touchRight !== 1) touchSticks[1][0] = touchSticks[1][1] = 0;
      showTouchMode();
    },
    // freeze(n, fn): for the next n updates, call fn instead of _update (nothing at all without fn).
    // _draw keeps running, so the picture holds still: hit-stun, a pause before a death, a shake.
    // Calling it again replaces the current freeze; freeze(0) ends it.
    freeze(n, fn) { freezeN = Math.max(0, Math.floor(+n || 0)); freezeFn = typeof fn === 'function' ? fn : null; },
    t() { return frames / 60; },
    rnd(n = 1) { const r = random(); return Array.isArray(n) ? n[Math.floor(r * n.length)] : r * n; },
    // srand(n): from now on rnd gives the same sequence for the same n (mulberry32); srand() goes
    // back to the browser's random numbers
    srand(n) { seed = n == null ? null : Math.round(Number(n) * 65536) >>> 0; },
    flr: Math.floor, ceil: Math.ceil, abs: Math.abs, sqrt: Math.sqrt, min: Math.min, max: Math.max,
    sgn(x) { return x < 0 ? -1 : 1; },
    mid(a, b, c) { return Math.max(Math.min(a, b), Math.min(Math.max(a, b), c)); },
    sin(a) { return Math.sin(a * TURN); },
    cos(a) { return Math.cos(a * TURN); },
    atan2(dx, dy) { return ((Math.atan2(dy, dx) / TURN) + 1) % 1; },

    // --- helpers for the things every 3D game writes by hand (angles in turns, like everything else)
    // dist(a, b): distance between two points, as arrays ([x, y] or [x, y, z]) or objects with
    // x, y and (optionally) z. Missing values count as 0. Distance along the ground: dist([a.x, a.z], [b.x, b.z]).
    dist(a, b) {
      const v = (p) => (Array.isArray(p) ? p : p && typeof p === 'object' ? ('z' in p ? [p.x, p.y, p.z] : [p.x, p.y]) : [+p]);
      const A = v(a), B = v(b);
      let s = 0;
      for (let i = 0; i < Math.max(A.length, B.length); i++) { const d = (+A[i] || 0) - (+B[i] || 0); s += d * d; }
      return Math.sqrt(s);
    },
    // dir3(yaw, pitch): the unit direction [x, y, z] for a yaw and pitch, in the engine's axes:
    // yaw 0 looks along +z and turns toward +x; positive pitch looks up.
    dir3(yaw = 0, pitch = 0) {
      const cp = Math.cos(pitch * TURN);
      return [Math.sin(yaw * TURN) * cp, Math.sin(pitch * TURN), Math.cos(yaw * TURN) * cp];
    },
    // yaw_to(dx, dz): the yaw that faces along (dx, dz); dir3(yaw_to(dx, dz)) points that way
    yaw_to(dx, dz) { return ((Math.atan2(+dx || 0, +dz || 0) / TURN) + 1) % 1; },
    // angdiff(a, b): the shortest turn from angle a to angle b, between -0.5 and 0.5
    angdiff(a, b) { return ((((b - a) % 1) + 1.5) % 1) - 0.5; },
    // mod(a, b): a true modulus, from 0 up to (not including) |b|, also for negative a (JavaScript's %
    // is a remainder: -1 % 4 is -1, mod(-1, 4) is 3). Works on fractions: mod(-0.25, 1) is 0.75.
    mod(a, b) { b = Math.abs(b); const m = a - b * Math.floor(a / b); return m >= b ? 0 : m + 0; },
    // cam_orbit(target, yaw, pitch, dist): put the camera dist away from target, looking at it with
    // this yaw and pitch (the camera's own view direction: a negative pitch looks down from above)
    cam_orbit(target, yaw = 0, pitch = 0, d = 8) {
      const t = vec(target && !Array.isArray(target) && typeof target === 'object' ? [target.x, target.y, target.z] : target);
      const f = api.dir3(yaw, pitch);
      camPos.splice(0, 3, t[0] - f[0] * d, t[1] - f[1] * d, t[2] - f[2] * d);
      camLook.splice(0, 3, ...t);
    },
    // lerp(a, b, t): t of the way from a to b (numbers, or arrays element by element, like
    // positions). Easing toward a target each update: x = lerp(x, target, 0.1). Not for angles:
    // for those, a += angdiff(a, b) * t goes the short way round.
    lerp(a, b, t) {
      if (Array.isArray(a)) return a.map((v, i) => v + ((Array.isArray(b) ? b[i] : b) - v) * t);
      return a + (b - a) * t;
    },
    // mpush(maps, x, y, z, r): push a sphere out of the solid blocks of one map or a list of maps
    // (a few passes, for corners). Returns [x, y, z, nx, ny, nz, ground]: where the sphere ends up,
    // the overall direction it was pushed (all 0 if it touched nothing: ny > 0.5 is standing on
    // something, ny < -0.5 a ceiling, a sideways push a wall), and the map it stands on, or -1.
    mpush(maps, x, y, z, r) {
      const list = Array.isArray(maps) ? maps : [maps];
      x = +x || 0; y = +y || 0; z = +z || 0;
      let px = 0, py = 0, pz = 0, ground = -1, best = 0.5;
      for (let pass = 0; pass < 3; pass++) {
        let moved = false;
        for (const m of list) {
          const h = api.mgetw(m, x, y, z, r);
          if (!h[0]) continue;
          const [, , , , nx, ny, nz, d] = h;
          x += nx * d; y += ny * d; z += nz * d;
          px += nx * d; py += ny * d; pz += nz * d;
          if (ny > best) { best = ny; ground = m | 0; }   // the most upward push is what we stand on
          moved = true;
        }
        if (!moved) break;
      }
      const L = Math.hypot(px, py, pz);
      return L > 1e-9 ? [x, y, z, px / L, py / L, pz / L, ground] : [x, y, z, 0, 0, 0, ground];
    },
    // textw(str, sx): how wide print(str) is in pixels, at scale sx (longest line)
    textw(str, sx = 1) { return textWidth(String(str)) * Math.max(1, Math.round(+sx || 1)); },
    // printc(str, y, c, oc, sx, sy): print centered across the clip area (the whole screen without clip)
    printc(str, y, c = 7, oc = null, sx = 1, sy = sx) {
      const [x0, , x1] = clipRect || FULL;
      return api.print(str, x0 + Math.floor((x1 - x0 + 1 - api.textw(str, sx)) / 2), y, c, oc, sx, sy);
    },
  };

  // Sphere vs voxels in map space. Returns the deepest hit with a world-space push-out.
  // First solid block along a ray, in map space: [t, xi, yi, zi, nx, ny, nz, d] with the face hit
  // as a grid direction (n) and the distance along the ray (d, in world units, since map transforms
  // don't scale). Steps through the grid one cell at a time (Amanatides & Woo), after clipping the
  // ray to the map's box. A ray starting inside a solid block hits it at d = 0 with n = 0.
  const _ro = new THREE.Vector3(), _rd = new THREE.Vector3();
  function rayQuery(map, ox, oy, oz, dx, dy, dz, maxd) {
    const MISS = [0, 0, 0, 0, 0, 0, 0, 0];
    if (!(dx || dy || dz)) return MISS;
    updateTransform(map);
    const o = _ro.set(ox, oy, oz).applyMatrix4(map._inv);
    const d = _rd.set(dx, dy, dz).transformDirection(map._inv);   // unit length, map space
    const O = [o.x, o.y, o.z], D = [d.x, d.y, d.z], size = [map.w, map.h, map.d];
    let t0 = 0, t1 = maxd, enter = -1;
    for (let a = 0; a < 3; a++) {               // clip to the map's box [0, size]
      if (Math.abs(D[a]) < 1e-12) {
        if (O[a] < 0 || O[a] >= size[a]) return MISS;
        continue;
      }
      let ta = (0 - O[a]) / D[a], tb = (size[a] - O[a]) / D[a];
      if (ta > tb) [ta, tb] = [tb, ta];
      if (ta > t0) { t0 = ta; enter = a; }
      if (tb < t1) t1 = tb;
      if (t0 > t1) return MISS;
    }
    const cell = [0, 0, 0], step = [0, 0, 0], tMax = [0, 0, 0], tDelta = [0, 0, 0], n = [0, 0, 0];
    for (let a = 0; a < 3; a++) {
      const p = O[a] + D[a] * t0;
      cell[a] = Math.min(size[a] - 1, Math.max(0, Math.floor(a === enter ? p + Math.sign(D[a]) * 1e-7 : p)));
      step[a] = Math.sign(D[a]);
      tDelta[a] = step[a] ? Math.abs(1 / D[a]) : Infinity;
      tMax[a] = step[a] > 0 ? (cell[a] + 1 - O[a]) / D[a] : step[a] < 0 ? (cell[a] - O[a]) / D[a] : Infinity;
    }
    if (enter >= 0) n[enter] = -step[enter];  // entered through this face of the box
    let t = t0;
    for (;;) {
      const tile = mapGet(map, cell[0], cell[1], cell[2]);
      if (tile) return [tile, cell[0], cell[1], cell[2], n[0], n[1], n[2], t];
      const a = tMax[0] < tMax[1] ? (tMax[0] < tMax[2] ? 0 : 2) : (tMax[1] < tMax[2] ? 1 : 2);
      t = tMax[a];
      if (t > t1) return MISS;
      cell[a] += step[a];
      if (cell[a] < 0 || cell[a] >= size[a]) return MISS;
      tMax[a] += tDelta[a];
      n[0] = n[1] = n[2] = 0; n[a] = -step[a];
    }
  }

  // The ray from the camera through a screen point (in screen pixels), using the camera as last set.
  const rayCam = new THREE.PerspectiveCamera(90, 1, 0.05, 2000);
  const _rp = new THREE.Vector3(), _rOrigin = new THREE.Vector3();
  const rayOrtho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.05, 2000);
  function screenRay(sx, sy) {
    // the topmost view drawn last frame that contains the point; before any frame, the camera as set
    let v = null;
    for (let i = lastViews.length - 1; i >= 0 && !v; i--) {
      const r = lastViews[i].rect;
      if (sx >= r[0] && sx < r[2] + 1 && sy >= r[1] && sy < r[3] + 1) v = lastViews[i];
    }
    if (!v) v = { rect: clipRect || FULL, pos: camPos, look: camLook, fov: fovDeg, ortho: orthoW };
    const [x0, y0, x1, y1] = v.rect;
    const nx = ((sx - x0) / (x1 - x0 + 1)) * 2 - 1, ny = 1 - ((sy - y0) / (y1 - y0 + 1)) * 2;
    if (v.ortho > 0) {
      // orthographic: every ray points the same way; it starts where the point is on the camera's plane
      aimCamera(rayOrtho, v);
      rayOrtho.updateMatrixWorld();
      const o = _rOrigin.set(nx, ny, -1).unproject(rayOrtho);
      _rp.set(nx, ny, 1).unproject(rayOrtho).sub(o).normalize();
      o.addScaledVector(_rp, -rayOrtho.near);   // from the camera's plane, not the near clip plane
      return [o.x, o.y, o.z, _rp.x, _rp.y, _rp.z];
    }
    aimCamera(rayCam, v);
    rayCam.updateMatrixWorld();
    _rp.set(nx, ny, 0.5).unproject(rayCam).sub(rayCam.position).normalize();
    return [v.pos[0], v.pos[1], v.pos[2], _rp.x, _rp.y, _rp.z];
  }

  // Point a camera for a view: position, target, and the fov across the longer side of its rectangle.
  // An orthographic camera gets the width instead: v.ortho blocks across the longer side.
  function aimCamera(cam, v) {
    const w = v.rect[2] - v.rect[0] + 1, h = v.rect[3] - v.rect[1] + 1;
    cam.position.set(...v.pos);
    cam.lookAt(...v.look);
    if (cam.isOrthographicCamera) {
      const hw = (w >= h ? v.ortho : v.ortho * w / h) / 2, hh = (h >= w ? v.ortho : v.ortho * h / w) / 2;
      cam.left = -hw; cam.right = hw; cam.top = hh; cam.bottom = -hh;
    } else {
      cam.aspect = w / h;
      cam.fov = w > h ? 2 * Math.atan(Math.tan(v.fov * Math.PI / 360) * h / w) * 180 / Math.PI : v.fov;
    }
    cam.updateProjectionMatrix();
  }

  function sphereQuery(map, cx, cy, cz, r) {
    let best = null, bestDepth = -1;
    const x0 = Math.floor(cx - r), x1 = Math.floor(cx + r);
    const y0 = Math.floor(cy - r), y1 = Math.floor(cy + r);
    const z0 = Math.floor(cz - r), z1 = Math.floor(cz + r);
    for (let z = z0; z <= z1; z++) for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const t = mapGet(map, x, y, z);
      if (!t) continue;
      const qx = Math.max(x, Math.min(cx, x + 1)), qy = Math.max(y, Math.min(cy, y + 1)), qz = Math.max(z, Math.min(cz, z + 1));
      let dx = cx - qx, dy = cy - qy, dz = cz - qz;
      const dist = Math.hypot(dx, dy, dz);
      if (dist >= r) continue;
      let depth;
      if (dist > 1e-6) {
        depth = r - dist; dx /= dist; dy /= dist; dz /= dist;
      } else {
        // center is inside the block (a fast move, e.g. a long fall): push out through the nearest
        // face that opens onto an empty cell, so on a floor near a block edge it goes up, not
        // sideways into the next block; only when every neighbour is solid, the nearest face
        const faces = [[cx - x, -1, 0, 0], [x + 1 - cx, 1, 0, 0], [cy - y, 0, -1, 0], [y + 1 - cy, 0, 1, 0], [cz - z, 0, 0, -1], [z + 1 - cz, 0, 0, 1]];
        const open = faces.filter((g) => !mapGet(map, x + g[1], y + g[2], z + g[3]));
        const f = (open.length ? open : faces).reduce((a, b) => (b[0] < a[0] ? b : a));
        depth = r + f[0]; dx = f[1]; dy = f[2]; dz = f[3];
      }
      if (depth > bestDepth) { bestDepth = depth; best = [t, x, y, z, dx, dy, dz, depth]; }
    }
    if (!best) return [0, 0, 0, 0, 0, 0, 0, 0];
    const n = new THREE.Vector3(best[4], best[5], best[6]).applyMatrix4(map._rot);
    best[4] = n.x; best[5] = n.y; best[6] = n.z;
    return best;
  }

  // ================================================================= loop
  let hooks = {}, running = false, raf = 0, last = 0, acc = 0, manual = false;
  let freezeN = 0, freezeFn = null;   // see freeze()

  function startView() { curView = { i: views.length, rect: clipRect || FULL, n: 0 }; views.push(curView); }
  function endView() {
    if (!curView) return;
    curView.pos = [...camPos]; curView.look = [...camLook]; curView.fov = fovDeg; curView.ortho = orthoW; curView.bg = bgColor; curView.bg2 = bgHorizon; curView.fade = bgFade; curView.curve = curve;
  }
  // 2D drawing (print, rect, rectfill) is clipped to the same rectangle
  let clipped2d = false;
  function apply2dClip() {
    if (clipped2d) { ctx.restore(); clipped2d = false; }
    if (!clipRect) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(clipRect[0], clipRect[1], clipRect[2] - clipRect[0] + 1, clipRect[3] - clipRect[1] + 1);
    ctx.clip();
    clipped2d = true;
  }

  function beginDraw() {
    for (const k in used) used[k] = 0;
    nRecs = 0; palRows = 0; palRowVer = -1;
    torches = [];
    if (clipped2d) { ctx.restore(); clipped2d = false; }
    ctx.clearRect(0, 0, SCREEN, SCREEN);
    apply2dClip();
    cursorY = 0;
    drawId = 0;
    anyOutline = false;
    views = [];
    startView();
    inDraw = true;
  }

  // Restrict a render target (or the canvas, for null) to a rectangle in render pixels.
  function setArea(rt, x, y, w, h) {
    if (rt) { rt.viewport.set(x, y, w, h); rt.scissor.set(x, y, w, h); rt.scissorTest = true; }
    else { renderer.setViewport(x, y, w, h); renderer.setScissor(x, y, w, h); renderer.setScissorTest(true); }
  }

  function endDraw() {
    inDraw = false;
    endView();
    for (const k in pools) for (let i = used[k]; i < pools[k].length; i++) pools[k][i].visible = false;
    syncPaletteUniform(palU, palette);
    // the views with 3D in them, in the order they were drawn (a frame with none still shows bg)
    let list = views.filter((v) => v.n > 0);
    if (!list.length) list = [{ i: -1, rect: FULL, pos: [...camPos], look: [...camLook], fov: fovDeg, ortho: orthoW, bg: bgColor, bg2: bgHorizon, fade: bgFade, curve }];
    const S = SCREEN * scale;
    if (list.length > 1 || list[0].rect !== FULL) {
      // parts of the screen outside every view show the background
      renderer.setRenderTarget(null);
      setArea(null, 0, 0, S, S);
      renderer.setClearColor(palette[bgColor] ?? 0, 1);
      renderer.clear();
    }
    for (const v of list) drawView(v, list.length > 1);
    // back to the whole screen
    for (const rt of [target, ...(masks || [])]) { rt.viewport.set(0, 0, S, S); rt.scissor.set(0, 0, S, S); rt.scissorTest = false; }
    renderer.setRenderTarget(null);
    renderer.setViewport(0, 0, S, S); renderer.setScissorTest(false);
    lastViews = list.map((v) => ({ rect: v.rect, pos: v.pos, look: v.look, fov: v.fov, ortho: v.ortho }));
  }

  // ---- off-screen culling in a bent world. three.js skips draws whose bounding sphere is off
  // screen, but cam_set_curve moves things in the shader, after that check, so it's off while a
  // curve is on (setCurve) and this does it instead, exactly: the bend moves every point along P by
  // k * (a^2 + b^2), a and b its offsets from the target along A and B. Over a draw's box, a and b
  // each lie in a range, so the push lies between a smallest and largest value; the box stretched
  // along P over that range holds everything the draw can bend to. If that's off screen, so is the
  // draw. Never wrong (no popping at the edges); it skips what stays behind or beside the view.
  const _cullBox = new THREE.Box3(), _frustum = new THREE.Frustum(), _pv = new THREE.Matrix4();
  let lastCulled = 0;
  // The camera's view, for culling: aimFrustum() after the camera is aimed. bentVisible(box) is the
  // test above for a world box; seen(r) tells whether a batched record can show in this view (its
  // shape's bounding sphere, or with a curve its bent box), as three.js's own culling did when
  // these were objects of their own.
  const _cullM = new THREE.Matrix4(), _cullSphere = new THREE.Sphere();
  let bendK = 0;
  const bendT = [0, 0, 0], bendA = [0, 0, 0], bendB = [0, 0, 0], bendP = [0, 0, 0], lo = [0, 0, 0], hi = [0, 0, 0];
  function aimFrustum() {
    camera.updateMatrixWorld();
    _frustum.setFromProjectionMatrix(_pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const U = curveU;
    bendK = U.uCurve.value.x;
    bendT[0] = U.uCurve.value.y; bendT[1] = U.uCurve.value.z; bendT[2] = U.uCurve.value.w;
    U.uCurveA.value.toArray(bendA); U.uCurveB.value.toArray(bendB); U.uCurveP.value.toArray(bendP);
  }
  // smallest and largest square of (x - T) . D over the box lo..hi
  function sqRange(D) {
    let c = 0, e = 0;
    for (let i = 0; i < 3; i++) { c += ((lo[i] + hi[i]) / 2 - bendT[i]) * D[i]; e += ((hi[i] - lo[i]) / 2) * Math.abs(D[i]); }
    const a0 = c - e, a1 = c + e;
    return [a0 <= 0 && a1 >= 0 ? 0 : Math.min(a0 * a0, a1 * a1), Math.max(a0 * a0, a1 * a1)];
  }
  function bentVisible(box) {
    box.min.toArray(lo); box.max.toArray(hi);
    const k = bendK, [a0, a1] = sqRange(bendA), [b0, b1] = sqRange(bendB);
    const f0 = k > 0 ? k * (a0 + b0) : k * (a1 + b1), f1 = k > 0 ? k * (a1 + b1) : k * (a0 + b0);
    for (let i = 0; i < 3; i++) { const d0 = bendP[i] * f0, d1 = bendP[i] * f1; lo[i] += Math.min(d0, d1); hi[i] += Math.max(d0, d1); }
    box.min.fromArray(lo); box.max.fromArray(hi);
    return _frustum.intersectsBox(box);
  }
  function seen(r) {
    const g = r.geo;
    _cullM.fromArray(r.m);
    if (bendK) {
      if (!g.boundingBox) g.computeBoundingBox();
      return bentVisible(_cullBox.copy(g.boundingBox).applyMatrix4(_cullM));
    }
    if (!g.boundingSphere) g.computeBoundingSphere();
    return _frustum.intersectsSphere(_cullSphere.copy(g.boundingSphere).applyMatrix4(_cullM));
  }
  // with a curve: the map pieces' culling (three.js's is off then); returns how many it hid
  function cullBentMaps() {
    scene.updateMatrixWorld();
    let culled = 0;
    const pool = pools.map;
    for (let n = 0; n < used.map; n++) {
      const o = pool[n];
      if (!o.visible) continue;
      const g = o.geometry;
      if (!g.boundingBox) g.computeBoundingBox();
      if (!bentVisible(_cullBox.copy(g.boundingBox).applyMatrix4(o.matrixWorld))) { o.visible = false; culled++; }
    }
    return culled;
  }

  // the view's curve into the shared uniforms; a bent world can bend into view from outside it, so
  // three.js's own culling is off while it's on (cullBentMaps and the batches' seen() do it instead)
  function setCurve(v) {
    const [k, along, push] = v.curve || [0, 'view', 'down'];
    // the camera's forward direction across the ground (straight down: +z)
    let fx = v.look[0] - v.pos[0], fz = v.look[2] - v.pos[2];
    const len = Math.hypot(fx, fz);
    if (len < 1e-6) { fx = 0; fz = 1; } else { fx /= len; fz /= len; }
    const AXIS = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
    const dirs = along === 'view' ? [[fx, 0, fz]] : along === 'side' ? [[fz, 0, -fx]] : [...along].map((c) => AXIS[c]);
    const p = push === 'down' ? [0, -1, 0] : push === 'away' ? [fx, 0, fz] : AXIS[push[1]].map((c) => (push[0] === '-' ? -c : c));
    const U = curveU;
    U.uCurve.value.set(k, v.look[0], v.look[1], v.look[2]);
    U.uCurveA.value.set(...dirs[0]);
    U.uCurveB.value.set(...(dirs[1] || [0, 0, 0]));
    U.uCurveP.value.set(...p);
    for (const o of pools.map) o.frustumCulled = k === 0;
  }

  // this frame's torches into the shared uniforms, as positions from this view's camera
  function setTorches() {
    let list = torches;
    if (list.length > TORCHES_SHOWN) {
      const [cx, cy, cz] = camera.position.toArray();
      list = list.map((t) => [(t[0] - cx) ** 2 + (t[1] - cy) ** 2 + (t[2] - cz) ** 2, t]).sort((a, b) => a[0] - b[0]).slice(0, TORCHES_SHOWN).map((e) => e[1]);
    }
    torchU.uTorchN.value = list.length;
    if (!list.length) return;
    camera.updateMatrixWorld();
    list.forEach(([x, y, z, near, far], i) => {
      _tv.set(x, y, z).applyMatrix4(camera.matrixWorldInverse);
      torchU.uTorch.value[i].set(_tv.x, _tv.y, _tv.z, near);
      torchU.uTorchFar.value[i] = far;
    });
  }

  function drawView(v, several) {
    const [x0, y0, x1, y1] = v.rect;
    const x = x0 * scale, y = (SCREEN - 1 - y1) * scale, w = (x1 - x0 + 1) * scale, h = (y1 - y0 + 1) * scale;
    if (several) for (const k in pools) for (let i = 0; i < used[k]; i++) pools[k][i].visible = pools[k][i].userData.view === v.i;
    camera = v.ortho > 0 ? orthoCam : perspCam;
    aimCamera(camera, v);
    outlinePass.uniforms.uOrtho.value = growPasses.paint.uOrtho.value = v.ortho > 0 ? 1 : 0;
    setCurve(v);
    aimFrustum();
    lastCulled = (bendK ? cullBentMaps() : 0) + drawBatches(v, several, (r) => !seen(r));
    setTorches();
    sky.visible = v.bg2 >= 0;
    if (sky.visible) { const u = sky.material.uniforms; u.uSky.value.set(v.bg, v.bg2); u.uFade.value.set(v.fade[0], v.fade[1]); u.uPix.value = scale; }
    // 1) scene -> color + draw info + depth, inside this view only
    setArea(target, x, y, w, h);
    renderer.setRenderTarget(target);
    renderer.setClearColor(palette[v.bg] ?? 0, 1);
    renderer.clear();
    renderer.render(scene, camera);
    // 2) copy to the screen, painting outlines when any draw asked for one
    const u = outlinePass.uniforms;
    u.uAny.value = anyOutline ? 1 : 0;
    u.uRect.value.set(x, y, x + w - 1, y + h - 1);
    if (scale === 1 || !anyOutline) {
      u.uMode.value = 0;
      renderer.setRenderTarget(null);
      setArea(null, x, y, w, h);
      renderer.render(outlinePass.scene, outlinePass.camera);
      return;
    }
    // 2x / 3x: 1-pixel edge mask -> grow across -> grow down -> paint where allowed
    const g = growPasses;
    g.grow.uRect.value.set(x, y, x + w - 1, y + h - 1);
    u.uMode.value = 1;
    for (const m of masks) setArea(m, x, y, w, h);
    renderer.setRenderTarget(masks[0]);
    renderer.render(outlinePass.scene, outlinePass.camera);
    g.grow.uR.value = scale - 1;
    g.grow.tMask.value = masks[0].texture; g.grow.uDir.value.set(1, 0);
    renderer.setRenderTarget(masks[1]);
    renderer.render(g.growScene, g.camera);
    g.grow.tMask.value = masks[1].texture; g.grow.uDir.value.set(0, 1);
    renderer.setRenderTarget(masks[0]);
    renderer.render(g.growScene, g.camera);
    g.paint.tColor.value = target.textures[0]; g.paint.tInfo.value = target.textures[1];
    g.paint.tDepth.value = target.depthTexture; g.paint.tMask.value = masks[0].texture;
    renderer.setRenderTarget(null);
    setArea(null, x, y, w, h);
    renderer.render(g.paintScene, g.camera);
  }

  function guard(fn) {
    try { fn(); return true; } catch (e) { stop(); onError(e); return false; }
  }

  // ---- pause menu (Enter or P). It has its own canvas on top of the game's overlay, so pausing
  // never reads pixels back from the overlay: the game's text simply stays as it was (_draw doesn't
  // run while paused). Reading a canvas back can make phone browsers move it off the GPU, and the
  // first time that happened the menu stopped showing.
  // the built-in items; Capture GIF only shows while GIF recording is on
  const builtIn = () => [
    'Resume', 'Restart', 'Screenshot', ...(perf.capture ? ['Capture GIF'] : []),
    ...(onCover ? ['Capture cover'] : []), ...(canHires ? ['Resolution'] : []),
    'Capture', 'Outlines', 'FPS',
  ];
  // The game's own items (menuitem), slots 1-5, shown after Resume and before the built-in ones.
  // Each is { label, fn } or empty; Restart clears them (the game's _init sets them again).
  let customItems = [];
  // the menu as it stands: built-in items are their label, the game's are { slot, label }
  const menuList = () => {
    const mine = [];
    for (let i = 1; i <= 5; i++) if (customItems[i]) mine.push({ slot: i, label: customItems[i].label });
    const b = builtIn();
    return [b[0], ...mine, ...b.slice(1)];
  };
  let paused = false, menuSel = 0, note = '', noteUntil = 0, menuAge = 0;
  const menuCanvas = document.createElement('canvas');
  menuCanvas.width = menuCanvas.height = SCREEN;
  menuCanvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;image-rendering:pixelated;pointer-events:none;display:none';
  overlay.after(menuCanvas);
  const mctx = menuCanvas.getContext('2d');

  function setPaused(p) {
    paused = p;
    showTouchMode();
    menuHover = menuClick = -1;
    for (const b of [19, 20, 21]) down[b] = false;
    menuCanvas.style.display = p ? 'block' : 'none';
    if (p) {
      menuSel = 0; note = ''; menuAge = 0;
      audio.suspend();
      if (locked()) document.exitPointerLock();          // pausing frees the mouse
    } else {
      mctx.clearRect(0, 0, SCREEN, SCREEN);
      audio.resume();
      if (mouseMode === 2 && lastPointer === 'mouse') requestLock();   // and resuming captures it again (mouse only)
    }
  }

  function drawMenu() {
    const ctx = mctx;   // everything below draws on the menu's own canvas
    ctx.clearRect(0, 0, SCREEN, SCREEN);
    ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
    ctx.fillRect(0, 0, SCREEN, SCREEN);
    const list = menuList();
    menuSel = Math.min(menuSel, list.length - 1);
    const w = 168, h = 26 + list.length * 14, x = (SCREEN - w) >> 1, y = (SCREEN - h) >> 1;
    ctx.fillStyle = hexColor(DEFAULT_PALETTE[0]); ctx.fillRect(x, y, w, h);
    ctx.fillStyle = hexColor(DEFAULT_PALETTE[7]);
    ctx.fillRect(x, y, w, 1); ctx.fillRect(x, y + h - 1, w, 1); ctx.fillRect(x, y, 1, h); ctx.fillRect(x + w - 1, y, 1, h);
    drawText(ctx, 'Paused', x + ((w - textWidth('Paused')) >> 1), y + 4, hexColor(DEFAULT_PALETTE[6]));
    menuRects = list.map((_, i) => [x + 4, y + 19 + i * 14, w - 8, 14]);
    list.forEach((item, i) => {
      const on = i === menuSel;
      const onOff = (v) => (v ? 'on' : 'off');
      const text = typeof item === 'object' ? item.label : item === 'Resolution' ? `Resolution < ${scale}x >`
        : item === 'FPS' ? `FPS: ${onOff(perf.fps)}` : item === 'Capture' ? `GIF recording: ${onOff(perf.capture)}`
          : item === 'Outlines' ? `Outlines: ${onOff(perf.outlines)}` : item;
      drawText(ctx, (on ? '> ' : '  ') + text, x + 8, y + 20 + i * 14, hexColor(DEFAULT_PALETTE[on ? 10 : 7]));
    });
    if (note && performance.now() < noteUntil) {
      drawText(ctx, note, (SCREEN - textWidth(note)) >> 1, y + h + 6, hexColor(DEFAULT_PALETTE[11]), hexColor(DEFAULT_PALETTE[0]));
    }
  }

  // The game screen without the menu, at the active resolution (256, 512 or 768 square), as a PNG.
  function screenshot() {
    if (!keepFrame) redraw();   // the last frame isn't kept: draw it again and read it right away
    const S = SCREEN * scale;
    const out = document.createElement('canvas');
    out.width = out.height = S;
    const o = out.getContext('2d');
    o.imageSmoothingEnabled = false;
    o.drawImage(canvas, 0, 0, S, S);
    o.drawImage(overlay, 0, 0, S, S);   // the game's text, untouched while paused; the menu is on its own canvas
    const name = fileName('png');
    out.toBlob((blob) => { if (blob) download(blob, name); }, 'image/png');
    note = 'Screenshot saved'; noteUntil = performance.now() + 1500;
    onLog('screenshot saved: ' + name);
  }

  function fileName(ext) {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
    return `${slug(cart.name)}_${stamp}.${ext}`;
  }

  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  // ---- Capture GIF: the last 10 seconds of play, always being recorded. Every other update
  // (30 a second of game time) the screen is copied at 256 square (the 3D view plus the game's
  // text, never the menu) into a small canvas of its own and stored as palette indices in a ring
  // of 300 frames (about 20 MB). Only that canvas is read back, never the overlay, and nothing is
  // recorded while paused or in headless step mode (b3d shot/run).
  const GIF_SECONDS = 10, GIF_EVERY = 2, GIF_FRAMES = (GIF_SECONDS * 60) / GIF_EVERY;
  let gifRing = [], gifHead = 0, gifCount = 0, gifLast = -Infinity, gifBusy = false;
  let gifColors = [], gifIndex = new Map(), gifCtx = null;

  function resetGif() {
    gifHead = gifCount = 0; gifLast = -Infinity;
    gifColors = []; gifIndex = new Map();
  }

  // The palette index for a pixel read back as 0xAABBGGRR (alpha ignored): a new entry while the
  // table has room (255, keeping one for transparency), else the nearest color already in it.
  function gifColor(c) {
    let i = gifIndex.get(c);
    if (i !== undefined) return i;
    if (gifColors.length < 255) i = gifColors.push(c) - 1;
    else {
      let best = Infinity;
      for (let k = 0; k < gifColors.length; k++) {
        const d = gifColors[k];
        const dr = (c & 255) - (d & 255), dg = ((c >> 8) & 255) - ((d >> 8) & 255), db = ((c >> 16) & 255) - ((d >> 16) & 255);
        const e = dr * dr + dg * dg + db * db;
        if (e < best) { best = e; i = k; }
      }
    }
    gifIndex.set(c, i);
    return i;
  }

  function recordFrame() {
    if (!perf.capture || manual || gifBusy || frames - gifLast < GIF_EVERY) return;
    gifLast = frames;
    if (!gifCtx) {
      const c = document.createElement('canvas');
      c.width = c.height = SCREEN;
      gifCtx = c.getContext('2d', { willReadFrequently: true });
      gifCtx.imageSmoothingEnabled = false;
    }
    const g = gifCtx;
    g.fillStyle = '#000'; g.fillRect(0, 0, SCREEN, SCREEN);
    g.drawImage(canvas, 0, 0, SCREEN, SCREEN);
    g.drawImage(overlay, 0, 0, SCREEN, SCREEN);
    const rgba = new Uint32Array(g.getImageData(0, 0, SCREEN, SCREEN).data.buffer);
    let slot = gifRing[gifHead];
    if (!slot) slot = gifRing[gifHead] = { px: new Uint8Array(SCREEN * SCREEN), f: 0 };
    const px = slot.px;
    let last = -1, li = 0;
    for (let p = 0; p < rgba.length; p++) {
      const c = rgba[p] & 0xffffff;
      if (c !== last) { last = c; li = gifColor(c); }
      px[p] = li;
    }
    slot.f = frames;
    gifHead = (gifHead + 1) % GIF_FRAMES;
    if (gifCount < GIF_FRAMES) gifCount++;
  }

  // Encode the recorded frames a few at a time, so the menu keeps showing progress.
  async function saveGif() {
    if (gifBusy) return;
    if (gifCount < 2) { note = 'Nothing recorded yet'; noteUntil = performance.now() + 1500; return; }
    gifBusy = true;
    const name = fileName('gif');
    try {
      // the last 10 seconds of game time (a slow device draws less often, so 300 frames can span more)
      let list = [];
      for (let k = 0; k < gifCount; k++) list.push(gifRing[(gifHead - gifCount + k + GIF_FRAMES) % GIF_FRAMES]);
      const from = list[list.length - 1].f + GIF_EVERY - GIF_SECONDS * 60;
      list = list.filter((s) => s.f >= from);
      const colors = gifColors.map((c) => ((c & 255) << 16) | (c & 0xff00) | ((c >> 16) & 255));
      const gif = new GifWriter(SCREEN, SCREEN, colors);
      // delays in hundredths of a second from the game's own frame count, so 2 updates (3.33 cs)
      // come out as 3, 3, 4... and the GIF runs at the game's speed
      const cs = (f) => Math.round(((f - list[0].f) * 100) / 60);
      let t = performance.now();
      for (let k = 0; k < list.length; k++) {
        const next = k + 1 < list.length ? list[k + 1].f : list[k].f + GIF_EVERY;
        gif.add(list[k].px, cs(next) - cs(list[k].f));
        if (performance.now() - t > 30) {
          note = `Saving GIF ${Math.floor((k * 100) / list.length)}%`; noteUntil = Infinity;
          await new Promise((r) => setTimeout(r, 0));
          t = performance.now();
        }
      }
      download(new Blob([gif.finish()], { type: 'image/gif' }), name);
      note = 'GIF saved'; noteUntil = performance.now() + 1500;
      onLog(`gif saved: ${name} (${((list[list.length - 1].f + GIF_EVERY - list[0].f) / 60).toFixed(1)} s)`);
    } catch (e) {
      note = 'GIF failed'; noteUntil = performance.now() + 1500;
      onLog('gif failed: ' + (e && e.message));
    } finally { gifBusy = false; }
  }

  // The game screen as the cart's cover art: 256 square, the 3D view plus the game's text, no menu.
  function captureCover() {
    if (!keepFrame) redraw();   // the last frame isn't kept: draw it again and read it right away
    const out = document.createElement('canvas');
    out.width = out.height = SCREEN;
    const o = out.getContext('2d');
    o.imageSmoothingEnabled = false;
    o.drawImage(canvas, 0, 0, SCREEN, SCREEN);
    o.drawImage(overlay, 0, 0);
    onCover(out.toDataURL('image/png'));
    note = 'Cover captured'; noteUntil = performance.now() + 1500;
  }

  function menuUpdate() {
    // Any player can drive the pause menu. For a moment after pausing, choosing is ignored, so
    // a doubled press (a pause button reporting one tap twice) can't resume straight away.
    const pressed = (i) => nowP.some((pl, p) => pl[i] && !prevP[p][i]);
    if (++menuAge < 15) return;
    if (menuHover >= 0) { menuSel = menuHover; menuHover = -1; }
    const list = menuList();
    if (menuClick >= 0) {                     // a click or tap on an item chooses it
      menuSel = Math.min(menuClick, list.length - 1); menuClick = -1;
      return menuChoose(list[menuSel], 4);
    }
    if (pressed(2)) menuSel = (menuSel + list.length - 1) % list.length;
    if (pressed(3)) menuSel = (menuSel + 1) % list.length;
    const item = list[menuSel];
    if (pressed(0) || pressed(1)) {
      if (item === 'Resolution') changeRes(pressed(1) ? 1 : -1);
      else if (item === 'FPS' || item === 'Capture' || item === 'Outlines') menuChoose(item);
      else if (typeof item === 'object') menuChoose(item, pressed(1) ? 1 : 0);   // the game's item hears left / right
    }
    if (pressed(6)) menuChoose('Resume');
    else if (pressed(4) || pressed(5)) menuChoose(item, pressed(4) ? 4 : 5);
  }

  // One of the game's items: call its function with the button (0 left, 1 right, 4 O / click,
  // 5 X). The menu closes and the game resumes, unless the function returns true.
  function runItem(slot, b) {
    const it = customItems[slot];
    if (!it || !it.fn) return setPaused(false);
    let stay = false;
    if (!guard(() => { stay = it.fn(b) === true; })) return;   // an error stops the game, as anywhere
    if (!stay) setPaused(false);
  }

  function menuChoose(choice, b = 4) {
    if (typeof choice === 'object') runItem(choice.slot, b);
    else if (choice === 'Resume') setPaused(false);
    else if (choice === 'Restart') { stop(); onRestart(); }
    else if (choice === 'Screenshot') screenshot();
    else if (choice === 'Capture GIF') saveGif();
    else if (choice === 'Capture cover') captureCover();
    else if (choice === 'Resolution') changeRes(1);
    else if (choice === 'FPS') { perf.fps = !perf.fps; showFps(); savePerf(); }
    else if (choice === 'Outlines') { perf.outlines = !perf.outlines; redraw(); savePerf(); }
    else if (choice === 'Capture') {      // recording starts from now (the GIF is the 10 s after this)
      perf.capture = !perf.capture; resetGif(); savePerf();
      menuSel = menuList().indexOf('Capture');   // Capture GIF comes and goes above it
    }
  }

  // Cycle 1x -> 2x -> 3x, and redraw the paused frame at the new resolution.
  function changeRes(step) {
    setScale(((scale - 1 + step + 3) % 3) + 1);
    redraw();
  }

  // Draw the paused frame again (the game's state hasn't changed, so it's the same picture).
  function redraw() {
    ctx.clearRect(0, 0, SCREEN, SCREEN);
    beginDraw();
    if (hooks._draw && !guard(hooks._draw)) return;
    guard(endDraw);
  }

  // ---- the FPS readout: plain HTML over the top middle of the game, so it never shows in
  // screenshots or GIFs. Frames drawn per second, and the JavaScript time per frame (updates,
  // draw calls and handing them to the GPU; the GPU's own time isn't included).
  const fpsEl = document.createElement('div');
  fpsEl.style.cssText = 'position:absolute;left:50%;top:2px;transform:translateX(-50%);white-space:pre;padding:1px 4px;font:600 11px/1.3 ui-monospace,monospace;'
    + 'color:#fff;background:rgba(0,0,0,0.6);pointer-events:none;display:none;z-index:5';
  menuCanvas.after(fpsEl);
  // The time is split three ways, averaged per frame over half a second: update (the game's
  // _update, every step that frame), draw (the game's _draw, with the engine calls it makes) and
  // render (the engine turning the frame into GPU work and sending it). If they add up to much
  // less than a frame (16.7 ms) while fps is low, the GPU is the limit.
  let fpsFrames = 0, fpsUpd = 0, fpsDraw = 0, fpsRender = 0, fpsSince = performance.now();
  let frameDraw = 0, frameRender = 0;   // drawFrame's two parts, for countFrame
  function showFps() { fpsEl.style.display = perf.fps ? 'block' : 'none'; fpsFrames = fpsUpd = fpsDraw = fpsRender = 0; fpsSince = performance.now(); }
  showFps();
  function countFrame(upd) {
    if (!perf.fps) return;
    fpsFrames++; fpsUpd += upd; fpsDraw += frameDraw; fpsRender += frameRender;
    const now = performance.now();
    if (now - fpsSince >= 500) {
      const ms = (v) => (v / fpsFrames).toFixed(1);
      fpsEl.textContent = `${Math.round((fpsFrames * 1000) / (now - fpsSince))} fps  update ${ms(fpsUpd)}  draw ${ms(fpsDraw)}  render ${ms(fpsRender)} ms`;
      fpsFrames = fpsUpd = fpsDraw = fpsRender = 0; fpsSince = now;
    }
  }

  // One fixed 1/60 s step: input, then the pause menu or the game's update. False if the game threw.
  function stepOnce() {
    pollInput();
    if (paused) { menuUpdate(); return running; }
    if (pauseTapped()) { setPaused(true); return true; }
    frames++;
    if (freezeN > 0) {                     // frozen: the freeze function (if any) runs instead
      const f = freezeFn;
      freezeN--;
      if (freezeN === 0 && freezeFn === f) freezeFn = null;
      if (f && !guard(f)) return false;
    } else if (hooks._update && !guard(hooks._update)) return false;
    return true;
  }

  function drawFrame() {
    if (paused) { drawMenu(); frameDraw = frameRender = 0; return true; }
    const t0 = performance.now();
    beginDraw();
    if (hooks._draw && !guard(hooks._draw)) return false;
    const t1 = performance.now();
    if (!guard(endDraw)) return false;   // a shader the graphics driver can't compile stops here (see setupRenderer)
    recordFrame();
    frameDraw = t1 - t0; frameRender = performance.now() - t1;
    return true;
  }

  function tick(t) {
    if (!running || manual) return;
    const t0 = performance.now();
    acc += Math.min(t - last, 100);
    last = t;
    let steps = 0;
    while (acc >= STEP && steps < 4) {
      acc -= STEP; steps++;
      if (!stepOnce() || !running) return;
    }
    const upd = performance.now() - t0;
    if (steps > 0 && !drawFrame()) return;
    if (steps > 0) countFrame(upd);
    raf = requestAnimationFrame(tick);
  }

  // For tools (b3d shot/run): stop the clock and run exactly n steps, each followed by a draw, as
  // on a 60 Hz screen. With draw false only the last step draws (faster when only the end matters).
  // Returns false once the game has thrown. step(0) before start() keeps the clock from ever
  // running (reset() gives the loop back to the clock).
  function step(n = 1, draw = true) {
    manual = true; cancelAnimationFrame(raf);
    if (!running) return n === 0;
    for (let i = 0; i < n; i++) {
      if (!stepOnce() || !running) return false;
      if ((draw || i === n - 1) && !drawFrame()) return false;
    }
    return true;
  }

  function start(h) {
    hooks = h || {};
    beginDraw();
    if (!guard(endDraw)) return false;   // show the background right away
    if (hooks._init && !guard(hooks._init)) return false;
    running = true;
    last = performance.now();
    raf = requestAnimationFrame(tick);
    return true;
  }

  function stop() {
    running = false; cancelAnimationFrame(raf); audio.stop(); audio.musicStop();
    if (locked()) document.exitPointerLock();
  }

  // Put everything the game can change back the way the cart started, so the cart can run again
  // in the same page (Restart). The page, the WebGL context, fullscreen and the player's settings
  // (resolution, mute) stay as they are.
  function reset() {
    stop();
    for (const m of maps) if (m) disposeMap(m);
    maps.splice(0, maps.length, ...mapsFromCart(cart));
    sceneMaps = [];
    palette = Array.isArray(cart.palette) && cart.palette.length === NCOLORS ? [...cart.palette] : [...DEFAULT_PALETTE];
    remap = identityRemap(); trans = noTransparency(); palVer++;
    for (let i = 1; i < MAX_TILES; i++) subTile(i, i);
    bgColor = 0; bgHorizon = -1; bgFade = SKY_FADE; outlineColor = -1; outlineInner = true; fogState = null; fillN = 0; fillC = 0; repeatState = null; cursorY = 0;
    camPos.splice(0, 3, 0, 6, -10); camLook.splice(0, 3, 0, 0, 0);
    fovDeg = 90; orthoW = 0; clipRect = null; lastViews = []; curve = [0, 'view', 'down'];
    resetGif();
    frames = 0; acc = 0; freezeN = 0; freezeFn = null; seed = null; manual = false;
    touchMode = touchRight = 0; for (const t of touchSticks) t[0] = t[1] = 0; showTouchMode();
    customItems = [];
    setMouseMode(0);
    dxAcc = dyAcc = wheelAcc = mdx = mdy = mwheel = 0;
    for (const a of [down, held, tapped]) a.fill(false);
    for (const pl of nowP) pl.fill(false);
    for (const pl of prevP) pl.fill(false);
    paused = false; menuHover = menuClick = -1;
    menuCanvas.style.display = 'none';
    mctx.clearRect(0, 0, SCREEN, SCREEN);
    audio.resume();   // un-hold the sound the pause menu held
    ctx.clearRect(0, 0, SCREEN, SCREEN);
  }

  // On-screen buttons (touch controls, the pause button) press game buttons directly.
  // the on-screen touchpad (touch_set_mode(l, 2)): finger movement, already scaled, joins mouse_delta()
  function touchDelta(dx, dy) { if (!paused) { dxAcc += +dx || 0; dyAcc += +dy || 0; } }
  function setStick(x, y, i = 0) { const t = touchSticks[i ? 1 : 0]; t[0] = +x || 0; t[1] = +y || 0; }

  function setButton(i, on) {
    held[i] = !!on;
    if (on) tapped[i] = true;
  }

  // Mute is a player setting, kept per device like the resolution.
  let muted = false;
  try { muted = localStorage.getItem('blocky3d.mute') === '1'; } catch { /* storage blocked */ }
  audio.setMuted(muted);
  function setMuted(m) {
    muted = !!m;
    audio.setMuted(muted);
    try { localStorage.setItem('blocky3d.mute', muted ? '1' : '0'); } catch { /* storage blocked */ }
  }

  function key(e, isDown) {
    if (isDown) audio.unlock();   // browsers only allow sound after the player does something
    const b = KEYMAP[e.code];
    if (b === undefined) return;
    down[b] = isDown;
    if (isDown) tapped[b] = true;   // a tap shorter than one update still counts
    e.preventDefault();
  }

  return {
    api, start, stop, reset, step, key, maps, renderer, unlockAudio: () => audio.unlock(), setButton, setStick, touchDelta, setMuted,
    set onTouchMode(fn) { onTouchMode = fn; showTouchMode(); }, get touchMode() { return paused ? 0 : touchMode; }, get culled() { return lastCulled; }, get touchRight() { return paused ? 0 : touchRight; },
    get muted() { return muted; }, get paused() { return paused; }, get scale() { return scale; }, setScale,
  };
}
