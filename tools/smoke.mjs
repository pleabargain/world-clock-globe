// Loads docs/globe.wasm in Node, calls each export and times a render.
// Usage: node tools/smoke.mjs
import { readFileSync } from 'node:fs';
const dir = new URL('../docs/', import.meta.url);
const { instance } = await WebAssembly.instantiate(readFileSync(new URL('globe.wasm', dir)));
const e = instance.exports;
e.__wasm_call_ctors?.();
const alloc = (n) => { const p = e.blood_alloc(n, 16) >>> 0; if (!p) throw new Error('alloc'); return p; };
const u8 = () => new Uint8Array(e.memory.buffer);
const put = (bytes) => { const p = alloc(bytes.length); u8().set(bytes, p); return [p, bytes.length]; };
const enc = new TextEncoder(), dec = new TextDecoder();
const [db, dbn] = put(readFileSync(new URL('world.bin', dir)));
const land = new Uint8Array(2048 * 1024); const [lp, ln] = put(land);
const out = alloc(4096);
const text = (n) => dec.decode(u8().slice(out, out + n));
console.log('cities', e.gl_check(db, dbn));
for (const q of ['tokyo', 'japan', 'portland, oregon', 'springfield', 'reykjavik']) {
  const [qp, qn] = put(enc.encode(q));
  const n = e.gl_search(db, dbn, qp, qn, out, 32);
  const ids = [...new Uint32Array(e.memory.buffer, out, n)];
  const names = ids.map((id) => { const len = e.gl_city(db, dbn, id, out + 64, 1024); return dec.decode(u8().slice(out + 64, out + 64 + len)).split('\n').slice(0, 3).join(', '); });
  console.log(q, '->', names.join(' | '));
}
const now = Date.now();
const nyc = e.gl_locate(db, dbn, lp, ln, 2048, 1024, 40.71, -74.0);
const cityLen = e.gl_city(db, dbn, nyc, out, 4096);
const zone = +text(cityLen).split('\n')[7];
const tl = e.gl_time(db, dbn, zone, 40.71, -74.0, now, out, 4096);
console.log('NYC', JSON.stringify(text(tl).split('\n')));
const W = 800, H = 800; const px = alloc(W * H * 4);
let t = performance.now();
for (let i = 0; i < 5; i++) e.gl_render(lp, ln, 2048, 1024, db, dbn, px, W * H * 4, W, H, 20, i * 10, 1, now, 1);
console.log('render 800x800 ms', ((performance.now() - t) / 5).toFixed(1));
t = performance.now();
for (let i = 0; i < 20; i++) e.gl_locate(db, dbn, lp, ln, 2048, 1024, 10 + i, 20);
console.log('locate ms', ((performance.now() - t) / 20).toFixed(2));
