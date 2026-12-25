// LoRa IQ Trace Generator: the page. lora_iq_gen.c (as WebAssembly) reads the trace here, for Figure 1, and makes
// the file in ../shared/worker.js, which writes it straight to the browser's storage; then it is downloaded.
import { loadLora, FORMATS } from '../shared/lora_core.js?v=80e0c4c5';

const $ = (id) => document.getElementById(id);
// One colour per SF, checked for colour-blind readers: neighbouring SFs differ the most (their boxes also differ in length)
const SF_COLOUR = { 7: '#257de0', 8: '#ee7fac', 9: '#008a17', 10: '#6a4ce2', 11: '#f2a600', 12: '#ec4647' };
// and its border, the same colour darker, so a frame inside or half over another one shows where it is
const SF_BORDER = Object.fromEntries(Object.entries(SF_COLOUR).map(([sf, c]) =>
  [sf, '#' + [1, 3, 5].map((i) => Math.round(parseInt(c.slice(i, i + 2), 16) * 0.55).toString(16).padStart(2, '0')).join('')]));
const EXAMPLE = `# The settings of the I/Q file, then one line for each LoRa frame.
fs      2000000         # sample rate (S/s)
fc      867800000       # centre frequency (Hz)
format  cf32
level   -20             # dBFS of a 0 dB frame
snr     20              # SNR of a 0 dB frame (dB); without this line, no noise
seed    1

# time (s)    node  freq (Hz)   SF  CR   payload               options
0.050000000   n01   868100000   7   4/5  "n01 #1"
0.120000000   n02   868300000   9   4/5  40aa0200018001        dB=-6
0.200000000   n03   868500000   12  4/5  "n03 far away"        dB=-15 cfo=2500
0.260000000   n04   867100000   8   4/5  40aa0400018001        sfo=12
0.300000000   n05   867300000   10  4/5  "n05 #1"              dB=-3
0.350000000   n06   867500000   11  4/5  40aa0600018001        cfo=-1800 sfo=-8
0.420000000   n07   867700000   7   4/5  "n07 #1"
0.480000000   n08   867900000   9   4/5  40aa0800018001        dB=-9
0.500000000   n01   868100000   7   4/5  "n01 #2"
0.515000000   n09   868100000   10  4/5  "n09 over n01"        dB=-4    # same channel, another SF
0.550000000   n11   867900000   7   4/5  40aa0b00018001        dB=-6    # same channel, another SF
0.600000000   n12   868500000   10  4/5  40aa0c00018001        dB=-12   # same channel, another SF
0.900000000   n02   868300000   9   4/5  40aa0200018002        dB=-6
0.930000000   n10   868300000   9   4/5  40aa0a00018001        dB=-14   # same channel, same SF
1.500000000   n07   867700000   7   4/5  "n07 #2"
1.500000000   n08   867900000   7   4/5  40aa0800018002                 # same time, next channel
2.000000000   n05   867300000   10  4/5  "n05 #2"              dB=-3
2.050000000   n13   867362500   8   4/5  40aa0d00018001        dB=-3
2.100000000   n14   867175000   7   4/5  40aa0e00018001
2.400000000   n03   868500000   12  4/5  "n03 again"           dB=-15 cfo=2500
`;

let core = null;            // main-thread copy of the core, to read the trace for the figure
let worker = null;          // makes the file
let jobId = 0;
let trace = null;           // the trace as last read without errors
let zoom = 0;               // Figure 1's time scale: 2^zoom times the automatic one
let view = null;            // Figure 1 as drawn: its scales and the frames in drawing order (for the hover)

function newWorker() { worker = new Worker(new URL('../shared/worker.js?v=80e0c4c5', import.meta.url), { type: 'module' }); }

// ------------------------------------------------------------------ numbers

