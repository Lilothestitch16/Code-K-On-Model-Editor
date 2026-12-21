// Code K-On! exporters: glTF / GLB / FBX (binary 7.4) / DAE / SMD / OBJ / BRRES (MDL0 v9) / PMX 2.0 + ZIP packer.
// pngEncode(rgba, w, h) -> Promise<Uint8Array> is supplied by the host (canvas in browsers).
(function (G) {
'use strict';
const enc = new TextEncoder();

// Game space is right-handed Y-up with clockwise fronts (GX): positions kept, triangles reversed to CCW.
// UV: texture row = 1 + v  ->  top-left origin (u, 1 + v).
const FPS = 30;
const convOf = () => [1, 1, 1];
function convMat(M, c, s) {
  const R = [0, 1, 2].map(i => [0, 1, 2].map(j => M[i * 4 + j] * c[i] * c[j]));
  return { R, t: [0, 1, 2].map(i => M[i * 4 + 3] * c[i] * s) };
}
function buildSkin(m, c, s, withClips = true) {
  const SK = G.CodeK.SK, sk = m.skin, nb = sk.parents.length;
  const x = { names: sk.parents.map((_, b) => m.name + '_' + (sk.names ? sk.names[b] : 'Bone' + String(b).padStart(2, '0'))), parents: sk.parents.slice(),
    bind_t: [], bind_q: [], bind_world: [], inv_bind: [], joints: [], weights: [], clips: [] };
  for (let b = 0; b < nb; b++) {
    const L = convMat(sk.bindLocal[b], c, s); x.bind_t.push(L.t); x.bind_q.push(SK.matToQuat(L.R));
    const Wc = convMat(sk.bindWorld[b], c, s), W = SK.m4(Wc.R, Wc.t); x.bind_world.push(W); x.inv_bind.push(SK.inv(W));
  }
  for (const ws of sk.weights || []) {        // n-bone weights (Ninja models)
    const j = [0, 0, 0, 0], w = [0, 0, 0, 0]; ws.slice(0, 4).forEach(([b, v], k) => { j[k] = b; w[k] = v; }); x.joints.push(j); x.weights.push(w);
  }
  for (const [p1, p2, b0, b1, w0, w1] of sk.sv || []) {
    if (b1 === 255 || !w1) { x.joints.push([b0, 0, 0, 0]); x.weights.push([1, 0, 0, 0]); }
    else { const tot = (w0 + w1) || 1; x.joints.push([b0, b1, 0, 0]); x.weights.push([w0 / tot, w1 / tot, 0, 0]); }
  }
  for (const clip of withClips ? sk.clips : []) {
    const T = [], Q = [];
    for (let fr = 0; fr < Math.max(1, clip.frames); fr++) {
      const L = SK.clipLocal(sk, clip, fr), tt = [], qq = [];
      for (let b = 0; b < nb; b++) {
        const cm = convMat(L[b], c, s); tt.push(cm.t); let q = SK.matToQuat(cm.R);
        if (Q.length && q.reduce((a, v, k) => a + v * Q[Q.length - 1][b][k], 0) < 0) q = q.map(v => -v);
        qq.push(q);
      }
      T.push(tt); Q.push(qq);
    }
    x.clips.push({ name: clip.name, frames: clip.frames, t: T, q: Q });
  }
  return x;
}
function build(scene) {
  const out = [], mats = new Map(), rigs = new Map();
  for (const m of scene.meshes) {
    if (!m.T.length || m.hidden) continue;
    const s = m.scale, c = convOf(m.space), x = { name: m.name, P: [], N: [], UV: [], C: [], groups: [], skin: null };
    m.P.forEach((p, i) => {
      x.P.push([p[0] * s * c[0], p[1] * s * c[1], p[2] * s * c[2]]);
      const n = m.N[i] || [0, 1, 0], l = Math.hypot(...n) || 1; x.N.push([n[0] / l * c[0], n[1] / l * c[1], n[2] / l * c[2]]);
      x.UV.push([m.UV[i][0], 1 + m.UV[i][1]]); x.C.push(m.C[i]);
    });
    if (m.skin && m.skin.bindWorld) {
      const key = m.skin.rig || m.skin, first = rigs.get(key);
      x.skin = buildSkin(m, c, s, !first);
      if (first) { x.skin.names = first.names; x.skin.clips = first.clips; } else rigs.set(key, x.skin);   // one rig, shared bones
      x.skin.rig = key;
    }
    const by = new Map();
    for (const [a, b, cc, mid] of m.T) { if (!by.has(mid)) by.set(mid, []); by.get(mid).push(a, cc, b); }
    for (const [mid, idx] of [...by.entries()].sort((a, b) => a[0] - b[0])) {
      const single = scene.materialSingle ? scene.materialSingle(mid) : false;
      const tex = scene.materialTexture(mid), name = 'mat' + String(mid).padStart(2, '0') + (single ? '_outline' : '');
      mats.set(mid, { name, texture: tex, id: mid, single }); x.groups.push({ name, tex, idx });
    }
    out.push(x);
  }
  return { meshes: out, mats: [...mats.values()].sort((a, b) => a.id - b.id) };
}
const texFile = (scene, ti) => 'textures/' + scene.textures[ti].name + '.png';
const usedTextures = (scene, mats) => [...new Set(mats.map(m => m.texture).filter(t => t !== null && t !== undefined))].sort((a, b) => a - b);

// ------------------------------------------------------------------ glTF
async function gltf(scene, png, binary) {
  const { meshes, mats } = build(scene);
  const chunks = []; let len = 0; const views = [], accs = [];
  const addView = (u8, target) => { const pad = (4 - len % 4) % 4; if (pad) { chunks.push(new Uint8Array(pad)); len += pad; }
    views.push(Object.assign({ buffer: 0, byteOffset: len, byteLength: u8.length }, target ? { target } : {})); chunks.push(u8); len += u8.length; return views.length - 1; };
  const addAcc = (view, componentType, count, type, extra) => { accs.push(Object.assign({ bufferView: view, componentType, count, type }, extra || {})); return accs.length - 1; };
  const f32 = a => new Uint8Array(new Float32Array(a).buffer);
  const gl = { asset: { version: '2.0', generator: 'Code K-On! Model Editor' }, scene: 0, scenes: [{ name: scene.name, nodes: [] }],
    nodes: [], meshes: [], materials: [], textures: [], images: [], samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 10497 }] };
  const files = [];
  const texIndex = new Map();
  for (const ti of usedTextures(scene, mats)) {
    const t = scene.textures[ti], p = await png(t.rgba, t.width, t.height);
    if (binary) gl.images.push({ name: t.name, mimeType: 'image/png', bufferView: addView(p) });
    else { gl.images.push({ name: t.name, uri: texFile(scene, ti) }); files.push([texFile(scene, ti), p]); }
    gl.textures.push({ sampler: 0, source: gl.images.length - 1, name: t.name }); texIndex.set(ti, gl.textures.length - 1);
  }
  const matIndex = new Map(), animMap = new Map(), glRigs = new Map();
  for (const mt of mats) {
    const pbr = { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1 };
    if (texIndex.has(mt.texture)) pbr.baseColorTexture = { index: texIndex.get(mt.texture) };
    let mode = { alphaMode: 'OPAQUE' };
    if (mt.texture != null) {
      const a = scene.textures[mt.texture].rgba; let soft = 0, mn = 255;
      for (let i = 3; i < a.length; i += 4) { if (a[i] > 16 && a[i] < 240) soft++; if (a[i] < mn) mn = a[i]; }
      if (soft > a.length / 4 * 0.05) mode = { alphaMode: 'BLEND' }; else if (mn < 128) mode = { alphaMode: 'MASK', alphaCutoff: 0.5 };
    }
    gl.materials.push(Object.assign({ name: mt.name, pbrMetallicRoughness: pbr, doubleSided: !(mt.single || scene.cull !== false) }, mode));
    matIndex.set(mt.name, gl.materials.length - 1);
  }
  for (const x of meshes) {
    const n = x.P.length, mn = [0, 1, 2].map(i => Math.min(...x.P.map(p => p[i]))), mx = [0, 1, 2].map(i => Math.max(...x.P.map(p => p[i])));
    const pa = addAcc(addView(f32(x.P.flat()), 34962), 5126, n, 'VEC3', { min: mn, max: mx });
    const na = addAcc(addView(f32(x.N.flat()), 34962), 5126, n, 'VEC3');
    const ta = addAcc(addView(f32(x.UV.flat()), 34962), 5126, n, 'VEC2');
    const ca = addAcc(addView(new Uint8Array(x.C.flatMap(c => [c[0], c[1], c[2], 255])), 34962), 5121, n, 'VEC4', { normalized: true });
    const ga = addAcc(addView(f32(x.C.map(c => c[3] / 255)), 34962), 5126, n, 'SCALAR');   // raw game alpha (not opacity)
    const attrs = { POSITION: pa, NORMAL: na, TEXCOORD_0: ta, COLOR_0: ca, _GAME_ALPHA: ga };
    if (x.skin) {
      attrs.JOINTS_0 = addAcc(addView(new Uint8Array(new Uint16Array(x.skin.joints.flat()).buffer), 34962), 5123, n, 'VEC4');
      attrs.WEIGHTS_0 = addAcc(addView(f32(x.skin.weights.flat()), 34962), 5126, n, 'VEC4');
    }
    const prims = x.groups.map(g => ({ attributes: Object.assign({}, attrs),
      indices: addAcc(addView(new Uint8Array(new Uint32Array(g.idx).buffer), 34963), 5125, g.idx.length, 'SCALAR'), material: matIndex.get(g.name) }));
    gl.meshes.push({ name: x.name, primitives: prims });
    if (x.skin && glRigs.has(x.skin.rig)) {        // shares an already-written rig
      gl.nodes.push({ name: x.name, mesh: gl.meshes.length - 1, skin: glRigs.get(x.skin.rig) }); gl.scenes[0].nodes.push(gl.nodes.length - 1);
    } else if (x.skin) {
      const sk = x.skin, base = gl.nodes.length;
      sk.names.forEach((nm, b) => gl.nodes.push({ name: nm, translation: sk.bind_t[b], rotation: sk.bind_q[b] }));
      sk.parents.forEach((p, b) => { if (p >= 0) (gl.nodes[base + p].children = gl.nodes[base + p].children || []).push(base + b); });
      const roots = sk.parents.map((p, b) => p < 0 ? base + b : -1).filter(v => v >= 0);
      const ibm = f32(sk.inv_bind.flatMap(M => [0, 1, 2, 3].flatMap(c => [0, 1, 2, 3].map(r => M[r * 4 + c]))));
      (gl.skins = gl.skins || []).push({ name: x.name + '_skin', joints: sk.names.map((_, b) => base + b), skeleton: roots[0], inverseBindMatrices: addAcc(addView(ibm), 5126, sk.names.length, 'MAT4') });
      gl.nodes.push({ name: x.name, mesh: gl.meshes.length - 1, skin: gl.skins.length - 1 });
      gl.scenes[0].nodes.push(...roots, gl.nodes.length - 1); glRigs.set(sk.rig, gl.skins.length - 1);
      for (const clip of sk.clips) {
        if (!animMap.has(clip.name)) animMap.set(clip.name, { name: clip.name, samplers: [], channels: [] });
        const an = animMap.get(clip.name), nf = clip.t.length, times = Array.from({ length: nf }, (_, f) => f / FPS);
        const ta2 = addAcc(addView(f32(times)), 5126, nf, 'SCALAR', { min: [times[0]], max: [times[nf - 1]] });
        sk.names.forEach((_, b) => {
          for (const [path, data, typ] of [['translation', clip.t.map(fr => fr[b]), 'VEC3'], ['rotation', clip.q.map(fr => fr[b]), 'VEC4']]) {
            an.samplers.push({ input: ta2, output: addAcc(addView(f32(data.flat())), 5126, nf, typ), interpolation: 'LINEAR' });
            an.channels.push({ sampler: an.samplers.length - 1, target: { node: base + b, path } });
          }
        });
      }
    } else { gl.nodes.push({ name: x.name, mesh: gl.meshes.length - 1 }); gl.scenes[0].nodes.push(gl.nodes.length - 1); }
  }
  if (animMap.size) gl.animations = [...animMap.values()];
  const hasTex = gl.textures.length > 0;   // read before 'textures' may be deleted (untextured scenes)
  for (const k of ['textures', 'images', 'materials', 'samplers']) if (!gl[k].length || (k === 'samplers' && !hasTex)) delete gl[k];
  const pad = (4 - len % 4) % 4; if (pad) { chunks.push(new Uint8Array(pad)); len += pad; }
  const bin = concat(chunks);
  gl.bufferViews = views; gl.accessors = accs;
  if (binary) {
    gl.buffers = [{ byteLength: bin.length }];
    let js = enc.encode(JSON.stringify(gl)); const jp = (4 - js.length % 4) % 4;
    js = concat([js, enc.encode(' '.repeat(jp))]);
    const head = new DataView(new ArrayBuffer(20));
    head.setUint32(0, 0x46546C67, true); head.setUint32(4, 2, true); head.setUint32(8, 12 + 8 + js.length + 8 + bin.length, true);
    head.setUint32(12, js.length, true); head.setUint32(16, 0x4E4F534A, true);
    const bh = new DataView(new ArrayBuffer(8)); bh.setUint32(0, bin.length, true); bh.setUint32(4, 0x004E4942, true);
    return [[scene.name + '.glb', concat([new Uint8Array(head.buffer), js, new Uint8Array(bh.buffer), bin])]];
  }
  gl.buffers = [{ byteLength: bin.length, uri: scene.name + '.bin' }];
  return [[scene.name + '.gltf', enc.encode(JSON.stringify(gl, null, 1))], [scene.name + '.bin', bin], ...files];
}

