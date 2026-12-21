// Code K-On! core: LZSS, level/tin/gfx parsing with write-back records, texture codecs.
// Runs in browsers and Node (attached to globalThis.CodeK).
(function (G) {
'use strict';
const PLATFORM = { 3: 'PC', 4: 'GameCube', 6: 'PSP' };
const WORLD_SCALE = 1 / 256, DYN_SCALE = 1 / 4096;

// ------------------------------------------------------------------ LZSS
function lzssDecompress(data) {
  if (data.length < 8) return null;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let le = true;
  if (dv.getUint32(0, true) === data.length - 8) le = true;
  else if (dv.getUint32(0, false) === data.length - 8) le = false;
  else return null;
  const dsize = dv.getUint32(4, le);
  const out = new Uint8Array(dsize), ring = new Uint8Array(4096);
  let r = 0xFEE, op = 0, i = 8, flags = 0;
  const n = data.length;
  while (i < n && op < dsize) {
    flags >>= 1;
    if (!(flags & 0x100)) { flags = data[i++] | 0xFF00; if (i >= n) break; }
    if (flags & 1) { const c = data[i++]; out[op++] = c; ring[r] = c; r = (r + 1) & 0xFFF; }
    else {
      if (i + 1 >= n) break;
      const b0 = data[i], b1 = data[i + 1]; i += 2;
      const off = b0 | ((b1 & 0xF0) << 4), len = (b1 & 0x0F) + 3;
      for (let k = 0; k < len && op < dsize; k++) { const c = ring[(off + k) & 0xFFF]; out[op++] = c; ring[r] = c; r = (r + 1) & 0xFFF; }
    }
  }
  return { data: out, le };
}

function lzssCompress(src, le) {
  const N = 4096, F = 18, n = src.length;
  const out = new Uint8Array(8 + n + Math.ceil(n / 8) + 16);
  let o = 8;
  const head = new Int32Array(1 << 16).fill(-1), prev = new Int32Array(n).fill(-1);
  const hash = p => ((src[p] << 8) ^ (src[p + 1] << 4) ^ src[p + 2]) & 0xFFFF;
  const insert = p => { if (p + 2 < n) { const h = hash(p); prev[p] = head[h]; head[h] = p; } };
  let pos = 0;
  while (pos < n) {
    const fp = o++; let flag = 0;
    for (let bit = 0; bit < 8 && pos < n; bit++) {
      let bestLen = 0, bestOff = 0;
      if (pos + 2 < n) {
        let c = head[hash(pos)], tries = 64;
        const mx = Math.min(F, n - pos);
        while (c >= 0 && tries-- > 0) {
          if (pos - c < N - F) {
            let l = 0; while (l < mx && src[c + l] === src[pos + l]) l++;
            if (l > bestLen) { bestLen = l; bestOff = c; if (l === F) break; }
          } else break;
          c = prev[c];
        }
      }
      let step;
      if (bestLen > 2) {
        const ro = (0xFEE + bestOff) & 0xFFF;
        out[o++] = ro & 0xFF; out[o++] = ((ro >> 4) & 0xF0) | (bestLen - 3); step = bestLen;
      } else { flag |= 1 << bit; out[o++] = src[pos]; step = 1; }
      for (let k = 0; k < step; k++) insert(pos + k);
      pos += step;
    }
    out[fp] = flag;
  }
  const dv = new DataView(out.buffer);
  dv.setUint32(0, o - 8, le); dv.setUint32(4, n, le);
  return out.slice(0, o);
}

// files that came stored (u32 0, u32 size, raw) are written back the same way; the rest LZSS
function pack(data, le, stored) {
  if (!stored) return lzssCompress(data, le);
  const out = new Uint8Array(data.length + 8), v = new DataView(out.buffer);
  v.setUint32(0, 0, le); v.setUint32(4, data.length, le); out.set(data, 8); return out;
}
function loadBytes(bytes) {
  const d = lzssDecompress(bytes);
  if (d) return { data: d.data, le: d.le, compressed: true };
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // stored container: u32 0 (no compression), u32 size, then the raw payload (PC L104 files)
  if (bytes.length >= 8 && dv.getUint32(0, true) === 0)
    for (const le of [true, false]) if (dv.getUint32(4, le) === bytes.length - 8) return { data: bytes.slice(8), le, compressed: false, stored: true };
  return { data: bytes.slice(), le: dv.getUint32(0, true) < 0x10000, compressed: false };
}

// ------------------------------------------------------------------ reader
class Rd {
  constructor(d, le) { this.d = d; this.le = le; this.v = new DataView(d.buffer, d.byteOffset, d.byteLength); }
  u16(o) { return this.v.getUint16(o, this.le); } s16(o) { return this.v.getInt16(o, this.le); }
  u32(o) { return this.v.getUint32(o, this.le); } i32(o) { return this.v.getInt32(o, this.le); }
  tag(o) { const b = this.d.subarray(o, o + 4); const a = this.le ? [b[3], b[2], b[1], b[0]] : [b[0], b[1], b[2], b[3]]; return String.fromCharCode(...a); }
}
const cstr = (d, o, len) => { let s = ''; for (let k = 0; k < len && d[o + k]; k++) s += String.fromCharCode(d[o + k]); return s; };
const sb = b => b > 127 ? b - 256 : b;
const KNOWN = ['MWLD', 'STAO', 'SONA', 'DYNO', 'VOX1', 'LIGT', 'ENGD'];

// ------------------------------------------------------------------ mesh
// Every displayed vertex keeps a list of write-back records: {enc, off}
function newMesh(name, kind, scale) {
  return { name, kind, scale, source: '', P: [], UV: [], C: [], N: [], T: [], recs: [], generic: null };
}
function addV(m, p, uv, c, n, rec) {
  m.P.push(p.slice()); m.UV.push(uv.slice()); m.C.push(c.slice()); m.N.push(n ? n.slice() : null); m.recs.push(rec ? [rec] : []);
  return m.P.length - 1;
}
const same = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

function strip(idx, kick, mat, out, P, ps2, wind) {
  let start = 0;
  for (let i = 0; i < idx.length; i++) {
    // two kicked vertices in a row start a strip; a single kick only skips its own triangle
    if (kick[i]) { if (i === 0) start = 0; else if (kick[i - 1] && (i < 2 || !kick[i - 2])) start = i - 1; continue; }
    const k = i - start; if (k < 2) continue;
    const a = idx[i - 2], b = idx[i - 1], c = idx[i];
    if (a === b || b === c || a === c) continue;
    if (P && (same(P[a], P[b]) || same(P[b], P[c]) || same(P[a], P[c]))) continue;
    if (wind) { out.push(wind[i] ? [a, b, c, mat] : [b, a, c, mat]); continue; }   // PC characters: per-vertex winding flag
    const even = k % 2 === 0;
    out.push(even === ps2 ? [b, a, c, mat] : [a, b, c, mat]);
  }
}

// ------------------------------------------------------------------ PC VIF
function unpackSize(cmd, num) {
  const vn = (cmd >> 2) & 3, vl = cmd & 3;
  if (vl === 3) return Math.ceil(num * 2 / 4) * 4;
  const bits = [32, 16, 8][vl];
  return Math.ceil(num * (vn + 1) * bits / 8 / 4) * 4;
}
function vifBatches(R, start, end) {
  const d = R.d, res = []; let p = start;
  while (p + 8 <= end) {
    if (d[p + 3] === 0x60 && d[p + 2] === 1 && (d[p + 1] & 0x80)) {
      const count = R.v.getUint32(p + 4, true);
      if (count > 0 && count <= 256) {
        const b = { offset: p, count, material: p >= 4 ? R.v.getUint32(p - 4, true) : 0, unpacks: [] };
        let q = p + 8;
        while (q + 4 <= end) {
          const imm = d[q] | (d[q + 1] << 8); let num = d[q + 2]; const cmd = d[q + 3];
          if ((cmd & 0x60) !== 0x60) break;
          if (!num) num = 256;
          const sz = unpackSize(cmd & 0xF, num);
          b.unpacks.push({ cmd, usn: !!(imm & 0x4000), num, off: q + 4, size: sz }); q += 4 + sz;
        }
        if (b.unpacks.length) { b.end = q; res.push(b); p = q; continue; }
      }
    }
    p += 4;
  }
  return res;
}
function vifToMesh(R, b, m) {
  const d = R.d, v = R.v, n = b.count;
  const flags = new Array(n).fill(0); let pos = null, uv = null, col = null, nrm = null, v48 = 0;
  let posOff = -1, uvOff = -1, colOff = -1;
  for (const u of b.unpacks) {
    const c = u.cmd & 0xF, o = u.off;
    if (c === 0xE) {
      if (v48 === 0) for (let i = 0; i < n; i++) flags[i] = d[o + i * 4 + 3];
      else if (u.usn) { col = []; colOff = o; for (let i = 0; i < n; i++) col.push([d[o + i * 4], d[o + i * 4 + 1], d[o + i * 4 + 2], d[o + i * 4 + 3]]); }
      else { nrm = []; for (let i = 0; i < n; i++) nrm.push([sb(d[o + i * 4]) / 127, sb(d[o + i * 4 + 1]) / 127, sb(d[o + i * 4 + 2]) / 127]); }
      v48++;
    } else if (c === 0xD) {
      if (!pos) { pos = []; posOff = o; for (let i = 0; i < n; i++) pos.push([v.getInt16(o + i * 8, true), v.getInt16(o + i * 8 + 2, true), v.getInt16(o + i * 8 + 4, true)]); }
      else { uv = []; uvOff = o; for (let i = 0; i < n; i++) uv.push([v.getInt16(o + i * 8, true) / 4096, v.getInt16(o + i * 8 + 2, true) / 4096]); }
    } else if (c === 0x5) {
      uv = []; for (let i = 0; i < n; i++) uv.push([v.getInt16(o + i * 4, true) / 4096, v.getInt16(o + i * 4 + 2, true) / 4096]);
    }
  }
  if (!pos) return;
  const idx = [], kick = [];
  for (let i = 0; i < n; i++) {
    const cc = col ? col[i] : [128, 128, 128, 128];
    const rec = { enc: 'vif', pos: posOff + i * 8, uv: uvOff >= 0 ? uvOff + i * 8 : -1, col: colOff >= 0 ? colOff + i * 4 : -1 };
    idx.push(addV(m, pos[i], uv ? uv[i] : [0, 0], cc.map(x => Math.min(255, x * 2)), nrm ? nrm[i] : null, rec));
    kick.push(flags[i] & 1);
  }
  strip(idx, kick, b.material, m.T, m.P, true);
}

// ------------------------------------------------------------------ PSP GE
function geBlocks(R, start, end) {
  const v = R.v, res = []; let p = start;
  while (p + 20 <= end) {
    const size = v.getUint32(p, true), z = v.getUint32(p + 4, true), mat = v.getUint32(p + 8, true), first = v.getUint32(p + 16, true);
    // z = offset of the next block in a PSP world group's chain (size + 16), 0 on the last one
    if ((z === 0 || z === size + 16) && size > 8 && size < 0x100000 && (first >>> 24) === 0x1D && mat < 4096 && p + 16 + size <= R.d.length) {
      let q = p + 20; const prims = [];
      while (q + 4 <= p + 16 + size) {
        const w = v.getUint32(q, true); q += 4;
        if ((w >>> 24) === 0x04) prims.push([(w >> 16) & 7, w & 0xFFFF]); else if ((w >>> 24) === 0x0B) break;
      }
      const total = prims.reduce((s, x) => s + x[1], 0), vbytes = p + 16 + size - q;
      if (total && vbytes > 0 && vbytes % total === 0) {
        res.push({ offset: p, material: mat, prims, voff: q, stride: vbytes / total, count: total });
        p = (p + 16 + size + 3) & ~3; continue;
      }
    }
    p += 4;
  }
  return res;
}
function geToMesh(R, b, m) {
  const d = R.d, v = R.v, verts = [];
  for (let i = 0; i < b.count; i++) {
    const q = b.voff + i * b.stride;
    const uv = [(v.getUint16(q, true) - 0x8000) / 4096, (v.getUint16(q + 2, true) - 0x8000) / 4096];
    const c16 = v.getUint16(q + 4, true);
    const col = [(c16 & 15) * 17, ((c16 >> 4) & 15) * 17, ((c16 >> 8) & 15) * 17, ((c16 >> 12) & 15) * 17];
    let n = null, po = q + 6;
    if (b.stride >= 16) { n = [sb(d[q + 6]) / 127, sb(d[q + 7]) / 127, sb(d[q + 8]) / 127]; po = q + 10; }
    const p = [v.getInt16(po, true), v.getInt16(po + 2, true), v.getInt16(po + 4, true)];
    verts.push(addV(m, p, uv, col, n, { enc: 'ge', off: q, pos: po, stride: b.stride }));
  }
  let k = 0;
  for (const [t, cnt] of b.prims) {
    const idx = verts.slice(k, k + cnt); k += cnt;
    if (t === 4) strip(idx, new Array(cnt).fill(0), b.material, m.T, m.P, false);
    else if (t === 3) for (let j = 0; j + 2 < cnt; j += 3) m.T.push([idx[j], idx[j + 1], idx[j + 2], b.material]);
    else if (t === 5) for (let j = 2; j < cnt; j++) m.T.push([idx[0], idx[j - 1], idx[j], b.material]);
  }
}

// ------------------------------------------------------------------ GCN GX
function gxBlocks(R, start, end) {
  const d = R.d, res = [];
  for (let p = Math.max(start, 16); p + 4 <= end; p++) {
    if (d[p] !== 0x4C || d[p + 1] !== 0x44) continue;
    const t = String.fromCharCode(d[p + 3], d[p + 2], d[p + 1], d[p]);
    if (t !== 'MWDL' && t !== 'DYDL' && t !== 'SHDL') continue;
    const size = R.v.getUint32(p - 16, false) || R.v.getUint32(p - 8, false);
    res.push({ tag: t, offset: p, material: R.v.getUint32(p - 4, false), dl: p + 16, end: Math.min(end, p + 16 + size) });
  }
  for (let i = 0; i + 1 < res.length; i++) res[i].end = Math.min(res[i].end, res[i + 1].offset - 16);
  return res;
}
function gxTry(R, p, end, na, nverts) {
  const d = R.d, prims = []; let q = p;
  while (q < end) {
    const op = d[q]; if (!op) break;
    const kind = op & 0xF8; if (![0x80, 0x90, 0x98, 0xA0, 0xA8, 0xB0, 0xB8].includes(kind)) return null;
    if (q + 3 > end) return null;
    const cnt = (d[q + 1] << 8) | d[q + 2]; q += 3;
    if (!cnt || q + cnt * na * 2 > end) return null;
    const idx = [];
    for (let i = 0; i < cnt; i++) { const x = (d[q + i * na * 2] << 8) | d[q + i * na * 2 + 1]; if (nverts && x >= nverts) return null; idx.push(x); }
    prims.push([kind, idx]); q += cnt * na * 2;
  }
  for (let k = q; k < end; k++) if (d[k]) return null;
  return prims.length ? prims : null;
}
function gxToTris(R, b, nverts, out, P) {
  for (let na = 1; na <= 8; na++) {
    const pr = gxTry(R, b.dl, b.end, na, nverts); if (!pr) continue;
    for (const [kind, idx] of pr) {
      if (kind === 0x98) for (let j = 2; j < idx.length; j++) {
        const a = idx[j - 2], bb = idx[j - 1], c = idx[j];
        if (a === bb || bb === c || a === c || same(P[a], P[bb]) || same(P[bb], P[c]) || same(P[a], P[c])) continue;
        out.push(j % 2 === 0 ? [a, bb, c, b.material] : [bb, a, c, b.material]);
      } else if (kind === 0x90) for (let j = 0; j + 2 < idx.length; j += 3) out.push([idx[j], idx[j + 1], idx[j + 2], b.material]);
      else if (kind === 0xA0) for (let j = 2; j < idx.length; j++) out.push([idx[0], idx[j - 1], idx[j], b.material]);
      else if (kind === 0x80) for (let j = 0; j + 3 < idx.length; j += 4) { out.push([idx[j], idx[j + 1], idx[j + 2], b.material]); out.push([idx[j], idx[j + 2], idx[j + 3], b.material]); }
    }
    return;
  }
}

// link render copies to generic copies with identical original position+uv (same object)
function linkRecords(m, genericRecs) {
  const key = (p, uv) => p.join(',') + '|' + uv[0].toFixed(5) + ',' + uv[1].toFixed(5);
  const map = new Map();
  for (const g of genericRecs) { const k = key(g.p, g.uv); if (!map.has(k)) map.set(k, []); map.get(k).push(g.rec); }
  for (let i = 0; i < m.P.length; i++) { const l = map.get(key(m.P[i], m.UV[i])); if (l) m.recs[i].push(...l); }
}

// ------------------------------------------------------------------ MWLD
function parseMwld(R, o, end, platform) {
  const nfaces = R.u32(o), nverts = R.u32(o + 4), ngroups = R.u32(o + 12);
  let p = o + 20; const faces = [];
  for (let i = 0; i < nfaces; i++) { faces.push([R.u16(p + 4), R.u16(p + 8), R.u16(p + 12), R.u16(p + 16)]); p += 20; }
  const gen = [];
  for (let i = 0; i < nverts; i++) {
    gen.push({ p: [R.s16(p), R.s16(p + 2), R.s16(p + 4)], uv: [R.s16(p + 8) / 4096, R.s16(p + 10) / 4096],
      c: Array.from(R.d.subarray(p + 12, p + 16)), rec: { enc: 'mwld16', off: p } });
    p += 16;
  }
  if (nfaces) p += 8 * R.u32(o + 8);   // collision planes: s16 normal x3 (4.12) + u16
  const gs = p;
  // 0x94-byte group records: +0x24 vertex base, +0x28 first face, +0x2C face count; each group's
  // face and display-list indices count from its own vertex base (see codek/formats.py parse_mwld)
  let groups = [];
  for (let g = 0; g < ngroups; g++) { const q = p + g * 0x94; groups.push({ name: cstr(R.d, q, 16), q, vb: R.u32(q + 0x24), fs: R.u32(q + 0x28), fc: R.u16(q + 0x2C) }); }
  const allGroups = groups;
  if (!(nfaces && ngroups && groups.reduce((a, g) => a + g.fc, 0) === nfaces)) groups = [{ name: ngroups ? allGroups[0].name : '', vb: 0, fs: 0, fc: nfaces }];
  const m = newMesh('World_' + (ngroups ? cstr(R.d, p, 16) : 'MWLD'), 'world', WORLD_SCALE);
  if (nfaces) {
    m.source = 'generic';
    for (const g of gen) addV(m, g.p, g.uv, g.c, null, g.rec);
    // groupTris: [group name, first triangle, end] per world group (texture names, see textureNames)
    m.groupTris = [];
    for (const g of groups) {
      const s0 = m.T.length;
      for (let k = g.fs; k < g.fs + g.fc; k++) {
        const f = faces[k];
        if (f[3] !== 0xFFFF && Math.max(f[0], f[1], f[2]) + g.vb < nverts) m.T.push([f[0] + g.vb, f[1] + g.vb, f[2] + g.vb, f[3]]);   // 0xFFFF = collision only
      }
      m.groupTris.push([g.name, s0, m.T.length]);
    }
    if (platform === 4 && groups.length === 1) {
      const tris = [];
      for (const b of gxBlocks(R, gs, end)) if (b.tag === 'MWDL') gxToTris(R, b, nverts, tris, m.P);
      if (tris.length) { m.T = tris; m.source = 'gx-dl'; m.groupTris = [[groups[0].name, 0, tris.length]]; }
    }
    if (platform === 3) {
      // PC world levels: the face list holds only collision faces; the drawn world is VIF packets per
      // group (8 slot headers each, like PC DYNO objects) after the group table and unk1 x 64 bytes
      m.P = []; m.UV = []; m.C = []; m.N = []; m.recs = []; m.T = []; m.source = 'vif';
      const { objs } = pcDyno(R, gs + ngroups * 0x94 + R.u32(o + 16) * 64, end, Array.from({ length: ngroups }, () => ({ nb: 0 })));
      m.groupTris = [];
      objs.forEach((ob, gi) => { const s0 = m.T.length; pcWorldGroup(R, ob, m); if (gi < allGroups.length) m.groupTris.push([allGroups[gi].name, s0, m.T.length]); });
      // an edited world vertex also moves the collision vertices at the same position
      const byPos = new Map(); for (const g_ of gen) { const k = g_.p.join(','); if (!byPos.has(k)) byPos.set(k, []); byPos.get(k).push(g_.rec); }
      m.P.forEach((p_, i) => { const l = byPos.get(p_.join(',')); if (l) m.recs[i].push(...l.map(r => Object.assign({}, r, { posOnly: true }))); });
    }
    if (platform === 6 && faces.every(f => f[3] === 0xFFFF)) {
      // PSP world levels (L2): collision-only face list; the drawn world is GE block chains per group
      // after the group table and unk1 x 64 bytes (second header word = next block offset, 0 = last)
      m.P = []; m.UV = []; m.C = []; m.N = []; m.recs = []; m.T = []; m.source = 'ge';
      // each group record holds 8 slot offsets at +0x64 (-1 = none) to its block chains, relative to start
      const start = gs + ngroups * 0x94 + R.u32(o + 16) * 64, slots = [];
      allGroups.forEach((g, gi) => { for (let k = 0; k < 8; k++) { const off = R.u32(g.q + 0x64 + k * 4); if (off !== 0xFFFFFFFF) slots.push([off, gi]); } });
      slots.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      const spans = new Map();
      for (const b of geBlocks(R, start, end)) {
        const rel = b.offset - start; let gi = 0;
        for (const [off, g] of slots) { if (off <= rel) gi = g; else break; }
        const s0 = m.T.length; geToMesh(R, b, m);
        if (!spans.has(gi)) spans.set(gi, [s0, m.T.length]); else spans.get(gi)[1] = m.T.length;
      }
      m.groupTris = [...spans.entries()].sort((a, b) => a[0] - b[0]).map(([gi, sp]) => [allGroups[gi].name, sp[0], sp[1]]);
      const byPos = new Map(); for (const g_ of gen) { const k = g_.p.join(','); if (!byPos.has(k)) byPos.set(k, []); byPos.get(k).push(g_.rec); }
      m.P.forEach((p_, i) => { const l = byPos.get(p_.join(',')); if (l) m.recs[i].push(...l.map(r => Object.assign({}, r, { posOnly: true }))); });
    }
  } else if (platform === 3) { m.source = 'vif'; for (const b of vifBatches(R, gs, end)) vifToMesh(R, b, m); linkRecords(m, gen); }
  else if (platform === 6) { m.source = 'ge'; for (const b of geBlocks(R, gs, end)) geToMesh(R, b, m); linkRecords(m, gen); }
  return m;
}


// ------------------------------------------------------------------ texture names (see codek/texnames.py)
// The files store no texture names; each texture is named after what draws it: the object, the world group or
// the STAO scenery prototype (SONA names), a family name for several owners of one family (LAND_04 + LAND_07 ->
// LAND), _frameN for flip-book frames, Head / Body / Hands (or the one bone) to tell one owner's textures
// apart, then _01, _02. Unused textures are unused_NN, empty slots empty_NN.
const SCENERY_NAMES = {
  L1: { 2: 'BLOCK_01', 3: 'BLOCK_02', 4: 'FRELION_01', 5: 'FRELION_02', 6: 'KANKRELA', 7: 'KRABE_01', 8: 'KRABE_02', 9: 'MEGATANK_01',
    10: 'MEGATANK_02', 11: 'MEGATANK_03', 12: 'RAMPANT', 13: 'TARENTULE_01', 14: 'TARENTULE_02', 15: 'OBMS_TEST_OMBRE' },
  L2: { 12: 'OBMS_DESERT_01', 18: 'OBMS_DESERT_02', 19: 'OBMS_REVETEMENT_ODD_A_frame0', 20: 'OBMS_REVETEMENT_ODD_A_frame1',
    21: 'OBMS_REVETEMENT_ODD_A_frame2', 22: 'OBMS_REVETEMENT_ODD_A_frame3', 23: 'OBMS_REVETEMENT_ODD_B_frame0', 24: 'OBMS_REVETEMENT_ODD_B_frame1',
    25: 'OBMS_REVETEMENT_ODD_B_frame2', 26: 'OBMS_REVETEMENT_ODD_B_frame3', 27: 'OBMS_DESERT_TREE' },
  L14: { 21: 'OBMS_REVETEMENT_ODD_A_frame0', 22: 'OBMS_REVETEMENT_ODD_A_frame1', 23: 'OBMS_REVETEMENT_ODD_A_frame2', 24: 'OBMS_REVETEMENT_ODD_A_frame3',
    25: 'OBMS_REVETEMENT_ODD_B_frame0', 26: 'OBMS_REVETEMENT_ODD_B_frame1', 27: 'OBMS_REVETEMENT_ODD_B_frame2', 28: 'OBMS_REVETEMENT_ODD_B_frame3' }
};
function animFrames(tin, mat) {
  const A = tin.anims, M = tin.materials;
  if (!(mat >= 0 && mat < A.length)) return [];
  const a = A[mat], n = a.type <= 1 ? 1 : a.type, out = [];
  for (let k = 0; k < n; k++) { const mi = a.index + k; if (mi >= 0 && mi < M.length) out.push([M[mi].texture, n > 1 ? [mat, k] : null]); }
  return out;
}
function staoDraws(lvl) {
  // GameCube STAO: [material, prototype name, triangles] per STDL display list; each 0x34-byte prototype record
  // holds 8 slot offsets (+0x08, -1 = none) into the STDL area, which starts at the first list
  const R = new Rd(lvl.data, lvl.le), d = lvl.data, ch = lvl.chunks;
  const st = ch.find(c => c.tag === 'STAO'), so = ch.find(c => c.tag === 'SONA');
  if (!st || !so) return [];
  const names = (String.fromCharCode(...d.subarray(so.offset + 8, so.offset + 8 + so.size)).match(/[A-Z][A-Z0-9_]{2,}/g)) || [];
  const s = st.offset + 8, end = st.offset + 8 + st.size, blocks = [];
  for (let p = s; p + 4 <= end; p++) {
    if (d[p] !== 0x4C || d[p + 1] !== 0x44 || d[p + 2] !== 0x54 || d[p + 3] !== 0x53) continue;   // 'LDTS'
    const size = R.v.getUint32(p - 16, false) || R.v.getUint32(p - 8, false);
    blocks.push({ offset: p, material: R.v.getUint32(p - 4, false), dl: p + 16, end: Math.min(end, p + 16 + size) });
  }
  for (let i = 0; i + 1 < blocks.length; i++) blocks[i].end = Math.min(blocks[i].end, blocks[i + 1].offset - 16);
  if (!blocks.length) return [];
  const nf = R.u32(s), nv = R.u32(s + 4), nc = R.u32(s + 8), npro = R.u32(s + 12), p0 = s + 24 + nf * 20 + nv * 12 + nc * 8, starts = [];
  for (let i = 0; i < npro; i++) for (let k = 0; k < 8; k++) {
    const off = R.u32(p0 + i * 0x34 + 8 + k * 4);
    if (off !== 0xFFFFFFFF) starts.push([off, i < names.length ? names[i] : 'STAO_' + String(i).padStart(2, '0')]);
  }
  starts.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const base = blocks[0].offset - 16;
  return blocks.map(b => {
    const rel = b.offset - 16 - base; let owner = 'STAO';
    for (const [off, nm] of starts) { if (off <= rel) owner = nm; else break; }
    let tris = 0;
    for (let na = 1; na <= 8; na++) {
      const pr = gxTry(R, b.dl, b.end, na, 0x10000); if (!pr) continue;
      for (const [kind, idx] of pr) tris += kind === 0x90 ? Math.floor(idx.length / 3) : kind === 0x80 ? Math.floor(idx.length / 2) : Math.max(0, idx.length - 2);
      break;
    }
    return [b.material, owner, Math.max(1, tris)];
  });
}
function textureNames(lvl, tin, levelName) {
  if (!tin) return [];
  const ntex = tin.textures.length, meshes = lvl ? lvl.meshes : [], meshNames = new Set(meshes.map(m => m.name));
  const ownerOf = n => { const mm = /^(.*)_(\d+)$/.exec(n); return mm && meshNames.has(mm[1]) ? mm[1] : n; };
  const family = n => n.split('_').map(w => w.replace(/\d+$/, '')).filter(w => w).join('_') || n;
  const use = new Map(), bones = new Map();             // texture -> Map(key -> [owner, frame, count]); 'ti|owner' -> Map(bone -> w)
  const add = (U, ti, owner, fr, n) => {
    if (!U.has(ti)) U.set(ti, new Map());
    const key = owner + '|' + (fr ? fr.join(',') : ''), m = U.get(ti);
    if (m.has(key)) m.get(key)[2] += n; else m.set(key, [owner, fr, n]);
  };
  for (const m of meshes) {
    if (m.kind === 'collision') continue;
    const sk = m.skin && m.skin.sv && m.skin.names ? m.skin : null;
    const ranges = m.kind === 'world' && m.groupTris && m.groupTris.length ? m.groupTris : [[m.kind === 'world' ? '' : m.name, 0, m.T.length]];
    for (const [gname, a, b] of ranges) {
      const owner = m.kind === 'world' ? (gname && !/^\d*$/.test(gname) ? gname : 'World') : ownerOf(m.name);
      for (let t = a; t < b; t++) {
        const tri = m.T[t], fr = animFrames(tin, tri[3]);
        for (const [ti, k] of fr) add(use, ti, owner, k, 1);
        if (sk) for (const [ti] of fr) {
          const key = ti + '|' + owner; if (!bones.has(key)) bones.set(key, new Map()); const C = bones.get(key);
          const addB = (n, w) => C.set(n, (C.get(n) || 0) + w);
          for (let j = 0; j < 3; j++) {
            const v = sk.sv[tri[j]]; if (!v) continue;
            const [, , b0, b1, w0, w1] = v;
            if (b1 === 255 || w1 === 0) addB(sk.names[b0], 1);
            else { const tw = (w0 + w1) || 1; addB(sk.names[b0], w0 / tw); addB(sk.names[b1], w1 / tw); }
          }
        }
      }
    }
  }
  if (lvl && lvl.platform === 4) {
    const scen = new Map();
    for (const [mat, owner, ntri] of staoDraws(lvl)) for (const [ti, k] of animFrames(tin, mat)) add(scen, ti, owner, k, ntri);
    const sum = m => [...m.values()].reduce((x, e) => x + e[2], 0);
    // scenery names only textures no object or world group draws, so every platform agrees
    for (const [ti, c] of scen) if (!use.has(ti) || sum(use.get(ti)) < 0.05 * (sum(use.get(ti)) + sum(c))) use.set(ti, c);
  }
  const stem = String(levelName || '').replace(/\.[^.]*$/, '').toUpperCase();
  const table = lvl && lvl.platform !== 4 ? SCENERY_NAMES[stem] || {} : {};
  const names = [], dominant = [];
  const region = C => {
    let tot = 0; for (const w of C.values()) tot += w; tot = tot || 1;
    const keys = [...C.keys()];
    if (keys.some(n => n.startsWith('Bip01'))) {
      let head = 0, hand = 0;
      for (const [n, w] of C) { if (/Head|Neck|Hair|Pony/.test(n)) head += w; if (/Hand|Finger/.test(n)) hand += w; }
      return head / tot >= 0.6 ? 'Head' : hand / tot >= 0.6 ? 'Hands' : 'Body';
    }
    let bn = null, bw = -1; for (const [n, w] of C) if (w > bw) { bn = n; bw = w; }
    return bw / tot >= 0.9 && bn !== 'Root' && bn !== 'Body' ? bn.replace(/ /g, '') : null;
  };
  for (let ti = 0; ti < ntex; ti++) {
    if (tin.textures[ti].offset === 0xFFFFFFFF) { names.push('empty_' + String(ti).padStart(2, '0')); dominant.push(null); continue; }
    if (table[ti]) { names.push(table[ti]); dominant.push(null); continue; }
    let u = use.get(ti);
    if (!u) { names.push('unused_' + String(ti).padStart(2, '0')); dominant.push(null); continue; }
    let byOwner = new Map();
    for (const [o, , n] of u.values()) byOwner.set(o, (byOwner.get(o) || 0) + n);
    const total = [...byOwner.values()].reduce((x, y) => x + y, 0);
    const stray = [...byOwner].filter(([, n]) => n < 0.02 * total).map(([o]) => o);
    if (stray.length < byOwner.size) {          // a few stray triangles don't decide a name
      for (const o of stray) byOwner.delete(o);
      u = new Map([...u].filter(([, e]) => byOwner.has(e[0])));
    }
    const owners = [...byOwner.keys()], fams = new Set(owners.map(family));
    let top = null, tn = -1; for (const [o, n] of byOwner) if (n > tn) { top = o; tn = n; }
    const parts = owners.map(o => o.split('_')), common = [];
    for (let i = 0; i < Math.min(...parts.map(x => x.length)); i++) { if (parts.every(x => x[i] === parts[0][i])) common.push(parts[0][i]); else break; }
    let base;
    if (owners.length > 1 && fams.size === 1) base = [...fams][0];
    else if (owners.length > 1 && common.length >= 2 && !owners.every(o => o === 'World')) base = common.join('_');
    else base = top;
    // mostly a flip-book frame for its main owner: its place in the first sequence it plays in
    let fN = 0, sN = 0, mn = null;
    for (const [o, k, n] of u.values()) if (o === top) { if (k) { fN += n; if (!mn || k[0] < mn[0] || (k[0] === mn[0] && k[1] < mn[1])) mn = k; } else sN += n; }
    if (mn && fN > sN) base += '_frame' + mn[1];
    names.push(base); dominant.push(owners.length === 1 ? top : null);
  }
  const groupBy = () => { const g = new Map(); names.forEach((n, i) => { if (!g.has(n)) g.set(n, []); g.get(n).push(i); }); return g; };
  for (const [n, tis] of groupBy()) if (tis.length > 1) for (const ti of tis) {
    const o = dominant[ti], C = o ? bones.get(ti + '|' + o) : null;
    const r = C && C.size ? region(C) : null; if (r) names[ti] = n + '_' + r;
  }
  for (const [n, tis] of groupBy()) if (tis.length > 1) tis.forEach((ti, j) => { names[ti] = n + '_' + String(j + 1).padStart(2, '0'); });
  return names.map(n => n.replace(/[^A-Za-z0-9_]/g, '_'));
}

// ------------------------------------------------------------------ DYNO

// ------------------------------------------------------------------ skeleton / skinning (see codek/skin.py)
// Bone names: the files carry none (a skeleton is offsets + parents). The characters were built on a 3ds Max
// Biped and keep its bone order and hierarchy, so the Biped names are recovered from the structure (same
// indices on Wii/GameCube, PSP and PC/PS2). Mirrors codek/bonenames.py.
const boneNames = (() => {
  const kids = (P, b) => { const o = []; P.forEach((p, c) => { if (p === b) o.push(c); }); return o; };
  const chain = (P, b) => { const o = [b]; for (;;) { const k = kids(P, o[o.length - 1]); if (k.length !== 1) return o; o.push(k[0]); } };
  const side = (x, lx) => ((x > 0) === (lx > 0) ? 'L' : 'R');
  function biped(P, w) {
    const n = P.length, roots = P.map((p, b) => p < 0 ? b : -1).filter(b => b >= 0);
    if (roots.length !== 1 || n < 14) return null;
    const root = roots[0], k = kids(P, root); if (k.length !== 1) return null;
    const pelvis = k[0], pk = kids(P, pelvis);
    const legs = pk.filter(c => { const ch = chain(P, c); return ch.length === 4 && w[ch[3]][1] < w[pelvis][1] * 0.25; });
    const ups = pk.filter(c => !legs.includes(c) && w[c][1] > w[pelvis][1]);
    if (legs.length !== 2 || !ups.length) return null;
    const top = c => { let best = w[c][1]; const st = [c]; while (st.length) { const x = st.pop(); best = Math.max(best, w[x][1]); st.push(...kids(P, x)); } return best; };
    const spine0 = ups.reduce((a, c) => (top(c) > top(a) ? c : a));
    const lc = chain(P, legs[0]), lx = (w[lc[3]][2] - w[lc[2]][2]) >= 0 ? 1 : -1;
    const N = new Array(n).fill(null);
    N[root] = 'Bip01'; N[pelvis] = 'Bip01 Pelvis';
    for (const c of legs) { const s = side(w[c][0], lx); chain(P, c).forEach((b, i) => { N[b] = `Bip01 ${s} ${['Thigh', 'Calf', 'Foot', 'Toe0'][i]}`; }); }
    let b = spine0, neck = -1; const spine = [];
    for (;;) {
      const kk = kids(P, b);
      if (kk.filter(c => Math.abs(w[c][0] - w[b][0]) > 30).length >= 2) { neck = b; break; }
      if (kk.length !== 1) return null;
      spine.push(b); b = kk[0];
    }
    spine.forEach((x, i) => { N[x] = 'Bip01 Spine' + (i ? i : ''); });
    N[neck] = 'Bip01 Neck';
    const nk = kids(P, neck), arms = nk.filter(c => Math.abs(w[c][0] - w[neck][0]) > 30);
    for (const h of nk.filter(c => !arms.includes(c))) {
      N[h] = 'Bip01 Head';
      for (const c of kids(P, h)) {
        const d = [0, 1, 2].map(i => w[c][i] - w[h][i]), fwd = d[2] * lx;
        const where = Math.abs(fwd) > Math.abs(d[0]) ? (fwd < 0 ? 'Back' : 'Front') : side(d[0], lx);
        chain(P, c).forEach((x, j) => { N[x] = `Bip01 Hair ${where}${j ? j : ''}`; });
      }
    }
    for (const c of arms) {
      const s = side(w[c][0], lx), ch = chain(P, c);
      ch.forEach((x, i) => { if (i < 4) N[x] = `Bip01 ${s} ${['Clavicle', 'UpperArm', 'Forearm', 'Hand'][i]}`; });
      if (ch.length >= 4) {
        const hand = ch[3]; let f = 0;
        for (const fc of kids(P, hand)) {
          const c2 = chain(P, fc), reach = Math.max(...c2.map(x => Math.abs(w[x][0] - w[hand][0]) + Math.abs(w[x][2] - w[hand][2])));
          if (reach > 2000) { c2.forEach((x, j) => { N[x] = `Bip01 ${s} Weapon${j ? j : ''}`; }); continue; }
          c2.forEach((x, j) => { N[x] = `Bip01 ${s} Finger${f}${j ? j : ''}`; }); f++;
        }
      }
    }
    const extras = pk.filter(c => !legs.includes(c) && c !== spine0);
    extras.filter(c => chain(P, c).length > 1).forEach((c, t) => chain(P, c).forEach((x, j) => { N[x] = 'Bip01 Tail' + (t ? t + 1 : '') + (j ? j : ''); }));
    for (const c of extras) if (N[c] === null) {
      const d = [0, 1, 2].map(i => w[c][i] - w[pelvis][i]), fwd = d[2] * lx;
      N[c] = `Bip01 Skirt ${Math.abs(d[0]) > 1.5 * Math.abs(fwd) ? 'Side' : (fwd > 0 ? 'Front' : 'Back')} ${side(d[0], lx)}`;
    }
    return N;
  }
  function table(name, P, w) {
    const n = P.length, up = (name || '').toUpperCase();
    if (n === 1) return ['Root'];
    if (up.includes('WINGS') && n === 11) {
      const N = ['Wings Root', ...new Array(10).fill(null)];
      for (const c of kids(P, 0)) {
        const s = side(w[c][0], 1); N[c] = `Wing ${s} Base`;
        const mid = kids(P, c)[0]; N[mid] = `Wing ${s} Arm`;
        const k = kids(P, mid), tip = k.reduce((a, x) => (kids(P, x).length < kids(P, a).length ? x : a));
        N[tip] = `Wing ${s} Tip`;
        for (const x of k) if (x !== tip) { N[x] = `Wing ${s} Feather`; for (const y of kids(P, x)) N[y] = `Wing ${s} Feather Tip`; }
      }
      return N.includes(null) ? null : N;
    }
    if (up.includes('FAN') && n === 3) { const N = ['Fan Root', null, null]; for (const c of kids(P, 0)) N[c] = `Fan Blade ${side(w[c][0], 1)}`; return N; }
    if (up.includes('BLOCK') && n === 14) {
      const N = ['Body', ...new Array(13).fill(null)];
      for (const c of kids(P, 0)) {
        const k = kids(P, c); if (!k.length) { N[c] = 'Top'; continue; }
        const z = w[c][2], row = z > 300 ? 'Front' : (z < -300 ? 'Back' : 'Mid'), s = side(w[c][0], 1);
        N[c] = `Leg ${row} ${s} Upper`; N[k[0]] = `Leg ${row} ${s} Lower`;
      }
      return N.includes(null) ? null : N;
    }
    if (up.includes('DESERT_HORS') && n === 36) return desertHorse(P, w);   // Desert boss horse (L150)
    if (up.includes('DESERT_BRAS') && n === 18) {                          // Desert boss arm (L150)
      const N = ['Body', ...new Array(17).fill(null)], k = kids(P, 0), arm = k.filter(c => kids(P, c).length > 1);
      if (arm.length !== 1) return null;
      N[arm[0]] = 'Arm';
      const d2 = c => [0, 1, 2].reduce((a, i) => a + (w[c][i] - w[arm[0]][i]) ** 2, 0);
      kids(P, arm[0]).sort((a, b) => d2(a) - d2(b)).forEach((c, i) => { N[c] = `Arm Plate ${i + 1}`; });
      k.filter(x => x !== arm[0]).forEach((c, i) => { N[c] = `Spike ${i + 1}`; for (const y of kids(P, c)) N[y] = `Spike ${i + 1} Tip`; });
      return N.includes(null) ? null : N;
    }
    if (up.includes('DESERT_CROS') && n === 5) return ['Cross Root', 'Cross Arm 1', 'Cross Arm 2', 'Cross Arm 3', 'Cross Arm 4'];
    if (up.endsWith('_MAN') && n === 13) {
      const N = ['Manta Root', ...new Array(12).fill(null)];
      for (const c of kids(P, 0)) {
        if (w[c][2] > w[0][2]) {
          N[c] = 'Manta Body';
          for (const x of kids(P, c)) { const k = chain(P, x); if (k.length === 1) N[x] = 'Manta Head'; else { const s = side(w[x][0], 1); k.forEach((y, j) => { N[y] = `Manta Wing ${s} ${j + 1}`; }); } }
        } else chain(P, c).forEach((y, j) => { N[y] = 'Manta Tail' + (j ? j : ''); });
      }
      return N.includes(null) ? null : N;
    }
    return null;
  }
  function desertHorse(P, w) {
    const N = new Array(P.length).fill(null); N[0] = 'Body';
    for (const c of kids(P, 0)) {
      const ch = chain(P, c), d = [0, 1, 2].map(i => w[c][i] - w[0][i]);
      if (ch.length === 5 && Math.abs(d[0]) > 500) {
        const where = `${d[2] > 0 ? 'Front' : 'Back'} ${side(d[0], 1)}`;
        ch.forEach((x, i) => { N[x] = `Leg ${where} ${['Upper', 'Lower', 'Ankle', 'Spike', 'Spike Tip'][i]}`; });
      } else if (w[c][1] > w[0][1]) {
        let x = c, j = 0;
        while (kids(P, x).length === 1) { N[x] = 'Neck' + (j ? j : ''); j++; x = kids(P, x)[0]; }
        N[x] = 'Neck' + (j ? j : '');
        for (const y of kids(P, x)) {
          if (!kids(P, y).length) { N[y] = `Horn ${side(w[y][0] - w[x][0], 1)}`; continue; }
          const h = chain(P, y); h.forEach((z, i) => { if (i < 3) N[z] = ['Head', 'Head1', 'Face'][i]; });
          for (const z of kids(P, h[h.length - 1])) { const dx = w[z][0] - w[h[h.length - 1]][0]; N[z] = Math.abs(dx) < 300 ? 'Jaw' : `Face ${side(dx, 1)}`; }
        }
      } else chain(P, c).forEach((x, j) => { N[x] = 'Tail' + (j ? j : ''); });
    }
    return N.includes(null) ? null : N;
  }
  function generic(P, w) {
    const n = P.length, N = new Array(n).fill(null), nroots = P.filter(p => p < 0).length;
    P.forEach((p, b) => { if (p < 0) N[b] = nroots === 1 ? 'Root' : 'Root' + b; });
    let count = 0;
    for (let b = 0; b < n; b++) {
      const p = P[b];
      if (p >= 0 && N[p] !== null && (kids(P, p).length > 1 || P[p] < 0) && N[b] === null) {
        count++; const s = Math.abs(w[b][0]) < 30 ? 'C' : side(w[b][0], 1);
        chain(P, b).forEach((x, j) => { N[x] = `Chain${String(count).padStart(2, '0')} ${s} ${j + 1}`; });
      }
    }
    return N;
  }
  return function (name, P, w) {
    let N = null;
    try { N = biped(P, w) || table(name, P, w) || generic(P, w); } catch (e) { N = null; }
    N = N || P.map(() => null);
    const seen = {};
    return N.map((nm, b) => {
      nm = nm || 'Bone' + String(b).padStart(2, '0');
      if (nm in seen) { seen[nm]++; nm = nm + ' ' + seen[nm]; } else seen[nm] = 0;
      return nm;
    });
  };
})();

const SK = (() => {
  const qmat = (x, y, z, w) => { const l = Math.hypot(x, y, z, w) || 1; x /= l; y /= l; z /= l; w /= l;
    return [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)], [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)], [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]; };
  const m4 = (R, t) => { R = R || [[1, 0, 0], [0, 1, 0], [0, 0, 1]]; return [R[0][0], R[0][1], R[0][2], t[0], R[1][0], R[1][1], R[1][2], t[1], R[2][0], R[2][1], R[2][2], t[2], 0, 0, 0, 1]; };
  const mul = (a, b) => { const o = new Array(16); for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) { let v = 0; for (let k = 0; k < 4; k++) v += a[r * 4 + k] * b[k * 4 + c]; o[r * 4 + c] = v; } return o; };
  const apply = (m, p) => [m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3], m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7], m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11]];
  const rot = (m, v) => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[4] * v[0] + m[5] * v[1] + m[6] * v[2], m[8] * v[0] + m[9] * v[1] + m[10] * v[2]];
  const rotT = (m, v) => [m[0] * v[0] + m[4] * v[1] + m[8] * v[2], m[1] * v[0] + m[5] * v[1] + m[9] * v[2], m[2] * v[0] + m[6] * v[1] + m[10] * v[2]];
  const inv = m => { const R = [[m[0], m[4], m[8]], [m[1], m[5], m[9]], [m[2], m[6], m[10]]];
    return m4(R, [0, 1, 2].map(i => -(R[i][0] * m[3] + R[i][1] * m[7] + R[i][2] * m[11]))); };
  const R3 = m => [[m[0], m[1], m[2]], [m[4], m[5], m[6]], [m[8], m[9], m[10]]];
  const matToQuat = m => { const tr = m[0][0] + m[1][1] + m[2][2]; let q;
    if (tr > 0) { const s = Math.sqrt(tr + 1) * 2; q = [(m[2][1] - m[1][2]) / s, (m[0][2] - m[2][0]) / s, (m[1][0] - m[0][1]) / s, 0.25 * s]; }
    else if (m[0][0] > m[1][1] && m[0][0] > m[2][2]) { const s = Math.sqrt(1 + m[0][0] - m[1][1] - m[2][2]) * 2; q = [0.25 * s, (m[0][1] + m[1][0]) / s, (m[0][2] + m[2][0]) / s, (m[2][1] - m[1][2]) / s]; }
    else if (m[1][1] > m[2][2]) { const s = Math.sqrt(1 + m[1][1] - m[0][0] - m[2][2]) * 2; q = [(m[0][1] + m[1][0]) / s, 0.25 * s, (m[1][2] + m[2][1]) / s, (m[0][2] - m[2][0]) / s]; }
    else { const s = Math.sqrt(1 + m[2][2] - m[0][0] - m[1][1]) * 2; q = [(m[0][2] + m[2][0]) / s, (m[1][2] + m[2][1]) / s, 0.25 * s, (m[1][0] - m[0][1]) / s]; }
    const l = Math.hypot(...q); return q.map(x => x / l); };
  function horn(src, dst, prior) {
    let sc = 0; for (const p of src) sc += p[0] * p[0] + p[1] * p[1] + p[2] * p[2];
    sc = Math.max(1, Math.sqrt(sc / Math.max(1, src.length))) * 0.5;
    const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    src.forEach((a, k) => { const b = dst[k]; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) S[i][j] += a[i] * b[j]; });
    for (let a = 0; a < 3; a++) for (let j = 0; j < 3; j++) S[a][j] += sc * sc * prior[j][a];
    const [[Sxx, Sxy, Sxz], [Syx, Syy, Syz], [Szx, Szy, Szz]] = S;
    const N = [[Sxx + Syy + Szz, Syz - Szy, Szx - Sxz, Sxy - Syx], [Syz - Szy, Sxx - Syy - Szz, Sxy + Syx, Szx + Sxz],
      [Szx - Sxz, Sxy + Syx, -Sxx + Syy - Szz, Syz + Szy], [Sxy - Syx, Szx + Sxz, Syz + Szy, -Sxx - Syy + Szz]];
    const V = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
    for (let it = 0; it < 60; it++) {
      let off = 0; for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) if (i !== j) off += N[i][j] ** 2;
      if (off < 1e-18) break;
      for (let p = 0; p < 3; p++) for (let q = p + 1; q < 4; q++) {
        if (Math.abs(N[p][q]) < 1e-30) continue;
        const th = (N[q][q] - N[p][p]) / (2 * N[p][q]), t = (th >= 0 ? 1 : -1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (let k = 0; k < 4; k++) { const a = N[k][p], b = N[k][q]; N[k][p] = c * a - s * b; N[k][q] = s * a + c * b; }
        for (let k = 0; k < 4; k++) { const a = N[p][k], b = N[q][k]; N[p][k] = c * a - s * b; N[q][k] = s * a + c * b; }
        for (let k = 0; k < 4; k++) { const a = V[k][p], b = V[k][q]; V[k][p] = c * a - s * b; V[k][q] = s * a + c * b; }
      }
    }
    let best = 0; for (let i = 1; i < 4; i++) if (N[i][i] > N[best][best]) best = i;
    return qmat(V[1][best], V[2][best], V[3][best], V[0][best]);
  }
  const world = (sk, local) => { const W = []; local.forEach((L, b) => { W[b] = sk.parents[b] < 0 ? L : mul(W[sk.parents[b]], L); }); return W; };
  const subtree = (sk, b) => { let o = [b]; sk.parents.forEach((p, c) => { if (p === b) o = o.concat(subtree(sk, c)); }); return o; };
  function sample(keys, f, isRot) {
    if (!keys.length) return null;
    if (f <= keys[0][0]) return keys[0].slice(1);
    if (f >= keys[keys.length - 1][0]) return keys[keys.length - 1].slice(1);
    for (let i = 0; i + 1 < keys.length; i++) if (keys[i][0] <= f && f <= keys[i + 1][0]) {
      const t = (f - keys[i][0]) / Math.max(1, keys[i + 1][0] - keys[i][0]), A = keys[i].slice(1); let B = keys[i + 1].slice(1);
      if (isRot && A.reduce((s, x, k) => s + x * B[k], 0) < 0) B = B.map(x => -x);
      return A.map((x, k) => x + (B[k] - x) * t);
    }
  }
  function clipLocal(sk, clip, f) {
    return sk.parents.map((_, b) => {
      if (clip && b < clip.nb) {
        const q = sample(clip.rot[b], f, true) || [0, 0, 0, 1], d = sample(clip.pos[b], f, false);
        const t = d ? d.map(c => c / 4096 * sk.lens[b]) : sk.offs[b];
        return m4(qmat(-q[0], -q[1], -q[2], q[3]), t);
      }
      return m4(null, sk.offs[b]);
    });
  }
  function skinPoint(W, sv) {
    const [p1, p2, b0, b1, w0, w1] = sv, a = apply(W[b0], p1);
    if (b1 === 255 || !w1) return a;
    const b = apply(W[b1], p2), s = w0 + w1 || 1;
    return [0, 1, 2].map(i => (a[i] * w0 + b[i] * w1) / s);
  }
  function solveBind(sk, sv, first) {
    const nb = sk.parents.length, init = clipLocal(sk, first, 0);
    const local = init.map((L, b) => m4(R3(L), sk.offs[b]));
    const pairs = sv.filter(v => v[3] !== 255 && v[5] > 0 && v[2] < nb && v[3] < nb);
    let W = world(sk, local); const solved = new Set();
    const fit = (b, pass) => {
      const p = sk.parents[b], F = p < 0 ? m4(null, sk.offs[b]) : mul(W[p], m4(null, sk.offs[b])), Fi = inv(F), Rc = R3(local[b]);
      const st = new Set(pass ? subtree(sk, b) : [b]), src = [], dst = [];
      for (const v of pairs) {
        const ii = st.has(v[2]), jj = st.has(v[3]); if (ii === jj) continue;
        const [pi, bi, pj, bj] = ii ? [v[0], v[2], v[1], v[3]] : [v[1], v[3], v[0], v[2]];
        if (!pass && !solved.has(bj)) continue;
        const y = apply(Fi, apply(W[bi], pi));
        src.push([0, 1, 2].map(r => Rc[0][r] * y[0] + Rc[1][r] * y[1] + Rc[2][r] * y[2]));
        dst.push(apply(Fi, apply(W[bj], pj)));
      }
      if (src.length) { local[b] = m4(horn(src, dst, Rc), sk.offs[b]); W = world(sk, local); }
    };
    for (let pass = 0; pass < 7; pass++) for (let b = pass ? 1 : 0; b < nb; b++) { fit(b, pass); if (!pass) solved.add(b); }
    canonicalRoot(sk, local);
    sk.headFixed = headUpright(sk, local, pairs, b => { W = world(sk, local); fit(b, 1); });
    sk.tposed = straightenTpose(sk, local);
    sk.rootFromClip = sk.tposed ? false : clipRoot(sk, local, first, sv);
    sk.bindLocal = local; sk.bindWorld = world(sk, local);
  }
  // shipped bind poses are relaxed: swing upper arm, forearm and hand onto +-X, thigh and shin onto -Y
  function swing(d, t) {
    const ax = [d[1] * t[2] - d[2] * t[1], d[2] * t[0] - d[0] * t[2], d[0] * t[1] - d[1] * t[0]], s = Math.hypot(...ax), c = d[0] * t[0] + d[1] * t[1] + d[2] * t[2];
    if (s < 1e-9) return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    const a = Math.atan2(s, c) / 2, k = ax.map(x => x / s * Math.sin(a));
    return qmat(k[0], k[1], k[2], Math.cos(a));
  }
  function tposeChains(sk, W) {
    const nb = sk.parents.length; if (nb < 16) return null;
    const pos = W.map(m => [m[3], m[7], m[11]]), ys = pos.map(p => p[1]), ymin = Math.min(...ys), H = (Math.max(...ys) - ymin) || 1;
    const kids = sk.parents.map((_, b) => sk.parents.map((p, c) => p === b ? c : -1).filter(c => c >= 0));
    const leaves = sk.parents.map((p, b) => b).filter(b => !kids[b].length && sk.parents[b] >= 0);
    const chain = (leaf, hand) => {
      let ext = sk.parents[leaf];
      if (hand) for (let b = sk.parents[leaf]; b >= 0; b = sk.parents[b]) if (kids[b].length >= 3) { ext = b; break; }
      const segs = []; let b = sk.parents[ext];
      while (b >= 0 && kids[b].length === 1 && segs.length < 2) { segs.push(b); b = sk.parents[b]; }
      return [segs.reverse(), ext];
    };
    const legs = [], arms = [];
    const feet = leaves.slice().sort((a, b) => pos[a][1] - pos[b][1]).filter(b => pos[b][1] - ymin < 0.12 * H);
    for (const side of [feet.filter(b => pos[b][0] > 0), feet.filter(b => pos[b][0] < 0)]) if (side.length) {
      const [segs, ext] = chain(side[0], false); if (segs.length === 2) legs.push([segs, ext, [0, -1, 0]]);
    }
    for (const sg of [1, -1]) {
      const cand = leaves.filter(b => sg * pos[b][0] > 0.25 * H && pos[b][1] - ymin > 0.5 * H); if (!cand.length) continue;
      const leaf = cand.reduce((a, b) => sg * pos[b][0] > sg * pos[a][0] ? b : a);
      const [segs, ext] = chain(leaf, true); if (segs.length === 2) arms.push([segs, ext, [sg, 0, 0]]);
    }
    return legs.length === 2 && arms.length === 2 ? [arms, legs] : null;
  }
  function straightenTpose(sk, local) {
    let W = world(sk, local); const ch = tposeChains(sk, W); if (!ch) return false;
    const [arms, legs] = ch, jp = b => [W[b][3], W[b][7], W[b][11]];
    const aim = (b, tip, t) => {
      const p0 = jp(b), d = [0, 1, 2].map(i => tip[i] - p0[i]), n = Math.hypot(...d); if (n < 1e-6) return;
      const S = swing(d.map(x => x / n), t), Rw = R3(W[b]);
      const Rn = [0, 1, 2].map(i => [0, 1, 2].map(j => S[i][0] * Rw[0][j] + S[i][1] * Rw[1][j] + S[i][2] * Rw[2][j]));
      const p = sk.parents[b], Wn = m4(Rn, p0); local[b] = p < 0 ? Wn : mul(inv(W[p]), Wn); W = world(sk, local);
    };
    const firstKid = b => sk.parents.indexOf(b);
    for (const [segs, , t] of arms.concat(legs)) for (const b of segs) aim(b, jp(firstKid(b)), t);
    for (const [, ext, t] of arms) {
      let P = sk.parents.map((p, c) => p === ext ? jp(c) : null).filter(Boolean);
      if (P.length >= 4) { const m = [0, 1, 2].map(i => P.reduce((s, p) => s + p[i], 0) / P.length);
        let far = 0; P.forEach((p, i) => { if (Math.hypot(p[0] - m[0], p[1] - m[1], p[2] - m[2]) > Math.hypot(P[far][0] - m[0], P[far][1] - m[1], P[far][2] - m[2])) far = i; }); P.splice(far, 1); }
      if (P.length) aim(ext, [0, 1, 2].map(i => P.reduce((s, p) => s + p[i], 0) / P.length), t);
      // palm flat: twist the hand about its length so its most vertical axis is exactly vertical
      const Rw = R3(W[ext]); let k = -1, bk = -1;
      for (let c = 0; c < 3; c++) { const along = Math.abs(Rw[0][c] * t[0] + Rw[1][c] * t[1] + Rw[2][c] * t[2]); const sc = along < 0.7 ? Math.abs(Rw[1][c]) : -1; if (sc > bk) { bk = sc; k = c; } }
      let a = [Rw[0][k], Rw[1][k], Rw[2][k]]; const da = a[0] * t[0] + a[1] * t[1] + a[2] * t[2]; a = a.map((x, i) => x - da * t[i]);
      const na = Math.hypot(...a);
      if (na > 1e-6) { const S = swing(a.map(x => x / na), [0, a[1] > 0 ? 1 : -1, 0]);
        const Rn = [0, 1, 2].map(i => [0, 1, 2].map(j => S[i][0] * Rw[0][j] + S[i][1] * Rw[1][j] + S[i][2] * Rw[2][j]));
        local[ext] = mul(inv(W[sk.parents[ext]]), m4(Rn, jp(ext))); W = world(sk, local); }
      // fingers straight along the hand; the thumb (child farthest from the others) kept level
      const ks = sk.parents.map((p, c) => p === ext ? c : -1).filter(c => c >= 0);
      if (ks.length >= 3) {
        const Q = ks.map(jp), mn = [0, 1, 2].map(i => Q.reduce((s_, p) => s_ + p[i], 0) / Q.length);
        let ti = 0; Q.forEach((p, i) => { if (Math.hypot(p[0] - mn[0], p[1] - mn[1], p[2] - mn[2]) > Math.hypot(Q[ti][0] - mn[0], Q[ti][1] - mn[1], Q[ti][2] - mn[2])) ti = i; });
        const thumb = ks[ti], kidsOf = b => sk.parents.map((p, c) => p === b ? c : -1).filter(c => c >= 0);
        for (const k0 of ks) for (let b = k0; kidsOf(b).length === 1; b = kidsOf(b)[0]) {
          const tip = jp(kidsOf(b)[0]);
          if (b === thumb) { const d = [tip[0] - jp(b)[0], 0, tip[2] - jp(b)[2]], nn = Math.hypot(...d) || 1; aim(b, jp(b).map((x, i) => x + d[i] / nn), d.map(x => x / nn)); }
          else aim(b, tip, t);
        }
      }
    }
    return true;
  }
  // heads: upright = pelvis frame tipped back HEAD_TILT degrees about X; seamed heads turn the neck instead
  const HEAD_TILT = 10;
  function headUpright(sk, local, pairs, refit) {
    let W = world(sk, local); const ch = tposeChains(sk, W); if (!ch) return false;
    const [arms, legs] = ch, pelvis = sk.parents[legs[0][0][0]], clavs = arms.map(a => sk.parents[a[0][0]]), neck = sk.parents[clavs[0]];
    const heads = sk.parents.map((p, c) => p === neck && !clavs.includes(c) ? c : -1).filter(c => c >= 0); if (!heads.length) return false;
    const head = heads.reduce((a, b) => W[b][7] > W[a][7] ? b : a);
    const seamed = pairs.some(v => (v[2] === head && v[3] === neck) || (v[2] === neck && v[3] === head));
    const an = -HEAD_TILT * Math.PI / 180, Sx = [[1, 0, 0], [0, Math.cos(an), -Math.sin(an)], [0, Math.sin(an), Math.cos(an)]], P0 = R3(W[pelvis]);
    const Rp = [0, 1, 2].map(i => [0, 1, 2].map(j => Sx[i][0] * P0[0][j] + Sx[i][1] * P0[1][j] + Sx[i][2] * P0[2][j]));
    const pos = b => [W[b][3], W[b][7], W[b][11]];
    if (seamed) {
      const Lh = R3(local[head]), Rn = [0, 1, 2].map(i => [0, 1, 2].map(j => Rp[i][0] * Lh[j][0] + Rp[i][1] * Lh[j][1] + Rp[i][2] * Lh[j][2]));
      local[neck] = mul(inv(W[sk.parents[neck]]), m4(Rn, pos(neck)));
      for (const c of clavs) refit(c);
    } else local[head] = mul(inv(W[neck]), m4(Rp, pos(head)));
    return true;
  }
  // non-humanoids: root rotation of the first clip's first frame, snapped to the nearest axis-aligned rotation
  const CUBE = (() => { const o = [], P = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
    for (const p of P) for (let m = 0; m < 8; m++) { const R = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]; for (let i = 0; i < 3; i++) R[i][p[i]] = (m >> i) & 1 ? -1 : 1;
      const det = R[0][0] * (R[1][1] * R[2][2] - R[1][2] * R[2][1]) - R[0][1] * (R[1][0] * R[2][2] - R[1][2] * R[2][0]) + R[0][2] * (R[1][0] * R[2][1] - R[1][1] * R[2][0]);
      if (det > 0) o.push(R); } return o; })();
  function clipRoot(sk, local, clip, sv) {
    if (!clip) return false;
    const L0 = clipLocal(sk, clip, 0), roots = sk.parents.map((p, b) => b).filter(b => sk.parents[b] < 0);
    for (const r of roots) { const Rc = R3(L0[r]); let best = null, bs = -9;
      for (const R of CUBE) { let s = 0; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) s += R[i][j] * Rc[i][j]; if (s > bs) { bs = s; best = R; } }
      local[r] = m4(best, sk.offs[r]); }
    if (sv && sv.length) { const W = world(sk, local); let low = Infinity; for (const v of sv) low = Math.min(low, skinPoint(W, v)[1]);
      if (low < 0) for (const r of roots) local[r][7] -= low; }
    return true;
  }
  // roots carry no vertices: upright bind orientation, yaw snapped to 90 deg so the feet point down +Z
  function canonicalRoot(sk, local) {
    const nb = sk.parents.length, roots = [];
    for (let b = 0; b < nb; b++) if (sk.parents[b] < 0) { roots.push(b); local[b] = m4(null, sk.offs[b]); }
    const W = world(sk, local);
    const leaves = sk.parents.map((p, b) => b).filter(b => sk.parents[b] >= 0 && !sk.parents.includes(b)).sort((a, b) => W[a][7] - W[b][7]).slice(0, 2);
    let fx = 0, fz = 0;
    for (const b of leaves) { const p = sk.parents[b]; fx += W[b][3] - W[p][3]; fz += W[b][11] - W[p][11]; }
    if (Math.abs(fx) + Math.abs(fz) < 1e-6) return;
    let best = null, bs = -9;
    for (let k = 0; k < 4; k++) {
      const a = k * Math.PI / 2, c = Math.cos(a), sn = Math.sin(a), rx = c * fx + sn * fz, rz = -sn * fx + c * fz, score = rz / (Math.hypot(rx, rz) || 1);   // feet toward +Z
      if (score > bs) { bs = score; best = [[c, 0, sn], [0, 1, 0], [-sn, 0, c]]; }
    }
    for (const r of roots) local[r] = m4(best, sk.offs[r]);
  }
  return { qmat, m4, mul, apply, rot, rotT, inv, R3, matToQuat, world, clipLocal, skinPoint, solveBind, sample };
})();