function fmtBytes(n) {
  return n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e3).toFixed(1)} kB`;
}
function rateLabel(fs) { return fs >= 1e6 ? `${+(fs / 1e6).toFixed(4)} MS/s` : `${+(fs / 1e3).toFixed(3)} kS/s`; }
function esc(t) { return String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// MHz with as few decimals as these frequencies need to look different (867.1, 868.125)
function mhzDigits(values) {
  let d = 1;
  for (const v of values)
    while (d < 6 && Math.abs(+(v / 1e6).toFixed(d) - v / 1e6) > 1e-9) d++;
  return d;
}

// The smallest of 1, 2 or 5 times a power of ten that puts ticks at least minPx apart
function niceStep(range, px, minPx) {
  let s = 10 ** Math.floor(Math.log10(range * minPx / px));
  for (;;) {
    for (const m of [1, 2, 5]) if (m * s * px / range >= minPx) return m * s;
    s *= 10;
  }
}

function fileName(t) {
  return `lora_trace_${+(t.fc / 1e6).toFixed(6)}MHz_${rateLabel(t.fs).replace(' ', '').replace('/', 'p')}.${FORMATS[t.format].ext}`;
}

// ------------------------------------------------------------------ reading the trace

function read() {
  const text = $('trace').value;
  try { if (text === EXAMPLE) sessionStorage.removeItem('iqtrace'); else sessionStorage.setItem('iqtrace', text); }
  catch { /* private mode: the trace is not kept */ }
  if (!core) return;
  const t = core.traceParse(text);
  $('err').hidden = !t.error;
  $('err').textContent = t.error || '';
  $('go').disabled = !!t.error;
  if (t.error) { trace = null; view = null; lit = []; $('summary').innerHTML = $('legend').innerHTML = $('howto').innerHTML = '';
                 $('tfaxis').innerHTML = $('tfplot').innerHTML = ''; return; }
  t.lines = text.split('\n');
  trace = t;
  summary();
  draw();
  howto();
}

// Frames whose boxes overlap another frame's, in time and in frequency
function overlapping(frames) {
  const order = frames.map((f, i) => i).sort((a, b) => frames[a].start - frames[b].start);
  const hit = new Uint8Array(frames.length);
  let active = [];
  for (const i of order) {
    const f = frames[i];
    active = active.filter((k) => frames[k].end > f.start);
    for (const k of active)
      if (Math.abs(frames[k].centre - f.centre) < (frames[k].bw + f.bw) / 2) hit[i] = hit[k] = 1;
    active.push(i);
  }
  return hit;
}

function stat(label, value) { return `<div class="stat"><span>${label}</span><b>${value}</b></div>`; }

function summary() {
  const t = trace;
  const hit = overlapping(t.frames);
  t.hit = hit;
  $('summary').innerHTML =
    stat('Frames', t.frames.length.toLocaleString()) +
    stat('Overlapping frames', hit.reduce((a, b) => a + b, 0).toLocaleString()) +
    stat('Length', `${(t.samples / t.fs).toFixed(3)} s`) +
    stat('File', `${fmtBytes(t.bytes)}, ${FORMATS[t.format].key}`) +
    stat('Band (MHz)', `${+((t.fc - t.fs / 2) / 1e6).toFixed(6)} to ${+((t.fc + t.fs / 2) / 1e6).toFixed(6)}`);
  const counts = {};
  for (const f of t.frames) counts[f.sf] = (counts[f.sf] || 0) + 1;
  $('legend').innerHTML = Object.keys(SF_COLOUR).map((sf) =>
    `<span class="${counts[sf] ? '' : 'none'}"><span class="sw" style="background:${SF_COLOUR[sf]}"></span>SF${sf} (${counts[sf] || 0})</span>`).join('');
}

// ------------------------------------------------------------------ Figure 1

const LEFT = 64, RIGHT = 14, TOP = 10, BOTTOM = 18, AXIS = 34;

function draw() {
  const t = trace;
  if (!t) return;
  const W = Math.max(320, $('tf').clientWidth);
  const pw = W - LEFT - RIGHT;
  const f0 = t.fc - t.fs / 2, f1 = t.fc + t.fs / 2;
  const x = (f) => LEFT + (f - f0) / (f1 - f0) * pw;
  const span = t.samples / t.fs;
  let shortest = span;
  for (const f of t.frames) shortest = Math.min(shortest, f.end - f.start);
  // the shortest frame at least 12 px long, or the whole file in 480 px; at most 150000 px in all
  let pps = Math.max(12 / shortest, 480 / span) * 2 ** zoom;
  pps = Math.min(pps, 150000 / span);
  const H = TOP + span * pps + BOTTOM;
  const y = (s) => TOP + s * pps;

  // frequency ticks: the frames' own frequencies (the channels) if there are few and they are apart, else round numbers
  const uses = new Map();
  for (const f of t.frames) if (f.freq >= f0 && f.freq <= f1) uses.set(f.freq, (uses.get(f.freq) || 0) + 1);
  let ticks = [];
  for (const [f] of [...uses].sort((a, b) => b[1] - a[1] || a[0] - b[0]))
    if (ticks.every((g) => Math.abs(x(f) - x(g)) >= 46)) ticks.push(f);
  ticks.sort((a, b) => a - b);
  if (ticks.length < 2 || ticks.length > 16) {
    const step = niceStep(f1 - f0, pw, 56);
    ticks = [];
    for (let f = Math.ceil(f0 / step) * step; f <= f1; f += step) ticks.push(f);
  }
  const d = mhzDigits(ticks);
  let axis = `<svg width="${W}" height="${AXIS}" viewBox="0 0 ${W} ${AXIS}" aria-hidden="true">`;
  axis += `<text x="${LEFT - 8}" y="${AXIS - 12}" text-anchor="end">MHz</text>`;
  for (const f of ticks)
    axis += `<line class="tk" x1="${x(f)}" y1="${AXIS - 6}" x2="${x(f)}" y2="${AXIS}"/>` +
            `<text x="${x(f)}" y="${AXIS - 12}" text-anchor="middle">${(f / 1e6).toFixed(d)}</text>`;
  axis += `<line class="ax" x1="${LEFT}" y1="${AXIS - 0.5}" x2="${LEFT + pw}" y2="${AXIS - 0.5}"/></svg>`;

  const tstep = niceStep(span, span * pps, 44);
  const tdig = Math.max(0, -Math.floor(Math.log10(tstep) + 1e-9));
  let svg = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Frames of the trace in time and frequency">`;
  for (const f of ticks) svg += `<line class="g" x1="${x(f)}" y1="${TOP}" x2="${x(f)}" y2="${y(span)}"/>`;
  for (let s = 0; s <= span + 1e-12; s += tstep)
    svg += `<line class="g" x1="${LEFT}" y1="${y(s)}" x2="${LEFT + pw}" y2="${y(s)}"/>` +
           `<text x="${LEFT - 8}" y="${y(s) + 4}" text-anchor="end">${s.toFixed(tdig)} s</text>`;
  svg += `<line class="ax" x1="${LEFT}" y1="${TOP}" x2="${LEFT}" y2="${y(span)}"/>` +
         `<line class="ax" x1="${LEFT + pw}" y1="${TOP}" x2="${LEFT + pw}" y2="${y(span)}"/>` +
         `<line class="ax" x1="${LEFT}" y1="${y(span)}" x2="${LEFT + pw}" y2="${y(span)}"/>`;
  // the frames: shorter ones on top, so no frame hides another completely (of two as long, the later on top)
  const dur = (i) => t.frames[i].end - t.frames[i].start;
  const order = t.frames.map((f, i) => i).sort((a, b) => dur(b) - dur(a) || t.frames[a].start - t.frames[b].start);
  const rank = new Int32Array(order.length);
  order.forEach((i, k) => { rank[i] = k; });
  const byStart = t.frames.map((f, i) => i).sort((a, b) => t.frames[a].start - t.frames[b].start);
  const longest = order.length ? dur(order[0]) : 0;
  // does a frame drawn over frame i cover its box from time a to b (where its name would go)?
  const covered = (i, a, b) => {
    const f = t.frames[i];
    let lo = 0, hi = byStart.length;                         // the first frame that starts after a - longest
    while (lo < hi) { const m = (lo + hi) >> 1; if (t.frames[byStart[m]].start < a - longest) lo = m + 1; else hi = m; }
    for (let j = lo; j < byStart.length && t.frames[byStart[j]].start < b; j++) {
      const g = t.frames[byStart[j]];
      if (rank[byStart[j]] > rank[i] && g.end > a && Math.abs(g.centre - f.centre) < (g.bw + f.bw) / 2) return true;
    }
    return false;
  };
  order.forEach((i, k) => {
    const f = t.frames[i];
    const bx = x(f.centre - f.bw / 2), bw = Math.max(1, x(f.centre + f.bw / 2) - bx);
    const by = y(f.start), bh = Math.max(2, (f.end - f.start) * pps);
    svg += `<rect class="f" data-k="${k}" x="${(bx + 0.5).toFixed(2)}" y="${(by + 0.5).toFixed(2)}" width="${Math.max(1, bw - 1).toFixed(2)}" ` +
           `height="${Math.max(1, bh - 1).toFixed(2)}" fill="${SF_COLOUR[f.sf]}" stroke="${SF_BORDER[f.sf]}"/>`;
    const node = (t.lines[f.line - 1] || '').trim().split(/\s+/)[1] || '';
    // the node's name, at the top of the box or else at its bottom, where it fits and no other frame covers it
    if (bh >= 18 && bw >= 7 * node.length + 8) {
      const h = 18 / pps;
      const ly = !covered(i, f.start, f.start + h) ? by + 14 : bh >= 36 && !covered(i, f.end - h, f.end) ? by + bh - 5 : 0;
      if (ly) svg += `<text class="lbl" x="${(bx + bw / 2).toFixed(2)}" y="${ly.toFixed(2)}" text-anchor="middle"` +
                     ` style="fill:${f.sf === 8 || f.sf === 11 ? '#111' : '#fff'}">${esc(node)}</text>`;
    }
  });
  svg += '</svg>';
  $('tfaxis').innerHTML = axis;
  $('tfplot').innerHTML = svg;
  view = { order, f0, f1, pw, pps, rects: $('tfplot').querySelectorAll('rect.f') };
  $('zoomIn').disabled = pps >= 150000 / span;
  $('zoomOut').disabled = span * pps < 480;
}