// ------------------------------------------------------------------ OBJ
async function obj(scene, png) {
  const { meshes, mats } = build(scene); const L = ['# Code K-On! export', 'mtllib ' + scene.name + '.mtl'], M = [];
  for (const mt of mats) { M.push('newmtl ' + mt.name, 'Kd 1 1 1', 'd 1'); if (mt.texture != null) M.push('map_Kd ' + texFile(scene, mt.texture), 'map_d ' + texFile(scene, mt.texture)); M.push(''); }
  let vo = 1;
  for (const x of meshes) {
    L.push('o ' + x.name);
    x.P.forEach((p, i) => L.push(`v ${p.map(v => v.toFixed(6)).join(' ')} ${x.C[i].slice(0, 3).map(c => (c / 255).toFixed(4)).join(' ')}`));
    x.UV.forEach(t => L.push(`vt ${t[0].toFixed(6)} ${(1 - t[1]).toFixed(6)}`));
    x.N.forEach(n => L.push(`vn ${n.map(v => v.toFixed(6)).join(' ')}`));
    for (const g of x.groups) { L.push('usemtl ' + g.name); for (let i = 0; i < g.idx.length; i += 3) { const f = [0, 1, 2].map(k => g.idx[i + k] + vo); L.push('f ' + f.map(v => `${v}/${v}/${v}`).join(' ')); } }
    vo += x.P.length;
  }
  return [[scene.name + '.obj', enc.encode(L.join('\n') + '\n')], [scene.name + '.mtl', enc.encode(M.join('\n'))], ...await texFiles(scene, mats, png)];
}
async function texFiles(scene, mats, png) {
  const r = []; for (const ti of usedTextures(scene, mats)) { const t = scene.textures[ti]; r.push([texFile(scene, ti), await png(t.rgba, t.width, t.height)]); } return r;
}

// ------------------------------------------------------------------ DAE
const rowMat = M => M.map(v => +v.toPrecision(7)).join(' ');   // 4x4 row-major
const localMat = (t, q) => { const SK = G.CodeK.SK; return SK.m4(SK.qmat(q[0], q[1], q[2], q[3]), t); };

// clip of x that plays with the main rig's clip `name`: same name, or the same action after the object's own
// prefix (WEAPON_WINGS_Flight_Begin goes with AELITA_Flight_Begin); null = hold the bind pose
function matchClip(x, name) {
  let c = x.skin.clips.find(c => c.name === name); if (c) return c;
  return x.skin.clips.find(c => c.name.startsWith(x.name + '_') && name.endsWith('_' + c.name.slice(x.name.length + 1))) || null;
}
const clipLocal = (sk, clip, f, b) => clip ? localMat(clip.t[Math.min(f, clip.t.length - 1)][b], clip.q[Math.min(f, clip.t.length - 1)][b]) : localMat(sk.bind_t[b], sk.bind_q[b]);
async function dae(scene, png) {
  const { meshes, mats } = build(scene); const fl = a => a.map(v => (+v).toFixed(6)).join(' ');
  const esc = s => String(s).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]);
  const L = ['<?xml version="1.0" encoding="utf-8"?>', '<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">',
    '<asset><contributor><authoring_tool>Code K-On! Model Editor</authoring_tool></contributor><unit name="meter" meter="1"/><up_axis>Y_UP</up_axis></asset>', '<library_images>'];
  for (const ti of usedTextures(scene, mats)) { const n = scene.textures[ti].name; L.push(`<image id="img_${n}" name="${n}"><init_from>${texFile(scene, ti)}</init_from></image>`); }
  L.push('</library_images><library_effects>');
  for (const mt of mats) {
    L.push(`<effect id="fx_${mt.name}"><profile_COMMON>`); let diff = '<color>1 1 1 1</color>';
    if (mt.texture != null) { const n = scene.textures[mt.texture].name;
      L.push(`<newparam sid="${n}-surface"><surface type="2D"><init_from>img_${n}</init_from></surface></newparam><newparam sid="${n}-sampler"><sampler2D><source>${n}-surface</source></sampler2D></newparam>`);
      diff = `<texture texture="${n}-sampler" texcoord="UVMap"/>`; }
    L.push(`<technique sid="common"><lambert><diffuse>${diff}</diffuse></lambert></technique></profile_COMMON></effect>`);
  }
  L.push('</library_effects><library_materials>');
  for (const mt of mats) L.push(`<material id="${mt.name}" name="${mt.name}"><instance_effect url="#fx_${mt.name}"/></material>`);
  L.push('</library_materials><library_geometries>');
  meshes.forEach((x, gi) => {
    const g = 'geom' + gi, n = x.P.length; L.push(`<geometry id="${g}" name="${esc(x.name)}"><mesh>`);
    for (const [sid, data, stride, names] of [['pos', x.P, 3, 'XYZ'], ['nrm', x.N, 3, 'XYZ'], ['uv', x.UV.map(t => [t[0], 1 - t[1]]), 2, 'ST'], ['col', x.C.map(c => [c[0] / 255, c[1] / 255, c[2] / 255, 1]), 4, 'RGBA']]) {
      const flat = data.flat();
      L.push(`<source id="${g}-${sid}"><float_array id="${g}-${sid}-a" count="${flat.length}">${fl(flat)}</float_array><technique_common><accessor source="#${g}-${sid}-a" count="${n}" stride="${stride}">${[...names].map(c => `<param name="${c}" type="float"/>`).join('')}</accessor></technique_common></source>`);
    }
    L.push(`<vertices id="${g}-v"><input semantic="POSITION" source="#${g}-pos"/></vertices>`);
    for (const gr of x.groups) L.push(`<triangles material="${gr.name}" count="${gr.idx.length / 3}"><input semantic="VERTEX" source="#${g}-v" offset="0"/><input semantic="NORMAL" source="#${g}-nrm" offset="0"/><input semantic="TEXCOORD" source="#${g}-uv" offset="0" set="0"/><input semantic="COLOR" source="#${g}-col" offset="0" set="0"/><p>${gr.idx.join(' ')}</p></triangles>`);
    L.push('</mesh></geometry>');
  });
  L.push('</library_geometries>');
  const skinned = meshes.map((x, gi) => [gi, x]).filter(([, x]) => x.skin);
  const rigGi = new Map(); for (const [gi, x] of skinned) if (!rigGi.has(x.skin.rig)) rigGi.set(x.skin.rig, gi);   // joints written once per rig
  if (skinned.length) {
    L.push('<library_controllers>');
    for (const [gi, x] of skinned) {
      const sk = x.skin, nb = sk.names.length, c = 'ctrl' + gi, jn = sk.names.map((_, b) => `J${rigGi.get(sk.rig)}_${b}`);
      const wts = [], vc = [], vv = [];
      sk.joints.forEach((j, v) => { let k = 0; j.forEach((jj, q) => { const w = sk.weights[v][q]; if (w > 0) { vv.push(jj, wts.length); wts.push(w); k++; } }); vc.push(k); });
      L.push(`<controller id="${c}" name="${esc(x.name)}_skin"><skin source="#geom${gi}"><bind_shape_matrix>1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1</bind_shape_matrix>`);
      L.push(`<source id="${c}-j"><Name_array id="${c}-j-a" count="${nb}">${jn.join(' ')}</Name_array><technique_common><accessor source="#${c}-j-a" count="${nb}" stride="1"><param name="JOINT" type="name"/></accessor></technique_common></source>`);
      L.push(`<source id="${c}-ib"><float_array id="${c}-ib-a" count="${nb * 16}">${sk.inv_bind.map(rowMat).join(' ')}</float_array><technique_common><accessor source="#${c}-ib-a" count="${nb}" stride="16"><param name="TRANSFORM" type="float4x4"/></accessor></technique_common></source>`);
      L.push(`<source id="${c}-w"><float_array id="${c}-w-a" count="${wts.length}">${wts.map(w => w.toFixed(6)).join(' ')}</float_array><technique_common><accessor source="#${c}-w-a" count="${wts.length}" stride="1"><param name="WEIGHT" type="float"/></accessor></technique_common></source>`);
      L.push(`<joints><input semantic="JOINT" source="#${c}-j"/><input semantic="INV_BIND_MATRIX" source="#${c}-ib"/></joints>`);
      L.push(`<vertex_weights count="${vc.length}"><input semantic="JOINT" source="#${c}-j" offset="0"/><input semantic="WEIGHT" source="#${c}-w" offset="1"/><vcount>${vc.join(' ')}</vcount><v>${vv.join(' ')}</v></vertex_weights></skin></controller>`);
    }
    L.push('</library_controllers><library_animations>');
    const ranges = []; let t0 = 0;
    const main = skinned.reduce((a, b) => b[1].skin.clips.length > a[1].skin.clips.length ? b : a)[1];
    main.skin.clips.forEach((clip0, ci) => {
      const nf = clip0.t.length, times = Array.from({ length: nf }, (_, f) => t0 + f / FPS), ids = [];
      for (const [gi, x] of skinned) {
        if (rigGi.get(x.skin.rig) !== gi) continue;
        const clip = matchClip(x, clip0.name);
        x.skin.names.forEach((_, b) => {
          const id = `a${ci}_${gi}_${b}`; ids.push(id);
          L.push(`<animation id="${id}"><source id="${id}-in"><float_array id="${id}-in-a" count="${nf}">${times.map(t => t.toFixed(6)).join(' ')}</float_array><technique_common><accessor source="#${id}-in-a" count="${nf}" stride="1"><param name="TIME" type="float"/></accessor></technique_common></source>`);
          L.push(`<source id="${id}-out"><float_array id="${id}-out-a" count="${nf * 16}">${Array.from({ length: nf }, (_, f) => rowMat(clipLocal(x.skin, clip, f, b))).join(' ')}</float_array><technique_common><accessor source="#${id}-out-a" count="${nf}" stride="16"><param name="TRANSFORM" type="float4x4"/></accessor></technique_common></source>`);
          L.push(`<source id="${id}-int"><Name_array id="${id}-int-a" count="${nf}">${Array(nf).fill('LINEAR').join(' ')}</Name_array><technique_common><accessor source="#${id}-int-a" count="${nf}" stride="1"><param name="INTERPOLATION" type="name"/></accessor></technique_common></source>`);
          L.push(`<sampler id="${id}-s"><input semantic="INPUT" source="#${id}-in"/><input semantic="OUTPUT" source="#${id}-out"/><input semantic="INTERPOLATION" source="#${id}-int"/></sampler><channel source="#${id}-s" target="J${gi}_${b}/transform"/></animation>`);
        });
      }
      ranges.push([clip0.name, t0, times[nf - 1], ids]); t0 = times[nf - 1] + 1 / FPS;
    });
    L.push('</library_animations><library_animation_clips>');
    for (const [nm, a0, a1, ids] of ranges) L.push(`<animation_clip id="clip_${esc(nm)}" name="${esc(nm)}" start="${a0.toFixed(6)}" end="${a1.toFixed(6)}">${ids.map(i => `<instance_animation url="#${i}"/>`).join('')}</animation_clip>`);
    L.push('</library_animation_clips>');
  }
  L.push(`<library_visual_scenes><visual_scene id="Scene" name="${esc(scene.name)}">`);
  const jointXml = (gi, sk, b) => `<node id="J${gi}_${b}" sid="J${gi}_${b}" name="${esc(sk.names[b])}" type="JOINT"><matrix sid="transform">${rowMat(localMat(sk.bind_t[b], sk.bind_q[b]))}</matrix>${sk.parents.map((p, c) => p === b ? jointXml(gi, sk, c) : '').join('')}</node>`;
  meshes.forEach((x, gi) => {
    const bind = '<bind_material><technique_common>' + x.groups.map(gr => `<instance_material symbol="${gr.name}" target="#${gr.name}"><bind_vertex_input semantic="UVMap" input_semantic="TEXCOORD" input_set="0"/></instance_material>`).join('') + '</technique_common></bind_material>';
    if (x.skin) {
      const roots = x.skin.parents.map((p, b) => p < 0 ? b : -1).filter(b => b >= 0), rg = rigGi.get(x.skin.rig);
      if (rg === gi) roots.forEach(r => L.push(jointXml(gi, x.skin, r)));
      L.push(`<node id="node${gi}" name="${esc(x.name)}" type="NODE"><instance_controller url="#ctrl${gi}">${roots.map(r => `<skeleton>#J${rg}_${r}</skeleton>`).join('')}${bind}</instance_controller></node>`);
    } else L.push(`<node id="node${gi}" name="${esc(x.name)}" type="NODE"><instance_geometry url="#geom${gi}">${bind}</instance_geometry></node>`);
  });
  L.push('</visual_scene></library_visual_scenes><scene><instance_visual_scene url="#Scene"/></scene></COLLADA>');
  return [[scene.name + '.dae', enc.encode(L.join('\n'))], ...await texFiles(scene, mats, png)];
}