function parseClips(R, start, end, count) {
  const clips = []; let o = start, first = -1, last = start;
  for (let i = 0; i < count; i++) {
    let k = 0;
    while (o + 44 <= end && !(R.d[o] === 5 && R.d[o + 2] === 0 && R.d[o + 3] === 1 && R.d[o + 1] > 0 && R.d[o + 1] < 255) && k < 64) { o += 4; k++; }
    if (o + 44 > end) break;
    if (first < 0) first = o;
    const nb = R.d[o + 1], size = R.u32(o + 4), frames = R.u16(o + 8);
    const clip = { name: cstr(R.d, o + 12, 32).replace('.ANI', ''), frames, nb, pos: [], rot: [], offset: o };
    let p = o + 44;
    for (let b = 0; b < nb; b++) {
      const nr = R.u16(p), np = R.u16(p + 2); p += 4; const pos = [], rot = [];
      for (let j = 0; j < np; j++) { pos.push([R.u16(p), R.s16(p + 2), R.s16(p + 4), R.s16(p + 6)]); p += 8; }
      for (let j = 0; j < nr; j++) { rot.push([R.u16(p), R.s16(p + 4) / 32767, R.s16(p + 6) / 32767, R.s16(p + 8) / 32767, R.s16(p + 10) / 32767]); p += 12; }
      clip.pos.push(pos); clip.rot.push(rot);
    }
    clips.push(clip); o = o + 44 + size; last = o;
    while ((o - first) % 8 && o < end) o += 4;
  }
  clips.end = last;
  return clips;
}

