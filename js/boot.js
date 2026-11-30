// Boot helpers shared by the IDE's player (player.html) and exported games.
// Bundled with the engine and three.js into runtime/blocko3d.runtime.js as window.Blocko3D.
import * as THREE from 'three';
import { createEngine } from './engine.js';
import {
  setupRenderer, createAtlas, createPaletteUniform, createVoxelMaterial, createBatchMaterial, createSkyMesh,
  createSceneTarget, createOutlinePass, createGrowPasses, DEFAULT_PALETTE,
} from './core.js';
import { warmSounds } from './audio.js';
import { drawText, textWidth, drawTitle } from './font.js';
import { mountShell, wireShell } from './shell.js';

// Raised whenever the shader code changes for a graphics driver, so the WebGL check page shows which
// one a device ran (2: Direct3D-safe dither, torches, face directions; 3: writePixel works on a copy;
// 4: palt's discard in its own step, before the color lookup).
export const SHADER_REV = 4;

let engine = null;
let overlay = null;
let runCart = null;      // the cart's code as a function returning its hooks (see start)
let reportError = null;

// Create the engine for a cart and put its whole API in the global namespace.
// Without a canvas, it builds the standard page first: the screen, touch controls and system buttons.
// Restart (pause menu) runs the cart again in the same page unless onRestart says otherwise, so
// fullscreen and the touch controls stay as they are.
export function install(cart, { canvas, overlay: ui, onError = showError, onLog = console.log, onRestart = restart, onSave, onCover, keepFrame, wire = true } = {}) {
  if (!canvas) ({ canvas, overlay: ui } = mountShell());
  overlay = ui;
  reportError = onError;
  engine = createEngine({ canvas, overlay: ui, cart, onError, onLog, onRestart, onSave, onCover, keepFrame });
  Object.defineProperties(window, Object.getOwnPropertyDescriptors(engine.api));
  window.addEventListener('keydown', (e) => engine.key(e, true));
  window.addEventListener('keyup', (e) => engine.key(e, false));
  window.addEventListener('pointerdown', () => engine.unlockAudio());
  if (wire) wireShell(engine);
  return engine;
}

// Exported games start here: the page shows the cart's cover art (or its name) with a play button,
// and nothing else happens (no 3D graphics, no game code, no sound) until the player clicks or taps
// the game, presses a key, or presses A or Start on a gamepad. Then the game installs and starts.
// The shell's buttons are wired to a stand-in until then: mute already works, anything else starts.
export function play(cart, cartFn) {
  const els = mountShell();
  warmSounds(cart.sfx || [], cart.music || []);   // the cover screen's idle time makes the sounds
  const ctx = els.overlay.getContext('2d');
  let real = null, begun = false;
  const stand = {
    setButton(i, on) { if (real) real.setButton(i, on); else if (on && i !== 6) begin(); },
    setStick(x, y, i) { if (real) real.setStick(x, y, i); },
    touchDelta(dx, dy) { if (real) real.touchDelta(dx, dy); },
    onTouchMode: null,   // set by wireShell; handed to the engine once it exists
    get muted() { if (real) return real.muted; try { return localStorage.getItem('blocky3d.mute') === '1'; } catch { return false; } },
    setMuted(m) { if (real) real.setMuted(m); else try { localStorage.setItem('blocky3d.mute', m ? '1' : '0'); } catch { /* storage blocked */ } },
  };
  wireShell(stand);

  const drawCover = (img) => {
    ctx.imageSmoothingEnabled = false;
    if (img) ctx.drawImage(img, 0, 0, 256, 256);
    else {
      // no cover art: the game's name on a plain card
      ctx.fillStyle = '#1d2b53'; ctx.fillRect(0, 0, 256, 256);
      drawTitle(ctx, cart.name, '#fff1e8', '#000000', 56, 88);   // above the play button
    }
    // the play button: a dark disc with a triangle, in the middle
    ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
    ctx.beginPath(); ctx.arc(128, 128, 24, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#fff1e8';
    ctx.beginPath(); ctx.moveTo(120, 115); ctx.lineTo(120, 141); ctx.lineTo(141, 128); ctx.closePath(); ctx.fill();
  };
  if (typeof cart.cover === 'string' && cart.cover.startsWith('data:image/')) {
    const img = new Image();
    img.onload = () => { if (!begun) drawCover(img); };
    img.onerror = () => { if (!begun) drawCover(null); };
    img.src = cart.cover;
  } else drawCover(null);
  els.overlay.style.cursor = 'pointer';

  const keyStart = (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || /^(Tab|Escape|Shift|Control|Alt|Meta|F\d+)$/.test(e.key)) return;
    e.preventDefault();
    begin();
  };
  const clickStart = () => begin();
  els.overlay.addEventListener('click', clickStart);
  window.addEventListener('keydown', keyStart);
  const padStart = () => {
    if (begun) return;
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    for (const p of pads) if (p && [0, 1, 2, 3, 9].some((b) => p.buttons[b] && p.buttons[b].pressed)) return begin();
    requestAnimationFrame(padStart);
  };
  requestAnimationFrame(padStart);

  function begin() {
    if (begun) return;
    begun = true;
    els.overlay.removeEventListener('click', clickStart);
    window.removeEventListener('keydown', keyStart);
    els.overlay.style.cursor = '';
    ctx.clearRect(0, 0, 256, 256);
    try {
      real = install(cart, { ...els, wire: false });
    } catch (e) { showError(e); return; }
    real.onTouchMode = stand.onTouchMode;   // the page follows touch_set_mode from now on
    real.unlockAudio();          // this click or key press lets the browser start sound right away
    start(cartFn);
  }
}