// ------------------------------------------------------------------ SMD (Z-up, centimetres; skeleton + weights; one file per clip)
function smdEuler(M) {   // 4x4 -> (rx, ry, rz) radians, matrix = Rz*Ry*Rx
  const b = Math.asin(Math.max(-1, Math.min(1, -M[8])));
  return Math.abs(M[8]) < 0.999999 ? [Math.atan2(M[9], M[10]), b, Math.atan2(M[4], M[0])] : [Math.atan2(-M[6], M[5]), b, 0];
}
async function smd(scene, png) {
  const SK = G.CodeK.SK, { meshes, mats } = build(scene), S = 100;
  const A = [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1];
  const nodes = [['root', -1]], base = {};
  const rigBase = new Map(), rigFirst = new Set();
  meshes.forEach((x, gi) => { if (!x.skin) return;
    if (rigBase.has(x.skin.rig)) { base[gi] = rigBase.get(x.skin.rig); return; }        // shares an earlier mesh's bones
    base[gi] = nodes.length; rigBase.set(x.skin.rig, base[gi]); rigFirst.add(gi);
    x.skin.names.forEach((nm, b) => { const p = x.skin.parents[b]; nodes.push([nm, p >= 0 ? base[gi] + p : 0]); }); });
  const boneLine = (i, M) => { const [rx, ry, rz] = smdEuler(M); return `${i} ${(M[3] * S).toFixed(6)} ${(M[7] * S).toFixed(6)} ${(M[11] * S).toFixed(6)} ${rx.toFixed(6)} ${ry.toFixed(6)} ${rz.toFixed(6)}`; };
  const frameLines = get => { const o = ['0 0 0 0 0 0 0']; meshes.forEach((x, gi) => { if (!x.skin || !rigFirst.has(gi)) return; x.skin.parents.forEach((p, b) => { let M = get(x.skin, b); if (p < 0) M = SK.mul(A, M); o.push(boneLine(base[gi] + b, M)); }); }); return o; };
  const head = ['version 1', 'nodes', ...nodes.map(([n, p], i) => `${i} "${n}" ${p}`), 'end'];
  const L = [...head, 'skeleton', 'time 0', ...frameLines((sk, b) => localMat(sk.bind_t[b], sk.bind_q[b])), 'end', 'triangles'];
  meshes.forEach((x, gi) => {
    for (const g of x.groups) {
      const tn = g.tex != null ? scene.textures[g.tex].name + '.png' : g.name;
      for (let i = 0; i < g.idx.length; i += 3) {
        L.push(tn);
        for (const k of g.idx.slice(i, i + 3)) {
          const p = x.P[k], n = x.N[k], t = x.UV[k];
          let line = `0 ${(p[0] * S).toFixed(6)} ${(-p[2] * S).toFixed(6)} ${(p[1] * S).toFixed(6)} ${n[0].toFixed(6)} ${(-n[2]).toFixed(6)} ${n[1].toFixed(6)} ${t[0].toFixed(6)} ${(1 - t[1]).toFixed(6)}`;
          if (x.skin) { const links = x.skin.joints[k].map((j, q) => [base[gi] + j, x.skin.weights[k][q]]).filter(l => l[1] > 0); line += ` ${links.length} ` + links.map(l => `${l[0]} ${l[1].toFixed(6)}`).join(' '); }
          L.push(line);
        }
      }
    }
  });
  L.push('end');
  const out = [[scene.name + '.smd', enc.encode(L.join('\n') + '\n')]];
  const rigs = meshes.filter(x => x.skin), sk0 = rigs.length ? rigs.reduce((a, b) => b.skin.clips.length > a.skin.clips.length ? b : a) : null;
  if (sk0) sk0.skin.clips.forEach(clip => {
    const a_ = [...head, 'skeleton'], match = new Map(rigs.map(x => [x.skin, matchClip(x, clip.name)]));
    for (let f = 0; f < clip.t.length; f++) { a_.push('time ' + f); a_.push(...frameLines((sk, b) => clipLocal(sk, match.get(sk), f, b))); }
    a_.push('end'); out.push([`${scene.name}_${clip.name}.smd`, enc.encode(a_.join('\n') + '\n')]);
  });
  const tex = (await texFiles(scene, mats, png)).map(([n, d]) => [n.replace('textures/', ''), d]);
  return [...out, ...tex];
}