// ------------------------------------------------------------------ PC DYNO objects
// Per object: 8 slot headers (u32 0x6000_0000|qwc, 0, 0, 0; a non-empty slot holds sub headers
// [0x6000_0000|qwc, 0, ?, material] each followed by VIF batches), then the skeleton of skinned
// objects. Batch rows by VU address: count, V4-8 flags (byte0 = bone0*4, byte2&0x20 = winding, byte3 = strip kick),
// V4-16 pos (w = weight0*4096), [V4-16 pos2 (w = weight1*4096)], V4-16 uv (/4096, w = bone1*4), V4-8 normal.
function pcHdr(R, o) { const w = R.v.getUint32(o, true); return [((w & 0xFFFF0000) >>> 0) === 0x60000000, w & 0xFFFF]; }
function pcBatches(R, o, end) {
  const d = R.d, v = R.v, out = [];
  while (o + 8 <= end) {
    if (v.getUint32(o, true) !== 0x6001C000) { o += 4; continue; }
    const n = v.getUint32(o + 4, true); let q = o + 8; const rows = [];
    while (q + 4 <= end) {
      const imm = d[q] | (d[q + 1] << 8), num = d[q + 2] || 256, cmd = d[q + 3];
      if (cmd === 0x17) { q += 4; break; }
      if ((cmd & 0x60) !== 0x60) { q += 4; continue; }
      rows.push({ cmd: cmd & 0xF, addr: imm & 0x3FF, off: q + 4 }); q += 4 + unpackSize(cmd & 0xF, num);
    }
    rows.sort((a, b) => a.addr - b.addr); out.push({ count: n, rows }); o = q;
  }
  return out;
}
function pcDyno(R, start, end, recs) {
  const objs = []; let o = (start + 15) & ~15;
  for (const rc of recs) {
    const subs = [];
    for (let slot = 0; slot < 8; slot++) {
      const [ok, qwc] = pcHdr(R, o); if (!ok || o + 16 > end) return { objs, end: o };
      const rend = o + 16 + qwc * 16; let p = o + 16;
      while (p + 16 <= rend) {
        const [ok2, q2] = pcHdr(R, p); if (!ok2) break;
        const mat = R.v.getUint32(p + 12, true), send = Math.min(rend, p + 16 + q2 * 16);
        if (q2) subs.push({ material: mat, batches: pcBatches(R, p + 16, send) });
        p = send;
      }
      o = rend;
    }
    let skel = null;
    if (rc.nb) {
      const nb = rc.nb, offs = [];
      for (let b = 0; b < nb; b++) offs.push([R.v.getInt16(o + b * 8, true), R.v.getInt16(o + b * 8 + 2, true), R.v.getInt16(o + b * 8 + 4, true)]);
      const parents = Array.from(R.d.subarray(o + nb * 8, o + nb * 9), x => x === 255 ? -1 : x);
      skel = { offs, parents }; o = (o + nb * 8 + Math.ceil(nb / 8) * 8 + 15) & ~15;
    }
    objs.push({ subs, skel });
  }
  return { objs, end: o };
}
function pcWorldGroup(R, ob, m) {
  // world rows: V4-8 flags (byte2&0x20 winding, byte3 kick), V4-16 position, V4-16 uv (/4096), V4-8 colour (0x80 = 1.0)
  const d = R.d, v = R.v, seen = new Map();
  for (const sub of ob.subs) for (const bt of sub.batches) {
    const n = bt.count, v8 = bt.rows.filter(r => r.cmd === 0xE), v16 = bt.rows.filter(r => r.cmd === 0xD);
    if (!v16.length || !v8.length) continue;
    const fl = v8[0].off, cl = v8.length > 1 ? v8[v8.length - 1].off : -1, ps = v16[0].off, uo = v16.length > 1 ? v16[1].off : -1;
    const idx = [], kick = [], wind = [];
    for (let i = 0; i < n; i++) {
      kick.push(d[fl + i * 4 + 3] & 1); wind.push(d[fl + i * 4 + 2] & 0x20);
      const P = [v.getInt16(ps + i * 8, true), v.getInt16(ps + i * 8 + 2, true), v.getInt16(ps + i * 8 + 4, true), v.getInt16(ps + i * 8 + 6, true)];
      const U = uo >= 0 ? [v.getInt16(uo + i * 8, true), v.getInt16(uo + i * 8 + 2, true), v.getInt16(uo + i * 8 + 4, true), v.getInt16(uo + i * 8 + 6, true)] : null;
      const C = cl >= 0 ? Array.from(d.subarray(cl + i * 4, cl + i * 4 + 4)) : null;
      const key = P.join(',') + '|' + (U ? U.join(',') : '') + '|' + (C ? C.join(',') : '');
      const rec = { enc: 'vif', pos: ps + i * 8, uv: uo >= 0 ? uo + i * 8 : -1, col: cl >= 0 ? cl + i * 4 : -1 };
      if (seen.has(key)) { const k = seen.get(key); m.recs[k].push(rec); idx.push(k); continue; }
      const k = addV(m, P.slice(0, 3), U ? [U[0] / 4096, U[1] / 4096] : [0, 0], C ? C.map(x => Math.min(255, x * 2)) : [255, 255, 255, 255], null, rec);
      seen.set(key, k); idx.push(k);
    }
    strip(idx, kick, sub.material, m.T, null, true, wind);
  }
}
function pcObjectMesh(R, ob, m) {
  const d = R.d, v = R.v, sv = ob.skel ? [] : null, seen = new Map();
  for (const sub of ob.subs) for (const bt of sub.batches) {
    const n = bt.count, v8 = bt.rows.filter(r => r.cmd === 0xE), v16 = bt.rows.filter(r => r.cmd === 0xD);
    if (!v16.length) continue;
    const fl = v8[0] ? v8[0].off : -1, nr = v8.length > 1 ? v8[v8.length - 1].off : -1;
    const p1 = v16[0].off, p2 = v16.length > 2 ? v16[1].off : -1, uv = v16.length > 1 ? v16[v16.length - 1].off : -1;
    const s4 = o => [v.getInt16(o, true), v.getInt16(o + 2, true), v.getInt16(o + 4, true), v.getInt16(o + 6, true)];
    // last V4-8 row: normals on textured characters, vertex colours (0x80 = 1.0) elsewhere
    let isCol = false;
    if (nr >= 0) { let sl = 0; for (let i = 0; i < n; i++) sl += Math.hypot(sb(d[nr + i * 4]) / 127, sb(d[nr + i * 4 + 1]) / 127, sb(d[nr + i * 4 + 2]) / 127); sl /= n; isCol = !(sl > 0.85 && sl < 1.15); }
    const idx = [], kick = [], wind = [];
    for (let i = 0; i < n; i++) {
      wind.push(fl >= 0 ? d[fl + i * 4 + 2] & 0x20 : 0);
      const P1 = s4(p1 + i * 8), P2 = p2 >= 0 ? s4(p2 + i * 8) : null, U = uv >= 0 ? s4(uv + i * 8) : null;
      kick.push(fl >= 0 ? d[fl + i * 4 + 3] & 1 : 0);
      // the bone (flags byte 0) belongs in the key: mirrored left / right vertices share local position and uv
      const key = (fl >= 0 ? d[fl + i * 4] : 0) + '|' + P1.join(',') + '|' + (P2 ? P2.join(',') : '') + '|' + (U ? U.join(',') : '');
      const rec = { enc: 'vifpc', p1: p1 + i * 8, p2: p2 >= 0 ? p2 + i * 8 : -1, uv: uv >= 0 ? uv + i * 8 : -1, nrm: nr >= 0 && !isCol ? nr + i * 4 : -1, col: isCol ? nr + i * 4 : -1, vi: -1 };
      if (seen.has(key)) { const k = seen.get(key); m.recs[k].push(Object.assign(rec, { vi: m.recs[k][0].vi })); idx.push(k); continue; }
      const nn = nr >= 0 && !isCol ? [sb(d[nr + i * 4]) / 127, sb(d[nr + i * 4 + 1]) / 127, sb(d[nr + i * 4 + 2]) / 127] : null;
      const col = isCol ? [0, 1, 2].map(c => d[nr + i * 4 + c] >= 127 ? 255 : d[nr + i * 4 + c] * 2).concat([255]) : [255, 255, 255, 255];
      if (sv) {
        rec.vi = sv.length;
        const b0 = d[fl + i * 4] >> 2, w0 = Math.min(255, Math.round(P1[3] * 255 / 4096));
        if (P2 && P2[3]) sv.push([P1.slice(0, 3), P2.slice(0, 3), b0, U[3] >> 2, w0, Math.min(255, Math.round(P2[3] * 255 / 4096))]);
        else sv.push([P1.slice(0, 3), [0, 0, 0], b0, 255, 255, 0]);
      }
      const k = addV(m, P1.slice(0, 3), U ? [U[0] / 4096, U[1] / 4096] : [0, 0], col, nn, rec);
      seen.set(key, k); idx.push(k);
    }
    strip(idx, kick, sub.material, m.T, null, true, wind);
  }
  return sv;
}

