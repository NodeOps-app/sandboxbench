// Grains are never created or lost after the pour, so the height stays true to the number.

/** By layer, from 1. 7 is the winner's gold. */
export const COLORS = ["#8fd8ff", "#ff7a1a", "#ffe14a", "#ff6fb5", "#4cf0a8", "#ffffff"];
export const PLAIN = 1;
export const GOLD = 3;

const SHADES = [1, 0.93, 0.86, 1.08];
const rgba = (hex: string, k: number) => {
  const c = [1, 3, 5].map((i) => Math.min(255, Math.round(parseInt(hex.slice(i, i + 2), 16) * k)));
  return (255 << 24) | (c[2] << 16) | (c[1] << 8) | c[0]; // little-endian ABGR
};
// A cell is colour (3 bits) plus shade (2 bits). 0 is air.
const INK = new Uint32Array(32);
COLORS.forEach((hex, i) => SHADES.forEach((k, s) => (INK[(i + 1) | (s << 3)] = rgba(hex, k))));

interface Flying { x: number; y: number; vx: number; vy: number; c: number }

const GRAVITY = 0.32;

const speck = (n: number) => {
  let h = Math.imul(n ^ 0x5bd1e995, 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 13), 0x297a2d39);
  return ((h ^ (h >>> 16)) >>> 3) & 3;
};

export class Pile {
  w = 0;
  h = 0;
  floor = 0;
  queue = 0;
  poured = 0;
  awake = false;
  nozzle = 1;
  roll = 1;
  colorAt: (n: number) => number = () => PLAIN;
  private g = new Uint8Array(0);
  private flying: Flying[] = [];
  private img?: ImageData;
  private buf = new Uint32Array(0);
  private sway = Math.random() * 6;
  private wave = -1;
  private waveColor = GOLD;
  private ctx: CanvasRenderingContext2D;