// ------------------------------------------------------------------ FBX binary 7.4
const KT = 46186158000n;
function eulerXYZ(q) {   // -> FBX XYZ degrees (matrix = Rz*Ry*Rx)
  const m = G.CodeK.SK.qmat(q[0], q[1], q[2], q[3]), b = Math.asin(Math.max(-1, Math.min(1, -m[2][0])));
  const r = Math.abs(m[2][0]) < 0.999999 ? [Math.atan2(m[2][1], m[2][2]), b, Math.atan2(m[1][0], m[0][0])] : [Math.atan2(-m[1][2], m[1][1]), b, 0];
  return r.map(v => v * 180 / Math.PI);
}
function N(name, props, children) { return { name, props: props || [], children: children || [] }; }
function fbxProp(v) {
  if (v && v.t) {   // typed array {t:'d'|'i'|'f'|'l', a:[...]}
    const n = v.a.length, sz = (v.t === 'd' || v.t === 'l') ? 8 : 4, b = new DataView(new ArrayBuffer(13 + n * sz));
    b.setUint8(0, v.t.charCodeAt(0)); b.setUint32(1, n, true); b.setUint32(5, 0, true); b.setUint32(9, n * sz, true);
    v.a.forEach((x, i) => {
      if (v.t === 'd') b.setFloat64(13 + i * 8, x, true); else if (v.t === 'f') b.setFloat32(13 + i * 4, x, true);
      else if (v.t === 'l') b.setBigInt64(13 + i * 8, BigInt(x), true); else b.setInt32(13 + i * 4, x, true);
    });
    return new Uint8Array(b.buffer);
  }
  if (typeof v === 'boolean') return new Uint8Array([67, v ? 1 : 0]);
  if (typeof v === 'number' && Number.isInteger(v) && !Object.is(v, -0) && v._f === undefined) {
    if (v >= -2147483648 && v < 2147483648) { const b = new DataView(new ArrayBuffer(5)); b.setUint8(0, 73); b.setInt32(1, v, true); return new Uint8Array(b.buffer); }
    const b = new DataView(new ArrayBuffer(9)); b.setUint8(0, 76); b.setBigInt64(1, BigInt(v), true); return new Uint8Array(b.buffer);
  }
  if (typeof v === 'number' || (v && v.f !== undefined)) { const x = typeof v === 'number' ? v : v.f; const b = new DataView(new ArrayBuffer(9)); b.setUint8(0, 68); b.setFloat64(1, x, true); return new Uint8Array(b.buffer); }
  if (typeof v === 'bigint') { const b = new DataView(new ArrayBuffer(9)); b.setUint8(0, 76); b.setBigInt64(1, v, true); return new Uint8Array(b.buffer); }
  if (v instanceof Uint8Array) { const b = new Uint8Array(5 + v.length); b[0] = 82; new DataView(b.buffer).setUint32(1, v.length, true); b.set(v, 5); return b; }
  const s = typeof v === 'string' ? enc.encode(v).length !== v.length ? enc.encode(v) : Uint8Array.from(v, c => c.charCodeAt(0) & 255) : enc.encode(String(v));
  const b = new Uint8Array(5 + s.length); b[0] = 83; new DataView(b.buffer).setUint32(1, s.length, true); b.set(s, 5); return b;
}
const F = x => ({ f: x });   // force double
function fbxNode(n, base) {
  const props = concat(n.props.map(fbxProp)), name = enc.encode(n.name), hdr = 13 + name.length;
  const parts = [props]; let cur = base + hdr + props.length;
  if (n.children.length) { for (const c of n.children) { const b = fbxNode(c, cur); parts.push(b); cur += b.length; } parts.push(new Uint8Array(13)); }
  const body = concat(parts), out = new Uint8Array(hdr + body.length), dv = new DataView(out.buffer);
  dv.setUint32(0, base + out.length, true); dv.setUint32(4, n.props.length, true); dv.setUint32(8, props.length, true); out[12] = name.length;
  out.set(name, 13); out.set(body, hdr); return out;
}
const P70 = (name, type, label, flags, ...vals) => N('P', [name, type, label, flags, ...vals]);
async function fbx(scene, png) {
  const { meshes, mats } = build(scene); let uid = 1000000; const id = () => BigInt(++uid);
  const objs = [], conns = []; const counts = { Model: 0, Geometry: 0, Material: 0, Texture: 0, Video: 0 };
  const texIds = new Map(), matIds = new Map(), SEP = '\x00\x01', skinned = [];
  for (const ti of usedTextures(scene, mats)) {
    const t = scene.textures[ti], fn = texFile(scene, ti), data = await png(t.rgba, t.width, t.height);
    const vid = id(), tid = id();
    objs.push(N('Video', [vid, t.name + SEP + 'Video', 'Clip'], [N('Type', ['Clip']), N('Properties70', [], [P70('Path', 'KString', 'XRefUrl', '', fn)]),
      N('UseMipMap', [0]), N('Filename', [fn]), N('RelativeFilename', [fn]), N('Content', [data])]));
    objs.push(N('Texture', [tid, t.name + SEP + 'Texture', ''], [N('Type', ['TextureVideoClip']), N('Version', [202]), N('TextureName', [t.name + SEP + 'Texture']),
      N('Properties70', [], [P70('UseMaterial', 'bool', '', '', 1)]), N('Media', [t.name + SEP + 'Video']), N('FileName', [fn]), N('RelativeFilename', [fn]),
      N('ModelUVTranslation', [F(0), F(0)]), N('ModelUVScaling', [F(1), F(1)]), N('Texture_Alpha_Source', ['None']), N('Cropping', [0, 0, 0, 0])]));
    conns.push(N('C', ['OO', vid, tid])); texIds.set(ti, tid); counts.Video++; counts.Texture++;
  }
  for (const mt of mats) {
    const mid = id();
    objs.push(N('Material', [mid, mt.name + SEP + 'Material', ''], [N('Version', [102]), N('ShadingModel', ['lambert']), N('MultiLayer', [0]),
      N('Properties70', [], [P70('DiffuseColor', 'Color', '', 'A', F(1), F(1), F(1)), P70('DiffuseFactor', 'Number', '', 'A', F(1))])]));
    matIds.set(mt.name, mid); counts.Material++;
    if (texIds.has(mt.texture)) conns.push(N('C', ['OP', texIds.get(mt.texture), mid, 'DiffuseColor']));
  }
  for (const x of meshes) {
    const gid = id(), mid = id(), poly = [], pmat = [];
    x.groups.forEach((g, gi) => { for (let i = 0; i < g.idx.length; i += 3) { poly.push(g.idx[i], g.idx[i + 1], -g.idx[i + 2] - 1); pmat.push(gi); } });
    const pv = poly.map(i => i >= 0 ? i : -i - 1);
    const layer = (nm, name, map, ref, key, arr) => N(nm, [0], [N('Version', [101]), N('Name', [name]), N('MappingInformationType', [map]), N('ReferenceInformationType', [ref]), N(key, [arr])]);
    objs.push(N('Geometry', [gid, x.name + SEP + 'Geometry', 'Mesh'], [N('Properties70'), N('GeometryVersion', [124]),
      N('Vertices', [{ t: 'd', a: x.P.flat() }]), N('PolygonVertexIndex', [{ t: 'i', a: poly }]),
      layer('LayerElementNormal', '', 'ByPolygonVertex', 'Direct', 'Normals', { t: 'd', a: pv.flatMap(i => x.N[i]) }),
      layer('LayerElementColor', 'Col', 'ByPolygonVertex', 'Direct', 'Colors', { t: 'd', a: pv.flatMap(i => [x.C[i][0] / 255, x.C[i][1] / 255, x.C[i][2] / 255, 1]) }),
      layer('LayerElementUV', 'UVMap', 'ByPolygonVertex', 'Direct', 'UV', { t: 'd', a: pv.flatMap(i => [x.UV[i][0], 1 - x.UV[i][1]]) }),
      layer('LayerElementMaterial', '', 'ByPolygon', 'IndexToDirect', 'Materials', { t: 'i', a: pmat }),
      N('Layer', [0], [N('Version', [100]), ...['LayerElementNormal', 'LayerElementColor', 'LayerElementUV', 'LayerElementMaterial'].map(t => N('LayerElement', [], [N('Type', [t]), N('TypedIndex', [0])]))])]));
    objs.push(N('Model', [mid, x.name + SEP + 'Model', 'Mesh'], [N('Version', [232]), N('Properties70', [], [P70('Lcl Scaling', 'Lcl Scaling', '', 'A', F(1), F(1), F(1))]),
      N('Shading', [true]), N('Culling', [scene.cull !== false ? 'CullingOnCW' : 'CullingOff'])]));
    conns.push(N('C', ['OO', mid, 0n]), N('C', ['OO', gid, mid]));
    for (const g of x.groups) conns.push(N('C', ['OO', matIds.get(g.name), mid]));
    counts.Model++; counts.Geometry++;
    if (x.skin) skinned.push([x, gid, mid]);
  }
  Object.assign(counts, { NodeAttribute: 0, Deformer: 0, Pose: 0, AnimationStack: 0, AnimationLayer: 0, AnimationCurveNode: 0, AnimationCurve: 0 });
  const stacks = new Map(), m16 = M => [0, 1, 2, 3].flatMap(c => [0, 1, 2, 3].map(r => M[r * 4 + c]));
  const rigBones = new Map();
  for (const [x, gid, mid] of skinned) {
    const sk = x.skin, nb = sk.names.length, shared = rigBones.has(sk.rig), boneIds = shared ? rigBones.get(sk.rig) : [];
    for (let b = 0; b < (shared ? 0 : nb); b++) {
      const aid = id(), bid = id(); boneIds.push(bid);
      objs.push(N('NodeAttribute', [aid, sk.names[b] + SEP + 'NodeAttribute', 'LimbNode'], [N('Properties70', [], [P70('Size', 'double', 'Number', '', F(10))]), N('TypeFlags', ['Skeleton'])]));
      objs.push(N('Model', [bid, sk.names[b] + SEP + 'Model', 'LimbNode'], [N('Version', [232]), N('Properties70', [], [
        P70('Lcl Translation', 'Lcl Translation', '', 'A', ...sk.bind_t[b].map(F)), P70('Lcl Rotation', 'Lcl Rotation', '', 'A', ...eulerXYZ(sk.bind_q[b]).map(F)),
        P70('Lcl Scaling', 'Lcl Scaling', '', 'A', F(1), F(1), F(1))]), N('Shading', [true]), N('Culling', ['CullingOff'])]));
      conns.push(N('C', ['OO', aid, bid])); counts.NodeAttribute++; counts.Model++;
    }
    if (!shared) { sk.parents.forEach((p, b) => conns.push(N('C', ['OO', boneIds[b], p >= 0 ? boneIds[p] : 0n]))); rigBones.set(sk.rig, boneIds); }
    const skid = id(); objs.push(N('Deformer', [skid, x.name + SEP + 'Deformer', 'Skin'], [N('Version', [101]), N('Link_DeformAcuracy', [F(50)])]));
    conns.push(N('C', ['OO', skid, gid])); counts.Deformer++;
    const per = sk.names.map(() => [[], []]);
    sk.joints.forEach((j, v) => j.forEach((jj, k) => { const w = sk.weights[v][k]; if (w > 0) { per[jj][0].push(v); per[jj][1].push(w); } }));
    for (let b = 0; b < nb; b++) {
      const cid = id();
      objs.push(N('Deformer', [cid, sk.names[b] + SEP + 'SubDeformer', 'Cluster'], [N('Version', [100]), N('UserData', ['', '']),
        N('Indexes', [{ t: 'i', a: per[b][0] }]), N('Weights', [{ t: 'd', a: per[b][1] }]),
        N('Transform', [{ t: 'd', a: m16(sk.inv_bind[b]) }]), N('TransformLink', [{ t: 'd', a: m16(sk.bind_world[b]) }])]));
      conns.push(N('C', ['OO', cid, skid]), N('C', ['OO', boneIds[b], cid])); counts.Deformer++;
    }
    const pid = id(), ident = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    objs.push(N('Pose', [pid, x.name + '_BindPose' + SEP + 'Pose', 'BindPose'], [N('Type', ['BindPose']), N('Version', [100]), N('NbPoseNodes', [nb + 1]),
      N('PoseNode', [], [N('Node', [mid]), N('Matrix', [{ t: 'd', a: ident }])]),
      ...boneIds.map((bid, b) => N('PoseNode', [], [N('Node', [bid]), N('Matrix', [{ t: 'd', a: m16(sk.bind_world[b]) }])]))]));
    counts.Pose++;
    for (const clip of shared ? [] : sk.clips) {
      const nf = clip.t.length;
      if (!stacks.has(clip.name)) {
        const stid = id(), lid = id(), stop = BigInt(Math.round((nf - 1) * Number(KT) / FPS));
        objs.push(N('AnimationStack', [stid, clip.name + SEP + 'AnimStack', ''], [N('Properties70', [], [P70('LocalStart', 'KTime', 'Time', '', 0n), P70('LocalStop', 'KTime', 'Time', '', stop),
          P70('ReferenceStart', 'KTime', 'Time', '', 0n), P70('ReferenceStop', 'KTime', 'Time', '', stop)])]));
        objs.push(N('AnimationLayer', [lid, 'BaseLayer' + SEP + 'AnimLayer', '']));
        conns.push(N('C', ['OO', lid, stid])); stacks.set(clip.name, lid); counts.AnimationStack++; counts.AnimationLayer++;
      }
      const lid = stacks.get(clip.name), times = Array.from({ length: nf }, (_, f) => BigInt(Math.round(f * Number(KT) / FPS)));
      for (let b = 0; b < nb; b++) {
        const eul = [];
        for (let f = 0; f < nf; f++) { const e = eulerXYZ(clip.q[f][b]); eul.push(eul.length ? e.map((v, k) => v + 360 * Math.round((eul[eul.length - 1][k] - v) / 360)) : e); }
        for (const [prop, vals] of [['Lcl Translation', clip.t.map(fr => fr[b])], ['Lcl Rotation', eul]]) {
          const cnid = id();
          objs.push(N('AnimationCurveNode', [cnid, (prop === 'Lcl Translation' ? 'T' : 'R') + SEP + 'AnimCurveNode', ''], [N('Properties70', [], [0, 1, 2].map(k => P70('d|' + 'XYZ'[k], 'Number', '', 'A', F(vals[0][k]))))]));
          conns.push(N('C', ['OO', cnid, lid]), N('C', ['OP', cnid, boneIds[b], prop])); counts.AnimationCurveNode++;
          for (let k = 0; k < 3; k++) {
            const acid = id();
            objs.push(N('AnimationCurve', [acid, SEP + 'AnimCurve', ''], [N('Default', [F(vals[0][k])]), N('KeyVer', [4009]), N('KeyTime', [{ t: 'l', a: times }]),
              N('KeyValueFloat', [{ t: 'f', a: vals.map(v => v[k]) }]), N('KeyAttrFlags', [{ t: 'i', a: [4] }]), N('KeyAttrDataFloat', [{ t: 'f', a: [0, 0, 0, 0] }]), N('KeyAttrRefCount', [{ t: 'i', a: [nf] }])]));
            conns.push(N('C', ['OP', acid, cnid, 'd|' + 'XYZ'[k]])); counts.AnimationCurve++;
          }
        }
      }
    }
  }
  const defs = [N('Version', [100]), N('Count', [Object.values(counts).reduce((a, b) => a + b, 0) + 1]), N('ObjectType', ['GlobalSettings'], [N('Count', [1])])];
  for (const [k, v] of Object.entries(counts)) if (v) defs.push(N('ObjectType', [k], [N('Count', [v])]));
  const gs = N('GlobalSettings', [], [N('Version', [1000]), N('Properties70', [], [
    ...[['UpAxis', 1], ['UpAxisSign', 1], ['FrontAxis', 2], ['FrontAxisSign', 1], ['CoordAxis', 0], ['CoordAxisSign', 1]].map(([k, v]) => P70(k, 'int', 'Integer', '', v)),
    P70('UnitScaleFactor', 'double', 'Number', '', F(100)), P70('TimeMode', 'enum', '', '', 6), P70('CustomFrameRate', 'double', 'Number', '', F(FPS))])]);
  const top = [N('FBXHeaderExtension', [], [N('FBXHeaderVersion', [1003]), N('FBXVersion', [7400]), N('Creator', ['Code K-On! Model Editor'])]), gs,
    N('Documents', [], [N('Count', [1])]), N('References'), N('Definitions', [], defs), N('Objects', [], objs), N('Connections', [], conns)];
  const head = concat([enc.encode('Kaydara FBX Binary  '), new Uint8Array([0, 0x1a, 0, 0xE8, 0x1C, 0, 0])]);
  const parts = [head]; let cur = head.length;
  for (const n of top) { const b = fbxNode(n, cur); parts.push(b); cur += b.length; }
  parts.push(new Uint8Array(13)); cur += 13;
  const footer1 = Uint8Array.from([0xfa, 0xbc, 0xab, 0x09, 0xd0, 0xc8, 0xd4, 0x66, 0xb1, 0x76, 0xfb, 0x83, 0x1c, 0xf7, 0x26, 0x7e]);
  const pad = ((16 - (cur + 16) % 16) % 16) || 16;
  const tail = new Uint8Array(4 + pad + 4 + 120 + 16); new DataView(tail.buffer).setUint32(4 + pad, 7400, true);
  tail.set([0xf8, 0x5a, 0x8c, 0x6a, 0xde, 0xf5, 0xd9, 0x7e, 0xec, 0xe9, 0x0c, 0xe3, 0x75, 0x8f, 0x29, 0x0b], 4 + pad + 4 + 120);
  parts.push(footer1, tail);
  return [[scene.name + '.fbx', concat(parts)]];
}

// ------------------------------------------------------------------ ZIP (stored)
const CRC = (() => { const t = new Uint32Array(256); for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[i] = c >>> 0; } return t; })();
function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function zip(files) {
  const parts = [], central = []; let off = 0;
  for (const [name, data] of files) {
    const nb = enc.encode(name), crc = crc32(data), h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(8, 0, true); h.setUint32(14, crc, true);
    h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, nb.length, true);
    parts.push(new Uint8Array(h.buffer), nb, data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint32(16, crc, true);
    c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, nb.length, true); c.setUint32(42, off, true);
    central.push(new Uint8Array(c.buffer), nb); off += 30 + nb.length + data.length;
  }
  const cd = concat(central), e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, cd.length, true); e.setUint32(16, off, true);
  return concat([...parts, cd, new Uint8Array(e.buffer)]);
}
function concat(arrs) { let n = 0; for (const a of arrs) n += a.length; const o = new Uint8Array(n); let p = 0; for (const a of arrs) { o.set(a, p); p += a.length; } return o; }