function parseDyno(R, o, end, platform) {
  const d = R.d, count = R.u32(o), nclips = R.u32(o + 4), nslots = R.u32(o + 8); let p = o + 12; const recs = [];
  for (let i = 0; i < count && p + 0x2BC <= d.length; i++) {
    let s = '', stop = false;
    for (let k = 0; k < 8 && !stop; k++) for (let j = 0; j < 2 && !stop; j++) { const c = d[p + 0x1DA + 24 * k + j]; if (!c) stop = true; else s += String.fromCharCode(c); }
    recs.push({ name: s || 'DYNO', nv: R.u16(p + 0x1C), nf: R.u16(p + 0x1E), nb: d[p + 6], off: p }); p += 0x2BC;
  }
  const res = []; let q = p;
  const generic = (platform === 4 || platform === 6) && recs.length && recs.every(r => r.nv || r.nf);
  if (generic) {
    for (const rc of recs) {
      const m = newMesh(rc.name, 'dynamic', DYN_SCALE); m.source = 'generic'; const fl = [];
      for (let f = 0; f < rc.nf; f++) { fl.push([R.u16(q + 8), R.u16(q + 10), R.u16(q + 12), R.u16(q + 16)]); q += 20; }
      const gen = [], sv = [];
      for (let v = 0; v < rc.nv; v++) {
        const pos = [R.s16(q), R.s16(q + 2), R.s16(q + 4)]; let col, n;
        if (platform === 4) { col = Array.from(d.subarray(q + 16, q + 20)); n = [sb(d[q + 20]) / 127, sb(d[q + 21]) / 127, sb(d[q + 22]) / 127]; }
        else { col = [255, 255, 255, 255]; n = [R.s16(q + 16) / 4096, R.s16(q + 18) / 4096, R.s16(q + 20) / 4096]; }
        if (!n[0] && !n[1] && !n[2]) n = null;
        const uv = [R.s16(q + 24) / 4096, R.s16(q + 26) / 4096];
        const rec = { enc: platform === 4 ? 'dyn32gcn' : 'dyn32psp', off: q, vi: v };
        sv.push([pos, [R.s16(q + 8), R.s16(q + 10), R.s16(q + 12)], d[q + 28], d[q + 29], d[q + 30], d[q + 31]]);
        addV(m, pos, uv, col, n, rec); gen.push({ p: pos, uv, rec }); q += 32;
      }
      if (rc.nb) {
        const nb = rc.nb, offs = [];
        for (let b = 0; b < nb; b++) offs.push([R.s16(q + b * 8), R.s16(q + b * 8 + 2), R.s16(q + b * 8 + 4)]);
        q += nb * 8;
        const parents = Array.from(d.subarray(q, q + nb), x => x === 255 ? -1 : x); q += Math.ceil(nb / 8) * 8;
        m.skin = { parents, offs, lens: offs.map(o_ => Math.hypot(...o_)), sv, clips: [] };
      }
      m.generic = fl.filter(f => Math.max(f[0], f[1], f[2]) < rc.nv);
      m.T = m.generic.slice(); m._gen = gen;
      res.push(m);
    }
    let clips = [];
    if (nclips) {
      q += nslots * 2; q = (q + 3) & ~3;
      clips = parseClips(R, q, end, nclips);
      if (clips.length) q = clips.end;
    }
    for (const m of res) if (m.skin) {
      const sk = m.skin; sk.clips = clips.filter(c => c.nb === sk.parents.length);
      SK.solveBind(sk, sk.sv, sk.clips[0]);
      sk.names = boneNames(m.name, sk.parents, sk.bindWorld.map(W => [W[3], W[7], W[11]]));
      m.P = sk.sv.map(v => SK.skinPoint(sk.bindWorld, v));
    }
    if (platform === 4) {
      const per = res.map(() => []); let oi = 0;
      for (const b of gxBlocks(R, q, end)) { if (oi >= res.length) break; if (b.tag === 'SHDL') { oi++; continue; } per[oi].push(b); }
      res.forEach((m, i) => {
        if (!per[i].length) return;
        const tris = [], covered = new Set();
        for (const b of per[i]) { gxToTris(R, b, m.P.length, tris, m.P); covered.add(b.material); }
        for (const t of m.generic) if (!covered.has(t[3])) tris.push(t);
        if (tris.length) { m.T = tris; m.source = 'gx-dl'; }
      });
    } else {
      // PSP: GE render copies are kept in sync with the generic vertices on save
      const blocks = geBlocks(R, q, end); let bi = 0;
      for (const m of res) {
        const mats = new Set(m.generic.map(t => t[3])); const tmp = newMesh('', '', 1);
        while (bi < blocks.length && mats.has(blocks[bi].material)) geToMesh(R, blocks[bi++], tmp);
        const key = (p, uv) => p.join(',') + '|' + uv[0].toFixed(5) + ',' + uv[1].toFixed(5);
        const map = new Map(); tmp.P.forEach((pp, i) => { const k = key(pp, tmp.UV[i]); if (!map.has(k)) map.set(k, []); map.get(k).push(...tmp.recs[i]); });
        m.P.forEach((pp, i) => { const l = map.get(key(pp, m.UV[i])); if (l) m.recs[i].push(...l); });
      }
    }
  } else if (platform === 3 && recs.length && (recs.some(r => r.nb) || pcHdr(R, (q + 15) & ~15)[0])) {
    const { objs, end: q2 } = pcDyno(R, q, end, recs);
    recs.forEach((rc, i) => {
      if (!objs[i]) return;
      const m = newMesh(rc.name, 'dynamic', DYN_SCALE); m.source = 'vif';
      const sv = pcObjectMesh(R, objs[i], m);
      if (objs[i].skel) { const { offs, parents } = objs[i].skel; m.skin = { parents, offs, lens: offs.map(o_ => Math.hypot(...o_)), sv, clips: [] }; }
      m.generic = m.T.slice(); res.push(m);
    });
    let clips = [];
    if (nclips) { let c0 = q2 + nslots * 2; c0 = (c0 + 3) & ~3; clips = parseClips(R, c0, end, nclips); }
    for (const m of res) if (m.skin) {
      const sk = m.skin; sk.clips = clips.filter(c => c.nb === sk.parents.length);
      SK.solveBind(sk, sk.sv, sk.clips[0]);
      sk.names = boneNames(m.name, sk.parents, sk.bindWorld.map(W => [W[3], W[7], W[11]]));
      m.P = sk.sv.map(v_ => SK.skinPoint(sk.bindWorld, v_));
    }
  } else if (platform === 3) {
    const batches = vifBatches(R, q, end), groups = recs.map(() => []); if (!groups.length) groups.push([]);
    let gi = 0;
    for (const b of batches) {
      if (groups[gi].length && gi + 1 < groups.length) {
        const s0 = groups[gi][groups[gi].length - 1].end;
        for (let k = s0; k + 4 <= b.offset; k++) if (!d[k] && !d[k + 1] && !d[k + 2] && d[k + 3] === 0x17) { gi++; break; }
      }
      groups[gi].push(b);
    }
    recs.forEach((rc, i) => { const m = newMesh(rc.name, 'dynamic', DYN_SCALE); m.source = 'vif'; for (const b of groups[i]) vifToMesh(R, b, m); res.push(m); });
  } else if (platform === 6) {
    const blocks = geBlocks(R, q, end);
    recs.forEach((rc, i) => { const m = newMesh(rc.name, 'dynamic', DYN_SCALE); m.source = 'ge'; if (blocks[i]) geToMesh(R, blocks[i], m); res.push(m); });
  }
  return res;
}