// Expression that collects the cart's _init/_update/_draw, whether declared with function, let or const.
export const HOOKS_EXPR = '({ _init: typeof _init === "function" ? _init : null,' +
  ' _update: typeof _update === "function" ? _update : null,' +
  ' _draw: typeof _draw === "function" ? _draw : null })';

// Wraps cart code in a function that returns its hooks. Each call runs the code from scratch with
// fresh variables, which is what lets Restart run it again (top-level let/const would clash if the
// code ran twice as a plain script). The wrapper adds no line, so error line numbers still match.
export function cartFunctionSource(code) {
  return '(function () {' + String(code || '') + '\n;return ' + HOOKS_EXPR + ';\n})';
}

// Start the game. Pass the cart as a function returning its hooks (exports and the IDE do this), or
// hooks directly, or nothing to look the hooks up in the global scope (those two can't soft-restart).
export function start(cart) {
  runCart = typeof cart === 'function' ? cart : null;
  let hooks;
  try {
    hooks = runCart ? runCart() : cart || (0, eval)(HOOKS_EXPR);
  } catch (e) { reportError(e); return false; }
  return engine.start(hooks);
}

// Run the cart again from the top, in the same page: the engine goes back to the cart's starting
// state (maps, palette, camera, time, sound) and the cart's code runs again, _init included.
export function restart() {
  if (!runCart) { location.reload(); return; }
  engine.reset();
  start(runCart);
}

export function stop() { if (engine) engine.stop(); }

// Default error display for exported games: stop and write the message on screen.
export function showError(err) {
  console.error(err);
  if (engine) engine.stop();
  if (!overlay) return;
  if (overlay.width !== 256) overlay.width = overlay.height = 256;   // the engine may have failed before sizing it
  const ctx = overlay.getContext('2d');
  const words = ('Error: ' + String((err && err.message) || err)).split(/\s+/);
  const lines = [''];
  for (const w of words) {
    const last = lines[lines.length - 1];
    if (last && textWidth(last + ' ' + w) > 248) lines.push(w); else lines[lines.length - 1] = last ? last + ' ' + w : w;
  }
  drawText(ctx, lines.join('\n'), 4, 4, '#ff004d', '#000000');
}