// ------------------------------------------------------------------ BRRES (MDL0 v9 + TEX0 v1), Wii / Brawl-era NW4R
// Layouts follow BrawlCrate (BrawlLib/SSBB/Types) and abmatt (brres/lib/packing). Big-endian throughout.
// One MDL0 named after the scene: bone 0 is a root, each rig's bones hang under it (recovered Biped names);
// one object per mesh x material (float arrays, u16 indices); single-bone objects are bound to that bone
// (vertices in bone space), skinned objects use bone nodes + envelope nodes (NodeMix) with draw batches of
// up to 10 matrices. Materials: one TEV stage (texture x vertex colour), lighting off (the game's colours
// are baked), alpha test / blend from the texture's alpha, cull back unless double-sided. Units: metres.
class BEW {
  constructor() { this.b = new Uint8Array(1 << 16); this.n = 0; this.names = []; }
  room(k) { if (this.n + k > this.b.length) { let L = this.b.length; while (this.n + k > L) L *= 2; const nb = new Uint8Array(L); nb.set(this.b.subarray(0, this.n)); this.b = nb; } }
  get dv() { return new DataView(this.b.buffer, 0, this.b.length); }
  u8(v) { this.room(1); this.b[this.n++] = v & 255; }
  u16(v) { this.room(2); this.dv.setUint16(this.n, v & 0xFFFF); this.n += 2; }
  s16(v) { this.room(2); this.dv.setInt16(this.n, v); this.n += 2; }
  u32(v) { this.room(4); this.dv.setUint32(this.n, v >>> 0); this.n += 4; }
  s32(v) { this.room(4); this.dv.setInt32(this.n, v | 0); this.n += 4; }
  f32(v) { this.room(4); this.dv.setFloat32(this.n, v); this.n += 4; }
  zero(k) { this.room(k); this.b.fill(0, this.n, this.n + k); this.n += k; }
  align(a) { const r = this.n % a; if (r) this.zero(a - r); }
  put32(at, v) { this.dv.setUint32(at, v >>> 0); }
  puts32(at, v) { this.dv.setInt32(at, v | 0); }
  name(base, str) { this.names.push({ at: this.n, base, str }); this.u32(0); }   // offset (from base) to the string's characters
  bp(reg, v) { this.u8(0x61); this.u32(((reg & 255) << 24) | (v & 0xFFFFFF)); }
  cp(reg, v) { this.u8(0x08); this.u8(reg); this.u32(v); }
  xf(addr, v) { this.u8(0x10); this.u16(0); this.u16(addr); this.u32(v); }
  strings() {   // length-prefixed table at the end; sorted like abmatt
    const uniq = [...new Set(this.names.map(x => x.str))].sort(), at = new Map();
    for (const s of uniq) { this.align(4); const bytes = enc.encode(s); this.u32(bytes.length); at.set(s, this.n); this.room(bytes.length + 1); this.b.set(bytes, this.n); this.n += bytes.length; this.u8(0); }
    for (const r of this.names) this.puts32(r.at, at.get(r.str) - r.base);
  }
  bytes() { return this.b.slice(0, this.n); }
}
// index group (ResDic): entry 0 is the root of a Patricia tree over the names' bits (Wiimm / abmatt algorithm)
function dicEntries(names) {
  const E = [{ idx: 0, name: new Uint8Array(0), id: 0xFFFF, left: 0, right: 0 }, ...names.map((n, i) => ({ idx: i + 1, name: enc.encode(n), id: 0xFFFF, left: 0, right: 0 }))];
  const hb = v => { let i = 7, s = 0x80; while (s && !(v & s)) { i--; s >>= 1; } return i; };
  const calcId = (e, obj) => {
    let ol = obj.length, sl = e.name.length;
    if (ol < sl) e.id = ((sl - 1) << 3) | hb(e.name[sl - 1]);
    else while (sl > 0) { sl--; const ch = obj[sl] ^ e.name[sl]; if (ch) { e.id = (sl << 3) | hb(ch); break; } }
  };
  const bit = (e, id) => { const k = id >> 3; return k < e.name.length ? (e.name[k] >> (id & 7)) & 1 : 0; };
  for (const e of E) {
    calcId(e, new Uint8Array(0)); e.left = e.right = e.idx;
    let prev = E[0], cur = E[E[0].left], isRight = false;
    while (e.id <= cur.id && cur.id < prev.id) {
      if (e.id === cur.id) {
        calcId(e, cur.name);
        if (bit(cur, e.id)) { e.left = e.idx; e.right = cur.idx; } else { e.left = cur.idx; e.right = e.idx; }
      }
      prev = cur; isRight = !!bit(e, cur.id);
      cur = isRight ? E[cur.right] : E[cur.left];
    }
    if (cur.name.length === e.name.length && bit(cur, e.id)) e.right = cur.idx; else e.left = cur.idx;
    if (isRight) prev.right = e.idx; else prev.left = e.idx;
  }
  return E;
}
// writes a group; returns { at, set(i, absOffset) } to fill entry i's data offset later
function writeDic(w, names) {
  const at = w.n, E = dicEntries(names);
  w.u32(8 + 16 * E.length); w.u32(names.length);
  const slots = [];
  for (const e of E) {
    w.u16(e.id); w.u16(0); w.u16(e.left); w.u16(e.right);
    if (e.idx === 0) w.u32(0); else w.name(at, names[e.idx - 1]);
    slots.push(w.n); w.u32(0);
  }
  return { at, set: (i, abs) => w.puts32(slots[i + 1], abs - at) };
}
function rgba8Tex(t) {   // GX RGBA8: 4x4 tiles, 32 bytes AR then 32 bytes GB
  const W = (t.width + 3) & ~3, H = (t.height + 3) & ~3, out = new Uint8Array(W * H * 4); let o = 0;
  for (let ty = 0; ty < H; ty += 4) for (let tx = 0; tx < W; tx += 4) {
    const px = [];
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
      const sx = Math.min(tx + x, t.width - 1), sy = Math.min(ty + y, t.height - 1), i = (sy * t.width + sx) * 4;
      px.push([t.rgba[i], t.rgba[i + 1], t.rgba[i + 2], t.rgba[i + 3]]);
    }
    for (const p of px) { out[o++] = p[3]; out[o++] = p[0]; }
    for (const p of px) { out[o++] = p[1]; out[o++] = p[2]; }
  }
  return out;
}
const m3x4 = M => [M[0], M[1], M[2], M[3], M[4], M[5], M[6], M[7], M[8], M[9], M[10], M[11]];
const xform = (M, p) => [M[0] * p[0] + M[1] * p[1] + M[2] * p[2] + M[3], M[4] * p[0] + M[5] * p[1] + M[6] * p[2] + M[7], M[8] * p[0] + M[9] * p[1] + M[10] * p[2] + M[11]];
const xrot = (M, n) => { const v = [M[0] * n[0] + M[1] * n[1] + M[2] * n[2], M[4] * n[0] + M[5] * n[1] + M[6] * n[2], M[8] * n[0] + M[9] * n[1] + M[10] * n[2]], l = Math.hypot(...v) || 1; return v.map(c => c / l); };
const I4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