// ------------------------------------------------------------------ CAM.BIN / DATA.BIN
// CAM.BIN (little-endian everywhere): 48-byte camera records: s32 x3 position (16.16 m), u32 zone (0x10000 =
// special), s32 yaw deg, s32 pitch deg, s16 x2 range, u32 0, s32 zoom (16.16), s32 flags, f32 fov, f32 speed.
// DATA.BIN / DATAB.BIN (big-endian everywhere): u32 count, count x u32 section sizes; entities are a 3x3
// identity block (0x10000000 = 1.0) then s32 x3 position (16.16 m); the u32 before gives the kind.
// Both use one coordinate space of a level that is not L1/L2/L14, so they are shown as their own scene.
function parseCam(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), out = [];
  for (let i = 0; i + 48 <= bytes.length; i += 48) {
    const zone = v.getUint32(i + 12, true);
    out.push({ index: i / 48, zone: zone & 0xFFFF, special: zone >>> 16 !== 0,
      pos: [v.getInt32(i, true) / 65536, v.getInt32(i + 4, true) / 65536, v.getInt32(i + 8, true) / 65536],
      yaw: v.getInt32(i + 16, true), pitch: v.getInt32(i + 20, true), range: [v.getInt16(i + 24, true), v.getInt16(i + 26, true)],
      zoom: v.getInt32(i + 32, true) / 65536, flags: v.getInt32(i + 36, true), fov: v.getFloat32(i + 40, true), speed: v.getFloat32(i + 44, true) });
  }
  return out;
}
function dataMatrix(v, a) {   // 9 x s16 (4.12) rows; null unless orthonormal, det +1 and a zero u16 pad after
  const m = []; for (let k = 0; k < 9; k++) m.push(v.getInt16(a + 2 * k, false) / 4096);
  if (!m.some(x => x) || v.getUint16(a + 18, false) !== 0) return null;
  const M = [m.slice(0, 3), m.slice(3, 6), m.slice(6, 9)];
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++)
    if (Math.abs(M[r][0] * M[c][0] + M[r][1] * M[c][1] + M[r][2] * M[c][2] - (r === c ? 1 : 0)) > 0.05) return null;   // low-precision matrices: row lengths down to ~0.98
  const det = M[0][0] * (M[1][1] * M[2][2] - M[1][2] * M[2][1]) - M[0][1] * (M[1][0] * M[2][2] - M[1][2] * M[2][0]) + M[0][2] * (M[1][0] * M[2][1] - M[1][1] * M[2][0]);
  return Math.abs(det - 1) < 0.1 ? M : null;
}
function parseDataBin(bytes) {
  // entity: 3x3 rotation (9 x s16 4.12, rows), u16 0, s32 x3 position (16.16 m); kind = low 16 bits of the u32 before
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), n = v.getUint32(0, false), sections = [];
  let o = 4 + 4 * n;
  for (let i = 0; i < n; i++) {
    const size = v.getUint32(4 + 4 * i, false), ents = [];
    for (let a = o; a < o + size - 32; a += 4) {
      const M = dataMatrix(v, a);
      if (M) ents.push({ offset: a, kind: v.getUint32(a - 4) & 0xFFFF, pos: [v.getInt32(a + 20) / 65536, v.getInt32(a + 24) / 65536, v.getInt32(a + 28) / 65536],
        matrix: M, yaw: Math.atan2(M[2][0], M[0][0]) * 180 / Math.PI });
    }
    sections.push({ index: i, offset: o, size, entities: ents }); o += size;
  }
  return { count: n, sections, tail: bytes.length - o };
}
const MARK_COLORS = [[230, 80, 80], [230, 160, 60], [220, 210, 70], [120, 200, 80], [60, 190, 170], [70, 150, 230], [120, 100, 230], [200, 90, 210]];
function camForward(yaw, pitch) {   // assumed: yaw about +Y from +Z, pitch down from horizontal (degrees)
  const y = yaw * Math.PI / 180, p = pitch * Math.PI / 180;
  return [Math.sin(y) * Math.cos(p), -Math.sin(p), Math.cos(y) * Math.cos(p)];
}
function markerScene(kind, bytes) {
  const meshes = [];
  const add = (m, p, c) => addV(m, p, [0, 0], c, null, null);
  if (kind === 'cam') {
    const cams = parseCam(bytes), zones = [...new Set(cams.map(c => c.zone))].sort((a, b) => a - b);
    for (const z of zones) {
      const m = newMesh('CAM_zone_' + String(z).padStart(2, '0'), 'dynamic', 1); m.source = 'cam'; const col = MARK_COLORS[z % 8].concat([255]);
      for (const c of cams.filter(c_ => c_.zone === z)) {
        // pyramid: apex at the camera, square base 1 m ahead along the (assumed) view direction
        const f = camForward(c.yaw, c.pitch), up = Math.abs(f[1]) > 0.95 ? [1, 0, 0] : [0, 1, 0];
        const r = [f[1] * up[2] - f[2] * up[1], f[2] * up[0] - f[0] * up[2], f[0] * up[1] - f[1] * up[0]], rl = Math.hypot(...r);
        const R = r.map(x => x / rl), U = [R[1] * f[2] - R[2] * f[1], R[2] * f[0] - R[0] * f[2], R[0] * f[1] - R[1] * f[0]];
        const b = c.pos.map((x, k) => x + f[k]), s = 0.35;
        const i0 = add(m, c.pos, col), q = [[1, 1], [-1, 1], [-1, -1], [1, -1]].map(([a, d]) => add(m, b.map((x, k) => x + s * (a * R[k] + d * U[k])), col));
        for (let k = 0; k < 4; k++) m.T.push([i0, q[k], q[(k + 1) % 4], z]);
        m.T.push([q[0], q[2], q[1], z], [q[0], q[3], q[2], z]);
      }
      meshes.push(m);
    }
    return { meshes, info: `${cams.length} cameras in ${zones.length} zones` };
  }
  const d = parseDataBin(bytes); let total = 0;
  for (const sec of d.sections) {
    if (!sec.entities.length) continue;
    const m = newMesh('DATA_section_' + String(sec.index).padStart(2, '0'), 'dynamic', 1); m.source = 'data';
    for (const e of sec.entities) {
      const col = MARK_COLORS[e.kind % 8].concat([255]), s = 0.4, p = e.pos, i0 = m.P.length;
      const M = e.matrix || [[1, 0, 0], [0, 1, 0], [0, 0, 1]];   // local offsets as row vectors times the matrix; long spike = local +Z
      for (const off of [[s, 0, 0], [-s, 0, 0], [0, s, 0], [0, -s, 0], [0, 0, 2.5 * s], [0, 0, -s]]) add(m, p.map((x, k) => x + off[0] * M[0][k] + off[1] * M[1][k] + off[2] * M[2][k]), col);
      for (const [a, b, c] of [[0, 2, 4], [2, 1, 4], [1, 3, 4], [3, 0, 4], [2, 0, 5], [1, 2, 5], [3, 1, 5], [0, 3, 5]]) m.T.push([i0 + a, i0 + c, i0 + b, sec.index]);
      total++;
    }
    meshes.push(m);
  }
  return { meshes, info: `${total} entities in ${meshes.length} sections` };
}

