/**
 * The landing's signature: a strip of thermal paper that prints a tab as you scroll, then tears off
 * and takes the SETTLED stamp. Loaded on `/` only (its own chunk, with three.js).
 *
 * Within the page's CSP: the paper is a procedural strip bent on the CPU each frame (about 400
 * vertices), its print is a 2D canvas used as a texture, and nothing is loaded as a blob or file.
 *
 * Progress (0..1) is the stage's scroll progress:
 *   0.00-0.08  the header feeds out of the slot
 *   0.08-0.80  one line per paid call
 *   0.80-0.86  the totals
 *   0.86-1.00  the tear, the stamp
 */
import {
  AmbientLight,
  BoxGeometry,
  CanvasTexture,
  DirectionalLight,
  DoubleSide,
  Group,
  LinearMipmapLinearFilter,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  SRGBColorSpace,
  WebGLRenderer,
} from 'three';
import { ccd, MAX_LINES, shortRequest, type TabReceipt } from './receipt.js';

export interface TabScene {
  setProgress(p: number): void;
  setReceipt(r: TabReceipt): void;
  /** Rendering runs only while active (the stage is on screen and the page visible). */
  setActive(active: boolean): void;
  resize(): void;
  dispose(): void;
}

const PAPER = '#f3eee4';
const INK = '#1b1815';
const STAMP = '#e8553b';

// The print, in canvas pixels (Departure Mono is drawn on an 11 px grid: 22 px lines).
const TEX_W = 512;
const PAD = 34;
const ZZ = 13;
const HEADER = 168;
const LINE = 42;
const FOOTER = 290;
const STRIP_W = 1.5;
const SEG = 180;

const clamp = (v: number, a = 0, b = 1): number => Math.min(b, Math.max(a, v));
const map = (v: number, a: number, b: number): number => clamp((v - a) / (b - a));
const easeOut = (t: number): number => 1 - Math.pow(1 - t, 4);
const easeInOut = (t: number): number => (t < 0.5 ? 8 * t * t * t * t : 1 - Math.pow(-2 * t + 2, 4) / 2);

function lineCount(r: TabReceipt): number {
  return Math.min(r.calls, MAX_LINES);
}

function texHeight(r: TabReceipt): number {
  return HEADER + lineCount(r) * LINE + FOOTER;
}

/** Deterministic speckle, so the paper has a tooth without a texture file. */
function speckle(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  let seed = 7;
  const rnd = (): number => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  for (let i = 0; i < (w * h) / 90; i++) {
    const a = rnd() * 0.05;
    ctx.fillStyle = `rgba(80, 60, 40, ${a.toFixed(3)})`;
    ctx.fillRect(rnd() * w, rnd() * h, 1, 1);
  }
}

function zigzag(ctx: CanvasRenderingContext2D, y: number, down: boolean, w: number): void {
  const teeth = 16;
  const step = w / teeth;
  for (let i = teeth; i >= 0; i--) {
    const x = i * step;
    ctx.lineTo(x, i % 2 === 0 ? y : y + (down ? ZZ : -ZZ));
  }
}