// For exported games: report errors thrown at load time or outside the game loop.
export function catchGlobalErrors() {
  window.addEventListener('error', (e) => showError(e.error || e.message));
}

// For the WebGL check page: build each of the engine's shaders, whole and with one part switched
// off at a time (the B3D_* switches in js/core.js), and link them without drawing anything. On a
// graphics driver that can't compile one (seen on Windows, WebGL on Direct3D 11), the parts whose
// removal makes it link are the suspects. Drawing with a broken shader can crash the graphics, so
// this only links. Returns [{ shader, variant, ok, log }].
export function shaderTest(canvas) {
  const r = setupRenderer(canvas, 64, { preserve: true });
  const palU = createPaletteUniform(DEFAULT_PALETTE);
  const atlas = createAtlas();
  const pal = new THREE.DataTexture(new Uint8Array(64 * 4), 64, 4, THREE.RedFormat, THREE.UnsignedByteType);
  const shared = { uPalStates: { value: pal }, uPix: { value: 1 } };
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
  const box = new THREE.BoxGeometry(1, 1, 1);
  const SHADERS = {
    'model (batched vox)': () => createBatchMaterial('vox', palU, shared),
    'cube, sphere (batched)': () => createBatchMaterial('solid', palU, shared),
    'line (batched)': () => createBatchMaterial('line', palU, shared),
    'map': () => createVoxelMaterial(atlas, palU),
  };
  const VARIANTS = [
    ['as it is', []],
    ['old dither table', ['B3D_OLD_BAYER']],
    ['no palt', ['B3D_NO_DISCARD']],
    ['no pal', ['B3D_NO_REMAP']],
    ['no palette lookup', ['B3D_NO_PALETTE']],
    ['no fillp', ['B3D_NO_FILLP']],
    ['no torches', ['B3D_NO_TORCH']],
    ['old torch loop', ['B3D_OLD_TORCH']],
    ['old palt (discard inside palColor)', ['B3D_OLD_PALT']],
    ['map: old face-direction lookup', ['B3D_OLD_DIRMAP']],
    ['no fog', ['B3D_NO_FOG']],
    ['map: no face-direction table', ['B3D_NO_DIRMAP']],
    ['everything above off', ['B3D_NO_DISCARD', 'B3D_NO_PALETTE', 'B3D_NO_FILLP', 'B3D_NO_FOG', 'B3D_NO_DIRMAP']],
  ];
  const out = [];
  // the code the browser hands the graphics driver (on Windows: HLSL for Direct3D), when it shows it
  const dbg = r.getContext().getExtension('WEBGL_debug_shaders');
  const gl = r.getContext();
  const translated = (prog) => {
    if (!dbg || !prog || !prog.program) return null;
    const t = {};
    for (const sh of gl.getAttachedShaders(prog.program) || []) {
      t[gl.getShaderParameter(sh, gl.SHADER_TYPE) === gl.VERTEX_SHADER ? 'vertex' : 'fragment'] = dbg.getTranslatedShaderSource(sh);
    }
    return t;
  };
  const link = (shader, variant, scene) => {
    const before = r.info.programs.length;
    let ok = true, log = '', code = null;
    try {
      r.compile(scene, camera);
      const progs = r.info.programs.slice(before);
      if (variant === 'as it is') code = translated(progs[0]);
      for (const p of progs) p.getUniforms();   // checks the link (setupRenderer's onShaderError throws)
    } catch (e) { ok = false; log = String((e && e.message) || e); }
    out.push({ shader, variant, ok, log, code });
  };
  for (const [shader, make] of Object.entries(SHADERS)) {
    for (const [variant, defs] of VARIANTS) {
      if (variant.startsWith('map:') && shader !== 'map') continue;
      const m = make();
      m.defines = Object.fromEntries(defs.map((d) => [d, '']));
      const scene = new THREE.Scene();
      scene.add(new THREE.Mesh(box, m));
      link(shader, variant, scene);
    }
  }
  const sky = new THREE.Scene(); const skyMesh = createSkyMesh(palU); skyMesh.visible = true; sky.add(skyMesh);
  link('sky', 'as it is', sky);
  const pass = createOutlinePass(createSceneTarget(64), palU);
  link('outline pass', 'as it is', pass.scene);
  const g = createGrowPasses(palU);
  link('outline grow (2x, 3x)', 'as it is', g.growScene);
  link('outline paint (2x, 3x)', 'as it is', g.paintScene);
  try { r.getContext().getExtension('WEBGL_lose_context').loseContext(); } catch { /* fine */ }
  return out;
}