// ------------------------------------------------------------------ level
function parseLevel(bytes) {
  const L = loadBytes(bytes), R = new Rd(L.data, L.le);
  const lvl = { data: L.data, le: L.le, stored: !!L.stored, version: R.u32(0), platform: R.u32(4), chunks: [], meshes: [] };
  let o = 12;
  while (o + 8 <= L.data.length) {
    const tag = R.tag(o), size = R.u32(o + 4);
    if (!/^[A-Za-z0-9]{4}$/.test(tag)) break;
    const start = o + 8; let nxt = start + size;
    while (nxt + 8 <= L.data.length && !KNOWN.includes(R.tag(nxt))) nxt += 4;
    const end = Math.min(nxt, L.data.length);
    lvl.chunks.push({ tag, offset: o, size });
    if (tag === 'MWLD') lvl.meshes.push(parseMwld(R, start, end, lvl.platform));
    else if (tag === 'DYNO') lvl.meshes.push(...parseDyno(R, start, end, lvl.platform));
    else if (tag === 'LIGT') {
      const n = R.u32(start + 8); lvl.lights = [];
      for (let i = 0; i < n && start + 12 + i * 8 + 8 <= L.data.length; i++) lvl.lights.push(Array.from(L.data.subarray(start + 12 + i * 8, start + 16 + i * 8)));
    }
    if (tag === 'ENGD') break;
    o = nxt;
  }
  const seen = {};
  for (const m of lvl.meshes) { if (seen[m.name] !== undefined) { seen[m.name]++; m.name += '_' + seen[m.name]; } else seen[m.name] = 0; }
  lvl.meshes = lvl.meshes.filter(m => m.T.length);
  for (const m of lvl.meshes) m.space = /^HUD/i.test(m.name) ? 'screen' : 'world';
  for (const m of lvl.meshes) { computeNormals(m); snapshot(m); }
  return lvl;
}

const CREASE_DEG = 60;
const NJ_CREASE_DEG = 135;   // K-On! meshes carry no normals; spiky hair needs a wider crease (see ninja.py)
function computeNormals(m, creaseDeg = CREASE_DEG) {
  // right-handed Y-up, clockwise fronts (GX): face normal = -(b-a)x(c-a). Stored per-vertex bytes are not normals.
  // The game splits vertices at texture/material seams: average (angle-weighted) over every face at the same
  // position, leaving out faces more than CREASE_DEG away from the vertex's own faces.
  const P = m.P, fn = [], cw = [], key = p => p[0] + ',' + p[1] + ',' + p[2];
  for (const [a, b, c] of m.T) {
    const A = P[a], B = P[b], C = P[c], u = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], v = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
    const n = [-(u[1] * v[2] - u[2] * v[1]), -(u[2] * v[0] - u[0] * v[2]), -(u[0] * v[1] - u[1] * v[0])], l = Math.hypot(...n);
    fn.push(l > 1e-12 ? n.map(x => x / l) : null);
    cw.push([[A, B, C], [B, C, A], [C, A, B]].map(([p0, p1, p2]) => {
      const e1 = [0, 1, 2].map(i => p1[i] - p0[i]), e2 = [0, 1, 2].map(i => p2[i] - p0[i]), l1 = Math.hypot(...e1), l2 = Math.hypot(...e2);
      return l1 > 0 && l2 > 0 ? Math.acos(Math.max(-1, Math.min(1, (e1[0] * e2[0] + e1[1] * e2[1] + e1[2] * e2[2]) / (l1 * l2)))) : 0; }));
  }
  const own = P.map(() => []), at = new Map();
  m.T.forEach((t, f) => { if (!fn[f]) return; for (let k = 0; k < 3; k++) { const vi = t[k], e = [f, cw[f][k]]; own[vi].push(e); const kk = key(P[vi]); if (!at.has(kk)) at.set(kk, []); at.get(kk).push(e); } });
  const cosC = Math.cos(creaseDeg * Math.PI / 180);
  m.N = P.map((p, vi) => {
    const base = [0, 0, 0]; for (const [f, w] of own[vi]) for (let i = 0; i < 3; i++) base[i] += fn[f][i] * w;
    const lb = Math.hypot(...base); if (lb < 1e-12) return [0, 1, 0];
    const bn = base.map(x => x / lb), acc = [0, 0, 0];
    for (const [f, w] of at.get(key(p)) || []) if (fn[f][0] * bn[0] + fn[f][1] * bn[1] + fn[f][2] * bn[2] >= cosC) for (let i = 0; i < 3; i++) acc[i] += fn[f][i] * w;
    const l = Math.hypot(...acc); return l > 1e-9 ? acc.map(x => x / l) : bn;   // opposite faces can cancel: own direction
  });
}

function snapshot(m) { m.orig = { P: m.P.map(x => x.slice()), UV: m.UV.map(x => x.slice()), C: m.C.map(x => x.slice()), N: m.N.map(x => x.slice()) }; }
const neq = (a, b) => a.some((x, i) => Math.abs(x - b[i]) > 1e-9);

// write edited vertices back into the decompressed level buffer (only attributes that changed)
function writeLevel(lvl) {
  const d = lvl.data, v = new DataView(d.buffer, d.byteOffset, d.byteLength), le = lvl.le;
  const clamp16 = x => Math.max(-32768, Math.min(32767, Math.round(x)));
  for (const m of lvl.meshes) {
    m.P.forEach((p, i) => {
      const uv = m.UV[i], c = m.C[i], n = m.N[i], O = m.orig;
      const dP = neq(p, O.P[i]), dU = neq(uv, O.UV[i]), dC = neq(c, O.C[i]), dN = neq(n, O.N[i]);
      if (!(dP || dU || dC || dN)) return;
      for (const r of m.recs[i]) {
        if (r.enc === 'mwld16' && r.posOnly) {
          if (dP) for (let k = 0; k < 3; k++) v.setInt16(r.off + k * 2, clamp16(p[k]), le);   // PC collision vertex under a moved world vertex
        } else if (r.enc === 'mwld16') {
          if (dP) for (let k = 0; k < 3; k++) v.setInt16(r.off + k * 2, clamp16(p[k]), le);
          if (dU) { v.setInt16(r.off + 8, clamp16(uv[0] * 4096), le); v.setInt16(r.off + 10, clamp16(uv[1] * 4096), le); }
          if (dC) for (let k = 0; k < 4; k++) d[r.off + 12 + k] = c[k];
        } else if ((r.enc === 'dyn32gcn' || r.enc === 'dyn32psp') && m.skin) {
          // skinned: positions live in bone space -> move both stored copies by the bind-space delta
          const sv = m.skin.sv[r.vi], W = m.skin.bindWorld;
          if (dP) {
            const dl = [0, 1, 2].map(k => p[k] - O.P[i][k]);
            const d0 = SK.rotT(W[sv[2]], dl); sv[0] = sv[0].map((x, k) => x + d0[k]);
            for (let k = 0; k < 3; k++) v.setInt16(r.off + k * 2, clamp16(sv[0][k]), le);
            if (sv[3] !== 255) { const d1 = SK.rotT(W[sv[3]], dl); sv[1] = sv[1].map((x, k) => x + d1[k]); for (let k = 0; k < 3; k++) v.setInt16(r.off + 8 + k * 2, clamp16(sv[1][k]), le); }
          }
          if (dU) { v.setInt16(r.off + 24, clamp16(uv[0] * 4096), le); v.setInt16(r.off + 26, clamp16(uv[1] * 4096), le); }
          if (dC && r.enc === 'dyn32gcn') for (let k = 0; k < 4; k++) d[r.off + 16 + k] = c[k];
          if (dN && r.enc === 'dyn32gcn') { const nl = SK.rotT(W[sv[2]], n); for (let k = 0; k < 3; k++) d[r.off + 20 + k] = clamp16(nl[k] * 127) & 255; }
        } else if (r.enc === 'dyn32gcn' || r.enc === 'dyn32psp') {
          if (dP) for (let k = 0; k < 3; k++) v.setInt16(r.off + k * 2, clamp16(p[k]), le);
          if (dU) { v.setInt16(r.off + 24, clamp16(uv[0] * 4096), le); v.setInt16(r.off + 26, clamp16(uv[1] * 4096), le); }
          if (r.enc === 'dyn32gcn') {
            if (dC) for (let k = 0; k < 4; k++) d[r.off + 16 + k] = c[k];
            if (dN) for (let k = 0; k < 3; k++) d[r.off + 20 + k] = clamp16(n[k] * 127) & 255;
          } else if (dN) for (let k = 0; k < 3; k++) v.setInt16(r.off + 16 + k * 2, clamp16(n[k] * 4096), le);
        } else if (r.enc === 'vifpc') {
          // PC character vertex: every strip copy is written; skinned positions move in bone space
          const sk = m.skin, sv = sk && r.vi >= 0 ? sk.sv[r.vi] : null;
          if (dP) {
            if (sv) {
              if (r === m.recs[i][0]) {             // update the bone-space copies once per vertex
                const W = sk.bindWorld, dl = [0, 1, 2].map(k => p[k] - O.P[i][k]);
                const d0 = SK.rotT(W[sv[2]], dl); sv[0] = sv[0].map((x, k) => x + d0[k]);
                if (sv[3] !== 255) { const d1 = SK.rotT(W[sv[3]], dl); sv[1] = sv[1].map((x, k) => x + d1[k]); }
              }
              for (let k = 0; k < 3; k++) v.setInt16(r.p1 + k * 2, clamp16(sv[0][k]), true);
              if (sv[3] !== 255 && r.p2 >= 0) for (let k = 0; k < 3; k++) v.setInt16(r.p2 + k * 2, clamp16(sv[1][k]), true);
            } else for (let k = 0; k < 3; k++) v.setInt16(r.p1 + k * 2, clamp16(p[k]), true);
          }
          if (dU && r.uv >= 0) { v.setInt16(r.uv, clamp16(uv[0] * 4096), true); v.setInt16(r.uv + 2, clamp16(uv[1] * 4096), true); }
          if (dN && r.nrm >= 0) { const nl = sv ? SK.rotT(sk.bindWorld[sv[2]], n) : n; for (let k = 0; k < 3; k++) d[r.nrm + k] = clamp16(nl[k] * 127) & 255; }
          if (dC && r.col >= 0) for (let k = 0; k < 3; k++) d[r.col + k] = Math.round(c[k] / 2);   // PS2 colour scale; the 4th byte is a flag
        } else if (r.enc === 'vif') {
          if (dP) for (let k = 0; k < 3; k++) v.setInt16(r.pos + k * 2, clamp16(p[k]), true);
          if (dU && r.uv >= 0) { v.setInt16(r.uv, clamp16(uv[0] * 4096), true); v.setInt16(r.uv + 2, clamp16(uv[1] * 4096), true); }
          if (dC && r.col >= 0) for (let k = 0; k < 4; k++) d[r.col + k] = Math.round(c[k] / 2);
        } else if (r.enc === 'ge') {
          if (dU) {
            v.setUint16(r.off, Math.max(0, Math.min(65535, Math.round(uv[0] * 4096 + 0x8000))), true);
            v.setUint16(r.off + 2, Math.max(0, Math.min(65535, Math.round(uv[1] * 4096 + 0x8000))), true);
          }
          if (dC) v.setUint16(r.off + 4, (c[0] >> 4) | ((c[1] >> 4) << 4) | ((c[2] >> 4) << 8) | ((c[3] >> 4) << 12), true);
          if (dP) for (let k = 0; k < 3; k++) v.setInt16(r.pos + k * 2, clamp16(p[k]), true);
          if (dN && r.stride >= 16) for (let k = 0; k < 3; k++) d[r.off + 6 + k] = clamp16(n[k] * 127) & 255;
        }
      }
    });
    snapshot(m);
  }
  return pack(d, le, lvl.stored);
}

// ------------------------------------------------------------------ TIN / textures
function parseTin(bytes) {
  const L = loadBytes(bytes), R = new Rd(L.data, L.le);
  const t = { data: L.data, le: L.le, stored: !!L.stored, version: R.u32(0), platform: R.u32(4), materials: [], anims: [], textures: [] };
  const nmat = R.u32(8), nanim = R.u32(12), ntex = R.u32(16); let p = 0x20;
  for (let i = 0; i < nmat; i++) { t.materials.push({ texture: R.u16(p), flags: R.u16(p + 2), off: p }); p += 8; }
  for (let i = 0; i < nanim; i++) { t.anims.push({ type: R.u16(p), index: R.u16(p + 2), link: R.u32(p + 12) }); p += 16; }
  for (let i = 0; i < ntex; i++) { t.textures.push({ index: i, format: R.u32(p), size: R.u32(p + 4), width: R.u32(p + 8), offset: R.u32(p + 12) }); p += 16; }
  return t;
}
function writeTin(tin) {
  const v = new DataView(tin.data.buffer, tin.data.byteOffset, tin.data.byteLength);
  for (const m of tin.materials) v.setUint16(m.off, m.texture, tin.le);
  return pack(tin.data, tin.le, tin.stored);
}

const alignP = (pl, n) => pl === 3 ? Math.ceil(n / 128) * 128 : pl === 6 ? Math.ceil(n / 16) * 16 : n;
function levelSize(pl, base, w, h) {
  if (pl === 4) return base === 1 ? Math.ceil(w / 8) * 8 * Math.ceil(h / 8) * 8 / 2 : Math.ceil(w / 4) * 4 * Math.ceil(h / 4) * 4 * 4;
  return w * h * (base === 1 ? 1 : 4);
}
function layout(pl, fmt, width, size) {
  const base = fmt & 0xF, gxAlpha = pl === 4 && !!(fmt & 0x80), chain = gxAlpha ? size / 2 : size;
  const pal = base === 1 && (pl === 3 || pl === 6) ? 1024 : 0;
  const wl = Math.round(Math.log2(width)); let best = null;
  for (let hl = 0; hl < 13; hl++) for (let mips = 1; mips < 13; mips++) {
    let tot = pal, w = width, h = 1 << hl; const levels = [];
    for (let m = 0; m < mips; m++) { levels.push([tot, w, h]); tot += alignP(pl, levelSize(pl, base, w, h)); w = Math.max(1, w >> 1); h = Math.max(1, h >> 1); }
    if (tot === chain) { const score = Math.abs(hl - wl) * 100 + mips; if (!best || score < best.score) best = { score, h: 1 << hl, mips, levels }; }
  }
  if (!best) { const lv = Math.max(1, levelSize(pl, base, width, 1)); const h = Math.max(1, Math.floor((chain - pal) / lv)); best = { h, mips: 1, levels: [[pal, width, h]] }; }
  return { base, gxAlpha, chain, pal, width, height: best.h, mips: best.mips, levels: best.levels };
}
const ps2Idx = (x, y, w) => {
  const block = (y & ~0xF) * w + (x & ~0xF) * 2, swap = (((y + 2) >> 2) & 1) * 4;
  const posy = (((y & ~3) >> 1) + (y & 1)) & 7;
  return block + posy * w * 2 + ((x + swap) & 7) * 4 + ((y >> 1) & 1) + ((x >> 2) & 2);
};
const pspIdx = (xb, y, wb) => ((((y >> 3) * (wb >> 4) + (xb >> 4)) * 8 + (y & 7)) * 16) + (xb & 15);
const csm1 = i => { const r = i & 31; return (i & ~31) | (r >= 8 && r < 16 ? r + 8 : r >= 16 && r < 24 ? r - 8 : r); };
function c565(c) { const r = (c >> 11) & 31, g = (c >> 5) & 63, b = c & 31; return [(r << 3) | (r >> 2), (g << 2) | (g >> 4), (b << 3) | (b >> 2)]; }
function cmprDecode(s, p, w, h, img) {
  for (let ty = 0; ty < h; ty += 8) for (let tx = 0; tx < w; tx += 8) for (let sub = 0; sub < 4; sub++) {
    const sx = tx + (sub & 1) * 4, sy = ty + (sub >> 1) * 4;
    const c0 = (s[p] << 8) | s[p + 1], c1 = (s[p + 2] << 8) | s[p + 3], bits = ((s[p + 4] << 24) | (s[p + 5] << 16) | (s[p + 6] << 8) | s[p + 7]) >>> 0; p += 8;
    const a = c565(c0), b = c565(c1);
    const pal = c0 > c1 ? [[...a, 255], [...b, 255], [0, 1, 2].map(i => ((2 * a[i] + b[i]) / 3) | 0).concat(255), [0, 1, 2].map(i => ((a[i] + 2 * b[i]) / 3) | 0).concat(255)]
      : [[...a, 255], [...b, 255], [0, 1, 2].map(i => ((a[i] + b[i]) / 2) | 0).concat(255), [0, 0, 0, 0]];
    for (let k = 0; k < 16; k++) {
      const X = sx + (k & 3), Y = sy + (k >> 2); if (X >= w || Y >= h) continue;
      const c = pal[(bits >>> (30 - 2 * k)) & 3], q = (Y * w + X) * 4;
      img[q] = c[0]; img[q + 1] = c[1]; img[q + 2] = c[2]; img[q + 3] = c[3];
    }
  }
}
function decodeTexture(pl, tex, gfx) {
  const L = layout(pl, tex.format, tex.width, tex.size), [o0, W, H] = L.levels[0];
  const g = gfx.subarray(tex.offset, tex.offset + tex.size), img = new Uint8ClampedArray(W * H * 4);
  if (pl === 4) {
    if (L.base === 1) {
      cmprDecode(g, o0, W, H, img);
      if (L.gxAlpha) { const a = new Uint8ClampedArray(W * H * 4); cmprDecode(g, L.chain + o0, W, H, a); for (let i = 0; i < W * H; i++) img[i * 4 + 3] = a[i * 4 + 1]; }
    } else {
      let p = o0;
      for (let ty = 0; ty < H; ty += 4) for (let tx = 0; tx < W; tx += 4) {
        for (let i = 0; i < 16; i++) { const X = tx + (i & 3), Y = ty + (i >> 2); if (X >= W || Y >= H) continue; const q = (Y * W + X) * 4;
          img[q] = g[p + 2 * i + 1]; img[q + 1] = g[p + 32 + 2 * i]; img[q + 2] = g[p + 33 + 2 * i]; img[q + 3] = g[p + 2 * i]; }
        p += 64;
      }
    }
    return { rgba: img, width: W, height: H, layout: L };
  }
  if (L.base === 1) {
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const src = pl === 3 ? ps2Idx(x, y, W) : pspIdx(x, y, W);
      let ci = g[o0 + src]; if (pl === 3) ci = csm1(ci);
      img.set(g.subarray(ci * 4, ci * 4 + 4), (y * W + x) * 4);
    }
  } else {
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const src = pl === 6 ? pspIdx(x * 4, y, W * 4) : (y * W + x) * 4;
      img.set(g.subarray(o0 + src, o0 + src + 4), (y * W + x) * 4);
    }
  }
  if (pl === 3) for (let i = 3; i < img.length; i += 4) img[i] = Math.min(255, img[i] * 2);
  return { rgba: img, width: W, height: H, layout: L };
}