// model: a mesh name -> an MDL0 of just that model (own bones, materials, draw lists); none -> every model in one
function brresModel(scene, model) {
  const SK = G.CodeK.SK, built = build(scene);
  const meshes = model === undefined ? built.meshes : built.meshes.filter(x => x.name === model);
  const usedMats = new Set(); meshes.forEach(x => x.groups.forEach(g => usedMats.add(g.name)));
  const mats = built.mats.filter(m => usedMats.has(m.name));
  const safe = s => String(s).replace(/[^\x20-\x7E]/g, '_');
  // one model per MDL0: bone names without the model prefix the shared-file exports use (Bip01 Pelvis)
  const bname = nm => model === undefined ? nm : unprefixBone(built.meshes, nm);
  // ---- bones: 0 = root, then each rig (shared rigs once)
  const bones = [{ name: model === undefined ? safe(scene.name) + '_Root' : safe(model), parent: -1, t: [0, 0, 0], r: [0, 0, 0], world: I4, inv: I4 }];
  const rigBase = new Map();
  for (const x of meshes) if (x.skin && !rigBase.has(x.skin.rig)) {
    const sk = x.skin, base = bones.length; rigBase.set(sk.rig, base);
    sk.names.forEach((nm, b) => {
      const L = localMat(sk.bind_t[b], sk.bind_q[b]), e = smdEuler(L).map(a => a * 180 / Math.PI);
      bones.push({ name: safe(bname(nm)), parent: sk.parents[b] < 0 ? 0 : base + sk.parents[b], t: sk.bind_t[b], r: e, world: sk.bind_world[b], inv: sk.inv_bind[b] });
    });
  }
  const nb = bones.length;
  // ---- envelopes, objects
  const envKey = new Map(), envs = [];
  const nodeOf = inf => {
    if (inf.length === 1) return inf[0][0];
    const k = inf.map(([b, v]) => b + ':' + v.toFixed(6)).join('|');
    if (!envKey.has(k)) { envKey.set(k, nb + envs.length); envs.push(inf); }
    return envKey.get(k);
  };
  const objects = [], usedNames = new Set();
  const uname = s => { let n = safe(s), k = 1; while (usedNames.has(n)) n = safe(s) + '_' + (++k); usedNames.add(n); return n; };
  for (const x of meshes) {
    const base = x.skin ? rigBase.get(x.skin.rig) : 0;
    const infOf = i => {
      if (!x.skin) return [[0, 1]];
      const l = []; x.skin.joints[i].forEach((j, q) => { const v = x.skin.weights[i][q]; if (v > 1e-5) l.push([base + j, v]); });
      if (!l.length) return [[base, 1]];
      const tot = l.reduce((a, c) => a + c[1], 0); l.forEach(c => { c[1] /= tot; }); l.sort((a, b) => a[0] - b[0]);
      return l;
    };
    const nodeV = x.P.map((_, i) => nodeOf(infOf(i)));
    for (const g of x.groups) {
      const tris = []; for (let k = 0; k < g.idx.length; k += 3) tris.push([g.idx[k], g.idx[k + 2], g.idx[k + 1]]);   // back to the game's clockwise fronts
      // split by 65535 vertices per object
      let chunk = [], seen = new Set();
      const flush = () => { if (chunk.length) objects.push({ x, mat: g, tris: chunk, nodeV }); chunk = []; seen = new Set(); };
      for (const t of tris) {
        const add = t.filter(v => !seen.has(v)).length;
        if (seen.size + add > 65000) flush();
        t.forEach(v => seen.add(v)); chunk.push(t);
      }
      flush();
    }
  }
  for (const o of objects) o.name = uname(o.x.name + '_' + o.mat.name);
  const matList = mats.map(m => {
    const t = m.texture !== null && m.texture !== undefined ? scene.textures[m.texture] : null;
    let alpha = 'opaque';
    if (t) {   // same rule as the editor's view: soft alpha blends, anything else is cut out at 0.25
      let lo = 0, mid = 0; for (let i = 3; i < t.rgba.length; i += 4) { if (t.rgba[i] < 255) lo++; if (t.rgba[i] > 0 && t.rgba[i] < 240) mid++; }
      alpha = mid > t.rgba.length / 4 * 0.05 ? 'blend' : lo ? 'test' : 'opaque'; }
    return { id: m.id, name: safe(m.name), tex: t ? safe(t.name) : null, texIndex: m.texture, alpha, cull: (scene.cull !== false || m.single) ? 2 : 0 };
  });
  const matIndex = new Map(matList.map((m, i) => [m.id, i]));
  objects.forEach(o => { o.mi = matIndex.get(mats.find(m => m.name === o.mat.name).id); });
  // ---- per-object vertex data
  let facepoints = 0, faces = 0; const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const o of objects) {
    const x = o.x, used = [], remap = new Map();
    for (const t of o.tris) for (const v of t) if (!remap.has(v)) { remap.set(v, used.length); used.push(v); }
    const nodes = new Set(used.map(v => o.nodeV[v]));
    o.single = nodes.size === 1 && [...nodes][0] < nb ? [...nodes][0] : -1;
    o.P = []; o.N = []; o.C = []; o.UV = [];
    for (const v of used) {
      const node = o.nodeV[v], p = x.P[v], n = x.N[v];
      for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
      if (node < nb) { o.P.push(xform(bones[node].inv, p)); o.N.push(xrot(bones[node].inv, n)); }   // bone space
      else { o.P.push(p); o.N.push(n); }                                                           // envelope: model space
      const c = x.C[v] || [255, 255, 255, 255]; o.C.push([c[0], c[1], c[2], c[3] === undefined ? 255 : c[3]]);
      o.UV.push(x.UV[v]);
    }
    o.remap = remap; o.used = used;
    facepoints += o.tris.length * 3; faces += o.tris.length;
  }
  const weighted = objects.some(o => o.single < 0);
  // ---- write MDL0
  const w = new BEW(), mdl = 0, name = safe(model === undefined ? scene.name : model);
  w.u32(0x4D444C30); w.u32(0); w.u32(9); w.s32(0);           // 'MDL0', size, version 9, brres offset (patched)
  const secAt = w.n; w.zero(11 * 4); w.name(mdl, name);
  // props
  const props = w.n;
  w.u32(0x40); w.s32(mdl - props); w.u32(0); w.u32(0); w.u32(facepoints); w.u32(faces); w.u32(0); w.u32(nb + envs.length);
  w.u8(weighted ? 1 : 0); w.u8(0); w.u8(0); w.u8(0); w.u32(0x40);
  for (const v of [...lo, ...hi]) w.f32(isFinite(v) ? v : 0);
  w.u32(nb + envs.length); for (let i = 0; i < nb; i++) w.s32(i); for (let i = 0; i < envs.length; i++) w.s32(-1);
  w.align(4);
  const sec = (i, abs) => w.put32(secAt + 4 * i, abs - mdl);
  // definitions content
  const defNames = ['NodeTree'];
  const boneUsed = new Set(); envs.forEach(e => e.forEach(([b]) => boneUsed.add(b)));
  if (envs.length) defNames.push('NodeMix');
  const opa = objects.map((o, i) => ({ o, i })).filter(e => matList[e.o.mi].alpha !== 'blend');
  const xlu = objects.map((o, i) => ({ o, i })).filter(e => matList[e.o.mi].alpha === 'blend');
  if (opa.length) defNames.push('DrawOpa');
  if (xlu.length) defNames.push('DrawXlu');
  const texNames = [...new Set(matList.filter(m => m.tex).map(m => m.tex))];
  sec(0, w.n); const gDef = writeDic(w, defNames);
  sec(1, w.n); const gBone = writeDic(w, bones.map(b => b.name));
  sec(2, w.n); const gVtx = writeDic(w, objects.map(o => o.name));
  sec(3, w.n); const gNrm = writeDic(w, objects.map(o => o.name));
  sec(4, w.n); const gClr = writeDic(w, objects.map(o => o.name));
  sec(5, w.n); const gUV = writeDic(w, objects.map(o => o.name));
  sec(6, w.n); const gMat = writeDic(w, matList.map(m => m.name));
  sec(7, w.n); const gShd = writeDic(w, matList.map(m => m.name));
  sec(8, w.n); const gObj = writeDic(w, objects.map(o => o.name));
  let gTex = null; if (texNames.length) { sec(9, w.n); gTex = writeDic(w, texNames); }
  // texture links: count, then (material offset, layer offset) per user, relative to the link
  const linkAt = new Map(), linkSlots = new Map();
  texNames.forEach((tn, i) => {
    const users = matList.filter(m => m.tex === tn).length;
    gTex.set(i, w.n); linkAt.set(tn, w.n); w.u32(users); const sl = []; for (let k = 0; k < users; k++) { sl.push(w.n); w.zero(8); } linkSlots.set(tn, sl);
  });
  // definitions
  let di = 0;
  gDef.set(di++, w.n);
  bones.forEach((b, i) => { w.u8(2); w.u16(i); w.u16(b.parent < 0 ? 0 : b.parent); }); w.u8(1);
  if (envs.length) {
    gDef.set(di++, w.n);
    for (let b = 0; b < nb; b++) if (boneUsed.has(b)) { w.u8(5); w.u16(b); w.u16(b); }
    envs.forEach((e, k) => { w.u8(3); w.u16(nb + k); w.u8(e.length); for (const [b, v] of e) { w.u16(b); w.f32(v); } });
    w.u8(1);
  }
  const drawList = list => { gDef.set(di++, w.n); list.sort((a, b) => a.o.mi - b.o.mi).forEach(e => { w.u8(4); w.u16(e.o.mi); w.u16(e.i); w.u16(0); w.u8(0); }); w.u8(1); };
  if (opa.length) drawList(opa);
  if (xlu.length) drawList(xlu);
  w.align(4);
  // bones (0xD0 each); child / sibling links filled after
  const boneAt = [];
  const geoBones = new Set([0, ...objects.filter(o => o.single >= 0).map(o => o.single)]);
  bones.forEach((b, i) => {
    const at = w.n; boneAt.push(at); gBone.set(i, at);
    const zt = b.t.every(v => Math.abs(v) < 1e-7), zr = b.r.every(v => Math.abs(v) < 1e-7);
    const flags = (zt ? 2 : 0) | (zr ? 4 : 0) | 8 | 16 | (zt && zr ? 1 : 0) | 0x100 | (geoBones.has(i) ? 0x200 : 0);
    w.u32(0xD0); w.s32(mdl - at); w.name(at, b.name); w.u32(i); w.u32(i); w.u32(flags); w.u32(0); w.u32(0);
    w.f32(1); w.f32(1); w.f32(1); b.r.forEach(v => w.f32(v)); b.t.forEach(v => w.f32(v));
    w.zero(24);                          // bounds
    w.zero(16);                          // parent, child, next, prev (patched)
    w.u32(0);                            // user data
    m3x4(b.world).forEach(v => w.f32(v)); m3x4(b.inv).forEach(v => w.f32(v));
  });
  bones.forEach((b, i) => {
    const at = boneAt[i];
    if (b.parent >= 0) w.puts32(at + 0x5C, boneAt[b.parent] - at);
    const kids = bones.map((c, k) => c.parent === i ? k : -1).filter(k => k >= 0);
    if (kids.length) w.puts32(at + 0x60, boneAt[kids[0]] - at);
    const sib = b.parent >= 0 ? bones.map((c, k) => c.parent === b.parent ? k : -1).filter(k => k >= 0) : [i];
    const si = sib.indexOf(i);
    if (si >= 0 && si + 1 < sib.length) w.puts32(at + 0x64, boneAt[sib[si + 1]] - at);
    if (si > 0) w.puts32(at + 0x68, boneAt[sib[si - 1]] - at);
  });
  // materials
  const matAt = [], shaderSlot = [];
  matList.forEach((m, i) => {
    w.align(0x20); const at = w.n; matAt.push(at); gMat.set(i, at);
    const nt = m.tex ? 1 : 0;
    w.u32(0); w.s32(mdl - at); w.name(at, m.name); w.u32(i); w.u32(m.alpha === 'blend' ? 0x80000000 : 0);
    w.u8(nt); w.u8(1); w.u8(1); w.u8(0); w.u32(m.cull);
    w.u8(m.alpha === 'opaque' ? 1 : 0); w.u8(0); w.u8(0); w.u8(0);     // depth test before texture, light set, fog set
    w.u32(0); w.u32(0xFFFFFFFF);                                         // indirect methods, normal-map lights
    shaderSlot.push(w.n); w.u32(0); w.u32(nt);
    const refField = w.n; w.u32(0); w.u32(0); const dlField = w.n; w.u32(0);
    w.zero(0x1A4 - (w.n - at));                                          // texture object area (runtime)
    w.u32(nt ? 0xF : 0); w.u32(0);                                       // layer flags, texture matrix mode
    for (let k = 0; k < 8; k++) { w.f32(1); w.f32(1); w.f32(0); w.f32(0); w.f32(0); }
    for (let k = 0; k < 8; k++) { w.u8(0xFF); w.u8(0xFF); w.u8(0); w.u8(1); [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0].forEach(v => w.f32(v)); }
    // light channel 0: colour and alpha from the vertex colours, lighting off; channel 1 unused
    w.u32(0x3F); w.u32(0xFFFFFFFF); w.u32(0); w.u32(1); w.u32(1);
    w.u32(0x0F); w.u32(0x000000FF); w.u32(0); w.u32(0); w.u32(0);
    if (nt) {
      w.put32(refField, w.n - at);
      const lay = w.n, sl = linkSlots.get(m.tex).shift(), la = linkAt.get(m.tex);
      w.puts32(sl, at - la); w.puts32(sl + 4, lay - la);
      w.name(lay, m.tex); w.zero(12); w.u32(0); w.u32(0); w.u32(1); w.u32(1); w.u32(1); w.u32(1); w.f32(0); w.u32(0); w.u8(0); w.u8(0); w.u16(0);
    }
    w.align(0x20); w.put32(dlField, w.n - at);
    const dl = w.n;
    // mode block
    const acmp = m.alpha === 'test' ? (0x40 | (6 << 16) | (7 << 19)) : (7 << 16) | (7 << 19);   // alpha >= 64 (and always)
    w.bp(0xF3, acmp); w.bp(0x40, m.alpha === 'blend' ? 0x07 : 0x17); w.bp(0xFE, 0xFFE3);
    w.bp(0x41, m.alpha === 'blend' ? 0x34A1 : 0x34A0); w.bp(0x42, 0); w.zero(7);
    // TEV colour registers 1-3 (L once, H three times), then konstant colours 0-3
    for (let r = 1; r <= 3; r++) { w.bp(0xE0 + 2 * r, 0); for (let k = 0; k < 3; k++) w.bp(0xE1 + 2 * r, 0); }
    w.zero(4);
    for (let r = 0; r < 4; r++) { w.bp(0xE0 + 2 * r, 1 << 23); w.bp(0xE1 + 2 * r, 1 << 23); }
    w.zero(24);
    // indirect block
    w.bp(0x25, 0); w.bp(0x26, 0); w.zero(45); w.zero(9);
    // texture coordinate generation
    const tg = w.n;
    if (nt) { w.xf(0x1040, (5 << 7) | (5 << 12) | (2 << 15)); w.xf(0x1050, 0); }
    w.zero(0xA0 - (w.n - tg));
    if (w.n - dl !== 0x180) throw new Error('material display list size ' + (w.n - dl));
    w.put32(at, w.n - at);
  });
  // shaders (0x200 each)
  const kselSwap = [0x4, 0xE, 0x0, 0xC, 0x5, 0xD, 0xA, 0xE];
  matList.forEach((m, i) => {
    w.align(0x20); const at = w.n; gShd.set(i, at); w.puts32(shaderSlot[i], at - matAt[i]);
    w.u32(0x200); w.s32(mdl - at); w.u32(i); w.u8(1); w.zero(3);
    for (let k = 0; k < 8; k++) w.u8(k === 0 && m.tex ? 0 : 0xFF);
    w.zero(0x20 - (w.n - at));
    kselSwap.forEach((v, k) => { w.bp(0xFE, 0x0F); w.bp(0xF6 + k, v); });
    w.bp(0x27, 0xFFFFFF);
    w.zero(0x80 - (w.n - at));
    // stage 0: colour = texture x raster (or raster), alpha likewise
    w.bp(0xFE, 0xFFFFF0); w.bp(0xF6, (0x0C << 4) | (0x1C << 9));
    w.bp(0x28, m.tex ? (0 | (0 << 3) | (1 << 6) | (0 << 7)) | ((7 | (7 << 3) | (7 << 7)) << 12) : (7 | (7 << 3) | (0 << 7)) | ((7 | (7 << 3) | (7 << 7)) << 12));
    // colour: a=ZERO b=TEXC c=RASC d=ZERO (texture x vertex colour) or d=RASC alone; clamp, output to PREV
    w.bp(0xC0, (m.tex ? ((0xF << 12) | (0x8 << 8) | (0xA << 4) | 0xF) : ((0xF << 12) | (0xF << 8) | (0xF << 4) | 0xA)) | (1 << 19));
    w.zero(5);
    w.bp(0xC1, m.tex ? ((7 << 13) | (4 << 10) | (5 << 7) | (7 << 4) | (1 << 19)) : ((7 << 13) | (7 << 10) | (7 << 7) | (5 << 4) | (1 << 19)));
    w.zero(5);
    w.bp(0x10, 0); w.align(16);
    w.zero(0x200 - (w.n - at));
  });
  // objects
  const objAt = [];
  objects.forEach((o, i) => {
    w.align(0x20); const at = w.n; objAt.push(at); gObj.set(i, at);
    const wt = o.single < 0;
    const vcdLo = (wt ? 1 : 0) | (3 << 9) | (3 << 11) | (3 << 13), vcdHi = 3;
    const specs = 1 | (1 << 2) | (1 << 4);
    const arr = ((1 | 2 | 4 | 0x10) << 9) | (wt ? 1 : 0);
    w.u32(0); w.s32(mdl - at); w.s32(wt ? -1 : o.single); w.u32(vcdLo); w.u32(vcdHi); w.u32(specs);
    const decF = w.n; w.u32(0xE0); w.u32(0x80); w.u32(0);
    const datF = w.n; w.u32(0); w.u32(0); w.u32(0);
    w.u32(arr); w.u32(0); w.name(at, o.name); w.u32(i); w.u32(o.tris.length * 3); w.u32(o.tris.length);
    w.s16(i); w.s16(i); w.s16(i); w.s16(-1); w.s16(i); for (let k = 1; k < 8; k++) w.s16(-1);
    const ntF = w.n; w.u32(0);
    // node table: nodes the display list loads (weighted) or the single bound node
    const nodeList = wt ? [...new Set(o.used.map(v => o.nodeV[v]))].sort((a, b) => a - b) : [];
    w.put32(ntF, w.n - at); w.u32(nodeList.length); nodeList.forEach(n => w.u16(n));
    w.align(0x20);
    const dec = w.n; w.put32(decF + 8, dec - decF);
    w.zero(10); w.cp(0x50, vcdLo); w.cp(0x60, vcdHi); w.xf(0x1008, specs); w.zero(1);
    const uvatA = 1 | (4 << 1) | (0 << 9) | (4 << 10) | (1 << 13) | (5 << 14) | (1 << 17) | (5 << 18) | (1 << 21) | (4 << 22) | (1 << 30);
    let uvatB = 0; for (let k = 1; k < 4; k++) uvatB |= (1 | (4 << 1)) << (9 * (k - 1)); uvatB |= (1 << 27) | (4 << 28) | (1 << 31);
    let uvatC = 0; for (let k = 5; k < 8; k++) uvatC |= (1 | (4 << 1)) << (5 + 9 * (k - 5));
    w.cp(0x70, uvatA >>> 0); w.cp(0x80, uvatB >>> 0); w.cp(0x90, uvatC >>> 0);
    w.zero(0xE0 - (w.n - dec));
    const data = w.n; w.put32(datF + 8, data - datF);
    const vtx = (v, slot) => { const r = o.remap.get(v); if (wt) w.u8(slot.get(o.nodeV[v]) * 3); w.u16(r); w.u16(r); w.u16(r); w.u16(r); };
    const draw = (tris, slot) => {
      for (let s0 = 0; s0 < tris.length; s0 += 21845) {
        const part = tris.slice(s0, s0 + 21845); w.u8(0x90); w.u16(part.length * 3);
        for (const t of part) for (const v of t) vtx(v, slot);
      }
    };
    if (!wt) draw(o.tris, null);
    else {
      let batch = [], set = new Set();
      const flushB = () => {
        if (!batch.length) return;
        const slot = new Map([...set].map((n, k) => [n, k]));
        for (const [n, k] of slot) { w.u8(0x20); w.u16(n); w.u16((11 << 12) | (k * 12)); }
        for (const [n, k] of slot) { w.u8(0x28); w.u16(n); w.u16((8 << 12) | (1024 + k * 9)); }
        draw(batch, slot); batch = []; set = new Set();
      };
      for (const t of o.tris) {
        const ns = new Set([...set, ...t.map(v => o.nodeV[v])]);
        if (ns.size > 10) flushB();
        t.forEach(v => set.add(o.nodeV[v])); batch.push(t);
      }
      flushB();
    }
    w.align(0x20);
    w.put32(datF, w.n - data); w.put32(datF + 4, w.n - data);
    w.put32(at, w.n - at);
  });
  // vertex arrays
  const arrHead = (g, i, o, comp, fmt, stride, count, extra) => {
    w.align(0x20); const at = w.n; g.set(i, at);
    w.u32(0); w.s32(mdl - at); const dF = w.n; w.u32(0); w.name(at, o.name); w.u32(i); w.u32(comp); w.u32(fmt); w.u8(0); w.u8(stride); w.u16(count);
    if (extra) extra();
    w.align(0x20); w.put32(dF, w.n - at); return at;
  };
  const bbox = (L, k) => { const a = new Array(k).fill(Infinity), b = new Array(k).fill(-Infinity); L.forEach(p => p.forEach((v, j) => { a[j] = Math.min(a[j], v); b[j] = Math.max(b[j], v); })); return [a, b]; };
  objects.forEach((o, i) => { const at = arrHead(gVtx, i, o, 1, 4, 12, o.P.length, () => { const [a, b] = bbox(o.P, 3); [...a, ...b].forEach(v => w.f32(v)); }); o.P.forEach(p => p.forEach(v => w.f32(v))); w.align(0x20); w.put32(at, w.n - at); });
  objects.forEach((o, i) => { const at = arrHead(gNrm, i, o, 0, 4, 12, o.N.length); o.N.forEach(p => p.forEach(v => w.f32(v))); w.align(0x20); w.put32(at, w.n - at); });
  objects.forEach((o, i) => {
    w.align(0x20); const at = w.n; gClr.set(i, at);
    w.u32(0); w.s32(mdl - at); const dF = w.n; w.u32(0); w.name(at, o.name); w.u32(i); w.u32(1); w.u32(5); w.u8(4); w.u8(0); w.u16(o.C.length);
    w.align(0x20); w.put32(dF, w.n - at); o.C.forEach(c => c.forEach(v => w.u8(v))); w.align(0x20); w.put32(at, w.n - at);
  });
  objects.forEach((o, i) => { const at = arrHead(gUV, i, o, 1, 4, 8, o.UV.length, () => { const [a, b] = bbox(o.UV, 2); [...a, ...b].forEach(v => w.f32(v)); }); o.UV.forEach(p => p.forEach(v => w.f32(v))); w.align(0x20); w.put32(at, w.n - at); });
  w.align(0x20);
  w.put32(4, w.n);
  return { w, name, texNames, matList };
}