  private canvas: HTMLCanvasElement;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d")!;
  }

  resize(w: number, h: number, floor: number) {
    this.w = this.canvas.width = Math.max(4, w);
    this.h = this.canvas.height = Math.max(8, h);
    this.floor = Math.min(floor, this.h);
    this.g = new Uint8Array(this.w * this.h);
    this.img = this.ctx.createImageData(this.w, this.h);
    this.buf = new Uint32Array(this.img.data.buffer);
    this.flying = [];
  }

  empty() {
    this.g.fill(0);
    this.flying = [];
    this.queue = this.poured = 0;
    this.wave = -1;
    this.awake = true;
  }

  fill(n: number) {
    this.empty();
    for (let i = 0; i < n; i++) {
      const row = this.floor - 1 - Math.floor(i / this.w);
      if (row < 0) break;
      // The same shade every time, or a changing level shimmers.
      this.g[row * this.w + (i % this.w)] = this.colorAt(i) | (speck(i) << 3);
    }
    this.poured = n;
    this.awake = false;
  }

  get size() {
    return this.g.reduce((n, c) => n + (c ? 1 : 0), this.flying.length);
  }

  gild(color: number) {
    this.wave = this.floor - 1;
    this.waveColor = color;
    this.colorAt = () => color;
    this.awake = true;
  }

  burst(n: number) {
    const top = this.top();
    for (let i = 0; i < n; i++) {
      const x = Math.floor(Math.random() * this.w);
      for (let y = top; y < Math.min(this.floor, top + 14); y++) {
        const k = y * this.w + x;
        if (!this.g[k]) continue;
        this.flying.push({ x, y, vx: (Math.random() - 0.5) * 1.8, vy: -2 - Math.random() * 4.2, c: this.g[k] });
        this.g[k] = 0;
        break;
      }
    }
    this.awake = true;
  }

  stir(cx: number, cy: number, dx: number, dy: number, r: number) {
    const cap = (v: number) => Math.max(-6, Math.min(6, v));
    for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(this.floor - 1, cy + r); y++) {
      for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(this.w - 1, cx + r); x++) {
        const k = y * this.w + x;
        if (!this.g[k] || (x - cx) ** 2 + (y - cy) ** 2 > r * r || Math.random() < 0.35) continue;
        this.flying.push({ x, y, vx: cap(dx * 0.45) + Math.random() - 0.5, vy: cap(dy * 0.45) - Math.random() * 1.6, c: this.g[k] });
        this.g[k] = 0;
      }
    }
    if (this.flying.length) this.awake = true;
  }

  top() {
    const { g, w, floor } = this;
    for (let k = 0; k < w * floor; k++) if (g[k]) return Math.floor(k / w);
    return floor;
  }

  /** Everything falls one cell. `left` is how many steps this frame still has. */
  step(left: number) {
    let moved = this.fall();
    this.sway += 0.0075;
    if (this.queue > 0) {
      const mid = this.w / 2 + Math.sin(this.sway) * (this.w / 2 - this.nozzle);
      // Spread over the frame, or the stream comes out in lumps.
      let room = Math.ceil(this.queue / Math.max(1, left));
      const thin = this.nozzle === 1;
      // Thickest in the middle, so both edges come out equally loose.
      const reach = thin ? 1.2 : this.nozzle * 0.6;
      for (let i = 0; i < (thin ? 1 : this.nozzle * 2) && room > 0; i++) {
        if (thin && Math.random() < (this.queue < 3 ? 0.6 : 0.12)) continue;
        const off = thin ? Math.random() * 2 - 1 : Math.random() + Math.random() - 1;
        const x = Math.max(0, Math.min(this.w - 1, Math.round(mid - 0.5 + off * reach)));
        if (this.g[x]) continue;
        this.g[x] = this.grain(this.poured++);
        this.queue--;
        room--;
        moved++;
      }
    }
    return moved;
  }

  glide(k: number) {
    let moved = this.fly(k);
    if (this.wave >= 0) {
      this.wave = Math.max(-1, this.wave - 5 * k);
      for (let i = Math.max(0, Math.ceil(this.wave)) * this.w; i < this.floor * this.w; i++) if (this.g[i]) this.g[i] = (this.g[i] & 24) | this.waveColor;
      if (this.wave < 0) for (const p of this.flying) p.c = (p.c & 24) | this.waveColor;
      moved++;
    }
    return moved;
  }

  draw() {
    if (!this.img) return;
    for (let k = 0; k < this.g.length; k++) this.buf[k] = INK[this.g[k]];
    for (const p of this.flying) {
      const x = Math.round(p.x);
      const y = Math.round(p.y);
      if (y >= 0 && y < this.h && x >= 0 && x < this.w) this.buf[y * this.w + x] = INK[p.c];
    }
    this.ctx.putImageData(this.img, 0, 0);
  }

  private grain(n: number) {
    return this.colorAt(n) | (Math.floor(Math.random() * 4) << 3);
  }

  private fall() {
    const { g, w } = this;
    let moved = 0;
    for (let y = this.floor - 2; y >= 0; y--) {
      const flip = Math.random() < 0.5;
      let rolled = -1;
      for (let i = 0; i < w; i++) {
        const x = flip ? w - 1 - i : i;
        const k = y * w + x;
        const c = g[k];
        if (!c || k === rolled) continue;
        if (!g[k + w]) {
          g[k + w] = c;
          g[k] = 0;
          moved++;
          continue;
        }
        // Flatter than real sand, so tops are easier to compare.
        let to = 0;
        const first = Math.random() < 0.5 ? 1 : -1;
        let [near, far] = [true, true];
        for (let d = 1; d <= 7 && !to && (near || far); d++) {
          for (const side of [first, -first]) {
            if (!(side === first ? near : far)) continue;
            const nx = x + side * d;
            if (nx < 0 || nx >= w || g[k + side * d]) side === first ? (near = false) : (far = false);
            else if (!g[k + w + side * d]) {
              to = d <= this.roll ? k + w + side * d : k + side * this.roll;
              break;
            }
          }
        }
        if (to) {
          g[to] = c;
          g[k] = 0;
          moved++;
          rolled = to;
        }
      }
    }
    return moved;
  }

  private fly(k: number) {
    const { g, w, floor: end } = this;
    const still: Flying[] = [];
    for (const p of this.flying) {
      p.vy += GRAVITY * k;
      const n = Math.max(1, Math.ceil(Math.max(Math.abs(p.vx), Math.abs(p.vy)) * k));
      let landed = false;
      for (let i = 0; i < n && !landed; i++) {
        let nx = p.x + (p.vx * k) / n;
        const ny = p.y + (p.vy * k) / n;
        if (nx < 0 || nx > w - 1) {
          p.vx *= -0.4;
          nx = p.x;
        }
        const cy = Math.round(ny);
        if (cy >= end || (cy >= 0 && g[cy * w + Math.round(nx)] && p.vy > 0)) {
          this.settle(Math.round(p.x), Math.min(end - 1, Math.round(p.y)), p.c);
          landed = true;
        } else {
          p.x = nx;
          p.y = ny;
        }
      }
      if (!landed) still.push(p);
    }
    const n = this.flying.length;
    this.flying = still;
    return n;
  }

  private settle(x: number, y: number, c: number) {
    for (let up = Math.max(0, y); up >= 0; up--) {
      for (let d = 0; d < this.w; d++) {
        for (const nx of d ? [x - d, x + d] : [x]) {
          if (nx < 0 || nx >= this.w || this.g[up * this.w + nx]) continue;
          this.g[up * this.w + nx] = c;
          return;
        }
      }
    }
  }
}