// The frames under the pointer, or within 3 px of it, top one last
function framesAt(e) {
  if (!trace || !view) return [];
  const svg = $('tfplot').firstElementChild;
  if (!svg) return [];
  const r = svg.getBoundingClientRect();
  const px = e.clientX - r.left, py = e.clientY - r.top;
  const hz = (view.f1 - view.f0) / view.pw;
  const f = view.f0 + (px - LEFT) * hz, s = (py - TOP) / view.pps;
  const dt = 3 / view.pps, df = 3 * hz;
  const hits = [];
  view.order.forEach((i, k) => {
    const fr = trace.frames[i];
    const end = Math.max(fr.end, fr.start + 2 / view.pps);
    if (s >= fr.start - dt && s <= end + dt && Math.abs(f - fr.centre) <= fr.bw / 2 + df) hits.push(k);
  });
  return hits;
}

function fmtHz(v) { return Math.abs(v) >= 1000 ? `${+(v / 1000).toFixed(3)} kHz` : `${+v.toFixed(1)} Hz`; }

let lit = [];
function light(ks) {
  for (const k of lit) view.rects[k] && view.rects[k].classList.remove('on');
  lit = ks;
  for (const k of lit) view.rects[k] && view.rects[k].classList.add('on');
}

// The tooltip: every frame under the pointer, the top one first
function showTip(e) {
  const tip = $('tip');
  const ks = framesAt(e);
  light(ks);
  if (!ks.length) { tip.hidden = true; return; }
  const show = ks.slice(-6).reverse();
  const parts = show.map((k) => {
    const f = trace.frames[view.order[k]];
    const node = (trace.lines[f.line - 1] || '').trim().split(/\s+/)[1] || '';
    const div = document.createElement('div');
    div.className = 'fr';
    const head = document.createElement('div');
    const key = document.createElement('span');
    key.className = 'key';
    key.style.background = SF_COLOUR[f.sf];
    const b = document.createElement('b');
    b.textContent = `${node}, SF${f.sf}, line ${f.line}`;
    head.append(key, b);
    const rows = [
      `${(f.freq / 1e6).toFixed(6)} MHz` + (f.centre !== f.freq ? `, CFO ${fmtHz(f.centre - f.freq)}` : ''),
      `${f.start.toFixed(6)} to ${f.end.toFixed(6)} s (${((f.end - f.start) * 1e3).toFixed(2)} ms), ${f.db} dB`,
    ];
    div.append(head, ...rows.map((text) => { const el = document.createElement('div'); el.textContent = text; return el; }));
    return div;
  });
  if (ks.length > show.length) {
    const more = document.createElement('div');
    more.className = 'fr';
    more.textContent = `and ${ks.length - show.length} more`;
    parts.push(more);
  }
  tip.replaceChildren(...parts);
  tip.hidden = false;
  let left = e.clientX + 16, top = e.clientY + 16;
  if (left + tip.offsetWidth > window.innerWidth - 4) left = e.clientX - tip.offsetWidth - 16;
  if (top + tip.offsetHeight > window.innerHeight - 4) top = e.clientY - tip.offsetHeight - 16;
  tip.style.left = `${Math.max(4, left)}px`;
  tip.style.top = `${Math.max(4, top)}px`;
}