// CHR0 v4 (bone animation) per clip of the rig with the most clips; other rigs play their matching clip.
// Rotation: Euler XYZ degrees as L4 (one float per frame, unwrapped); translation: I12 keys on every frame.
// build() prefixes bone names with their model (PLAY_ODD_Bip01) so rigs can share one file; strip it
function unprefixBone(meshes, nm) {
  let best = '';
  for (const x of meshes) if (nm.startsWith(x.name + '_') && x.name.length > best.length) best = x.name;
  return best ? nm.slice(best.length + 1) : nm;
}
function chr0Clips(scene, M, model) {
  const { meshes } = build(scene), rigs = [], seen = new Set();
  for (const x of meshes) if (x.skin && !seen.has(x.skin.rig) && (model === undefined || x.name === model)) { seen.add(x.skin.rig); rigs.push(x); }
  if (!rigs.length) return [];
  const main = rigs.reduce((a, b) => (b.skin.clips.length > a.skin.clips.length ? b : a));
  const safe = s => String(s).replace(/[^\x20-\x7E]/g, '_');
  return main.skin.clips.map(clip => {
    const nf = Math.max(1, clip.t.length), tracks = [];
    for (const x of rigs) {
      const c = x === main ? clip : matchClip(x, clip.name), sk = x.skin;
      sk.names.forEach((nm, b) => {
        const R = [[], [], []], T = [[], [], []];
        for (let f = 0; f < nf; f++) {
          const L = clipLocal(sk, c, f, b), e = smdEuler(L).map(a => a * 180 / Math.PI);
          for (let k = 0; k < 3; k++) {
            let v = e[k];
            if (f) { const pv = R[k][f - 1]; while (v - pv > 180) v -= 360; while (v - pv < -180) v += 360; }
            R[k].push(v); T[k].push(L[3 + 4 * k]);
          }
        }
        tracks.push({ name: safe(model === undefined ? nm : unprefixBone(meshes, nm)), R, T });
      });
    }
    const base = clip.name.replace(/\.A?N?I?$/i, '');   // drop what is left of '.ANI' after the game's 31-character cut
    return { name: safe(base), frames: nf, loop: /_L$/.test(base), tracks, rig: main.skin.rig, clip: clip.name };
  }).map(((used) => a => {
    // the game cuts clip names to 31 characters, so some repeat (..._BuriedCharg for _B and _E): number the repeats
    let n = a.name, k = 1; while (used.has(n)) n = a.name + '_' + (++k);
    used.add(n); a.name = n; return a;
  })(new Set()));
}
function writeChr0(out, at0, anim) {
  const at = out.n;
  out.u32(0x43485230); out.u32(0); out.u32(4); out.s32(-at);
  const dF = out.n; out.u32(0); out.name(at, anim.name); out.u32(0);
  out.u16(anim.frames); out.u16(anim.tracks.length); out.u32(anim.loop ? 1 : 0); out.u32(0);
  out.put32(dF, out.n - at);
  const g = writeDic(out, anim.tracks.map(t => t.name));
  const fixed = a => a.every(v => Math.abs(v - a[0]) < 1e-6);
  anim.tracks.forEach((t, i) => {
    out.align(4); const e = out.n; g.set(i, e);
    const fr = t.R.map(fixed), ft = t.T.map(fixed);
    const code = 1 | 8 | 0x10 | (7 << 13) | (fr[0] ? 1 << 16 : 0) | (fr[1] ? 1 << 17 : 0) | (fr[2] ? 1 << 18 : 0)
      | (ft[0] ? 1 << 19 : 0) | (ft[1] ? 1 << 20 : 0) | (ft[2] ? 1 << 21 : 0) | (1 << 23) | (1 << 24) | (6 << 27) | (3 << 30);
    out.name(e, t.name); out.u32(code >>> 0);
    const pend = [];
    for (let k = 0; k < 3; k++) { if (fr[k]) out.f32(t.R[k][0]); else { pend.push({ at: out.n, kind: 'L4', v: t.R[k] }); out.u32(0); } }
    for (let k = 0; k < 3; k++) { if (ft[k]) out.f32(t.T[k][0]); else { pend.push({ at: out.n, kind: 'I12', v: t.T[k] }); out.u32(0); } }
    for (const p of pend) {
      out.align(4); out.put32(p.at, out.n - e);
      if (p.kind === 'L4') p.v.forEach(v => out.f32(v));
      else {
        const n = p.v.length;
        out.u16(n); out.u16(0); out.f32(n > 1 ? (1 - 2 ** -24) / (n - 1) : 0);
        p.v.forEach((v, f) => { const tan = n > 1 ? (p.v[Math.min(n - 1, f + 1)] - p.v[Math.max(0, f - 1)]) / (Math.min(n - 1, f + 1) - Math.max(0, f - 1)) : 0; out.f32(f); out.f32(v); out.f32(tan); });
      }
    }
  });
  out.align(0x20);
  out.put32(at + 4, out.n - at);
}

async function brres(scene) {
  // one MDL0 per model (not merged): each with its own bones, materials and draw lists; textures once each;
  // each skinned model's clips as CHR0 (models sharing a rig, like Odd and his wireframe copy, share them)
  const names = [...new Set(build(scene).meshes.map(x => x.name))];
  const models = names.map(n => brresModel(scene, n));
  const texList = [], texSeen = new Set();
  for (const M of models) for (const tn of M.texNames) if (!texSeen.has(tn)) {
    texSeen.add(tn); texList.push({ name: tn, t: scene.textures[M.matList.find(m => m.tex === tn).texIndex] });
  }
  // CHR0s bind to bones by name, so a clip that another model already has with the same tracks (shared rig, or
  // a copy such as the wireframe doubles) is written once; same name with different motion gets a number
  const anims = [], used = new Set(), byName = new Map();
  const same = (a, b) => a.frames === b.frames && a.tracks.length === b.tracks.length && a.tracks.every((t, j) => {
    const u = b.tracks[j]; if (t.name !== u.name) return false;
    for (let k = 0; k < 3; k++) for (let f = 0; f < t.R[k].length; f++)
      if (Math.abs(t.R[k][f] - u.R[k][f]) > 0.01 || Math.abs(t.T[k][f] - u.T[k][f]) > 1e-4) return false;
    return true;
  });
  names.forEach((n, i) => {
    for (const a of chr0Clips(scene, models[i], n)) {
      if ((byName.get(a.name) || []).some(b => same(a, b))) continue;
      if (!byName.has(a.name)) byName.set(a.name, []); byName.get(a.name).push(a);
      let nm = a.name, k = 1; while (used.has(nm)) nm = a.name + '_' + (++k);
      used.add(nm); a.name = nm; anims.push(a);
    }
  });
  const out = new BEW();
  out.u32(0x62726573); out.u16(0xFEFF); out.u16(0); out.u32(0); out.u16(0x10); out.u16(1 + models.length + texList.length + anims.length);
  const root = out.n; out.u32(0x726F6F74); out.u32(0);
  const folders = ['3DModels(NW4R)', ...(texList.length ? ['Textures(NW4R)'] : []), ...(anims.length ? ['AnmChr(NW4R)'] : [])];
  const gRoot = writeDic(out, folders);
  const modelNames = [], mUsed = new Set();
  for (const M of models) { let nm = M.name, k = 1; while (mUsed.has(nm)) nm = M.name + '_' + (++k); mUsed.add(nm); modelNames.push(nm); }
  const gModels = writeDic(out, modelNames); gRoot.set(0, gModels.at);
  let gTex = null; if (texList.length) { gTex = writeDic(out, texList.map(t => t.name)); gRoot.set(1, gTex.at); }
  let gChr = null; if (anims.length) { gChr = writeDic(out, anims.map(a => a.name)); gRoot.set(folders.length - 1, gChr.at); }
  out.put32(root + 4, out.n - root);
  out.align(0x20);
  // MDL0s: copy their bytes, rebase their name references
  models.forEach((M, i) => {
    out.align(0x20);
    const mdlAt = out.n; gModels.set(i, mdlAt);
    const mb = M.w.bytes(); out.room(mb.length); out.b.set(mb, out.n); out.n += mb.length;
    out.puts32(mdlAt + 0x0C, -mdlAt);
    for (const r of M.w.names) out.names.push({ at: r.at + mdlAt, base: r.base + mdlAt, str: r.str });
  });
  // TEX0 v1, RGBA8, one level
  texList.forEach(({ name, t }, i) => {
    out.align(0x20); const at = out.n; gTex.set(i, at);
    const px = rgba8Tex(t);
    out.u32(0x54455830); out.u32(0); out.u32(1); out.s32(-at); out.u32(0x40); out.name(at, name);
    out.u32(0); out.u16(t.width); out.u16(t.height); out.u32(6); out.u32(1); out.f32(0); out.f32(0); out.u32(0); out.zero(12);
    out.room(px.length); out.b.set(px, out.n); out.n += px.length; out.align(0x20);
    out.put32(at + 4, out.n - at);
  });
  anims.forEach((a, i) => { out.align(0x20); gChr.set(i, out.n); writeChr0(out, out.n, a); });
  out.strings(); out.align(0x20);
  out.put32(8, out.n);
  return [[scene.name + '.brres', out.bytes()]];
}