function drawReceipt(canvas: HTMLCanvasElement, r: TabReceipt, printedLines: number, withFooter: boolean): void {
  const n = lineCount(r);
  const h = texHeight(r);
  canvas.width = TEX_W;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return;
  ctx.clearRect(0, 0, TEX_W, h);

  // The paper: torn at both ends.
  ctx.beginPath();
  ctx.moveTo(0, ZZ);
  for (let i = 0; i <= 16; i++) ctx.lineTo((i * TEX_W) / 16, i % 2 === 0 ? ZZ : 0);
  ctx.lineTo(TEX_W, h - ZZ);
  zigzag(ctx, h - ZZ, true, TEX_W);
  ctx.closePath();
  ctx.fillStyle = PAPER;
  ctx.fill();
  ctx.save();
  ctx.clip();
  const shade = ctx.createLinearGradient(0, 0, TEX_W, 0);
  shade.addColorStop(0, 'rgba(60, 40, 20, 0.08)');
  shade.addColorStop(0.12, 'rgba(60, 40, 20, 0)');
  shade.addColorStop(0.88, 'rgba(60, 40, 20, 0)');
  shade.addColorStop(1, 'rgba(60, 40, 20, 0.1)');
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, TEX_W, h);
  speckle(ctx, TEX_W, h);

  const mono = (size: number): string => `${size}px "Departure Mono", ui-monospace, monospace`;
  const text = (s: string, x: number, y: number, align: CanvasTextAlign = 'left', size = 22, color = INK): void => {
    ctx.font = mono(size);
    ctx.textAlign = align;
    ctx.fillStyle = color;
    ctx.fillText(s, x, y);
  };
  const rule = (y: number): void => {
    ctx.fillStyle = INK;
    for (let x = PAD; x < TEX_W - PAD; x += 8) ctx.fillRect(x, y, 3, 2);
  };
  const check = (x: number, y: number): void => {
    ctx.strokeStyle = INK;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(x, y - 7);
    ctx.lineTo(x + 5, y - 2);
    ctx.lineTo(x + 14, y - 13);
    ctx.stroke();
  };

  let y = ZZ + 50;
  text(`OPENTAB · TAB ${r.tabId}`, PAD, y);
  text('CCD', TEX_W - PAD, y, 'right');
  y += 33;
  text(`SELLER ${r.seller.toUpperCase()}`, PAD, y, 'left', 22);
  text(r.runDate ?? 'EXAMPLE', TEX_W - PAD, y, 'right', 22);
  y += 34;
  rule(y);
  y = HEADER - 6;
  const req = shortRequest(r.request);
  for (let i = 1; i <= Math.min(n, printedLines); i++) {
    const last = i === n && r.calls > MAX_LINES;
    text(`${String(last ? r.calls : i).padStart(2, '0')} ${req}`, PAD, y);
    check(TEX_W - PAD - 92, y);
    text(ccd(r.priceMicroCcd), TEX_W - PAD, y, 'right');
    y += LINE;
  }
  if (!withFooter) {
    ctx.restore();
    return;
  }
  y = HEADER - 6 + n * LINE + 6;
  rule(y - 22);
  y += 18;
  text(`${r.calls} CALLS`, PAD, y);
  text(ccd(r.priceMicroCcd * BigInt(r.calls)), TEX_W - PAD, y, 'right');
  y += 38;
  text('ON CHAIN PER CALL', PAD, y);
  text('0', TEX_W - PAD, y, 'right');
  y += 38;
  text('SETTLED ONCE A CYCLE', PAD, y, 'left', 22);
  ctx.restore();
}

function drawStamp(canvas: HTMLCanvasElement): void {
  canvas.width = 512;
  canvas.height = 176;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return;
  ctx.clearRect(0, 0, 512, 176);
  ctx.strokeStyle = STAMP;
  ctx.fillStyle = STAMP;
  ctx.lineWidth = 9;
  ctx.beginPath();
  ctx.roundRect(10, 10, 492, 156, 12);
  ctx.stroke();
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.roundRect(26, 26, 460, 124, 6);
  ctx.stroke();
  ctx.font = '44px "Departure Mono", ui-monospace, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('SETTLED · 1 TX', 256, 90);
  // Ink that did not take: a stamp is never perfect.
  ctx.globalCompositeOperation = 'destination-out';
  let seed = 11;
  const rnd = (): number => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  for (let i = 0; i < 900; i++) {
    ctx.fillStyle = `rgba(0,0,0,${(rnd() * 0.7).toFixed(2)})`;
    ctx.fillRect(rnd() * 512, rnd() * 176, 1 + rnd() * 3, 1 + rnd() * 2);
  }
  ctx.globalCompositeOperation = 'source-over';
}

