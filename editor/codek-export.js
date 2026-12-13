// Code K-On! exporters: glTF / GLB / FBX (binary 7.4) / DAE / SMD / OBJ + ZIP packer.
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
  for (const k of ['textures', 'images', 'materials', 'samplers']) if (!gl[k].length || (k === 'samplers' && !gl.textures.length)) delete gl[k];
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

async function exportScene(scene, fmt, png) {
  switch (fmt) {
    case 'glb': return gltf(scene, png, true);
    case 'gltf': return gltf(scene, png, false);
    case 'fbx': return fbx(scene, png);
    case 'dae': return dae(scene, png);
    case 'smd': return smd(scene, png);
    case 'obj': return obj(scene, png);
  }
  throw new Error('Unknown format ' + fmt);
}
G.CodeKExport = { exportScene, zip, build, crc32, concat };
})(typeof globalThis !== 'undefined' ? globalThis : window);
