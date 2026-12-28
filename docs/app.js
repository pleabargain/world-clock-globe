// Page glue for globe.wasm (compiled from Blood). All time, search, geometry and drawing
// happen in WebAssembly; this file loads data, handles input and writes the DOM.
{
const $ = (id) => document.getElementById(id);
const enc = new TextEncoder(), dec = new TextDecoder();
const NONE = 0xFFFFFFFF;
const LW = 2048, LH = 1024;
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

let e, db, dbn, land, landn, out, outn = 8192;
const canvas = $('globe'), ctx = canvas.getContext('2d');
const view = { lat: 20, lon: 0, zoom: 1 };
let place = null;          // { name, sub, lat, lon, zone } chosen by search or a chip
let readout = null;        // what the crosshair shows now
let px = 0, pxn = 0, pw = 0, ph = 0, image = null;
let dirty = true, busy = false, fly = null, spin = { vlat: 0, vlon: 0 };

const mem = () => new Uint8Array(e.memory.buffer);
function alloc(n) { const p = e.blood_alloc(n, 16) >>> 0; if (!p) throw new Error('out of memory'); return p; }
function put(bytes) { const p = alloc(Math.max(bytes.length, 1)); mem().set(bytes, p); return [p, bytes.length]; }
function withText(s, f) { const b = enc.encode(s); const [p, n] = put(b); try { return f(p, n); } finally { e.blood_free(p, Math.max(n, 1)); } }
function readOut(n) { return dec.decode(mem().slice(out, out + Math.min(n, outn))); }

async function fetchBytes(url, label, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${label}: ${res.status}`);
  const total = +res.headers.get('content-length') || 0;
  const reader = res.body.getReader(); const parts = []; let got = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); got += value.length; onProgress(got, total); }
  const all = new Uint8Array(got); let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
  return all;
}

// world.json is world.bin as a JSON array of base64 chunks: hosts serve it like any data file.
function fromChunks(jsonBytes) {
  const chunks = JSON.parse(dec.decode(jsonBytes)).map((b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
  const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; }
  return all;
}

async function boot() {
  const status = $('status');
  let seen = 0;
  const progress = () => { status.textContent = `Loading the world… ${(seen / 1e6).toFixed(1)} MB`; };
  const counter = () => { let last = 0; return (got) => { seen += got - last; last = got; progress(); }; };
  const [wasm, world, png] = await Promise.all([
    fetchBytes('globe.wasm', 'globe.wasm', counter()),
    fetchBytes('world.json', 'world.json', counter()),
    fetchBytes('land.png', 'land.png', counter()),
  ]);
  ({ instance: { exports: e } } = await WebAssembly.instantiate(wasm));
  e.__wasm_call_ctors?.();
  [db, dbn] = put(fromChunks(world));
  if (!e.gl_check(db, dbn)) throw new Error('world.bin did not load');
  const bmp = await createImageBitmap(new Blob([png], { type: 'image/png' }));
  const c = document.createElement('canvas'); c.width = LW; c.height = LH;
  const cx = c.getContext('2d', { willReadFrequently: true }); cx.drawImage(bmp, 0, 0, LW, LH);
  const rgba = cx.getImageData(0, 0, LW, LH).data; const mask = new Uint8Array(LW * LH);
  for (let i = 0; i < mask.length; i++) mask[i] = rgba[i * 4];
  [land, landn] = put(mask);
  out = alloc(outn);
  status.remove();

  const saved = store.get('wcg.view', null);
  if (saved && Number.isFinite(saved.lat)) Object.assign(view, saved);
  else startAtHome();
  renderChips();
  resize();
  setInterval(tick, 1000);
  tick();
}

// The browser's own zone names a city ("Asia/Dubai" -> Dubai): start there.
function startAtHome() {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  const city = tz.split('/').pop().replace(/_/g, ' ');
  const hit = city && search(city)[0];
  if (hit) { choose(hit, false); return; }
  view.lat = 25; view.lon = 10;
}

// ---- WebAssembly calls -----------------------------------------------------------------
function cityInfo(id) {
  const n = e.gl_city(db, dbn, id, out, outn);
  const [name, region, country, code, lat, lon, pop, zone] = readOut(n).split('\n');
  return { id, name, region, country, code, lat: +lat, lon: +lon, pop: +pop, zone: +zone };
}
function search(q) {
  const folded = q.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/['\u2019]/g, '').replace(/[^a-z0-9,]+/g, ' ').replace(/ *, */g, ',').trim();
  if (!folded) return [];
  const n = withText(folded, (p, len) => e.gl_search(db, dbn, p, len, out, 8 * 4));
  const ids = [...new Uint32Array(e.memory.buffer, out, n)];
  return ids.map(cityInfo);
}
function timeAt(zone, lat, lon, ms = Date.now()) {
  const n = e.gl_time(db, dbn, zone >>> 0, lat, lon, ms, out, outn);
  const f = readOut(n).split('\n');
  return { time: f[0], time12: f[1], weekday: f[2], date: f[3], abbrev: f[4], utc: f[5], dst: f[6] === '1', zoneName: f[7],
    elevation: +f[8], phase: f[9], offset: +f[10], hour: +f[11] / 1000, rise: f[12], set: f[13], length: f[14] };
}
function locate(lat, lon) {
  const id = e.gl_locate(db, dbn, land, landn, LW, LH, lat, lon) >>> 0;
  if (id === NONE) return { ocean: true, lat, lon, zone: NONE };
  const c = cityInfo(id);
  return { ...c, km: e.gl_distance(db, dbn, id, lat, lon), ocean: false, lat, lon };
}
function project(lat, lon) {
  const r = e.gl_project(lat, lon, view.lat, view.lon, view.zoom, pw, ph) >>> 0;
  return r === NONE ? null : { x: r >>> 16, y: r & 0xffff };
}
function unproject(x, y) {
  if (!e.gl_unproject(x, y, view.lat, view.lon, view.zoom, pw, ph, out, 8)) return null;
  const v = new Int32Array(e.memory.buffer, out, 2);
  return { lat: v[0] / 1e6, lon: v[1] / 1e6 };
}

// ---- Drawing ---------------------------------------------------------------------------
function isDark() {
  const t = document.documentElement.dataset.theme;
  return t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
}
function resize() {
  const rect = canvas.getBoundingClientRect();
  const css = Math.max(120, Math.round(rect.width));
  const ratio = Math.min(devicePixelRatio || 1, 2);
  sizeTo(Math.min(Math.round(css * ratio), 1200));
}
let fullSize = 0;
function sizeTo(n) {
  fullSize = n;
  setBuffer(n);
  dirty = true; frame();
}
function setBuffer(n) {
  if (n === pw) return;
  if (px) e.blood_free(px, pxn);
  pw = ph = n; pxn = n * n * 4; px = alloc(pxn);
  canvas.width = n; canvas.height = n; image = null;
}
let lastFull = 0;
function draw(interactive) {
  // Draw smaller while the globe moves, full size once it rests.
  setBuffer(interactive ? Math.max(160, Math.round(fullSize * 0.55)) : fullSize);
  e.gl_render(land, landn, LW, LH, db, dbn, px, pxn, pw, ph, view.lat, view.lon, view.zoom, Date.now(), isDark() ? 1 : 0);
  if (!image || image.data.buffer !== e.memory.buffer || image.width !== pw) image = new ImageData(new Uint8ClampedArray(e.memory.buffer, px, pxn), pw, ph);
  ctx.putImageData(image, 0, 0);
  if (!interactive) lastFull = Date.now();
  placeSun();
}
function placeSun() {
  e.gl_sun(Date.now(), out, 8);
  const v = new Int32Array(e.memory.buffer, out, 2);
  const p = project(v[0] / 1e6, v[1] / 1e6), el = $('sun');
  const r = pw / 2, inside = p && (p.x - r) ** 2 + (p.y - r) ** 2 < (r - 10) ** 2;
  if (!inside) { el.style.display = 'none'; return; }
  el.style.display = 'block';
  el.style.left = `${(p.x / pw) * 100}%`; el.style.top = `${(p.y / ph) * 100}%`;
}

const moving = () => drag.active || fly || Math.abs(spin.vlat) + Math.abs(spin.vlon) > 0.01;
function frame() {
  if (busy) return; busy = true;
  requestAnimationFrame(() => {
    busy = false;
    const now = performance.now();
    if (fly) stepFly(now);
    else if (!drag.active && (spin.vlat || spin.vlon)) {
      view.lon -= spin.vlon; view.lat = clampLat(view.lat + spin.vlat);
      spin.vlon *= 0.92; spin.vlat *= 0.92;
      if (Math.abs(spin.vlat) + Math.abs(spin.vlon) < 0.01) spin.vlat = spin.vlon = 0;
      dirty = true;
    }
    if (dirty) {
      dirty = false;
      const live = moving();
      draw(live);
      readCenter(!live);
      if (live) frame(); else store.set('wcg.view', view);
    }
  });
}
const clampLat = (x) => Math.max(-85, Math.min(85, x));
const wrap = (x) => ((x + 540) % 360) - 180;

// ---- The crosshair readout ---------------------------------------------------------------
function readCenter(settled) {
  const at = { lat: view.lat, lon: wrap(view.lon) };
  const onPlace = place && Math.abs(place.lat - at.lat) < 0.05 && Math.abs(wrap(place.lon - at.lon)) < 0.05;
  if (place && (onPlace || fly)) readout = { ...place, picked: true };
  else { readout = locate(at.lat, at.lon); place = null; }
  show(settled);
}
function show(settled) {
  if (!readout) return;
  const r = readout, t = timeAt(r.zone, r.lat, r.lon);
  const coords = `${Math.abs(r.lat).toFixed(2)}° ${r.lat >= 0 ? 'N' : 'S'}, ${Math.abs(r.lon).toFixed(2)}° ${r.lon >= 0 ? 'E' : 'W'}`;
  let name, where;
  if (r.ocean) { name = 'Open sea'; where = coords; }
  else if (r.picked || r.km < 25) { name = r.name; where = [r.region, r.country].filter((x, i, a) => x && x !== r.name && a.indexOf(x) === i).join(', '); }
  else { name = `Near ${r.name}`; where = `${Math.round(r.km)} km from ${[r.name, r.country].filter(Boolean).join(', ')} · ${coords}`; }
  $('place').textContent = name;
  $('where').textContent = where;
  $('clock').textContent = t.time;
  $('date').textContent = `${t.weekday}, ${t.date} · ${t.time12}`;
  const z = $('zone'); z.textContent = r.ocean ? `${t.abbrev} · nautical zone` : `${t.abbrev} · ${t.utc} · ${t.zoneName}`;
  if (t.dst) { const s = document.createElement('span'); s.className = 'pill'; s.textContent = 'Summer time'; z.append(s); }
  $('diff').textContent = diffText(t.offset);
  $('sunfact').textContent = `${t.phase} · ${t.elevation >= 0 ? `${t.elevation}° up` : `${-t.elevation}° below the horizon`}`;
  showDay(t);
  $('tag').textContent = `${name} · ${t.time.slice(0, 5)}`;
  canvas.setAttribute('aria-label', `Globe centred on ${name}, where it is ${t.time12} on ${t.weekday}`);
  if (settled) document.title = `${t.time.slice(0, 5)} ${name} · World clock globe`;
}
function showDay(t) {
  const toH = (s) => { const m = /^(\d\d):(\d\d)$/.exec(s); return m ? +m[1] + m[2] / 60 : null; };
  const rise = toH(t.rise), set = toH(t.set), fill = $('dayFill');
  if (rise != null && set != null) {
    const a = rise / 24 * 100, b = set / 24 * 100;
    fill.style.left = `${Math.min(a, b)}%`; fill.style.width = `${Math.abs(b - a)}%`;
    if (set < rise) { fill.style.left = '0'; fill.style.width = '100%'; }
    $('rise').textContent = `Sunrise ${t.rise}`; $('set').textContent = `Sunset ${t.set}`;
  } else {
    fill.style.left = '0'; fill.style.width = t.rise.includes('up') ? '100%' : '0';
    $('rise').textContent = t.rise; $('set').textContent = '';
  }
  $('len').textContent = t.length;
  $('dayNow').style.left = `${t.hour / 24 * 100}%`;
}
function diffText(placeOffset) {
  const mine = -new Date().getTimezoneOffset() * 60, d = placeOffset - mine;
  if (d === 0) return 'Same time as you';
  const a = Math.abs(d), h = Math.floor(a / 3600), m = Math.round(a % 3600 / 60);
  return `${h ? `${h} h` : ''}${h && m ? ' ' : ''}${m ? `${m} min` : ''} ${d > 0 ? 'ahead of' : 'behind'} you`;
}
function tick() {
  if (!readout) return;
  show(!moving());
  renderChipTimes();
  if (!moving() && Date.now() - lastFull > 60000) { dirty = true; frame(); }   // the sun moves
}

// ---- Moving the globe ------------------------------------------------------------------
function flyTo(lat, lon, zoom = view.zoom) {
  const from = { ...view }, dl = wrap(lon - from.lon);
  const far = Math.hypot(lat - from.lat, dl);
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  fly = { from, to: { lat: clampLat(lat), lon: from.lon + dl, zoom }, t0: performance.now(), dur: reduce ? 1 : Math.min(1400, 500 + far * 6), lift: Math.min(0.35, far / 400) };
  spin.vlat = spin.vlon = 0; dirty = true; frame();
}
function stepFly(now) {
  const k = Math.min(1, (now - fly.t0) / fly.dur), s = k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2;
  view.lat = fly.from.lat + (fly.to.lat - fly.from.lat) * s;
  view.lon = fly.from.lon + (fly.to.lon - fly.from.lon) * s;
  view.zoom = (fly.from.zoom + (fly.to.zoom - fly.from.zoom) * s) * (1 - fly.lift * Math.sin(Math.PI * k));
  dirty = true;
  if (k >= 1) { view.lon = wrap(view.lon); fly = null; }
}
function choose(c, animate = true) {
  place = { name: c.name, region: c.region, country: c.country, lat: c.lat, lon: c.lon, zone: c.zone, km: 0, ocean: false };
  if (animate) flyTo(c.lat, c.lon, Math.max(view.zoom, 1.6));
  else { view.lat = clampLat(c.lat); view.lon = c.lon; view.zoom = 1.6; dirty = true; }
}

const drag = { active: false, id: 0, x: 0, y: 0, moved: 0, t: 0, pts: new Map(), pinch: 0 };
canvas.addEventListener('pointerdown', (ev) => {
  canvas.setPointerCapture(ev.pointerId);
  drag.pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
  if (drag.pts.size === 2) { const [a, b] = [...drag.pts.values()]; drag.pinch = Math.hypot(a.x - b.x, a.y - b.y); return; }
  Object.assign(drag, { active: true, x: ev.clientX, y: ev.clientY, moved: 0, t: performance.now() });
  fly = null; spin.vlat = spin.vlon = 0;
});
canvas.addEventListener('pointermove', (ev) => {
  if (!drag.pts.has(ev.pointerId)) return;
  drag.pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
  if (drag.pts.size === 2) {
    const [a, b] = [...drag.pts.values()], d = Math.hypot(a.x - b.x, a.y - b.y);
    if (drag.pinch) { view.zoom = Math.max(0.8, Math.min(8, view.zoom * d / drag.pinch)); dirty = true; frame(); }
    drag.pinch = d; return;
  }
  if (!drag.active) return;
  const rect = canvas.getBoundingClientRect(), r = rect.width * 0.46 * view.zoom;
  const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y, now = performance.now();
  drag.moved += Math.abs(dx) + Math.abs(dy);
  const dlon = dx / r * 180 / Math.PI, dlat = dy / r * 180 / Math.PI;
  view.lon -= dlon; view.lat = clampLat(view.lat + dlat);
  const dt = Math.max(8, now - drag.t);
  spin.vlon = dlon * 16 / dt; spin.vlat = dlat * 16 / dt;
  Object.assign(drag, { x: ev.clientX, y: ev.clientY, t: now });
  place = null; dirty = true; frame();
});
function endDrag(ev) {
  drag.pts.delete(ev.pointerId);
  if (drag.pts.size < 2) drag.pinch = 0;
  if (!drag.active) return;
  drag.active = false;
  if (drag.moved < 5) {
    spin.vlat = spin.vlon = 0;
    const rect = canvas.getBoundingClientRect();
    const p = unproject((ev.clientX - rect.left) / rect.width * pw, (ev.clientY - rect.top) / rect.height * ph);
    if (p) flyTo(p.lat, p.lon);
  } else if (performance.now() - drag.t > 80) { spin.vlat = spin.vlon = 0; }
  dirty = true; frame();
}
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);
canvas.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  view.zoom = Math.max(0.8, Math.min(8, view.zoom * Math.exp(-ev.deltaY * 0.0015)));
  dirty = true; frame();
}, { passive: false });
canvas.addEventListener('keydown', (ev) => {
  const step = 6 / view.zoom, k = ev.key;
  if (k === 'ArrowLeft') view.lon -= step; else if (k === 'ArrowRight') view.lon += step;
  else if (k === 'ArrowUp') view.lat = clampLat(view.lat + step); else if (k === 'ArrowDown') view.lat = clampLat(view.lat - step);
  else if (k === '+' || k === '=') view.zoom = Math.min(8, view.zoom * 1.25); else if (k === '-') view.zoom = Math.max(0.8, view.zoom / 1.25);
  else return;
  ev.preventDefault(); place = null; dirty = true; frame();
});
$('zin').onclick = () => { view.zoom = Math.min(8, view.zoom * 1.35); dirty = true; frame(); };
$('zout').onclick = () => { view.zoom = Math.max(0.8, view.zoom / 1.35); dirty = true; frame(); };
new ResizeObserver(() => { if (e) resize(); }).observe($('stage'));
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { dirty = true; frame(); });
new MutationObserver(() => { dirty = true; frame(); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

// ---- Search box -------------------------------------------------------------------------
const q = $('q'), list = $('list');
let results = [], active = -1;
function coordsOf(s) {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*°?\s*([ns])?\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*°?\s*([ew])?\s*$/i.exec(s);
  if (!m) return null;
  let lat = +m[1], lon = +m[3];
  if (/s/i.test(m[2] || '')) lat = -lat; if (/w/i.test(m[4] || '')) lon = -lon;
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}
function showList() {
  list.replaceChildren(...results.map((c, i) => {
    const li = document.createElement('li'); li.id = `opt${i}`; li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', String(i === active));
    const b = document.createElement('b'); b.textContent = c.name;
    const s = document.createElement('span'); s.textContent = [c.region !== c.name ? c.region : '', c.country].filter(Boolean).join(', ');
    li.append(b, s);
    li.addEventListener('pointerdown', (ev) => { ev.preventDefault(); pick(i); });
    return li;
  }));
  list.hidden = !results.length;
  q.setAttribute('aria-expanded', String(!list.hidden));
  if (active >= 0) q.setAttribute('aria-activedescendant', `opt${active}`); else q.removeAttribute('aria-activedescendant');
}
function pick(i) {
  const c = results[i]; if (!c) return;
  choose(c); q.value = ''; results = []; active = -1; showList(); q.blur();
}
q.addEventListener('input', () => {
  if (!e) return;
  results = coordsOf(q.value) ? [] : search(q.value); active = results.length ? 0 : -1; showList();
});
q.addEventListener('keydown', (ev) => {
  if (ev.key === 'ArrowDown' && results.length) { active = (active + 1) % results.length; showList(); ev.preventDefault(); }
  else if (ev.key === 'ArrowUp' && results.length) { active = (active - 1 + results.length) % results.length; showList(); ev.preventDefault(); }
  else if (ev.key === 'Escape') { results = []; showList(); }
});
q.addEventListener('blur', () => setTimeout(() => { results = []; showList(); }, 100));
$('form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const c = coordsOf(q.value);
  if (c) { place = null; flyTo(c.lat, c.lon, Math.max(view.zoom, 1.6)); q.value = ''; return; }
  if (!results.length && q.value.trim()) results = search(q.value);
  if (results.length) pick(Math.max(active, 0));
  else { list.replaceChildren(Object.assign(document.createElement('li'), { textContent: 'No city by that name. Try a nearby city, or type coordinates.' })); list.hidden = false; }
});

// ---- Saved places -----------------------------------------------------------------------
let places = store.get('wcg.places', []);
function renderChips() {
  const row = $('chips'), pin = $('pin');
  row.replaceChildren(...places.map((p, i) => {
    const chip = document.createElement('div'); chip.className = 'chip'; chip.tabIndex = 0; chip.setAttribute('role', 'button');
    const b = document.createElement('b'); b.textContent = p.name;
    const t = document.createElement('span'); t.dataset.i = i;
    const x = document.createElement('button'); x.className = 'x'; x.type = 'button'; x.textContent = '×'; x.setAttribute('aria-label', `Remove ${p.name}`);
    x.onclick = (ev) => { ev.stopPropagation(); places.splice(i, 1); store.set('wcg.places', places); renderChips(); };
    const go = () => choose(p);
    chip.onclick = go; chip.onkeydown = (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); go(); } };
    chip.append(b, t, x);
    return chip;
  }), pin);
  renderChipTimes();
}
function renderChipTimes() {
  for (const s of document.querySelectorAll('.chip span[data-i]')) {
    const p = places[+s.dataset.i]; if (p) s.textContent = timeAt(p.zone, p.lat, p.lon).time.slice(0, 5);
  }
}
$('pin').onclick = () => {
  const r = readout; if (!r) return;
  const name = r.ocean ? `Sea ${r.lat.toFixed(1)}, ${r.lon.toFixed(1)}` : r.name;
  if (places.some((p) => p.name === name)) return;
  places = [...places, { name, region: r.region || '', country: r.country || '', lat: r.lat, lon: r.lon, zone: r.zone }].slice(-8);
  store.set('wcg.places', places); renderChips();
};

boot().catch((err) => { $('status').textContent = `The globe could not load: ${err.message}`; });
}