// ---- encoders (for texture replacement)
function downsample(src, w, h) {
  const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1), o = new Uint8ClampedArray(nw * nh * 4);
  for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) for (let c = 0; c < 4; c++) {
    let s = 0; for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) s += src[(Math.min(h - 1, y * 2 + dy) * w + Math.min(w - 1, x * 2 + dx)) * 4 + c];
    o[(y * nw + x) * 4 + c] = s >> 2;
  }
  return o;
}
function medianCut(rgba, k) {
  const n = rgba.length / 4, px = [];
  const step = Math.max(1, Math.floor(n / 65536));
  for (let i = 0; i < n; i += step) px.push([rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2], rgba[i * 4 + 3]]);
  let boxes = [px];
  while (boxes.length < k) {
    let bi = -1, bc = 0, br = -1;
    boxes.forEach((b, i) => { if (b.length < 2) return; for (let c = 0; c < 4; c++) { let mn = 255, mx = 0; for (const p of b) { if (p[c] < mn) mn = p[c]; if (p[c] > mx) mx = p[c]; } if (mx - mn > br) { br = mx - mn; bi = i; bc = c; } } });
    if (bi < 0 || br <= 0) break;
    const b = boxes[bi].sort((x, y) => x[bc] - y[bc]), mid = b.length >> 1;
    boxes.splice(bi, 1, b.slice(0, mid), b.slice(mid));
  }
  const pal = boxes.map(b => { const s = [0, 0, 0, 0]; for (const p of b) for (let c = 0; c < 4; c++) s[c] += p[c]; return s.map(x => Math.round(x / b.length)); });
  while (pal.length < k) pal.push([0, 0, 0, 0]);
  return pal;
}
function nearestIdx(pal, cache, r, g, b, a) {
  const key = (r << 24 | g << 16 | b << 8 | a) >>> 0; let v = cache.get(key);
  if (v !== undefined) return v;
  let best = 0, bd = 1e9;
  for (let i = 0; i < pal.length; i++) { const p = pal[i]; const d = (p[0] - r) ** 2 + (p[1] - g) ** 2 + (p[2] - b) ** 2 + (p[3] - a) ** 2; if (d < bd) { bd = d; best = i; } }
  cache.set(key, best); return best;
}
function dxt1Block(px) {
  const op = px.filter(p => p[3] >= 128);
  const to565 = c => ((c[0] >> 3) << 11) | ((c[1] >> 2) << 5) | (c[2] >> 3);
  if (!op.length) return [0, 0, 0, 0, 0xFF, 0xFF, 0xFF, 0xFF];
  const lum = c => c[0] * 3 + c[1] * 6 + c[2];
  let lo = op[0], hi = op[0]; for (const p of op) { if (lum(p) < lum(lo)) lo = p; if (lum(p) > lum(hi)) hi = p; }
  let c0 = to565(hi), c1 = to565(lo); const alpha = op.length < 16;
  if (alpha) { if (c0 > c1) [c0, c1] = [c1, c0]; }
  else { if (c0 < c1) [c0, c1] = [c1, c0]; if (c0 === c1) { if (c1 > 0) c1--; else c0++; } }
  const a = c565(c0), b = c565(c1);
  const pal = c0 > c1 ? [a, b, [0, 1, 2].map(i => ((2 * a[i] + b[i]) / 3) | 0), [0, 1, 2].map(i => ((a[i] + 2 * b[i]) / 3) | 0)] : [a, b, [0, 1, 2].map(i => ((a[i] + b[i]) / 2) | 0)];
  let bits = 0;
  px.forEach((p, k) => {
    let idx;
    if (alpha && p[3] < 128) idx = 3;
    else { let bd = 1e9; idx = 0; pal.forEach((q, j) => { const d = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2; if (d < bd) { bd = d; idx = j; } }); }
    bits = (bits | (idx << (30 - 2 * k))) >>> 0;
  });
  return [c0 >> 8, c0 & 255, c1 >> 8, c1 & 255, bits >>> 24, (bits >> 16) & 255, (bits >> 8) & 255, bits & 255];
}
function cmprEncode(img, w, h, out, p) {
  for (let ty = 0; ty < h; ty += 8) for (let tx = 0; tx < w; tx += 8) for (let sub = 0; sub < 4; sub++) {
    const sx = tx + (sub & 1) * 4, sy = ty + (sub >> 1) * 4, px = [];
    for (let k = 0; k < 16; k++) { const X = Math.min(w - 1, sx + (k & 3)), Y = Math.min(h - 1, sy + (k >> 2)), q = (Y * w + X) * 4; px.push([img[q], img[q + 1], img[q + 2], img[q + 3]]); }
    out.set(dxt1Block(px), p); p += 8;
  }
}
// rgba must be exactly layout.width x layout.height
function encodeTexture(pl, tex, rgba) {
  const L = layout(pl, tex.format, tex.width, tex.size), out = new Uint8Array(tex.size);
  const levels = []; let cur = rgba, w = L.width, h = L.height;
  for (let i = 0; i < L.mips; i++) { levels.push([cur, w, h]); cur = downsample(cur, w, h); w = Math.max(1, w >> 1); h = Math.max(1, h >> 1); }
  if (pl === 4) {
    L.levels.forEach(([o, lw, lh], i) => {
      const img = levels[i][0];
      if (L.base === 1) {
        cmprEncode(img, lw, lh, out, o);
        if (L.gxAlpha) { const a = new Uint8ClampedArray(img.length); for (let k = 0; k < img.length; k += 4) { a[k] = a[k + 1] = a[k + 2] = img[k + 3]; a[k + 3] = 255; } cmprEncode(a, lw, lh, out, L.chain + o); }
      } else {
        let p = o;
        for (let ty = 0; ty < lh; ty += 4) for (let tx = 0; tx < lw; tx += 4) {
          for (let k = 0; k < 16; k++) { const X = Math.min(lw - 1, tx + (k & 3)), Y = Math.min(lh - 1, ty + (k >> 2)), q = (Y * lw + X) * 4;
            out[p + 2 * k] = img[q + 3]; out[p + 2 * k + 1] = img[q]; out[p + 32 + 2 * k] = img[q + 1]; out[p + 33 + 2 * k] = img[q + 2]; }
          p += 64;
        }
      }
    });
    return out;
  }
  const amap = pl === 3 ? (a => (a + 1) >> 1) : (a => a);
  if (L.base === 1) {
    const pal = medianCut(rgba, 256), cache = new Map();
    for (let i = 0; i < 256; i++) { const slot = pl === 3 ? csm1(i) : i; out.set([pal[i][0], pal[i][1], pal[i][2], amap(pal[i][3])], slot * 4); }
    L.levels.forEach(([o, lw, lh], li) => {
      const img = levels[li][0];
      for (let y = 0; y < lh; y++) for (let x = 0; x < lw; x++) {
        const q = (y * lw + x) * 4, ci = nearestIdx(pal, cache, img[q], img[q + 1], img[q + 2], img[q + 3]);
        const dst = pl === 3 ? ps2Idx(x, y, lw) : pspIdx(x, y, lw);
        if (o + dst < out.length) out[o + dst] = ci;
      }
    });
  } else {
    L.levels.forEach(([o, lw, lh], li) => {
      const img = levels[li][0];
      for (let y = 0; y < lh; y++) for (let x = 0; x < lw; x++) {
        const q = (y * lw + x) * 4, dst = pl === 6 ? pspIdx(x * 4, y, lw * 4) : (y * lw + x) * 4;
        if (o + dst + 4 <= out.length) out.set([img[q], img[q + 1], img[q + 2], amap(img[q + 3])], o + dst);
      }
    });
  }
  return out;
}

function parseGfx(bytes, tin) {
  const L = loadBytes(bytes);
  const textures = tin.textures.map(t => Object.assign({ name: 'tex' + String(t.index).padStart(2, '0') }, t, decodeTexture(tin.platform, t, L.data)));
  return { data: L.data, le: L.le, stored: !!L.stored, textures };
}
function writeGfx(gfx, tin) {
  // offset 0xFFFFFFFF = unused slot (PSP L2)
  for (const t of gfx.textures) if (t.dirty && t.offset !== 0xFFFFFFFF) { gfx.data.set(encodeTexture(tin.platform, t, t.rgba), t.offset); t.dirty = false; }
  return pack(gfx.data, gfx.le, gfx.stored);
}

function parseCp2(bytes) {
  const L = loadBytes(bytes), R = new Rd(L.data, L.le);
  return { name: cstr(L.data, 0x28, 32), version: R.u32(0), value: R.v.getFloat32(0x5C, L.le) };
}

// classify a file by content
function sniff(name, bytes) {
  const lower = name.toLowerCase();
  if (bytes.length > 0x54 && bytes[0] === 70 && bytes[1] === 77 && bytes[2] === 68 && bytes[3] === 88) return 'fmdx';
  if (lower.endsWith('.cp2')) return 'cp2';
  if (/^cam.*\.bin$/.test(lower) && bytes.length % 48 === 0) return 'cam';
  if (/^datab?.*\.bin$/.test(lower) && bytes.length > 8 && new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, false) < 256) return 'databin';
  try {
    const L = loadBytes(bytes);
    if (L.data.length > 16) {
      const t = String.fromCharCode(...L.data.subarray(12, 16));
      if (t === 'DLWM' || t === 'MWLD') return 'level';
    }
    if (/tin\.pc$/.test(lower)) return 'tin';
    if (/gfx\.pc$/.test(lower)) return 'gfx';
  } catch (e) { }
  return 'unknown';
}