export function createTabScene(canvas: HTMLCanvasElement, initial: TabReceipt): TabScene {
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.setClearColor(0x000000, 0);

  const scene = new Scene();
  const camera = new PerspectiveCamera(30, 1, 0.1, 100);
  camera.position.set(0, 0, 10);

  scene.add(new AmbientLight(0xfff8f0, 1.05));
  const key = new DirectionalLight(0xfff1e4, 1.75);
  key.position.set(-3, 4, 6);
  scene.add(key);
  const fill = new DirectionalLight(0xffffff, 0.45);
  fill.position.set(4, -1, 5);
  scene.add(fill);

  // The strip.
  const printCanvas = document.createElement('canvas');
  const printTex = new CanvasTexture(printCanvas);
  printTex.colorSpace = SRGBColorSpace;
  printTex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  printTex.minFilter = LinearMipmapLinearFilter;
  const paper = new MeshStandardMaterial({ map: printTex, side: DoubleSide, transparent: true, alphaTest: 0.5, roughness: 0.9, metalness: 0 });
  const geo = new PlaneGeometry(STRIP_W, 1, 1, SEG);
  const strip = new Mesh(geo, paper);
  const group = new Group();
  group.add(strip);
  scene.add(group);

  // The stamp.
  const stampCanvas = document.createElement('canvas');
  drawStamp(stampCanvas);
  const stampTex = new CanvasTexture(stampCanvas);
  stampTex.colorSpace = SRGBColorSpace;
  stampTex.anisotropy = printTex.anisotropy;
  const stampMat = new MeshStandardMaterial({ map: stampTex, transparent: true, opacity: 0, roughness: 1, depthWrite: false });
  const stampW = STRIP_W * 0.84;
  const stamp = new Mesh(new PlaneGeometry(stampW, (stampW * 176) / 512), stampMat);
  stamp.visible = false;
  group.add(stamp);

  let receipt = initial;
  let total = 1; // world length of the whole print
  let drawn = { lines: -1, footer: false };
  const redraw = (lines: number, footer: boolean): void => {
    if (drawn.lines === lines && drawn.footer === footer) return;
    drawn = { lines, footer };
    drawReceipt(printCanvas, receipt, lines, footer);
    printTex.needsUpdate = true;
  };
  const setReceipt = (r: TabReceipt): void => {
    receipt = r;
    total = (texHeight(r) / TEX_W) * STRIP_W;
    const lines = drawn.lines < 0 ? 0 : drawn.lines;
    drawn = { lines: -1, footer: false };
    redraw(lines, false);
  };
  setReceipt(initial);

  // The printer's slot the paper comes out of.
  const slotMat = new MeshStandardMaterial({ color: 0x0b0a09, roughness: 0.55, metalness: 0.35 });
  const slot = new Mesh(new BoxGeometry(STRIP_W * 1.28, 0.11, 0.42), slotMat);
  const lipMat = new MeshStandardMaterial({ color: 0x3a332c, roughness: 0.4, metalness: 0.6 });
  const lip = new Mesh(new BoxGeometry(STRIP_W * 1.2, 0.012, 0.02), lipMat);
  lip.position.set(0, -0.05, 0.2);
  slot.add(lip);
  scene.add(slot);

  let progress = 0;
  let active = false;
  let raf = 0;
  let viewW = 1;
  let viewH = 1;

  const pos = geo.getAttribute('position');
  const uv = geo.getAttribute('uv');

  function layout(): { x: number; scale: number } {
    const aspect = viewW / viewH;
    if (aspect >= 1.05) return { x: -viewW * 0.21, scale: 1.18 };
    if (aspect >= 0.75) return { x: -viewW * 0.17, scale: 1.05 };
    return { x: 0, scale: 0.82 };
  }

  function frame(time: number): void {
    const t = time / 1000;
    const p = progress;
    const k = STRIP_W / TEX_W;
    const header = HEADER * k;
    const lines = lineCount(receipt);
    const printed = map(p, 0.08, 0.8) * lines;
    redraw(Math.floor(printed + 0.001), p >= 0.83);
    const intro = easeOut(map(p, 0, 0.08));
    // Visible length: the header, the lines printed so far, and blank paper fed past the print head
    // (more at first, so the tab hangs well into view; exactly the totals' height at the end).
    const feed = FOOTER * k * 0.5 + 1.2 * (1 - printed / Math.max(lines, 1)) * (0.75 + 0.25 * intro);
    let len = header + printed * LINE * k + feed;
    const settle = map(p, 0.86, 1);
    if (p >= 0.8) len = Math.max(len, header + lines * LINE * k + FOOTER * k * (0.5 + 0.5 * map(p, 0.8, 0.86)));
    if (settle > 0) len = total;
    len = Math.min(len, total);

    // Bend: the free end curls toward you; the curl relaxes as the tab is torn off.
    const curlLen = Math.min(1.1, len * 0.45);
    const curl = 1.05 * (1 - easeInOut(settle));
    const sway = (1 - settle) * 0.035;
    let x0 = 0;
    let y = 0;
    let z = 0;
    const ds = len / SEG;
    for (let j = 0; j <= SEG; j++) {
      const s = j * ds;
      const c = clamp((s - (len - curlLen)) / curlLen);
      const theta = curl * c * c + 0.05 * Math.sin((Math.PI * s) / Math.max(len, 0.001)) * (1 - settle);
      if (j > 0) {
        y -= Math.cos(theta) * ds;
        z += Math.sin(theta) * ds;
      }
      x0 = sway * Math.sin(t * 1.3 + s * 1.7) * (s / Math.max(len, 0.001));
      for (let side = 0; side < 2; side++) {
        const i = j * 2 + side;
        pos.setXYZ(i, (side === 0 ? -STRIP_W / 2 : STRIP_W / 2) + x0, y, z);
        uv.setXY(i, side, 1 - s / total);
      }
    }
    pos.needsUpdate = true;
    uv.needsUpdate = true;
    geo.computeVertexNormals();
    geo.computeBoundingSphere();

    // Placement: hanging from a slot just above the top edge, angled toward the copy.
    const { x, scale } = layout();
    // The slot sits just under the site header (about 9% of the height).
    const slotY = viewH / 2 - viewH * 0.1;
    const drop = easeInOut(settle);
    // The slot stays where it is; the torn tab falls away from it.
    slot.scale.setScalar(scale);
    slot.position.set(x, slotY + 0.02 * scale, 0);
    slot.rotation.set(-0.08, -0.32, -0.03);
    group.scale.setScalar(scale);
    group.position.set(x + drop * viewW * 0.02, slotY - drop * 0.55, 0);
    group.rotation.set(-0.08 * (1 - drop), -0.32 + 0.22 * drop, -0.03 + Math.sin(t * 0.6) * 0.012 * (1 - drop) - 0.07 * drop);

    // The camera follows the paper down, then steps back to frame the whole torn tab above the meter.
    const tan = Math.tan((camera.fov * Math.PI) / 360);
    const follow = Math.max(0, len * scale - viewH * 0.62);
    const tabTop = slotY - drop * 0.55;
    const tabCenter = tabTop - (total * scale) / 2;
    const fitZ = Math.max(10, (total * scale) / 0.7 / (2 * tan));
    const camZ = 10 + drop * (fitZ - 10);
    const framed = tabCenter - 2 * camZ * tan * 0.07;
    camera.position.z = camZ;
    camera.position.y = -follow * (1 - drop) + framed * drop;
    camera.lookAt(camera.position.x, camera.position.y, 0);

    // The stamp lands near the totals.
    const land = map(settle, 0.45, 0.75);
    stamp.visible = land > 0;
    if (land > 0) {
      const e = easeOut(land);
      // In the blank paper at the foot of the tab, above the tear, on the paper's own surface.
      const at = Math.min(SEG, Math.max(0, Math.round(((total - (ZZ + 82) * k) / Math.max(len, 0.001)) * SEG)));
      stamp.position.set(0.02, pos.getY(at * 2), pos.getZ(at * 2) + 0.02);
      stamp.rotation.set(0, 0, -0.14 + 0.06 * (1 - e));
      stamp.scale.setScalar(1.35 - 0.35 * e);
      stampMat.opacity = 0.93 * Math.min(1, land * 2.2);
    }
    renderer.render(scene, camera);
  }

  const loop = (time: number): void => {
    frame(time);
    if (active) raf = requestAnimationFrame(loop);
  };

  function resize(): void {
    const w = canvas.clientWidth || 1;
    const h = canvas.clientHeight || 1;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    viewH = 2 * 10 * Math.tan((camera.fov * Math.PI) / 360);
    viewW = viewH * camera.aspect;
    if (!active) frame(performance.now());
  }
  resize();

  return {
    setProgress(p) {
      progress = clamp(p);
      if (!active) frame(performance.now());
    },
    setReceipt(r) {
      setReceipt(r);
      if (!active) frame(performance.now());
    },
    setActive(a) {
      if (a === active) return;
      active = a;
      if (a) raf = requestAnimationFrame(loop);
      else cancelAnimationFrame(raf);
    },
    resize,
    dispose() {
      active = false;
      cancelAnimationFrame(raf);
      geo.dispose();
      paper.dispose();
      printTex.dispose();
      stamp.geometry.dispose();
      stampMat.dispose();
      slot.geometry.dispose();
      slotMat.dispose();
      lip.geometry.dispose();
      lipMat.dispose();
      stampTex.dispose();
      renderer.dispose();
    },
  };
}