// For the WebGL check page, after shaderTest: draw a box with each shader variant into the engine's
// two-layer scene target, the way the engine draws, each in a fresh context (a failed build can
// spoil later ones in the same context). On Windows (Direct3D 11) a shader can link fine and only
// fail when first drawn (2026-11-30: Intel UHD, "internal error: invalid access of unbound
// variable"). Variants: the shaders as games have them, then the old versions of the parts that
// were rewritten for it (B3D_OLD_*). onRow(name, result) is called as each finishes; a real crash (the
// context lost) stops the run, since the browser then refuses the site new contexts.
export async function shaderDrawTest(onRow) {
  // the shaders as games have them first, then each old version that Direct3D tripped on
  const TESTS = [
    ['map', 'as games have it', []],
    ['vox', 'as games have it', []],
    ['solid', 'as games have it', []],
    ['line', 'as games have it', []],
    ['map', 'old dither table', ['B3D_OLD_BAYER']],
    ['map', 'old face-direction lookup', ['B3D_OLD_DIRMAP']],
    ['map', 'old torch loop', ['B3D_OLD_TORCH']],
    ['vox', 'old dither table', ['B3D_OLD_BAYER']],
    ['vox', 'old torch loop', ['B3D_OLD_TORCH']],
    ['vox', 'old palt (discard inside palColor)', ['B3D_OLD_PALT']],
    ['map', 'old palt (discard inside palColor)', ['B3D_OLD_PALT']],
  ];
  const NAMES = { map: 'Map', vox: 'Model (batched vox)', solid: 'Cube, sphere (batched)', line: 'Line (batched)' };
  const wait = (ms) => new Promise((res) => setTimeout(res, ms));
  for (const [kind, variant, defs] of TESTS) {
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 64;
    let res, gl = null;
    try {
      const r = setupRenderer(canvas, 64, { preserve: true });
      gl = r.getContext();
      const palU = createPaletteUniform(DEFAULT_PALETTE);
      const target = createSceneTarget(64);
      const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
      camera.position.set(0, 0, 3);
      const pal = new THREE.DataTexture(new Uint8Array(64 * 4), 64, 4, THREE.RedFormat, THREE.UnsignedByteType);
      pal.needsUpdate = true;
      const m = kind === 'map' ? createVoxelMaterial(createAtlas(), palU)
        : createBatchMaterial(kind, palU, { uPalStates: { value: pal }, uPix: { value: 1 } });
      m.defines = Object.fromEntries(defs.map((d) => [d, '']));
      if (kind === 'map') { m.uniforms.uFog.value.set(6, 1, 3, 1); }   // fog on, so its code runs
      m.uniforms.uTorchN.value = 1;
      const scene = new THREE.Scene();
      scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), m));
      r.setRenderTarget(target);
      r.render(scene, camera);
      r.setRenderTarget(null);
      const px = new Uint8Array(4);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);   // makes the GPU finish the draw
      await wait(300);
      res = gl.isContextLost() ? 'CRASHED the graphics' : 'draws';
    } catch (e) {
      res = gl && gl.isContextLost() ? 'CRASHED the graphics' : 'FAILS to build';
    }
    onRow(NAMES[kind] + ', ' + variant, res);
    if (res.startsWith('CRASHED')) return false;
    try { gl.getExtension('WEBGL_lose_context').loseContext(); } catch { /* fine */ }
    await wait(100);
  }
  return true;
}