// ------------------------------------------------------------------ Sega Ninja (PSP) FMDX character packs
// See codek/ninja.py for the layout. Positions are bind-space floats, so edits write straight back.
const NJ = (() => {
  const td = new TextDecoder('latin1');
  const str = (d, o) => { let e = o; while (e < d.length && d[e]) e++; return td.decode(d.subarray(o, e)); };
  function entries(d) {
    const v = new DataView(d.buffer, d.byteOffset, d.byteLength), n = v.getUint32(8, true), out = [];
    for (let i = 0; i < n; i++) { const b = 0x54 + i * 0x90, path = str(d, b), off = v.getUint32(b + 0x80, true), size = v.getUint32(b + 0x84, true);
      out.push({ path, name: path.split('/').pop(), offset: off, size, dir: path.slice(0, path.lastIndexOf('/')) }); }
    return out;
  }
  function nfile(d, off) {      // view of one Ninja file inside the pack; p() = absolute offset of a data pointer
    const v = new DataView(d.buffer, d.byteOffset, d.byteLength), base = off + v.getUint32(off + 0x0C, true), ch = {};
    let o = off; while (o + 8 <= d.length) { const t = td.decode(d.subarray(o, o + 4)); ch[t] = o; if (t === 'NEND') break; o += 8 + v.getUint32(o + 4, true); }
    const u32 = p => v.getUint32(base + p, true);
    return { v, base, ch, u32, s16: p => v.getInt16(base + p, true), u16: p => v.getUint16(base + p, true), u8: p => d[base + p],
      f32: p => v.getFloat32(base + p, true), str: p => str(d, base + p), chunk: t => u32(ch[t] + 8 - base) };
  }
  const col565 = c => [(c & 31) * 255 / 31 | 0, ((c >> 5) & 63) * 255 / 63 | 0, ((c >> 11) & 31) * 255 / 31 | 0, 255];
  function uvrInfo(d, off, size) {
    let o = off; while (o + 4 < off + size && !(d[o] === 85 && d[o + 1] === 86 && d[o + 2] === 82 && d[o + 3] === 84)) o++;
    const v = new DataView(d.buffer, d.byteOffset, d.byteLength), pf = d[o + 8], df = d[o + 9], w = v.getUint16(o + 12, true), h = v.getUint16(o + 14, true);
    const bits = (df & 15) === 6 || (df & 15) === 8 ? 4 : 8;   // 8: 4-bit with a 32-bit palette
    return { o, pf, df, w, h, bits, n: 1 << bits, pal: o + 16, data: o + 16 + (pf === 3 ? 4 : 2) * (1 << bits), swz: !!(df & 0x80) };
  }
  function swizzle(src, w, h, bits, un) {
    const rowb = w * bits / 8; if (rowb < 16) return src;
    const out = new Uint8Array(src.length); let i = 0;
    for (let by = 0; by < h; by += 8) for (let bx = 0; bx < rowb; bx += 16) for (let y = 0; y < 8; y++) {
      const o = (by + y) * rowb + bx; if (by + y < h) { if (un) out.set(src.subarray(i, i + 16), o); else out.set(src.subarray(o, o + 16), i); } i += 16; }
    return out;
  }
  function decodeUvr(d, off, size) {
    const I = uvrInfo(d, off, size), v = new DataView(d.buffer, d.byteOffset, d.byteLength), pal = [];
    for (let i = 0; i < I.n; i++) {
      if (I.pf === 3) { pal.push(Array.from(d.subarray(I.pal + 4 * i, I.pal + 4 * i + 4))); continue; }
      const c = v.getUint16(I.pal + 2 * i, true);
      pal.push(I.pf === 0 ? [(c & 31) * 255 / 31 | 0, ((c >> 5) & 31) * 255 / 31 | 0, ((c >> 10) & 31) * 255 / 31 | 0, c & 0x8000 ? 255 : 0]
        : I.pf === 2 ? [(c & 15) * 17, ((c >> 4) & 15) * 17, ((c >> 8) & 15) * 17, ((c >> 12) & 15) * 17] : col565(c));
    }
    let data = d.slice(I.data, I.data + I.w * I.h * I.bits / 8); if (I.swz) data = swizzle(data, I.w, I.h, I.bits, true);
    const rgba = new Uint8ClampedArray(I.w * I.h * 4);
    for (let i = 0; i < I.w * I.h; i++) { const k = I.bits === 4 ? (data[i >> 1] >> ((i & 1) * 4)) & 15 : data[i]; rgba.set(pal[k], i * 4); }
    return { rgba, width: I.w, height: I.h, info: I };
  }
  // median-cut palette in the texture's own colour count, written back in its own format
  function encodeUvr(d, off, size, rgba) {
    const I = uvrInfo(d, off, size), N = I.w * I.h, v = new DataView(d.buffer, d.byteOffset, d.byteLength);
    const px = [], uniq = new Map();
    for (let i = 0; i < N; i++) { const p = [rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2], rgba[i * 4 + 3]]; px.push(p);
      const key = (p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3]) >>> 0, u = uniq.get(key); if (u) u.n++; else uniq.set(key, { c: p, n: 1 }); }
    let pal;
    if (uniq.size <= I.n) pal = [...uniq.values()].map(u => u.c);        // few colours: keep them exactly
    else {
      let boxes = [[...uniq.values()]];
      while (boxes.length < I.n) {
        let bi = -1, br = 0, bc = 0;
        boxes.forEach((b, k) => { if (b.length < 2) return; for (let c = 0; c < 4; c++) { let lo = 255, hi = 0; for (const u of b) { lo = Math.min(lo, u.c[c]); hi = Math.max(hi, u.c[c]); } if (hi - lo > br) { br = hi - lo; bi = k; bc = c; } } });
        if (bi < 0) break;
        const b = boxes[bi].sort((x, y) => x.c[bc] - y.c[bc]), tot = b.reduce((s_, u) => s_ + u.n, 0);
        let acc = 0, m = 1; for (; m < b.length - 1; m++) { acc += b[m - 1].n; if (acc >= tot / 2) break; }
        boxes.splice(bi, 1, b.slice(0, m), b.slice(m));
      }
      pal = boxes.map(b => { const t = b.reduce((s_, u) => s_ + u.n, 0); return [0, 1, 2, 3].map(c => Math.round(b.reduce((s_, u) => s_ + u.c[c] * u.n, 0) / t)); });
    }
    while (pal.length < I.n) pal.push([0, 0, 0, 255]);
    const enc = p => I.pf === 0 ? ((p[0] * 31 / 255 + .5) | 0) | (((p[1] * 31 / 255 + .5) | 0) << 5) | (((p[2] * 31 / 255 + .5) | 0) << 10) | (p[3] >= 128 ? 0x8000 : 0)
      : I.pf === 2 ? ((p[0] / 17 + .5) | 0) | (((p[1] / 17 + .5) | 0) << 4) | (((p[2] / 17 + .5) | 0) << 8) | (((p[3] / 17 + .5) | 0) << 12)
      : ((p[0] * 31 / 255 + .5) | 0) | (((p[1] * 63 / 255 + .5) | 0) << 5) | (((p[2] * 31 / 255 + .5) | 0) << 11);
    pal.forEach((p, i) => { if (I.pf === 3) d.set(p, I.pal + 4 * i); else v.setUint16(I.pal + 2 * i, enc(p), true); });
    const dec = pal.map(p => I.pf === 3 ? p : I.pf === 0 ? [p[0], p[1], p[2], p[3] >= 128 ? 255 : 0] : I.pf === 2 ? p : col565(enc(p)));
    const idx = new Uint8Array(I.w * I.h * I.bits / 8), cache = new Map();
    for (let i = 0; i < N; i++) {
      const p = px[i], key = (p[0] << 24 | p[1] << 16 | p[2] << 8 | p[3]) >>> 0;
      let k = cache.get(key);
      if (k === undefined) { let bd = 1e9; k = 0; dec.forEach((q, j) => { const dd = (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2 + (p[3] - q[3]) ** 2; if (dd < bd) { bd = dd; k = j; } }); cache.set(key, k); }
      if (I.bits === 4) idx[i >> 1] |= k << ((i & 1) * 4); else idx[i] = k;
    }
    d.set(I.swz ? swizzle(idx, I.w, I.h, I.bits, false) : idx, I.data);
  }
  function una(d, off) {
    const f = nfile(d, off), h = f.chunk('NUNN'), n = f.u32(h + 4), p = f.u32(h + 8), out = [];
    for (let i = 0; i < n; i++) out[f.u32(p + 8 * i)] = f.str(f.u32(p + 8 * i + 4));
    return Array.from({ length: n }, (_, i) => out[i] || 'node' + String(i).padStart(2, '0'));
  }
  const rowToCol = m => [m[0], m[4], m[8], m[12], m[1], m[5], m[9], m[13], m[2], m[6], m[10], m[14], 0, 0, 0, 1];
  function uno(d, off, name, names) {
    const f = nfile(d, off), tl = f.chunk('NUTL'), tex = [];
    for (let i = 0; i < f.u32(tl); i++) tex.push(f.str(f.u32(f.u32(tl + 4) + 20 * i + 4)));
    const ob = f.chunk('NUOB'), H = Array.from({ length: 13 }, (_, k) => f.u32(ob + 16 + 4 * k));
    const [nmat, pmat, nvl, pvl, , , nnode, , pnode, , nsub, psub] = H;
    const parents = [], bindWorld = [], mtx = {}, nm = [];
    for (let i = 0; i < nnode; i++) {
      const p = pnode + 0x90 * i, mi = f.s16(p + 4), par = f.s16(p + 6);
      if (mi >= 0 && mtx[mi] === undefined) mtx[mi] = i;
      parents.push(par >= 0 && par < nnode ? par : -1); nm.push(names && names[i] ? names[i] : 'node' + String(i).padStart(2, '0'));
      bindWorld.push(SK.inv(rowToCol(Array.from({ length: 16 }, (_, k) => f.f32(p + 0x30 + 4 * k)))));
    }
    const subTex = []; if (nsub) { const n2 = f.u32(psub + 12), p2 = f.u32(psub + 16); for (let k = 0; k < n2; k++) subTex.push(f.u32(p2 + 4 * k)); }
    const matTex = []; for (let i = 0; i < nmat; i++) { const t = f.u32(f.u32(pmat + 8 * i + 4) + 0xBC); matTex.push(t < subTex.length ? subTex[t] : t); }
    const m = newMesh(name, 'dynamic', 0.01); m.source = 'ninja-uno'; m.triNode = []; const W = [];
    const SZ = [0, 1, 2, 4];
    for (let s = 0; s < nsub; s++) {
      const so = psub + 20 * s, ns = f.u32(so + 4), ps = f.u32(so + 8);
      for (let k = 0; k < ns; k++) {
        const q = ps + 0x24 * k, node = f.u32(q + 16), mat = f.u32(q + 24), vli = f.u32(q + 28);
        const vp = f.u32(pvl + 8 * vli + 4), vt = f.u32(vp + 4), nstrip = f.u8(vp + 14);
        const pstr = f.u32(vp + 16), pdat = f.u32(vp + 20), ppal = f.u32(vp + 24), npal = f.u32(vp + 28), nv = f.u32(vp + 32);
        const tc = vt & 3, col = (vt >> 2) & 7, nrm = (vt >> 5) & 3, pos = (vt >> 7) & 3, wt = (vt >> 9) & 3, wc = ((vt >> 14) & 7) + 1;
        let o = 0, al = 1; const place = (n, s1) => { o = Math.ceil(o / s1) * s1; const r = o; o += n * s1; al = Math.max(al, s1); return r; };
        const wo = wt ? place(wc, SZ[wt]) : -1, to = tc ? place(2, SZ[tc]) : -1; if (col) place(1, col === 7 ? 4 : 2); if (nrm) place(3, SZ[nrm]); const po = pos ? place(3, SZ[pos]) : -1;
        const stride = f.u8(vp + 13) || Math.ceil(o / al) * al;
        const pal = Array.from({ length: npal }, (_, j) => { const x = f.u32(ppal + 4 * j); return mtx[x] !== undefined ? mtx[x] : (x < nnode ? x : 0); });
        const rd = (at, s1, sg) => s1 === 4 ? f.f32(at) : s1 === 2 ? (sg ? f.s16(at) / 32767 : f.u16(at) / 32768) : (sg ? ((f.u8(at) << 24) >> 24) / 127 : f.u8(at) / 128);
        const base = m.P.length;
        for (let v = 0; v < nv; v++) {
          const a = pdat + stride * v, P = po < 0 ? [0, 0, 0] : [0, 1, 2].map(c => rd(a + po + c * SZ[pos], SZ[pos], 1)), U = to < 0 ? [0, 0] : [rd(a + to, SZ[tc], 0), rd(a + to + SZ[tc], SZ[tc], 0)];
          addV(m, P, [U[0], U[1] - 1], [255, 255, 255, 255], null, { enc: 'ninja', p: pos === 3 ? f.base + a + po : -1, uv: tc === 3 ? f.base + a + to : -1 });
          let ws = [];
          if (wo >= 0 && pal.length) { for (let j = 0; j < wc && j < pal.length; j++) { const w = rd(a + wo + j * SZ[wt], SZ[wt], 0); if (w > 0) ws.push([pal[j], w]); }
            const tot = ws.reduce((s_, x) => s_ + x[1], 0) || 1; ws = ws.map(x => [x[0], x[1] / tot]).sort((x, y) => y[1] - x[1]).slice(0, 4); }
          W.push(ws.length ? ws : [[node < nnode ? node : 0, 1]]);
        }
        let o2 = base;
        for (let j = 0; j < Math.max(1, nstrip); j++) {
          const cnt = nstrip ? f.u32(pstr + 4 * j) : nv;
          for (let t = 0; t + 2 < cnt; t++) {
            const a = o2 + t, b = a + 1, c2 = a + 2;
            if (same(m.P[a], m.P[b]) || same(m.P[b], m.P[c2]) || same(m.P[a], m.P[c2])) continue;
            m.T.push(t % 2 === 0 ? [a, c2, b, mat] : [a, b, c2, mat]);      // stored clockwise like every other mesh
            m.triNode.push(node);
          }
          o2 += cnt;
        }
      }
    }
    m.skin = { parents, names: nm, bindWorld, bindLocal: bindWorld.map((Wb, b) => parents[b] < 0 ? Wb : SK.mul(SK.inv(bindWorld[parents[b]]), Wb)), weights: W, sv: null, clips: [] };
    m.skin.offs = m.skin.bindLocal.map(L => [L[3], L[7], L[11]]); m.skin.lens = m.skin.offs.map(o_ => Math.hypot(...o_));
    m.texNames = tex; m.matTex = matTex;
    return m;
  }
  // faces carry every expression at once; the plain face (+ eyes, teeth, face_parts) is the default look.
  // Alternates become hidden meshes on the same rig; *_OL outline hulls become a visible single-sided mesh.
  const EXPRESSIONS = [['smile_face', 'smile'], ['failure_face', 'failure'], ['hi_face', 'blush']];
  function triGroups(m) {
    if (m.triGroup && m.triGroup.length === m.T.length) return m.triGroup;
    const names = m.skin.names, par = m.skin.parents;
    return m.T.map((_, i) => {
      let n = m.triNode ? m.triNode[i] : -1;
      if (n >= 0 && n < names.length && /_OL$/.test(names[n])) return 'outline';
      if (n >= 0 && n < names.length && (names[n] === 'face' || /^[RL]_eye/.test(names[n]))) return 'face';   // neutral face: own visible mesh, so expressions can be swapped
      while (n >= 0 && n < names.length) { const hit = EXPRESSIONS.find(e => e[0] === names[n]); if (hit) return hit[1]; n = par[n]; }
      return '';
    });
  }
  function subMesh(m, keep, name) {
    const used = [...new Set(m.T.filter((t, i) => keep[i]).flatMap(t => t.slice(0, 3)))].sort((a, b) => a - b), idx = new Map(used.map((o, n) => [o, n]));
    const o = newMesh(name, m.kind, m.scale); o.source = m.source; o.space = m.space;
    for (const k of ['P', 'UV', 'C', 'N', 'recs']) o[k] = used.map(i => m[k][i]);
    o.T = m.T.filter((t, i) => keep[i]).map(t => [idx.get(t[0]), idx.get(t[1]), idx.get(t[2]), t[3]]);
    o.triGroup = m.triGroup.filter((g, i) => keep[i]);
    o.skin = Object.assign({}, m.skin, { weights: used.map(i => m.skin.weights[i]) }); o.skin.rig = m.skin.rig;
    return o;
  }
  function splitExpressions(meshes, materials) {
    const out = [];
    for (const m of meshes) {
      m.triGroup = triGroups(m);
      const labels = ['face', 'outline', ...EXPRESSIONS.map(e => e[1])].filter(l => m.triGroup.includes(l));
      if (!labels.length) { out.push(m); continue; }
      out.push(subMesh(m, m.triGroup.map(g => g === ''), m.name));
      for (const lab of labels) {
        const x = subMesh(m, m.triGroup.map(g => g === lab), m.name + '_' + lab);
        if (lab === 'outline') {
          const remap = new Map();
          for (const mt of new Set(x.T.map(t => t[3]))) { remap.set(mt, materials.length); materials.push(Object.assign({}, materials[mt], { name: materials[mt].name + ' outline', singleSided: true })); }
          x.T.forEach(t => { t[3] = remap.get(t[3]); }); x.outline = true;
        } else if (lab === 'face') x.expression = 'neutral';
        else { x.expression = lab; x.hiddenDefault = true; }
        out.push(x);
      }
    }
    return out;
  }
  function merge(meshes) {     // fold hands/hair into the fullest rig by bone name (shared bones have identical bind matrices)
    if (!meshes.length) return meshes;
    const body = meshes.reduce((a, b) => (b.skin.parents.length > a.skin.parents.length || (b.skin.parents.length === a.skin.parents.length && /body/i.test(b.name) && !/body/i.test(a.name))) ? b : a);
    if (body.skin.parents.length < 50) return meshes;
    const merged = new Set();
    for (const part of meshes.filter(m => m !== body)) {
      const sk = body.skin, ps = part.skin, index = {}; sk.names.forEach((n, i) => { if (index[n] === undefined) index[n] = i; });
      if (!ps.names.some(n => index[n] !== undefined)) continue;
      merged.add(part);
      const keep = new Set(); for (const ws of ps.weights) for (const [b0] of ws) { let b = b0; while (b >= 0 && index[ps.names[b]] === undefined) { keep.add(b); b = ps.parents[b]; } }
      const remap = {};
      ps.names.forEach((n, b) => {
        if (index[n] !== undefined) remap[b] = index[n];
        else if (keep.has(b)) { const np = remap[ps.parents[b]] !== undefined ? remap[ps.parents[b]] : -1; remap[b] = sk.parents.length;
          sk.parents.push(np); sk.names.push(n); sk.bindWorld.push(ps.bindWorld[b]);
          const L = np < 0 ? ps.bindWorld[b] : SK.mul(SK.inv(sk.bindWorld[np]), ps.bindWorld[b]); sk.bindLocal.push(L); sk.offs.push([L[3], L[7], L[11]]); sk.lens.push(Math.hypot(L[3], L[7], L[11])); }
      });
      const base = body.P.length, groups = triGroups(body).concat(triGroups(part));
      for (const k of ['P', 'UV', 'C', 'N', 'recs']) body[k].push(...part[k]);
      body.T.push(...part.T.map(t => [t[0] + base, t[1] + base, t[2] + base, t[3]])); body.triGroup = groups;
      if (!/body/i.test(body.name) && /_face/i.test(body.name + ' ' + part.name)) body.name = body.name.split('_').slice(0, 2).join('_') + '_head';
      sk.weights.push(...ps.weights.map(ws => ws.map(([b, w]) => [remap[b] !== undefined ? remap[b] : 0, w])));
    }
    return meshes.filter(m => !merged.has(m));
  }
  // one pack, or several (body + hair + ...) combined into one character; each keeps its own bytes for saving
  function parseMany(files) {
    const packs = files.map(f => ({ name: f.name, data: f.bytes.slice() })), textures = [], texIndex = {}, materials = [];
    let meshes = [], allE = [];
    packs.forEach((pk, k) => {
      const d = pk.data, E = entries(d); pk.entries = E; allE = allE.concat(E);
      for (const e of E) if (/\.uvr$/i.test(e.name)) {
        if (texIndex[e.name] === undefined) {
          const t = decodeUvr(d, e.offset, e.size); texIndex[e.name] = textures.length;
          textures.push({ name: e.name.replace(/\.uvr$/i, ''), width: t.width, height: t.height, rgba: t.rgba, uvr: true, info: t.info, copies: [] });
        }
        textures[texIndex[e.name]].copies.push(Object.assign({ pack: k }, e));
      }
      for (const e of E) if (/\.uno$/i.test(e.name)) {
        const ua = E.find(x => x.dir === e.dir && /\.una$/i.test(x.name));
        const m = uno(d, e.offset, e.name.replace(/\.uno$/i, ''), ua ? una(d, ua.offset) : null);
        m.recs.forEach(rs => rs.forEach(r => { r.pack = k; }));
        const base = materials.length;
        m.matTex.forEach((t, i) => materials.push({ texture: texIndex[m.texNames[t]] !== undefined ? texIndex[m.texNames[t]] : -1, name: `${m.name} mat${i}`, texName: m.texNames[t] }));
        m.T.forEach(t => { t[3] += base; });
        meshes.push(m);
      }
    });
    for (const m of meshes) { m.triGroup = triGroups(m); m.skin.rig = m.skin; }
    meshes = splitExpressions(merge(meshes), materials);
    for (const m of meshes) { m.space = 'world'; computeNormals(m, NJ_CREASE_DEG); snapshot(m); }   // K-On!: no normals in the files
    return { fmdx: true, packs, data: packs[0].data, le: true, platform: 6, chunks: [{ tag: 'FMDX' }], entries: allE, meshes, textures, materials };
  }
  const parse = bytes => parseMany([{ name: 'pack.bin', bytes }]);
  function write(p) {        // vertex positions / UVs and replaced textures go back into their packs -> [[name, bytes], ...]
    const outs = p.packs.map(pk => pk.data.slice()), views = outs.map(d => new DataView(d.buffer));
    for (const m of p.meshes) m.P.forEach((P, i) => {
      const O = m.orig, dP = neq(P, O.P[i]), dU = neq(m.UV[i], O.UV[i]); if (!dP && !dU) return;
      for (const r of m.recs[i]) {
        const v = views[r.pack || 0];
        if (dP && r.p >= 0) for (let k = 0; k < 3; k++) v.setFloat32(r.p + 4 * k, P[k], true);
        if (dU && r.uv >= 0) { v.setFloat32(r.uv, m.UV[i][0], true); v.setFloat32(r.uv + 4, m.UV[i][1] + 1, true); }
      }
    });
    for (const t of p.textures) if (t.dirty) for (const e of t.copies) encodeUvr(outs[e.pack || 0], e.offset, e.size, t.rgba);
    return p.packs.map((pk, k) => [pk.name, outs[k]]);
  }
  return { parse, parseMany, write, entries, decodeUvr, encodeUvr };
})();

G.CodeK = { boneNames, parseCam, parseDataBin, markerScene, NJ, SK, PLATFORM, WORLD_SCALE, DYN_SCALE, lzssDecompress, lzssCompress, loadBytes, parseLevel, writeLevel, parseTin, writeTin,
  parseGfx, writeGfx, parseCp2, decodeTexture, encodeTexture, layout, sniff, computeNormals, textureNames };
})(typeof globalThis !== 'undefined' ? globalThis : window);
