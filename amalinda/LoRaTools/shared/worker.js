// Runs the WebAssembly generator and demodulator off the main thread, so large files don't freeze the page.
//   { cmd: 'generate', p, decode }                  -> progress..., { done, blob, result }
//   { cmd: 'demod', file, fs, bw, format, diversity, sfs, ldr, offset, tolerance } -> progress..., { done, result }
//   { cmd: 'explain', packet } (a packet of the last demod) -> { done, explanation }
//   { cmd: 'trace', text, name }                    -> progress..., { done, result, stored: name } (the file is in
//     the browser's own storage, the origin private file system), or { done, result, blob } where there is none
//   { cmd: 'stop', of: id }                         -> the trace job id stops within 0.1 s, removes its file and
//     answers { id, error: 'Stopped' }
import { loadLora } from './lora_core.js?v=80e0c4c5';

const ready = loadLora(new URL('./', import.meta.url));      // lora_gen.wasm and lora_demod.wasm

const stops = new Set();                                    // trace jobs asked to stop

self.onmessage = async (e) => {
  const m = e.data;
  if (m.cmd === 'stop') { stops.add(m.of); return; }
  const { id } = m;
  let last = 0;
  const progress = (f) => { if (f - last > 0.02 || f === 1) { last = f; self.postMessage({ id, progress: f }); } };
  try {
    const core = await ready;
    if (m.cmd === 'generate') {
      const chunks = [];
      const result = core.generate(m.p, { decode: m.decode, onChunk: (b) => chunks.push(b), onProgress: progress });
      self.postMessage({ id, done: true, blob: new Blob(chunks, { type: 'application/octet-stream' }), result });
    } else if (m.cmd === 'demod') {
      const file = m.file;
      const bps = [8, 4, 2, 4][m.format];
      const s = core.demodBegin({ fs: m.fs, bw: m.bw, format: m.format, diversity: m.diversity, offset: m.offset || 0,
                                  totalSamples: Math.floor(file.size / bps) });
      const STEP = 8 << 20;                                   // read 8 MB at a time
      for (let off = 0; off < file.size; off += STEP) {
        const buf = await file.slice(off, Math.min(file.size, off + STEP)).arrayBuffer();
        core.demodPush(s, new Uint8Array(buf));
        progress(Math.min(1, (off + STEP) / file.size) * 0.9);
      }
      const result = core.demodEnd(s, { sfs: m.sfs, ldr: m.ldr, tolerance: m.tolerance ?? -1 });
      progress(1);
      self.postMessage({ id, done: true, result });
    } else if (m.cmd === 'trace') {
      const t = core.traceParse(m.text);
      if (t.error) throw new Error(t.error);
      let root = null, file = null;
      try {                                                   // straight to disk, so the file can be larger than memory
        root = await navigator.storage.getDirectory();
        file = await (await root.getFileHandle(m.name, { create: true })).createSyncAccessHandle();
      } catch { file = null; }
      const stored = !!file, chunks = [], blocks = core.traceBlocks();
      let at = 0, awake = performance.now();
      try {
        if (file) file.truncate(0);
        for (let b; (b = blocks.next()); ) {
          if (!file) chunks.push(b.slice());
          else if (file.write(b, { at }) !== b.length) throw new Error('The disk is full');
          at += b.length;
          progress(blocks.fraction);
          if (performance.now() - awake > 50) {               // now and then, let a 'stop' in
            await new Promise((r) => setTimeout(r, 0));
            awake = performance.now();
            if (stops.has(id)) throw new Error('Stopped');
          }
        }
        if (file) { file.flush(); file.close(); file = null; }
      } finally {
        stops.delete(id);
        if (file) { file.close(); await root.removeEntry(m.name).catch(() => {}); }   // stopped or failed: no half file
      }
      const result = { peak: blocks.peak, clips: blocks.clips };
      self.postMessage(stored ? { id, done: true, result, stored: m.name }
                              : { id, done: true, result, blob: new Blob(chunks, { type: 'application/octet-stream' }) });
    } else if (m.cmd === 'explain') {
      self.postMessage({ id, done: true, explanation: core.explain(m.packet) });
    }
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};