function hideTip() { $('tip').hidden = true; if (view) light([]); }

// Click a box: select its line in the trace (of the top frame there)
function findLine(e) {
  const ks = framesAt(e);
  if (!ks.length) return;
  const f = trace.frames[view.order[ks[ks.length - 1]]];
  const ta = $('trace');
  let start = 0;
  for (let i = 0; i < f.line - 1; i++) start += trace.lines[i].length + 1;
  const end = start + trace.lines[f.line - 1].length;
  ta.focus({ preventScroll: true });
  ta.setSelectionRange(start, end);
  const lh = parseFloat(getComputedStyle(ta).lineHeight) || 20;
  ta.scrollTop = Math.max(0, (f.line - 1) * lh - ta.clientHeight / 2);
  ta.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// ------------------------------------------------------------------ how to use this file

function howto() {
  const t = trace, key = FORMATS[t.format].key;
  const as = (k) => esc(fileName({ ...t, format: FORMATS.findIndex((f) => f.key === k) }));
  const uhd = key === 'cf32' ? ['cf32', 'float'] : ['ci16', 'short'];
  const first = t.frames[0];
  const fc = +t.fc.toFixed(3), fs = +t.fs.toFixed(3);
  $('howto').innerHTML = [
    `<b>GNU Radio</b>: File Source (type complex) → your SDR sink, at ${rateLabel(t.fs)} and ${+(t.fc / 1e6).toFixed(6)} MHz.`,
    `<b>USRP (UHD)</b>: <code>tx_samples_from_file --file ${as(uhd[0])} --type ${uhd[1]} --rate ${fs} --freq ${fc}</code>`,
    `<b>HackRF</b> (ci8, at least 2 MS/s): <code>hackrf_transfer -t ${as('ci8')} -s ${fs} -f ${fc} -x 20</code>`,
    `<b>bladeRF</b> (sc16q11): in <code>bladeRF-cli</code>, <code>tx config file=${as('sc16q11')} format=bin</code>, then <code>tx start</code>`,
    `<b>Check it</b>: drop the file into the <a href="../iqdemodulator/">IQ Demodulator</a>` +
      (first ? `, with LoRa channel ${Math.round(first.freq - t.fc)} Hz for the frame at ${+(first.freq / 1e6).toFixed(6)} MHz.` : '.'),
  ].map((s) => `<li>${s}</li>`).join('');
}

// ------------------------------------------------------------------ generating the file

async function storage() {
  try { return await navigator.storage.getDirectory(); } catch { return null; }
}

// The files of earlier visits, gone from the browser's storage
async function clearStorage() {
  const root = await storage();
  if (!root) return;
  try {
    for await (const name of root.keys()) await root.removeEntry(name).catch(() => {});
  } catch { /* nothing to clear */ }
}

function save(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  return a.href;
}

function busy(on) {
  $('go').disabled = on || !trace;
  $('cancel').hidden = !on;
  $('cancel').disabled = false;
  $('prog').hidden = !on;
  $('example').disabled = on;
}

async function generate() {
  const t = trace;
  if (!t) return;
  const name = fileName(t);
  busy(true);
  $('prog').value = 0;
  await clearStorage();
  const root = await storage();
  if (root && navigator.storage.estimate) {
    const e = await navigator.storage.estimate();
    if (e.quota - e.usage < t.bytes) {
      busy(false);
      $('status').innerHTML = `<span class="bad">The file needs ${fmtBytes(t.bytes)}, and this browser lets the page keep ` +
        `${fmtBytes(e.quota - e.usage)}.</span>`;
      return;
    }
  } else if (t.bytes > 1.5e9) {
    busy(false);
    $('status').innerHTML = `<span class="bad">This browser has to keep the file in memory, and ${fmtBytes(t.bytes)} is too much. ` +
      'Chrome, Edge and Brave can write it to disk.</span>';
    return;
  }
  const id = ++jobId;
  const started = performance.now();
  $('status').innerHTML = `<span class="hint">Generating ${fmtBytes(t.bytes)}…</span>`;
  worker.onmessage = async (e) => {
    const m = e.data;
    if (m.id !== id) return;
    if (m.progress !== undefined) {
      $('prog').value = m.progress;
      $('status').innerHTML = `<span class="hint">Generating ${fmtBytes(t.bytes)}… ${Math.floor(m.progress * 100)}%</span>`;
      return;
    }
    busy(false);
    clearTimeout(stopTimer);
    if (m.error === 'Stopped') { $('status').innerHTML = '<span class="hint">Stopped.</span>'; return; }
    if (m.error) { $('status').innerHTML = `<span class="bad">${esc(m.error)}</span>`; clearStorage(); return; }
    let blob = m.blob;
    try {
      if (m.stored) blob = await (await root.getFileHandle(m.stored)).getFile();
    } catch (err) { $('status').innerHTML = `<span class="bad">${esc(err.message || err)}</span>`; return; }
    const url = save(blob, name);
    const peak = m.result.peak > 0 ? `${(20 * Math.log10(m.result.peak)).toFixed(1)} dBFS` : 'silence';
    const secs = ((performance.now() - started) / 1000).toFixed(1);
    $('status').innerHTML = `<span class="ok">Downloaded</span> <a href="${url}" download="${esc(name)}"><code>${esc(name)}</code></a> ` +
      `(${fmtBytes(t.bytes)}, made in ${secs} s). Peak ${peak}` +
      (m.result.clips ? `, <span class="warn">${m.result.clips.toLocaleString()} values clipped: lower the level.</span>`
                      : m.result.peak > 1 ? ', <span class="warn">above full scale: lower the level.</span>' : ', nothing clipped.');
  };
  worker.onerror = (e) => { busy(false); $('status').innerHTML = `<span class="bad">${esc(e.message || 'The generator failed')}</span>`; };
  worker.postMessage({ id, cmd: 'trace', text: $('trace').value, name });
}

// Cancel: the worker stops between two blocks and removes its file. If it does not answer, it is stopped by force.
let stopTimer = 0;
function cancel() {
  const id = jobId;
  worker.postMessage({ cmd: 'stop', of: id });
  $('cancel').disabled = true;
  $('status').innerHTML = '<span class="hint">Stopping…</span>';
  stopTimer = setTimeout(() => {
    if (id !== jobId || $('cancel').hidden) return;
    jobId++;
    worker.terminate();
    newWorker();
    busy(false);
    $('status').innerHTML = '<span class="hint">Stopped.</span>';
    setTimeout(clearStorage, 3000);            // once the stopped worker has let go of the file
  }, 2000);
}

// ------------------------------------------------------------------ start

newWorker();
let saved = null;
try { saved = sessionStorage.getItem('iqtrace'); } catch { saved = null; }
$('trace').value = saved !== null && saved.trim() ? saved : EXAMPLE;
let timer = 0;
$('trace').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(read, 250); });
$('example').addEventListener('click', () => {
  const now = $('trace').value;
  if (now.trim() && now !== EXAMPLE && !confirm('Replace your trace with the example?')) return;
  $('trace').value = EXAMPLE;
  zoom = 0;
  read();
});
$('zoomIn').addEventListener('click', () => { zoom++; draw(); });
$('zoomOut').addEventListener('click', () => { zoom--; draw(); });
$('tfplot').addEventListener('pointermove', showTip);
$('tfplot').addEventListener('pointerleave', hideTip);
$('tf').addEventListener('scroll', hideTip);
$('tfplot').addEventListener('click', findLine);
$('go').addEventListener('click', generate);
$('cancel').addEventListener('click', cancel);
let resizeTimer = 0;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(draw, 150); });
clearStorage();
loadLora(new URL('../shared/', import.meta.url)).then((c) => { core = c; read(); },
  (e) => { $('status').innerHTML = `<span class="bad">Could not load the WebAssembly modules: ${esc(e)}</span>`; });