// ------------------------------------------------------------------ PMX 2.0 (MikuMikuDance / MikuMikuMoving / PMXEditor)
// Left-handed Y-up: z is negated (characters then face -Z, MMD's usual facing) and triangles are written in
// the order PMX readers expect after that mirror (as mmd_tools reads them). 1 MMD unit = 8 cm (12.5 per metre).
// Bones: a "Root" bone (全ての親) at the origin, then every rig; one material per model x game material; the
// game's vertex colours go in additional UV 1 (PMX has no colour channel). Texts are UTF-16LE.
class LEW {
  constructor() { this.b = new Uint8Array(1 << 16); this.n = 0; }
  room(k) { if (this.n + k > this.b.length) { let L = this.b.length; while (this.n + k > L) L *= 2; const nb = new Uint8Array(L); nb.set(this.b.subarray(0, this.n)); this.b = nb; } }
  get dv() { return new DataView(this.b.buffer, 0, this.b.length); }
  u8(v) { this.room(1); this.b[this.n++] = v & 255; }
  i8(v) { this.u8(v); }
  u16(v) { this.room(2); this.dv.setUint16(this.n, v, true); this.n += 2; }
  i16(v) { this.room(2); this.dv.setInt16(this.n, v, true); this.n += 2; }
  i32(v) { this.room(4); this.dv.setInt32(this.n, v, true); this.n += 4; }
  f32(v) { this.room(4); this.dv.setFloat32(this.n, v, true); this.n += 4; }
  text(s) { s = String(s); this.i32(s.length * 2); this.room(s.length * 2); for (let i = 0; i < s.length; i++) this.u16(s.charCodeAt(i)); }
  bytes() { return this.b.slice(0, this.n); }
}
const PMX_SCALE = 12.5;
async function pmx(scene, png) {
  // K-On! alternate faces (smile / failure / blush) are exported too, transparent, and switched by material morphs
  const alts = scene.meshes.filter(m => m.expression && m.expression !== 'neutral' && m.T && m.T.length);
  const wasHidden = alts.map(m => m.hidden); alts.forEach(m => { m.hidden = false; });
  let built;
  try { built = build(scene); } finally { alts.forEach((m, i) => { m.hidden = wasHidden[i]; }); }
  const { meshes, mats } = built, S = PMX_SCALE;
  const src = scene.meshes.filter(m => m.T && m.T.length && (!m.hidden || alts.includes(m)));
  const exprOf = x => { const m = src[meshes.indexOf(x)]; return m && m.expression ? m.expression : null; };
  const P = p => [p[0] * S, p[1] * S, -p[2] * S];
  // ---- bones
  const bones = [{ name: '全ての親', en: 'Root', pos: [0, 0, 0], parent: -1, root: true }];
  const rigBase = new Map(), rigBones = [];
  for (const x of meshes) if (x.skin && !rigBase.has(x.skin.rig)) {
    const sk = x.skin, base = bones.length; rigBase.set(sk.rig, base);
    const own = [];
    sk.names.forEach((nm, b) => {
      const W = sk.bind_world[b];
      bones.push({ name: nm, short: nm.startsWith(x.name + '_') ? nm.slice(x.name.length + 1) : nm, pos: P([W[3], W[7], W[11]]), parent: sk.parents[b] < 0 ? 0 : base + sk.parents[b], top: sk.parents[b] < 0 });
      own.push(base + b);
    });
    rigBones.push({ name: x.name, list: own });
  }
  // names without the model prefix when they stay unique across the model
  const shorts = bones.slice(1).map(b => b.short);
  if (new Set(shorts).size === shorts.length) bones.slice(1).forEach(b => { b.name = b.short; });
  bones.slice(1).forEach(b => { b.en = b.name; });
  // ---- textures, materials
  const texList = usedTextures(scene, mats), texIdx = new Map(texList.map((ti, i) => [ti, i]));
  const matBy = new Map(mats.map(m => [m.name, m]));
  // ---- vertices / faces / materials, one PMX material per model x game material
  const V = [], F = [], M = [];
  for (const x of meshes) {
    const v0 = V.length, base = x.skin ? rigBase.get(x.skin.rig) : 0;
    x.P.forEach((p, i) => {
      let inf = [[0, 1]];
      if (x.skin) {
        inf = []; x.skin.joints[i].forEach((j, q) => { const w = x.skin.weights[i][q]; if (w > 1e-5) inf.push([base + j, w]); });
        if (!inf.length) inf = [[base, 1]];
        const t = inf.reduce((a, c) => a + c[1], 0); inf.forEach(c => { c[1] /= t; }); inf.sort((a, b) => b[1] - a[1]);
      }
      const c = x.C[i] || [255, 255, 255, 255];
      V.push({ p: P(p), n: [x.N[i][0], x.N[i][1], -x.N[i][2]], uv: x.UV[i], c: [c[0] / 255, c[1] / 255, c[2] / 255, (c[3] === undefined ? 255 : c[3]) / 255], inf });
    });
    for (const g of x.groups) {
      const f0 = F.length;
      for (let k = 0; k < g.idx.length; k += 3) F.push(v0 + g.idx[k], v0 + g.idx[k + 2], v0 + g.idx[k + 1]);
      const mt = matBy.get(g.name);
      M.push({ name: x.name + '_' + g.name, tex: mt.texture != null ? texIdx.get(mt.texture) : -1, both: !(scene.cull !== false || mt.single), count: F.length - f0, expr: exprOf(x) });
    }
  }
  const isz = (n, signed) => (signed ? (n <= 127 ? 1 : n <= 32767 ? 2 : 4) : (n <= 255 ? 1 : n <= 65535 ? 2 : 4));
  const vS = isz(V.length, false), tS = isz(texList.length, true), mS = isz(M.length, true), bS = isz(bones.length, true);
  const w = new LEW();
  const idx = (sz, v) => (sz === 1 ? w.i8(v) : sz === 2 ? w.i16(v) : w.i32(v));
  const vidx = v => (vS === 1 ? w.u8(v) : vS === 2 ? w.u16(v) : w.i32(v));
  w.u8(0x50); w.u8(0x4D); w.u8(0x58); w.u8(0x20); w.f32(2.0);
  w.u8(8); [0, 1, vS, tS, mS, bS, 1, 1].forEach(v => w.u8(v));          // morph index size 1 (at most 3 morphs)          // UTF-16LE, 1 additional UV (vertex colour)
  w.text(scene.name); w.text(scene.name);
  const note = 'Code K-On! Model Editor export of ' + scene.name + '. Vertex colours are in additional UV 1.';
  w.text(note); w.text(note);
  w.i32(V.length);
  for (const v of V) {
    v.p.forEach(c => w.f32(c)); v.n.forEach(c => w.f32(c)); w.f32(v.uv[0]); w.f32(v.uv[1]); v.c.forEach(c => w.f32(c));
    const inf = v.inf;
    if (inf.length === 1) { w.u8(0); idx(bS, inf[0][0]); }
    else if (inf.length === 2) { w.u8(1); idx(bS, inf[0][0]); idx(bS, inf[1][0]); w.f32(inf[0][1]); }
    else { w.u8(2); for (let k = 0; k < 4; k++) idx(bS, k < inf.length ? inf[k][0] : 0); for (let k = 0; k < 4; k++) w.f32(k < inf.length ? inf[k][1] : 0); }
    w.f32(1);                                                            // edge scale
  }
  w.i32(F.length); F.forEach(vidx);
  w.i32(texList.length); texList.forEach(ti => w.text(texFile(scene, ti)));
  w.i32(M.length);
  for (const m of M) {
    w.text(m.name); w.text(m.name);
    [1, 1, 1, m.expr && m.expr !== 'neutral' ? 0 : 1].forEach(v => w.f32(v));   // diffuse (alternate faces start transparent)
    [0, 0, 0].forEach(v => w.f32(v)); w.f32(5);                           // specular, strength
    [0.5, 0.5, 0.5].forEach(v => w.f32(v));                               // ambient
    w.u8((m.both ? 1 : 0) | 2 | 4 | 8);                                   // double-sided, ground shadow, self shadow cast / receive
    [0, 0, 0, 1].forEach(v => w.f32(v)); w.f32(1);                        // edge colour, size (edge off)
    idx(tS, m.tex); idx(tS, -1); w.u8(0);                                 // texture, no sphere map
    w.u8(1); w.u8(0);                                                     // shared toon01
    w.text(''); w.i32(m.count);
  }
  w.i32(bones.length);
  bones.forEach((b, i) => {
    const kids = bones.map((c, k) => (c.parent === i ? k : -1)).filter(k => k >= 0);
    const flags = (kids.length ? 1 : 0) | 2 | ((b.root || b.top) ? 4 : 0) | 8 | 16;
    w.text(b.name); w.text(b.en); b.pos.forEach(v => w.f32(v)); idx(bS, b.parent); w.i32(0); w.u16(flags);
    if (kids.length) idx(bS, kids[0]);
    else { const pp = b.parent >= 0 ? bones[b.parent].pos : [b.pos[0], b.pos[1] - 1, b.pos[2]]; [0, 1, 2].forEach(k => w.f32((b.pos[k] - pp[k]) * 0.25)); }
  });
  // material morphs for K-On! faces: smile / failure show their face and hide the neutral one; blush adds its overlay
  const morphs = [];
  for (const [lab, jp] of [['smile', '笑い'], ['failure', '困る'], ['blush', '照れ']]) {
    const on = M.map((m, i) => (m.expr === lab ? i : -1)).filter(i => i >= 0);
    if (!on.length) continue;
    const off = lab === 'blush' ? [] : M.map((m, i) => (m.expr === 'neutral' ? i : -1)).filter(i => i >= 0);
    morphs.push({ jp, en: lab, on, off });
  }
  w.i32(morphs.length);
  const matOffset = (mi, op, d) => {
    idx(mS, mi); w.u8(op);
    d.forEach(v => w.f32(v));                                              // diffuse
    const rest = op === 0 ? [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1] : new Array(24).fill(0);
    rest.forEach(v => w.f32(v));                                           // specular 3, strength, ambient 3, edge 4, edge size, tex / sphere / toon tints 12
  };
  for (const mo of morphs) {
    w.text(mo.jp); w.text(mo.en); w.u8(4); w.u8(8); w.i32(mo.on.length + mo.off.length);
    mo.on.forEach(mi => matOffset(mi, 1, [0, 0, 0, 1]));                  // add alpha 1
    mo.off.forEach(mi => matOffset(mi, 0, [1, 1, 1, 0]));                 // multiply alpha by 0
  }
  // display frames: the two MMD requires (Root, Exp), then one per rig
  w.i32(2 + rigBones.length);
  w.text('Root'); w.text('Root'); w.u8(1); w.i32(1); w.u8(0); idx(bS, 0);
  w.text('表情'); w.text('Exp'); w.u8(1); w.i32(morphs.length); morphs.forEach((_, i) => { w.u8(1); w.i8(i); });
  for (const r of rigBones) { w.text(r.name); w.text(r.name); w.u8(0); w.i32(r.list.length); r.list.forEach(b => { w.u8(0); idx(bS, b); }); }
  w.i32(0); w.i32(0);                                                     // rigid bodies, joints
  return [[scene.name + '.pmx', w.bytes()], ...await texFiles(scene, mats, png)];
}

async function exportScene(scene, fmt, png) {
  switch (fmt) {
    case 'glb': return gltf(scene, png, true);
    case 'gltf': return gltf(scene, png, false);
    case 'fbx': return fbx(scene, png);
    case 'dae': return dae(scene, png);
    case 'smd': return smd(scene, png);
    case 'obj': return obj(scene, png);
    case 'brres': return brres(scene);
    case 'pmx': return pmx(scene, png);
  }
  throw new Error('Unknown format ' + fmt);
}
G.CodeKExport = { exportScene, zip, build, crc32, concat, brresModel, chr0Clips, matchClip, clipLocal };
})(typeof globalThis !== 'undefined' ? globalThis : window);
