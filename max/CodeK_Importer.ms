/*
    Code K-On! Importer for 3ds Max  (v1.0)
    ---------------------------------------
    Imports the level packages reverse-engineered from L230 / L245:
        <level>.PC / .PSP / .GCN   geometry  (MWLD world mesh + DYNO dynamic objects)
        <level>tin.pc              texture directory + material table
        <level>gfx.pc              texture pixels (PS2-swizzled 8bpp, PSP-swizzled, GameCube CMPR / RGBA8)

    Creates: one Editable Mesh per object, UVs (channel 1), vertex colours (channel 0) and
    vertex alpha (channel -2), optional explicit game normals (Edit_Normals), a Multi/Sub-Object
    material wired to decoded PNG textures (alpha -> opacity), all parented to a level dummy.

    Skinned objects (e.g. L100's PLAY_ODD) get a Bone hierarchy in the recovered bind pose, a Skin
    modifier with the game's two-bone weights, and any of the level's animation clips keyed on the
    timeline at 30 fps (one after another, with note-track markers).

    Usage:  Scripting > Run Script... > CodeK_Importer.ms   (Max 2012 or newer, .NET 4)
    The heavy lifting (LZSS, swizzles, CMPR) is done by a small C# helper compiled in memory
    the first time the script runs.
*/

global CodeK_Asm
global CodeK_Factory
global CodeK_FactorySrc
global CodeK_ImporterRollout
global CodeK_ImporterFloater
global CodeK_LastScene
global CodeK_LastBones = #()     -- #(#(meshIndex, bones array), ...)
global CodeK_ExportSets = #()    -- what the last import action brought in: #(#(scene, 0-based mesh indices, root, unitScale), ...)

fn CodeK_Source = (
"// Code K-On! runtime helper for 3ds Max (compiled in-process by CodeK_Importer.ms).
// C# 5 / .NET Framework 4.x only. No external dependencies (PNG writer is built in).
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Text;

namespace CodeK
{
    public class MeshData
    {
        public string Name;
        public string Kind;
        public string Source;
        public float[] Positions;   // Max space (Z up), scaled
        public float[] Normals;     // Max space
        public float[] UVs;         // u, v (bottom-left origin)
        public int[] Colors;        // r,g,b,a 0..255
        public int[] Faces;         // a,b,c (0-based)
        public int[] FaceMats;      // material id per face
        public int[] FaceSets = new int[0];   // triangle set (the game's draw batch: world group, display list, mesh set) per face
        public string Space = \"world\";
        // skinning (empty when the object has no skeleton)
        public int[] BoneParents = new int[0];       // -1 = root
        public string[] BoneNames = new string[0];
        public float[] BoneBind = new float[0];      // 12 floats per bone: Max matrix3 rows (x axis, y axis, z axis, position)
        public int WeightsPerVertex = 2;
        public bool Hidden;                          // alternate face expressions: import hidden
        public int ShareSkinOf = -1;                 // index of an earlier mesh whose bones this one reuses
        public int[] VertBones = new int[0];         // WeightsPerVertex per vertex, -1 = unused
        public float[] VertWeights = new float[0];   // WeightsPerVertex per vertex
        public string[] ClipNames = new string[0];
        public int[] ClipFrames = new int[0];
        public int BoneCount { get { return BoneParents.Length; } }
        public int VertexCount { get { return Positions.Length / 3; } }
        public int FaceCount { get { return Faces.Length / 3; } }
    }

    public class TexData
    {
        public int Index;
        public int Format;
        public int Width;
        public int Height;
        public int Mips;
        public string Path;
        public bool HasAlpha;
        public string Name;          // recovered from what draws the texture (TexNamer); \"texNN\" without a level
    }

    // Bone names: the files carry none (a skeleton is offsets + parents). The characters were built on a 3ds Max
    // Biped and keep its bone order and hierarchy, so the Biped names are recovered from the structure (same
    // indices on Wii/GameCube, PSP and PC/PS2). Mirrors codek/bonenames.py and the editor's boneNames.
    static class BoneNamer
    {
        static List<int> Kids(int[] P, int b) { List<int> o = new List<int>(); for (int c = 0; c < P.Length; c++) if (P[c] == b) o.Add(c); return o; }
        static List<int> Chain(int[] P, int b) { List<int> o = new List<int>(); o.Add(b); for (;;) { List<int> k = Kids(P, o[o.Count - 1]); if (k.Count != 1) return o; o.Add(k[0]); } }
        static string Side(double x, double lx) { return (x > 0) == (lx > 0) ? \"L\" : \"R\"; }
        static string Num(int j) { return j == 0 ? \"\" : j.ToString(); }
        static double Top(int[] P, double[][] w, int c)
        {
            double best = w[c][1]; Stack<int> st = new Stack<int>(); st.Push(c);
            while (st.Count > 0) { int x = st.Pop(); best = Math.Max(best, w[x][1]); foreach (int k in Kids(P, x)) st.Push(k); }
            return best;
        }
        static string[] Biped(int[] P, double[][] w)
        {
            int n = P.Length; List<int> roots = new List<int>(); for (int b = 0; b < n; b++) if (P[b] < 0) roots.Add(b);
            if (roots.Count != 1 || n < 14) return null;
            int root = roots[0]; List<int> k0 = Kids(P, root); if (k0.Count != 1) return null;
            int pelvis = k0[0]; List<int> pk = Kids(P, pelvis);
            List<int> legs = new List<int>(), ups = new List<int>();
            foreach (int c in pk) { List<int> ch = Chain(P, c); if (ch.Count == 4 && w[ch[3]][1] < w[pelvis][1] * 0.25) legs.Add(c); }
            foreach (int c in pk) if (!legs.Contains(c) && w[c][1] > w[pelvis][1]) ups.Add(c);
            if (legs.Count != 2 || ups.Count == 0) return null;
            int spine0 = ups[0]; foreach (int c in ups) if (Top(P, w, c) > Top(P, w, spine0)) spine0 = c;
            List<int> lc = Chain(P, legs[0]); double lx = (w[lc[3]][2] - w[lc[2]][2]) >= 0 ? 1 : -1;
            string[] N = new string[n];
            N[root] = \"Bip01\"; N[pelvis] = \"Bip01 Pelvis\";
            string[] legParts = { \"Thigh\", \"Calf\", \"Foot\", \"Toe0\" };
            foreach (int c in legs) { string sd = Side(w[c][0], lx); List<int> ch = Chain(P, c); for (int i = 0; i < 4; i++) N[ch[i]] = \"Bip01 \" + sd + \" \" + legParts[i]; }
            int bb = spine0, neck = -1; List<int> spine = new List<int>();
            for (;;)
            {
                List<int> kk = Kids(P, bb); int sides = 0; foreach (int c in kk) if (Math.Abs(w[c][0] - w[bb][0]) > 30) sides++;
                if (sides >= 2) { neck = bb; break; }
                if (kk.Count != 1) return null;
                spine.Add(bb); bb = kk[0];
            }
            for (int i = 0; i < spine.Count; i++) N[spine[i]] = \"Bip01 Spine\" + Num(i);
            N[neck] = \"Bip01 Neck\";
            List<int> arms = new List<int>(), heads = new List<int>();
            foreach (int c in Kids(P, neck)) { if (Math.Abs(w[c][0] - w[neck][0]) > 30) arms.Add(c); else heads.Add(c); }
            foreach (int h in heads)
            {
                N[h] = \"Bip01 Head\";
                foreach (int c in Kids(P, h))
                {
                    double dx = w[c][0] - w[h][0], fwd = (w[c][2] - w[h][2]) * lx;
                    string where = Math.Abs(fwd) > Math.Abs(dx) ? (fwd < 0 ? \"Back\" : \"Front\") : Side(dx, lx);
                    List<int> ch = Chain(P, c); for (int j = 0; j < ch.Count; j++) N[ch[j]] = \"Bip01 Hair \" + where + Num(j);
                }
            }
            string[] armParts = { \"Clavicle\", \"UpperArm\", \"Forearm\", \"Hand\" };
            foreach (int c in arms)
            {
                string sd = Side(w[c][0], lx); List<int> ch = Chain(P, c);
                for (int i = 0; i < ch.Count && i < 4; i++) N[ch[i]] = \"Bip01 \" + sd + \" \" + armParts[i];
                if (ch.Count < 4) continue;
                int hand = ch[3], f = 0;
                foreach (int fc in Kids(P, hand))
                {
                    List<int> c2 = Chain(P, fc); double reach = 0;
                    foreach (int x in c2) reach = Math.Max(reach, Math.Abs(w[x][0] - w[hand][0]) + Math.Abs(w[x][2] - w[hand][2]));
                    if (reach > 2000) { for (int j = 0; j < c2.Count; j++) N[c2[j]] = \"Bip01 \" + sd + \" Weapon\" + Num(j); continue; }
                    for (int j = 0; j < c2.Count; j++) N[c2[j]] = \"Bip01 \" + sd + \" Finger\" + f + Num(j);
                    f++;
                }
            }
            List<int> extras = new List<int>(); foreach (int c in pk) if (!legs.Contains(c) && c != spine0) extras.Add(c);
            int t = 0;
            foreach (int c in extras)
            {
                List<int> ch = Chain(P, c); if (ch.Count <= 1) continue;
                for (int j = 0; j < ch.Count; j++) N[ch[j]] = \"Bip01 Tail\" + (t == 0 ? \"\" : (t + 1).ToString()) + Num(j);
                t++;
            }
            foreach (int c in extras)
            {
                if (N[c] != null) continue;
                double dx = w[c][0] - w[pelvis][0], fwd = (w[c][2] - w[pelvis][2]) * lx;
                N[c] = \"Bip01 Skirt \" + (Math.Abs(dx) > 1.5 * Math.Abs(fwd) ? \"Side\" : (fwd > 0 ? \"Front\" : \"Back\")) + \" \" + Side(dx, lx);
            }
            return N;
        }
        static bool Full(string[] N) { foreach (string x in N) if (x == null) return false; return true; }
        static string[] Table(string name, int[] P, double[][] w)
        {
            int n = P.Length; string up = (name ?? \"\").ToUpper();
            if (n == 1) return new string[] { \"Root\" };
            if (up.Contains(\"WINGS\") && n == 11)
            {
                string[] N = new string[n]; N[0] = \"Wings Root\";
                foreach (int c in Kids(P, 0))
                {
                    string sd = Side(w[c][0], 1); N[c] = \"Wing \" + sd + \" Base\";
                    List<int> mk = Kids(P, c); if (mk.Count == 0) return null; int mid = mk[0]; N[mid] = \"Wing \" + sd + \" Arm\";
                    List<int> k = Kids(P, mid); if (k.Count == 0) return null;
                    int tip = k[0]; foreach (int x in k) if (Kids(P, x).Count < Kids(P, tip).Count) tip = x;
                    N[tip] = \"Wing \" + sd + \" Tip\";
                    foreach (int x in k) if (x != tip) { N[x] = \"Wing \" + sd + \" Feather\"; foreach (int y in Kids(P, x)) N[y] = \"Wing \" + sd + \" Feather Tip\"; }
                }
                return Full(N) ? N : null;
            }
            if (up.Contains(\"FAN\") && n == 3)
            {
                string[] N = new string[n]; N[0] = \"Fan Root\"; foreach (int c in Kids(P, 0)) N[c] = \"Fan Blade \" + Side(w[c][0], 1);
                return Full(N) ? N : null;
            }
            if (up.Contains(\"BLOCK\") && n == 14)
            {
                string[] N = new string[n]; N[0] = \"Body\";
                foreach (int c in Kids(P, 0))
                {
                    List<int> k = Kids(P, c); if (k.Count == 0) { N[c] = \"Top\"; continue; }
                    double z = w[c][2]; string row = z > 300 ? \"Front\" : (z < -300 ? \"Back\" : \"Mid\"), sd = Side(w[c][0], 1);
                    N[c] = \"Leg \" + row + \" \" + sd + \" Upper\"; N[k[0]] = \"Leg \" + row + \" \" + sd + \" Lower\";
                }
                return Full(N) ? N : null;
            }
            if (up.Contains(\"DESERT_HORS\") && n == 36) return DesertHorse(P, w);   // Desert boss horse (L150)
            if (up.Contains(\"DESERT_BRAS\") && n == 18)                            // Desert boss arm (L150)
            {
                string[] N = new string[n]; N[0] = \"Body\";
                List<int> k = Kids(P, 0), arm = new List<int>(); foreach (int c in k) if (Kids(P, c).Count > 1) arm.Add(c);
                if (arm.Count != 1) return null;
                int a0 = arm[0]; N[a0] = \"Arm\";
                List<int> plates = Kids(P, a0);
                Func<int, double> d2 = c => { double t = 0; for (int i = 0; i < 3; i++) t += (w[c][i] - w[a0][i]) * (w[c][i] - w[a0][i]); return t; };
                plates.Sort((x, y) => d2(x).CompareTo(d2(y)));
                for (int i = 0; i < plates.Count; i++) N[plates[i]] = \"Arm Plate \" + (i + 1);
                int si = 0;
                foreach (int c in k) { if (c == a0) continue; si++; N[c] = \"Spike \" + si; foreach (int y in Kids(P, c)) N[y] = \"Spike \" + si + \" Tip\"; }
                return Full(N) ? N : null;
            }
            if (up.Contains(\"DESERT_CROS\") && n == 5) return new string[] { \"Cross Root\", \"Cross Arm 1\", \"Cross Arm 2\", \"Cross Arm 3\", \"Cross Arm 4\" };
            if (up.EndsWith(\"_MAN\") && n == 13)
            {
                string[] N = new string[n]; N[0] = \"Manta Root\";
                foreach (int c in Kids(P, 0))
                {
                    if (w[c][2] > w[0][2])
                    {
                        N[c] = \"Manta Body\";
                        foreach (int x in Kids(P, c))
                        {
                            List<int> k = Chain(P, x);
                            if (k.Count == 1) N[x] = \"Manta Head\";
                            else { string sd = Side(w[x][0], 1); for (int j = 0; j < k.Count; j++) N[k[j]] = \"Manta Wing \" + sd + \" \" + (j + 1); }
                        }
                    }
                    else { List<int> k = Chain(P, c); for (int j = 0; j < k.Count; j++) N[k[j]] = \"Manta Tail\" + Num(j); }
                }
                return Full(N) ? N : null;
            }
            return null;
        }
        static string[] DesertHorse(int[] P, double[][] w)
        {
            string[] N = new string[P.Length]; N[0] = \"Body\";
            string[] legParts = { \"Upper\", \"Lower\", \"Ankle\", \"Spike\", \"Spike Tip\" }, headParts = { \"Head\", \"Head1\", \"Face\" };
            foreach (int c in Kids(P, 0))
            {
                List<int> ch = Chain(P, c); double dx = w[c][0] - w[0][0], dz = w[c][2] - w[0][2];
                if (ch.Count == 5 && Math.Abs(dx) > 500)
                {
                    string where = (dz > 0 ? \"Front\" : \"Back\") + \" \" + Side(dx, 1);
                    for (int i = 0; i < 5; i++) N[ch[i]] = \"Leg \" + where + \" \" + legParts[i];
                }
                else if (w[c][1] > w[0][1])
                {
                    int x = c, j = 0;
                    while (Kids(P, x).Count == 1) { N[x] = \"Neck\" + Num(j); j++; x = Kids(P, x)[0]; }
                    N[x] = \"Neck\" + Num(j);
                    foreach (int y in Kids(P, x))
                    {
                        if (Kids(P, y).Count == 0) { N[y] = \"Horn \" + Side(w[y][0] - w[x][0], 1); continue; }
                        List<int> h = Chain(P, y); for (int i = 0; i < h.Count && i < 3; i++) N[h[i]] = headParts[i];
                        int last = h[h.Count - 1];
                        foreach (int z in Kids(P, last)) { double ddx = w[z][0] - w[last][0]; N[z] = Math.Abs(ddx) < 300 ? \"Jaw\" : \"Face \" + Side(ddx, 1); }
                    }
                }
                else { List<int> t = Chain(P, c); for (int j = 0; j < t.Count; j++) N[t[j]] = \"Tail\" + Num(j); }
            }
            return Full(N) ? N : null;
        }
        static string[] Generic(int[] P, double[][] w)
        {
            int n = P.Length, nroots = 0; foreach (int p in P) if (p < 0) nroots++;
            string[] N = new string[n];
            for (int b = 0; b < n; b++) if (P[b] < 0) N[b] = nroots == 1 ? \"Root\" : \"Root\" + b;
            int count = 0;
            for (int b = 0; b < n; b++)
            {
                int p = P[b];
                if (p >= 0 && N[p] != null && (Kids(P, p).Count > 1 || P[p] < 0) && N[b] == null)
                {
                    count++; string sd = Math.Abs(w[b][0]) < 30 ? \"C\" : Side(w[b][0], 1);
                    List<int> ch = Chain(P, b); for (int j = 0; j < ch.Count; j++) N[ch[j]] = \"Chain\" + count.ToString(\"00\") + \" \" + sd + \" \" + (j + 1);
                }
            }
            return N;
        }
        // world: bind-pose world positions in game units
        public static string[] Names(string model, int[] P, double[][] w)
        {
            string[] N = null;
            try { N = Biped(P, w) ?? Table(model, P, w) ?? Generic(P, w); } catch (Exception) { N = null; }
            if (N == null) N = new string[P.Length];
            Dictionary<string, int> seen = new Dictionary<string, int>(); string[] o = new string[P.Length];
            for (int b = 0; b < P.Length; b++)
            {
                string nm = N[b] ?? (\"Bone\" + b.ToString(\"00\"));
                if (seen.ContainsKey(nm)) { seen[nm]++; nm = nm + \" \" + seen[nm]; } else seen[nm] = 0;
                o[b] = nm;
            }
            return o;
        }
    }


    // ------------------------------------------------------------------ export from the game data (glTF / GLB / SMD)
    // Works on the Scene of an import (Max space, Z up, scaled by unitScale) and writes what the Model Editor and
    // the Python tools write: glTF / GLB in Y-up metres (x, z, -y) with skins and one animation per clip name;
    // SMD in Source's Z-up centimetres (Max axes) with a reference file and one file per clip of the main rig.
    public static class Exporter
    {
        static string Esc(string s)
        {
            StringBuilder b = new StringBuilder(\"\\\"\");
            foreach (char c in s ?? \"\") { if (c == '\"' || c == '\\\\') b.Append('\\\\').Append(c); else if (c < 32) b.Append(\"\\\\u\").Append(((int)c).ToString(\"x4\")); else b.Append(c); }
            return b.Append('\"').ToString();
        }
        static string F(double v) { return double.IsNaN(v) || double.IsInfinity(v) ? \"0\" : v.ToString(\"R\", System.Globalization.CultureInfo.InvariantCulture); }
        static string FA(IEnumerable<double> a) { List<string> l = new List<string>(); foreach (double v in a) l.Add(F(v)); return \"[\" + string.Join(\",\", l.ToArray()) + \"]\"; }
        public static string ClipName(string n) { return System.Text.RegularExpressions.Regex.Replace(n ?? \"\", @\"\\.A?N?I?$\", \"\", System.Text.RegularExpressions.RegexOptions.IgnoreCase); }
        public static string SafeFile(string n) { foreach (char c in Path.GetInvalidFileNameChars()) n = n.Replace(c, '_'); return n; }

        // Max bones are built with local X = game X, Y = -game Z, Z = game Y (see Factory.MaxMatrix); undo that so the
        // exported bone axes are the game's, as in the Model Editor and Python exports. Component k of game axis c.
        static double GameAxis(float[] r, int o, int c, int k) { return c == 0 ? r[o + k] : c == 1 ? r[o + 6 + k] : -r[o + 3 + k]; }
        // Max matrix3 rows (x axis, y axis, z axis, position) -> 4x4 column-vector matrix in glTF space (metres)
        static double[] ToGl(float[] r, int o, double unitScale)
        {
            // C: max (x, y, z) -> gl (x, z, -y); G = C * M * C^T; columns of M are the Max rows
            double[,] M = new double[3, 3];
            for (int c = 0; c < 3; c++) for (int k = 0; k < 3; k++) M[k, c] = GameAxis(r, o, c, k);
            int[] map = { 0, 2, 1 }; double[] sg = { 1, 1, -1 };   // gl axis i = sg[i] * max axis map[i]
            double[] G = new double[16];
            for (int i = 0; i < 3; i++) for (int j = 0; j < 3; j++) G[i * 4 + j] = sg[i] * sg[j] * M[map[i], map[j]];
            double[] t = { r[o + 9], r[o + 10], r[o + 11] };
            for (int i = 0; i < 3; i++) G[i * 4 + 3] = sg[i] * t[map[i]] / unitScale;
            G[15] = 1; return G;
        }
        static double[] Mul(double[] A, double[] B) { double[] C = new double[16]; for (int i = 0; i < 4; i++) for (int j = 0; j < 4; j++) { double s = 0; for (int k = 0; k < 4; k++) s += A[i * 4 + k] * B[k * 4 + j]; C[i * 4 + j] = s; } return C; }
        static double[] Inv(double[] M)   // rigid (orthonormal 3x3 + translation)
        {
            double[] R = new double[16];
            for (int i = 0; i < 3; i++) for (int j = 0; j < 3; j++) R[i * 4 + j] = M[j * 4 + i];
            for (int i = 0; i < 3; i++) R[i * 4 + 3] = -(R[i * 4] * M[3] + R[i * 4 + 1] * M[7] + R[i * 4 + 2] * M[11]);
            R[15] = 1; return R;
        }
        static double[] Quat(double[] M)
        {
            double m00 = M[0], m11 = M[5], m22 = M[10], tr = m00 + m11 + m22, x, y, z, w;
            if (tr > 0) { double s = Math.Sqrt(tr + 1) * 2; w = 0.25 * s; x = (M[9] - M[6]) / s; y = (M[2] - M[8]) / s; z = (M[4] - M[1]) / s; }
            else if (m00 > m11 && m00 > m22) { double s = Math.Sqrt(1 + m00 - m11 - m22) * 2; w = (M[9] - M[6]) / s; x = 0.25 * s; y = (M[1] + M[4]) / s; z = (M[2] + M[8]) / s; }
            else if (m11 > m22) { double s = Math.Sqrt(1 + m11 - m00 - m22) * 2; w = (M[2] - M[8]) / s; x = (M[1] + M[4]) / s; y = 0.25 * s; z = (M[6] + M[9]) / s; }
            else { double s = Math.Sqrt(1 + m22 - m00 - m11) * 2; w = (M[4] - M[1]) / s; x = (M[2] + M[8]) / s; y = (M[6] + M[9]) / s; z = 0.25 * s; }
            double l = Math.Sqrt(x * x + y * y + z * z + w * w); return new double[] { x / l, y / l, z / l, w / l };
        }

        class Rig { public int Mesh; public int[] Parents; public string[] Names; public double[][] Bind; public int NodeBase; public int Skin; }
        class Mat { public int Id; public string Name; public int Tex; public bool Single; }

        static Rig RigOf(Scene sc, int mi, Dictionary<int, Rig> rigs, double unitScale)
        {
            int owner = sc.Meshes[mi].ShareSkinOf >= 0 ? sc.Meshes[mi].ShareSkinOf : mi;
            MeshData md = sc.Meshes[owner];
            if (md.BoneCount == 0) return null;
            Rig r;
            if (rigs.TryGetValue(owner, out r)) return r;
            r = new Rig(); r.Mesh = owner; r.Parents = md.BoneParents; r.Names = md.BoneNames; r.Bind = new double[md.BoneCount][];
            for (int b = 0; b < md.BoneCount; b++) r.Bind[b] = ToGl(md.BoneBind, b * 12, unitScale);
            rigs[owner] = r; return r;
        }
        static double[] Local(Rig r, double[][] W, int b) { return r.Parents[b] < 0 ? W[b] : Mul(Inv(W[r.Parents[b]]), W[b]); }
        static double[][] Pose(Scene sc, Rig r, int clip, int frame, double unitScale)
        {
            float[] p = sc.ClipPose(r.Mesh, clip, frame);
            double[][] W = new double[r.Names.Length][];
            for (int b = 0; b < W.Length; b++) W[b] = ToGl(p, b * 12, unitScale);
            return W;
        }
        // the alpha of a texture: 0 opaque, 1 cut-out, 2 soft (blended), from its PNG
        static int AlphaKind(TexData t)
        {
            if (t == null || !t.HasAlpha || string.IsNullOrEmpty(t.Path) || !File.Exists(t.Path)) return 0;
            try
            {
                using (System.Drawing.Bitmap bm = new System.Drawing.Bitmap(t.Path))
                {
                    int soft = 0, low = 0, n = bm.Width * bm.Height;
                    for (int y = 0; y < bm.Height; y++) for (int x = 0; x < bm.Width; x++) { int a = bm.GetPixel(x, y).A; if (a > 16 && a < 240) soft++; if (a < 128) low++; }
                    return soft > n * 0.05 ? 2 : low > 0 ? 1 : 0;
                }
            }
            catch (Exception) { return 1; }
        }

        // ---- glTF 2.0 / GLB
        public static string WriteGltf(Scene sc, int[] meshIdx, string path, bool binary, double unitScale, bool cull)
        {
            string folder = Path.GetDirectoryName(Path.GetFullPath(path)), stem = Path.GetFileNameWithoutExtension(path);
            MemoryStream buf = new MemoryStream(); BinaryWriter bw = new BinaryWriter(buf);
            List<string> views = new List<string>(), accs = new List<string>();
            Func<byte[], int, int> addView = (data, target) =>
            {
                while (buf.Length % 4 != 0) bw.Write((byte)0);
                views.Add(\"{\\\"buffer\\\":0,\\\"byteOffset\\\":\" + buf.Length + \",\\\"byteLength\\\":\" + data.Length + (target > 0 ? \",\\\"target\\\":\" + target : \"\") + \"}\");
                bw.Write(data); return views.Count - 1;
            };
            Func<int, int, int, string, string, int> addAcc = (view, ctype, count, type, extra) =>
            { accs.Add(\"{\\\"bufferView\\\":\" + view + \",\\\"componentType\\\":\" + ctype + \",\\\"count\\\":\" + count + \",\\\"type\\\":\\\"\" + type + \"\\\"\" + extra + \"}\"); return accs.Count - 1; };
            Func<float[], byte[]> fl = a => { byte[] o = new byte[a.Length * 4]; Buffer.BlockCopy(a, 0, o, 0, o.Length); return o; };

            // materials / textures actually used
            List<Mat> mats = new List<Mat>(); Dictionary<int, int> matIndex = new Dictionary<int, int>(); List<int> texUsed = new List<int>();
            foreach (int mi in meshIdx) foreach (int id in sc.Meshes[mi].FaceMats)
                    if (!matIndex.ContainsKey(id))
                    {
                        Mat m = new Mat(); m.Id = id; m.Name = \"mat\" + id.ToString(\"00\");
                        m.Tex = id >= 0 && id < sc.MaterialTexture.Length ? sc.MaterialTexture[id] : -1;
                        if (m.Tex >= sc.Textures.Length || (m.Tex >= 0 && (sc.Textures[m.Tex] == null || string.IsNullOrEmpty(sc.Textures[m.Tex].Path) || !File.Exists(sc.Textures[m.Tex].Path)))) m.Tex = -1;
                        m.Single = id >= 0 && id < sc.MaterialSingle.Length && sc.MaterialSingle[id];
                        matIndex[id] = mats.Count; mats.Add(m);
                        if (m.Tex >= 0 && !texUsed.Contains(m.Tex)) texUsed.Add(m.Tex);
                    }
            List<string> images = new List<string>(), textures = new List<string>(), materials = new List<string>();
            Dictionary<int, int> texIndex = new Dictionary<int, int>();
            foreach (int ti in texUsed)
            {
                TexData t = sc.Textures[ti]; string nm = t.Name ?? (\"tex\" + ti.ToString(\"00\"));
                byte[] png = File.ReadAllBytes(t.Path);
                if (binary) images.Add(\"{\\\"name\\\":\" + Esc(nm) + \",\\\"mimeType\\\":\\\"image/png\\\",\\\"bufferView\\\":\" + addView(png, 0) + \"}\");
                else
                {
                    Directory.CreateDirectory(Path.Combine(folder, \"textures\"));
                    File.WriteAllBytes(Path.Combine(folder, \"textures\", nm + \".png\"), png);
                    images.Add(\"{\\\"name\\\":\" + Esc(nm) + \",\\\"uri\\\":\" + Esc(\"textures/\" + nm + \".png\") + \"}\");
                }
                texIndex[ti] = textures.Count; textures.Add(\"{\\\"sampler\\\":0,\\\"source\\\":\" + (images.Count - 1) + \",\\\"name\\\":\" + Esc(nm) + \"}\");
            }
            foreach (Mat m in mats)
            {
                int ak = m.Tex >= 0 ? AlphaKind(sc.Textures[m.Tex]) : 0;
                materials.Add(\"{\\\"name\\\":\" + Esc(m.Name) + \",\\\"pbrMetallicRoughness\\\":{\\\"baseColorFactor\\\":[1,1,1,1],\\\"metallicFactor\\\":0,\\\"roughnessFactor\\\":1\" +
                    (m.Tex >= 0 ? \",\\\"baseColorTexture\\\":{\\\"index\\\":\" + texIndex[m.Tex] + \"}\" : \"\") + \"},\\\"doubleSided\\\":\" + (!(cull || m.Single) ? \"true\" : \"false\") +
                    (ak == 2 ? \",\\\"alphaMode\\\":\\\"BLEND\\\"\" : ak == 1 ? \",\\\"alphaMode\\\":\\\"MASK\\\",\\\"alphaCutoff\\\":0.5\" : \",\\\"alphaMode\\\":\\\"OPAQUE\\\"\") + \"}\");
            }
            // nodes / meshes / skins
            List<string> nodes = new List<string>(), meshes = new List<string>(), skins = new List<string>(); List<int> sceneNodes = new List<int>();
            Dictionary<int, Rig> rigs = new Dictionary<int, Rig>();
            Dictionary<string, List<string>> animSamplers = new Dictionary<string, List<string>>(), animChannels = new Dictionary<string, List<string>>();
            List<string> animOrder = new List<string>();
            Dictionary<int, List<int>> kids = new Dictionary<int, List<int>>();
            List<string[]> nodeParts = new List<string[]>();   // name, rest; children appended at the end
            foreach (int mi in meshIdx)
            {
                MeshData md = sc.Meshes[mi]; int n = md.VertexCount;
                float[] P = new float[n * 3], N = new float[n * 3], T = new float[n * 2]; byte[] Cb = new byte[n * 4];
                double[] mn = { double.MaxValue, double.MaxValue, double.MaxValue }, mx = { double.MinValue, double.MinValue, double.MinValue };
                for (int v = 0; v < n; v++)
                {
                    double x = md.Positions[v * 3] / unitScale, y = md.Positions[v * 3 + 1] / unitScale, z = md.Positions[v * 3 + 2] / unitScale;
                    P[v * 3] = (float)x; P[v * 3 + 1] = (float)z; P[v * 3 + 2] = (float)-y;
                    for (int k = 0; k < 3; k++) { mn[k] = Math.Min(mn[k], P[v * 3 + k]); mx[k] = Math.Max(mx[k], P[v * 3 + k]); }
                    float nx = md.Normals.Length > v * 3 + 2 ? md.Normals[v * 3] : 0, ny = md.Normals.Length > v * 3 + 2 ? md.Normals[v * 3 + 1] : 0, nz = md.Normals.Length > v * 3 + 2 ? md.Normals[v * 3 + 2] : 1;
                    double l = Math.Sqrt(nx * nx + ny * ny + nz * nz); if (l < 1e-9) { nx = 0; ny = 0; nz = 1; l = 1; }
                    N[v * 3] = (float)(nx / l); N[v * 3 + 1] = (float)(nz / l); N[v * 3 + 2] = (float)(-ny / l);
                    T[v * 2] = md.UVs[v * 2]; T[v * 2 + 1] = 1 - md.UVs[v * 2 + 1];
                    for (int k = 0; k < 3; k++) Cb[v * 4 + k] = (byte)Math.Max(0, Math.Min(255, md.Colors.Length > v * 4 + k ? md.Colors[v * 4 + k] : 255));
                    Cb[v * 4 + 3] = 255;
                }
                int pa = addAcc(addView(fl(P), 34962), 5126, n, \"VEC3\", \",\\\"min\\\":\" + FA(mn) + \",\\\"max\\\":\" + FA(mx));
                int na = addAcc(addView(fl(N), 34962), 5126, n, \"VEC3\", \"\");
                int ta = addAcc(addView(fl(T), 34962), 5126, n, \"VEC2\", \"\");
                int ca = addAcc(addView(Cb, 34962), 5121, n, \"VEC4\", \",\\\"normalized\\\":true\");
                Rig rig = RigOf(sc, mi, rigs, unitScale);
                string skinAttr = \"\";
                if (rig != null && md.VertBones.Length >= n)
                {
                    int wpv = md.WeightsPerVertex; ushort[] J = new ushort[n * 4]; float[] W = new float[n * 4];
                    for (int v = 0; v < n; v++)
                    {
                        double tot = 0;
                        for (int k = 0; k < wpv && k < 4; k++) if (md.VertBones[v * wpv + k] >= 0) tot += md.VertWeights[v * wpv + k];
                        for (int k = 0; k < wpv && k < 4; k++)
                        {
                            int bb = md.VertBones[v * wpv + k];
                            if (bb >= 0 && tot > 0) { J[v * 4 + k] = (ushort)bb; W[v * 4 + k] = (float)(md.VertWeights[v * wpv + k] / tot); }
                        }
                        if (tot <= 0) W[v * 4] = 1;
                    }
                    byte[] jb = new byte[J.Length * 2]; Buffer.BlockCopy(J, 0, jb, 0, jb.Length);
                    int ja = addAcc(addView(jb, 34962), 5123, n, \"VEC4\", \"\"), wa = addAcc(addView(fl(W), 34962), 5126, n, \"VEC4\", \"\");
                    skinAttr = \",\\\"JOINTS_0\\\":\" + ja + \",\\\"WEIGHTS_0\\\":\" + wa;
                }
                // one primitive per material
                Dictionary<int, List<int>> byMat = new Dictionary<int, List<int>>(); List<int> order = new List<int>();
                for (int f = 0; f < md.FaceCount; f++)
                {
                    int id = md.FaceMats[f]; List<int> l;
                    if (!byMat.TryGetValue(id, out l)) { l = new List<int>(); byMat[id] = l; order.Add(id); }
                    l.Add(md.Faces[f * 3]); l.Add(md.Faces[f * 3 + 1]); l.Add(md.Faces[f * 3 + 2]);
                }
                List<string> prims = new List<string>();
                foreach (int id in order)
                {
                    int[] idx = byMat[id].ToArray(); byte[] ib = new byte[idx.Length * 4]; Buffer.BlockCopy(idx, 0, ib, 0, ib.Length);
                    int ia = addAcc(addView(ib, 34963), 5125, idx.Length, \"SCALAR\", \"\");
                    prims.Add(\"{\\\"attributes\\\":{\\\"POSITION\\\":\" + pa + \",\\\"NORMAL\\\":\" + na + \",\\\"TEXCOORD_0\\\":\" + ta + \",\\\"COLOR_0\\\":\" + ca + skinAttr + \"},\\\"indices\\\":\" + ia + \",\\\"material\\\":\" + matIndex[id] + \"}\");
                }
                meshes.Add(\"{\\\"name\\\":\" + Esc(md.Name) + \",\\\"primitives\\\":[\" + string.Join(\",\", prims.ToArray()) + \"]}\");
                if (rig != null && skinAttr != \"\")
                {
                    if (!rigsWritten.Contains(rig))
                    {
                        rigsWritten.Add(rig);
                        rig.NodeBase = nodeParts.Count;
                        int nb = rig.Names.Length;
                        for (int b = 0; b < nb; b++)
                        {
                            double[] L = Local(rig, rig.Bind, b); double[] q = Quat(L);
                            nodeParts.Add(new string[] { \"{\\\"name\\\":\" + Esc(rig.Names[b]) + \",\\\"translation\\\":\" + FA(new double[] { L[3], L[7], L[11] }) + \",\\\"rotation\\\":\" + FA(q), \"\" });
                        }
                        for (int b = 0; b < nb; b++)
                            if (rig.Parents[b] >= 0) { List<int> k; if (!kids.TryGetValue(rig.NodeBase + rig.Parents[b], out k)) { k = new List<int>(); kids[rig.NodeBase + rig.Parents[b]] = k; } k.Add(rig.NodeBase + b); }
                            else sceneNodes.Add(rig.NodeBase + b);
                        float[] ibm = new float[nb * 16];
                        for (int b = 0; b < nb; b++) { double[] I = Inv(rig.Bind[b]); for (int c = 0; c < 4; c++) for (int r = 0; r < 4; r++) ibm[b * 16 + c * 4 + r] = (float)I[r * 4 + c]; }
                        int root = -1; for (int b = 0; b < nb; b++) if (rig.Parents[b] < 0) { root = rig.NodeBase + b; break; }
                        List<string> joints = new List<string>(); for (int b = 0; b < nb; b++) joints.Add((rig.NodeBase + b).ToString());
                        rig.Skin = skins.Count;
                        skins.Add(\"{\\\"name\\\":\" + Esc(md.Name + \"_skin\") + \",\\\"joints\\\":[\" + string.Join(\",\", joints.ToArray()) + \"],\\\"skeleton\\\":\" + root + \",\\\"inverseBindMatrices\\\":\" + addAcc(addView(fl(ibm), 0), 5126, nb, \"MAT4\", \"\") + \"}\");
                        // animations: one per clip name (rigs share an animation when their clips have the same name)
                        MeshData owner = sc.Meshes[rig.Mesh];
                        for (int c = 0; c < owner.ClipNames.Length; c++)
                        {
                            string an = ClipName(owner.ClipNames[c]); int nf = Math.Max(1, owner.ClipFrames[c]);
                            if (!animSamplers.ContainsKey(an)) { animSamplers[an] = new List<string>(); animChannels[an] = new List<string>(); animOrder.Add(an); }
                            float[] times = new float[nf]; for (int f = 0; f < nf; f++) times[f] = f / 30f;
                            int tacc = addAcc(addView(fl(times), 0), 5126, nf, \"SCALAR\", \",\\\"min\\\":[0],\\\"max\\\":[\" + F(times[nf - 1]) + \"]\");
                            float[][] tr = new float[nb][], rt = new float[nb][];
                            for (int b = 0; b < nb; b++) { tr[b] = new float[nf * 3]; rt[b] = new float[nf * 4]; }
                            for (int f = 0; f < nf; f++)
                            {
                                double[][] Wp = Pose(sc, rig, c, f, unitScale);
                                for (int b = 0; b < nb; b++)
                                {
                                    double[] L = Local(rig, Wp, b); double[] q = Quat(L);
                                    if (f > 0) { double d = 0; for (int k = 0; k < 4; k++) d += q[k] * rt[b][(f - 1) * 4 + k]; if (d < 0) for (int k = 0; k < 4; k++) q[k] = -q[k]; }
                                    tr[b][f * 3] = (float)L[3]; tr[b][f * 3 + 1] = (float)L[7]; tr[b][f * 3 + 2] = (float)L[11];
                                    for (int k = 0; k < 4; k++) rt[b][f * 4 + k] = (float)q[k];
                                }
                            }
                            for (int b = 0; b < nb; b++)
                            {
                                int o1 = addAcc(addView(fl(tr[b]), 0), 5126, nf, \"VEC3\", \"\"), o2 = addAcc(addView(fl(rt[b]), 0), 5126, nf, \"VEC4\", \"\");
                                List<string> S = animSamplers[an], C = animChannels[an];
                                S.Add(\"{\\\"input\\\":\" + tacc + \",\\\"output\\\":\" + o1 + \",\\\"interpolation\\\":\\\"LINEAR\\\"}\");
                                C.Add(\"{\\\"sampler\\\":\" + (S.Count - 1) + \",\\\"target\\\":{\\\"node\\\":\" + (rig.NodeBase + b) + \",\\\"path\\\":\\\"translation\\\"}}\");
                                S.Add(\"{\\\"input\\\":\" + tacc + \",\\\"output\\\":\" + o2 + \",\\\"interpolation\\\":\\\"LINEAR\\\"}\");
                                C.Add(\"{\\\"sampler\\\":\" + (S.Count - 1) + \",\\\"target\\\":{\\\"node\\\":\" + (rig.NodeBase + b) + \",\\\"path\\\":\\\"rotation\\\"}}\");
                            }
                        }
                    }
                    nodeParts.Add(new string[] { \"{\\\"name\\\":\" + Esc(md.Name) + \",\\\"mesh\\\":\" + (meshes.Count - 1) + \",\\\"skin\\\":\" + rig.Skin, \"\" });
                }
                else nodeParts.Add(new string[] { \"{\\\"name\\\":\" + Esc(md.Name) + \",\\\"mesh\\\":\" + (meshes.Count - 1), \"\" });
                sceneNodes.Add(nodeParts.Count - 1);
            }
            for (int i = 0; i < nodeParts.Count; i++)
            {
                List<int> k; string ch = kids.TryGetValue(i, out k) ? \",\\\"children\\\":[\" + string.Join(\",\", k.ConvertAll(x => x.ToString()).ToArray()) + \"]\" : \"\";
                nodes.Add(nodeParts[i][0] + ch + \"}\");
            }
            rigsWritten.Clear();
            StringBuilder js = new StringBuilder();
            js.Append(\"{\\\"asset\\\":{\\\"version\\\":\\\"2.0\\\",\\\"generator\\\":\\\"Code K-On! 3ds Max importer\\\"},\\\"scene\\\":0,\\\"scenes\\\":[{\\\"name\\\":\" + Esc(stem) + \",\\\"nodes\\\":[\" + string.Join(\",\", sceneNodes.ConvertAll(x => x.ToString()).ToArray()) + \"]}]\");
            js.Append(\",\\\"nodes\\\":[\" + string.Join(\",\", nodes.ToArray()) + \"],\\\"meshes\\\":[\" + string.Join(\",\", meshes.ToArray()) + \"]\");
            if (materials.Count > 0) js.Append(\",\\\"materials\\\":[\" + string.Join(\",\", materials.ToArray()) + \"]\");
            if (textures.Count > 0) js.Append(\",\\\"textures\\\":[\" + string.Join(\",\", textures.ToArray()) + \"],\\\"images\\\":[\" + string.Join(\",\", images.ToArray()) + \"],\\\"samplers\\\":[{\\\"magFilter\\\":9729,\\\"minFilter\\\":9987,\\\"wrapS\\\":10497,\\\"wrapT\\\":10497}]\");
            if (skins.Count > 0) js.Append(\",\\\"skins\\\":[\" + string.Join(\",\", skins.ToArray()) + \"]\");
            if (animOrder.Count > 0)
            {
                List<string> anims = new List<string>();
                foreach (string an in animOrder) anims.Add(\"{\\\"name\\\":\" + Esc(an) + \",\\\"samplers\\\":[\" + string.Join(\",\", animSamplers[an].ToArray()) + \"],\\\"channels\\\":[\" + string.Join(\",\", animChannels[an].ToArray()) + \"]}\");
                js.Append(\",\\\"animations\\\":[\" + string.Join(\",\", anims.ToArray()) + \"]\");
            }
            while (buf.Length % 4 != 0) bw.Write((byte)0);
            js.Append(\",\\\"bufferViews\\\":[\" + string.Join(\",\", views.ToArray()) + \"],\\\"accessors\\\":[\" + string.Join(\",\", accs.ToArray()) + \"]\");
            if (binary)
            {
                js.Append(\",\\\"buffers\\\":[{\\\"byteLength\\\":\" + buf.Length + \"}]}\");
                byte[] j = Encoding.UTF8.GetBytes(js.ToString()); int pad = (4 - j.Length % 4) % 4;
                using (BinaryWriter o = new BinaryWriter(File.Create(path)))
                {
                    o.Write(0x46546C67); o.Write(2); o.Write(12 + 8 + j.Length + pad + 8 + (int)buf.Length);
                    o.Write(j.Length + pad); o.Write(0x4E4F534A); o.Write(j); for (int i = 0; i < pad; i++) o.Write((byte)0x20);
                    o.Write((int)buf.Length); o.Write(0x004E4942); o.Write(buf.ToArray());
                }
            }
            else
            {
                File.WriteAllBytes(Path.Combine(folder, stem + \".bin\"), buf.ToArray());
                js.Append(\",\\\"buffers\\\":[{\\\"byteLength\\\":\" + buf.Length + \",\\\"uri\\\":\" + Esc(stem + \".bin\") + \"}]}\");
                File.WriteAllText(path, js.ToString());
            }
            return path;
        }
        static List<Rig> rigsWritten = new List<Rig>();

        // ---- SMD (Source): reference + one file per clip of the main rig; Z-up centimetres
        public static string WriteSmd(Scene sc, int[] meshIdx, string path, double unitScale)
        {
            System.Globalization.CultureInfo ci = System.Globalization.CultureInfo.InvariantCulture;
            Func<double, string> f6 = v => v.ToString(\"0.000000\", ci);
            Dictionary<int, Rig> rigs = new Dictionary<int, Rig>(); List<Rig> order = new List<Rig>(); Dictionary<Rig, int> baseOf = new Dictionary<Rig, int>();
            List<string> nodes = new List<string>(); nodes.Add(\"0 \\\"root\\\" -1\");
            foreach (int mi in meshIdx)
            {
                Rig r = RigOf(sc, mi, rigs, unitScale);
                if (r == null || baseOf.ContainsKey(r)) continue;
                baseOf[r] = nodes.Count; order.Add(r);
                for (int b = 0; b < r.Names.Length; b++) nodes.Add((baseOf[r] + b) + \" \" + Esc(r.Names[b]) + \" \" + (r.Parents[b] >= 0 ? baseOf[r] + r.Parents[b] : 0));
            }
            // Max space is Source's Z-up: bone matrices straight from the Max rows, in cm
            Func<float[], int, double[]> maxM = (rr, o) =>
            {
                double[] M = new double[16];
                for (int c = 0; c < 3; c++) for (int k = 0; k < 3; k++) M[k * 4 + c] = GameAxis(rr, o, c, k);
                for (int k = 0; k < 3; k++) M[k * 4 + 3] = rr[o + 9 + k] / unitScale * 100.0;
                M[15] = 1; return M;
            };
            Func<int, double[], string> boneLine = (i, M) =>
            {
                double b = Math.Asin(Math.Max(-1, Math.Min(1, -M[8]))), a, c;
                if (Math.Abs(M[8]) < 0.999999) { a = Math.Atan2(M[9], M[10]); c = Math.Atan2(M[4], M[0]); } else { a = Math.Atan2(-M[6], M[5]); c = 0; }
                return i + \" \" + f6(M[3]) + \" \" + f6(M[7]) + \" \" + f6(M[11]) + \" \" + f6(a) + \" \" + f6(b) + \" \" + f6(c);
            };
            Func<Func<Rig, float[]>, List<string>> frame = getWorld =>
            {
                List<string> o = new List<string>(); o.Add(\"0 0 0 0 0 0 0\");
                foreach (Rig r in order)
                {
                    float[] wr = getWorld(r); double[][] W = new double[r.Names.Length][];
                    for (int b = 0; b < W.Length; b++) W[b] = maxM(wr, b * 12);
                    for (int b = 0; b < W.Length; b++) o.Add(boneLine(baseOf[r] + b, r.Parents[b] < 0 ? W[b] : Mul(Inv(W[r.Parents[b]]), W[b])));
                }
                return o;
            };
            List<string> head = new List<string>(); head.Add(\"version 1\"); head.Add(\"nodes\"); head.AddRange(nodes); head.Add(\"end\");
            List<string> L = new List<string>(head); L.Add(\"skeleton\"); L.Add(\"time 0\");
            L.AddRange(frame(r => sc.Meshes[r.Mesh].BoneBind)); L.Add(\"end\"); L.Add(\"triangles\");
            foreach (int mi in meshIdx)
            {
                MeshData md = sc.Meshes[mi]; Rig r = RigOf(sc, mi, rigs, unitScale); int wpv = md.WeightsPerVertex;
                for (int f = 0; f < md.FaceCount; f++)
                {
                    int id = md.FaceMats[f], ti = id >= 0 && id < sc.MaterialTexture.Length ? sc.MaterialTexture[id] : -1;
                    L.Add(ti >= 0 && ti < sc.Textures.Length ? (sc.Textures[ti].Name ?? \"tex\" + ti.ToString(\"00\")) + \".png\" : \"mat\" + id.ToString(\"00\"));
                    for (int k = 0; k < 3; k++)
                    {
                        int v = md.Faces[f * 3 + k];
                        StringBuilder sb = new StringBuilder(\"0\");
                        for (int a = 0; a < 3; a++) sb.Append(' ').Append(f6(md.Positions[v * 3 + a] / unitScale * 100.0));
                        for (int a = 0; a < 3; a++) sb.Append(' ').Append(f6(md.Normals.Length > v * 3 + a ? md.Normals[v * 3 + a] : 0));
                        sb.Append(' ').Append(f6(md.UVs[v * 2])).Append(' ').Append(f6(md.UVs[v * 2 + 1]));
                        if (r != null && md.VertBones.Length > v * wpv)
                        {
                            List<string> links = new List<string>(); double tot = 0;
                            for (int q = 0; q < wpv; q++) if (md.VertBones[v * wpv + q] >= 0) tot += md.VertWeights[v * wpv + q];
                            for (int q = 0; q < wpv; q++) { int bb = md.VertBones[v * wpv + q]; if (bb >= 0 && md.VertWeights[v * wpv + q] > 0) links.Add((baseOf[r] + bb) + \" \" + f6(md.VertWeights[v * wpv + q] / tot)); }
                            sb.Append(' ').Append(links.Count).Append(' ').Append(string.Join(\" \", links.ToArray()));
                        }
                        L.Add(sb.ToString());
                    }
                }
            }
            L.Add(\"end\");
            File.WriteAllText(path, string.Join(\"\\n\", L.ToArray()) + \"\\n\");
            // animations: the clips of the rig with the most clips; other rigs play their matching clip
            Rig main = null; foreach (Rig r in order) if (main == null || sc.Meshes[r.Mesh].ClipNames.Length > sc.Meshes[main.Mesh].ClipNames.Length) main = r;
            int written = 0;
            if (main != null)
            {
                MeshData mm = sc.Meshes[main.Mesh]; string stem = Path.Combine(Path.GetDirectoryName(Path.GetFullPath(path)), Path.GetFileNameWithoutExtension(path));
                HashSet<string> used = new HashSet<string>();
                for (int c = 0; c < mm.ClipNames.Length; c++)
                {
                    string cn = SafeFile(ClipName(mm.ClipNames[c])), un = cn; int k = 1; while (used.Contains(un)) un = cn + \"_\" + (++k); used.Add(un);
                    Dictionary<Rig, int> match = new Dictionary<Rig, int>();
                    foreach (Rig r in order) match[r] = r == main ? c : MatchClip(sc.Meshes[r.Mesh], mm.ClipNames[c]);
                    List<string> A = new List<string>(head); A.Add(\"skeleton\");
                    int nf = Math.Max(1, mm.ClipFrames[c]);
                    for (int f = 0; f < nf; f++) { A.Add(\"time \" + f); A.AddRange(frame(r => sc.ClipPose(r.Mesh, match[r], f))); }
                    A.Add(\"end\");
                    File.WriteAllText(stem + \"_\" + un + \".smd\", string.Join(\"\\n\", A.ToArray()) + \"\\n\"); written++;
                }
            }
            return path + (written > 0 ? \" + \" + written + \" animation files\" : \"\");
        }
        static int MatchClip(MeshData md, string name)
        {
            for (int c = 0; c < md.ClipNames.Length; c++) if (md.ClipNames[c] == name) return c;
            string pre = md.Name + \"_\";
            for (int c = 0; c < md.ClipNames.Length; c++)
                if (md.ClipNames[c].StartsWith(pre) && name.EndsWith(\"_\" + md.ClipNames[c].Substring(pre.Length))) return c;
            return -1;
        }
    }

    public class Factory
    {
        public Scene Load(string level, string tin, string gfx, string texDir, double unitScale)
        {
            return new Scene(level, tin, gfx, texDir, unitScale);
        }
        // For each vertex (0-based), the first vertex with the same position and (nearly) the same normal.
        // The game splits vertices at UV seams; welding those for the geometry (UVs stay per corner) lets
        // 3ds Max smooth across seams, while vertices split for hard edges (different normals) stay apart.
        public int[] WeldMap(MeshData m)
        {
            int n = m.Positions.Length / 3; int[] rep = new int[n];
            Dictionary<string, List<int>> byPos = new Dictionary<string, List<int>>();
            float[] P = m.Positions, N = m.Normals; bool hasN = N != null && N.Length == P.Length;
            for (int i = 0; i < n; i++)
            {
                string key = Math.Round(P[i * 3] * 1e4).ToString() + \",\" + Math.Round(P[i * 3 + 1] * 1e4) + \",\" + Math.Round(P[i * 3 + 2] * 1e4);
                List<int> cands; rep[i] = i;
                if (!byPos.TryGetValue(key, out cands)) { cands = new List<int>(); byPos[key] = cands; }
                foreach (int j in cands)
                {
                    if (!hasN) { rep[i] = j; break; }
                    double d = N[i * 3] * N[j * 3] + N[i * 3 + 1] * N[j * 3 + 1] + N[i * 3 + 2] * N[j * 3 + 2];
                    if (d > 0.985) { rep[i] = j; break; }   // within ~10 degrees: same smooth vertex
                }
                if (rep[i] == i) cands.Add(i);
            }
            return rep;
        }
        // export the imported models (mesh indices) from the game data; see Exporter
        public string ExportGltf(Scene sc, int[] meshIdx, string path, bool binary, double unitScale, bool cull) { return Exporter.WriteGltf(sc, meshIdx, path, binary, unitScale, cull); }
        public string ExportSmd(Scene sc, int[] meshIdx, string path, double unitScale) { return Exporter.WriteSmd(sc, meshIdx, path, unitScale); }
        public Scene LoadPacks(string[] paths, string texDir, double unitScale)
        {
            return new Scene(paths, texDir, unitScale);
        }
        // the models (.uno) stored in K-On! packs: \"pack index \\t model name \\t triangles \\t bones\" each
        public string[] ListPackParts(string[] paths) { return Scene.ListParts(paths); }
        // only the given parts (\"pack index:model name\", from ListPackParts); they still combine into one rig
        public Scene LoadPackParts(string[] paths, string[] parts, string texDir, double unitScale)
        {
            return new Scene(paths, parts, texDir, unitScale);
        }
        // CAM.BIN (little-endian everywhere): 48-byte records. Returns 10 numbers per camera:
        // zone, special (0/1), x, y, z (metres), yaw, pitch (degrees), zoom, fov (radians), speed.
        public double[] LoadCam(string path)
        {
            byte[] d = File.ReadAllBytes(path); int n = d.Length / 48; double[] r = new double[n * 10];
            for (int i = 0; i < n; i++)
            {
                int o = i * 48; uint zone = BitConverter.ToUInt32(d, o + 12);
                r[i * 10] = zone & 0xFFFF; r[i * 10 + 1] = (zone >> 16) != 0 ? 1 : 0;
                for (int k = 0; k < 3; k++) r[i * 10 + 2 + k] = BitConverter.ToInt32(d, o + 4 * k) / 65536.0;
                r[i * 10 + 5] = BitConverter.ToInt32(d, o + 16); r[i * 10 + 6] = BitConverter.ToInt32(d, o + 20);
                r[i * 10 + 7] = BitConverter.ToInt32(d, o + 32) / 65536.0;
                r[i * 10 + 8] = BitConverter.ToSingle(d, o + 40); r[i * 10 + 9] = BitConverter.ToSingle(d, o + 44);
            }
            return r;
        }
        // DATA.BIN / DATAB.BIN (big-endian everywhere): u32 count, section sizes; an entity is a 3x3 identity block
        // (0x10000000) then s32 x3 position (16.16 m); the u32 before it is its kind. Returns 5 numbers per entity:
        // section, kind, x, y, z (metres).
        public double[] LoadDataBin(string path)
        {
            byte[] d = File.ReadAllBytes(path); List<double> r = new List<double>();
            Func<int, uint> be = q => (uint)((d[q] << 24) | (d[q + 1] << 16) | (d[q + 2] << 8) | d[q + 3]);
            int n = (int)be(0), o = 4 + 4 * n;
            for (int i = 0; i < n; i++)
            {
                int size = (int)be(4 + 4 * i);
                for (int a = o; a < o + size - 32; a += 4)
                {
                    // 3x3 rotation (9 x s16 4.12, rows), u16 0 pad, s32 x3 position (16.16 m)
                    double[] M = new double[9]; bool any = false;
                    for (int k = 0; k < 9; k++) { M[k] = (short)((d[a + 2 * k] << 8) | d[a + 2 * k + 1]) / 4096.0; any |= M[k] != 0; }
                    if (!any || d[a + 18] != 0 || d[a + 19] != 0) continue;
                    bool ok = true;
                    for (int rr = 0; rr < 3 && ok; rr++) for (int cc = 0; cc < 3; cc++)
                        if (Math.Abs(M[rr * 3] * M[cc * 3] + M[rr * 3 + 1] * M[cc * 3 + 1] + M[rr * 3 + 2] * M[cc * 3 + 2] - (rr == cc ? 1 : 0)) > 0.05) { ok = false; break; }   // low-precision matrices
                    double det = M[0] * (M[4] * M[8] - M[5] * M[7]) - M[1] * (M[3] * M[8] - M[5] * M[6]) + M[2] * (M[3] * M[7] - M[4] * M[6]);
                    if (!ok || Math.Abs(det - 1) > 0.1) continue;
                    r.Add(i); r.Add(be(a - 4) & 0xFFFF);
                    for (int k = 0; k < 3; k++) r.Add((int)be(a + 20 + 4 * k) / 65536.0);
                    for (int k = 0; k < 9; k++) r.Add(M[k]);   // 14 values per entity
                }
                o += size;
            }
            return r.ToArray();
        }
        public bool IsPack(string path)
        {
            try { using (FileStream f = File.OpenRead(path)) { byte[] h = new byte[4]; return f.Read(h, 0, 4) == 4 && h[0] == 'F' && h[1] == 'M' && h[2] == 'D' && h[3] == 'X'; } }
            catch { return false; }
        }
        public string Version() { return \"1.1\"; }
    }

    public class Clip
    {
        public string Name; public int Frames, NB;
        public List<int[]>[] Pos; public List<double[]>[] Rot;
    }

    public class Skel
    {
        public int[] Parents; public double[][] Off; public double[] Len;
        public double[][] BindLocal, BindWorld;
    }

    static class M
    {
        // 4x4 row-major, column-vector convention: m[r*4+c]
        public static double[] Make(double[,] R, double[] t)
        {
            double[] m = new double[16];
            for (int r = 0; r < 3; r++) { for (int c = 0; c < 3; c++) m[r * 4 + c] = R == null ? (r == c ? 1 : 0) : R[r, c]; m[r * 4 + 3] = t[r]; }
            m[15] = 1; return m;
        }
        public static double[] Mul(double[] a, double[] b)
        {
            double[] o = new double[16];
            for (int r = 0; r < 4; r++) for (int c = 0; c < 4; c++) { double v = 0; for (int k = 0; k < 4; k++) v += a[r * 4 + k] * b[k * 4 + c]; o[r * 4 + c] = v; }
            return o;
        }
        public static double[] Apply(double[] m, double[] p)
        {
            return new double[] { m[0] * p[0] + m[1] * p[1] + m[2] * p[2] + m[3], m[4] * p[0] + m[5] * p[1] + m[6] * p[2] + m[7], m[8] * p[0] + m[9] * p[1] + m[10] * p[2] + m[11] };
        }
        public static double[] Rot(double[] m, double[] v)
        {
            return new double[] { m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[4] * v[0] + m[5] * v[1] + m[6] * v[2], m[8] * v[0] + m[9] * v[1] + m[10] * v[2] };
        }
        public static double[] Inv(double[] m)
        {
            double[,] R = new double[3, 3]; for (int i = 0; i < 3; i++) for (int j = 0; j < 3; j++) R[i, j] = m[j * 4 + i];
            double[] t = new double[3]; for (int i = 0; i < 3; i++) t[i] = -(R[i, 0] * m[3] + R[i, 1] * m[7] + R[i, 2] * m[11]);
            return Make(R, t);
        }
        public static double[] InvGeneral(double[] m)
        {
            double[,] a = new double[4, 8];
            for (int r = 0; r < 4; r++) { for (int k = 0; k < 4; k++) a[r, k] = m[r * 4 + k]; a[r, 4 + r] = 1; }
            for (int c = 0; c < 4; c++)
            {
                int piv = c; for (int r = c + 1; r < 4; r++) if (Math.Abs(a[r, c]) > Math.Abs(a[piv, c])) piv = r;
                for (int k = 0; k < 8; k++) { double t = a[c, k]; a[c, k] = a[piv, k]; a[piv, k] = t; }
                double d = a[c, c]; if (Math.Abs(d) < 1e-20) d = 1e-20;
                for (int k = 0; k < 8; k++) a[c, k] /= d;
                for (int r = 0; r < 4; r++) if (r != c) { double f = a[r, c]; for (int k = 0; k < 8; k++) a[r, k] -= f * a[c, k]; }
            }
            double[] o = new double[16]; for (int r = 0; r < 4; r++) for (int k = 0; k < 4; k++) o[r * 4 + k] = a[r, 4 + k];
            return o;
        }
        public static double[,] Quat(double x, double y, double z, double w)
        {
            double l = Math.Sqrt(x * x + y * y + z * z + w * w); if (l == 0) l = 1; x /= l; y /= l; z /= l; w /= l;
            return new double[,] { { 1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w) }, { 2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w) }, { 2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y) } };
        }
        public static double[,] R3(double[] m) { double[,] R = new double[3, 3]; for (int i = 0; i < 3; i++) for (int j = 0; j < 3; j++) R[i, j] = m[i * 4 + j]; return R; }
        // Horn (1987): rotation R minimising |R*src - dst|^2, with weak prior axes
        public static double[,] Horn(List<double[]> src, List<double[]> dst, double[,] prior)
        {
            double sc = 0; foreach (double[] p in src) sc += p[0] * p[0] + p[1] * p[1] + p[2] * p[2];
            sc = Math.Max(1.0, Math.Sqrt(sc / Math.Max(1, src.Count))) * 0.5;
            double[,] S = new double[3, 3];
            for (int k = 0; k < src.Count; k++) for (int i = 0; i < 3; i++) for (int j = 0; j < 3; j++) S[i, j] += src[k][i] * dst[k][j];
            for (int a = 0; a < 3; a++) for (int j = 0; j < 3; j++) S[a, j] += sc * prior[j, a] * sc;
            double Sxx = S[0, 0], Sxy = S[0, 1], Sxz = S[0, 2], Syx = S[1, 0], Syy = S[1, 1], Syz = S[1, 2], Szx = S[2, 0], Szy = S[2, 1], Szz = S[2, 2];
            double[,] N = { { Sxx + Syy + Szz, Syz - Szy, Szx - Sxz, Sxy - Syx }, { Syz - Szy, Sxx - Syy - Szz, Sxy + Syx, Szx + Sxz },
                            { Szx - Sxz, Sxy + Syx, -Sxx + Syy - Szz, Syz + Szy }, { Sxy - Syx, Szx + Sxz, Syz + Szy, -Sxx - Syy + Szz } };
            double[,] V = new double[4, 4]; for (int i = 0; i < 4; i++) V[i, i] = 1;
            for (int it = 0; it < 60; it++)
            {
                double off = 0; for (int i = 0; i < 4; i++) for (int j = 0; j < 4; j++) if (i != j) off += N[i, j] * N[i, j];
                if (off < 1e-18) break;
                for (int p = 0; p < 3; p++) for (int q = p + 1; q < 4; q++)
                {
                    if (Math.Abs(N[p, q]) < 1e-30) continue;
                    double th = (N[q, q] - N[p, p]) / (2 * N[p, q]);
                    double t = (th >= 0 ? 1 : -1) / (Math.Abs(th) + Math.Sqrt(th * th + 1)), c = 1 / Math.Sqrt(t * t + 1), s = t * c;
                    for (int k = 0; k < 4; k++) { double a = N[k, p], b = N[k, q]; N[k, p] = c * a - s * b; N[k, q] = s * a + c * b; }
                    for (int k = 0; k < 4; k++) { double a = N[p, k], b = N[q, k]; N[p, k] = c * a - s * b; N[q, k] = s * a + c * b; }
                    for (int k = 0; k < 4; k++) { double a = V[k, p], b = V[k, q]; V[k, p] = c * a - s * b; V[k, q] = s * a + c * b; }
                }
            }
            int best = 0; for (int i = 1; i < 4; i++) if (N[i, i] > N[best, best]) best = i;
            return Quat(V[1, best], V[2, best], V[3, best], V[0, best]);
        }
    }

    static class TriSets
    {
        // tag the triangles added since `from` with a triangle-set id (5th element)
        public static void Tag(List<int[]> T, int from, int set)
        {
            for (int i = from; i < T.Count; i++) { int[] t = T[i]; T[i] = new int[] { t[0], t[1], t[2], t[3], set }; }
        }
        public static int Of(int[] t) { return t.Length > 4 ? t[4] : 0; }
    }


    // Texture names: the files carry none (a tin texture record is format, size, width, offset; the material
    // records' extra word is always 0). Each texture is named after what draws it: the object, the world group or
    // the STAO scenery prototype (SONA names); a family name for several owners of one family (LAND_04 + LAND_07
    // -> LAND); _frameN for flip-book frames; Head / Body / Hands (or the one bone) to tell one owner's textures
    // apart; then _01, _02. Unused textures are unused_NN, empty slots empty_NN. Same rules as codek/texnames.py
    // and the Model Editor (checked identical on every level).
    static class TexNamer
    {
        static readonly Dictionary<string, Dictionary<int, string>> Scenery = new Dictionary<string, Dictionary<int, string>>
        {
            { \"L1\", new Dictionary<int, string> { {2,\"BLOCK_01\"},{3,\"BLOCK_02\"},{4,\"FRELION_01\"},{5,\"FRELION_02\"},{6,\"KANKRELA\"},{7,\"KRABE_01\"},{8,\"KRABE_02\"},{9,\"MEGATANK_01\"},
                {10,\"MEGATANK_02\"},{11,\"MEGATANK_03\"},{12,\"RAMPANT\"},{13,\"TARENTULE_01\"},{14,\"TARENTULE_02\"},{15,\"OBMS_TEST_OMBRE\"} } },
            { \"L2\", new Dictionary<int, string> { {12,\"OBMS_DESERT_01\"},{18,\"OBMS_DESERT_02\"},{19,\"OBMS_REVETEMENT_ODD_A_frame0\"},{20,\"OBMS_REVETEMENT_ODD_A_frame1\"},
                {21,\"OBMS_REVETEMENT_ODD_A_frame2\"},{22,\"OBMS_REVETEMENT_ODD_A_frame3\"},{23,\"OBMS_REVETEMENT_ODD_B_frame0\"},{24,\"OBMS_REVETEMENT_ODD_B_frame1\"},
                {25,\"OBMS_REVETEMENT_ODD_B_frame2\"},{26,\"OBMS_REVETEMENT_ODD_B_frame3\"},{27,\"OBMS_DESERT_TREE\"} } },
            { \"L14\", new Dictionary<int, string> { {21,\"OBMS_REVETEMENT_ODD_A_frame0\"},{22,\"OBMS_REVETEMENT_ODD_A_frame1\"},{23,\"OBMS_REVETEMENT_ODD_A_frame2\"},{24,\"OBMS_REVETEMENT_ODD_A_frame3\"},
                {25,\"OBMS_REVETEMENT_ODD_B_frame0\"},{26,\"OBMS_REVETEMENT_ODD_B_frame1\"},{27,\"OBMS_REVETEMENT_ODD_B_frame2\"},{28,\"OBMS_REVETEMENT_ODD_B_frame3\"} } },
        };

        // ordered counter: keys keep their first-use order (ties go to the earliest, as in Python's Counter)
        class OC<K> { public List<K> Keys = new List<K>(); public Dictionary<K, double> V = new Dictionary<K, double>();
            public void Add(K k, double n) { if (V.ContainsKey(k)) V[k] += n; else { Keys.Add(k); V[k] = n; } }
            public double Sum() { double t = 0; foreach (K k in Keys) t += V[k]; return t; }
            public K Top() { K best = Keys[0]; foreach (K k in Keys) if (V[k] > V[best]) best = k; return best; } }

        // owner, anim id (-1 = not a flip-book), frame
        struct Use { public string Owner; public int Anim, Frame;
            public Use(string o, int a, int f) { Owner = o; Anim = a; Frame = f; }
            public override int GetHashCode() { return (Owner ?? \"\").GetHashCode() ^ (Anim * 397) ^ (Frame * 31); }
            public override bool Equals(object x) { Use u = (Use)x; return u.Owner == Owner && u.Anim == Anim && u.Frame == Frame; } }

        static List<int[]> Frames(int[] aType, int[] aIndex, int[] matTex, int mat)
        {
            List<int[]> o = new List<int[]>();
            if (mat < 0 || mat >= aType.Length) return o;
            int n = aType[mat] <= 1 ? 1 : aType[mat];
            for (int k = 0; k < n; k++) { int mi = aIndex[mat] + k; if (mi >= 0 && mi < matTex.Length) o.Add(new int[] { matTex[mi], n > 1 ? mat : -1, n > 1 ? k : -1 }); }
            return o;
        }
        static string Family(string name)
        {
            List<string> w = new List<string>();
            foreach (string x in name.Split('_')) { string y = x.TrimEnd('0', '1', '2', '3', '4', '5', '6', '7', '8', '9'); if (y.Length > 0) w.Add(y); }
            return w.Count > 0 ? string.Join(\"_\", w.ToArray()) : name;
        }
        static string Region(OC<string> C)
        {
            double tot = C.Sum(); if (tot == 0) tot = 1;
            bool biped = false; foreach (string n in C.Keys) if (n.StartsWith(\"Bip01\")) biped = true;
            if (biped)
            {
                double head = 0, hand = 0;
                foreach (string n in C.Keys)
                {
                    if (n.Contains(\"Head\") || n.Contains(\"Neck\") || n.Contains(\"Hair\") || n.Contains(\"Pony\")) head += C.V[n];
                    if (n.Contains(\"Hand\") || n.Contains(\"Finger\")) hand += C.V[n];
                }
                return head / tot >= 0.6 ? \"Head\" : hand / tot >= 0.6 ? \"Hands\" : \"Body\";
            }
            string b = C.Top();
            return C.V[b] / tot >= 0.9 && b != \"Root\" && b != \"Body\" ? b.Replace(\" \", \"\") : null;
        }

        public static string[] Names(List<Gm> meshes, Func<Gm, string[]> boneNames, int[] aType, int[] aIndex, int[] matTex, uint[] texOff,
                                     List<object[]> stao, int platform, string stem)
        {
            int ntex = texOff.Length;
            HashSet<string> meshNames = new HashSet<string>(); foreach (Gm m in meshes) meshNames.Add(m.Name);
            Dictionary<int, OC<Use>> use = new Dictionary<int, OC<Use>>();
            Dictionary<string, OC<string>> bones = new Dictionary<string, OC<string>>();
            foreach (Gm m in meshes)
            {
                if (m.Kind == \"collision\" || m.T.Count == 0) continue;
                string[] bn = m.Sk != null && m.SkinV != null && m.SkinV.Count > 0 ? boneNames(m) : null;
                List<object[]> ranges = m.Kind == \"world\" && m.GroupTris != null && m.GroupTris.Count > 0 ? m.GroupTris
                    : new List<object[]> { new object[] { m.Kind == \"world\" ? \"\" : m.Name, 0, m.T.Count } };
                foreach (object[] r in ranges)
                {
                    string g = (string)r[0], owner;
                    if (m.Kind == \"world\") owner = g.Length > 0 && !System.Text.RegularExpressions.Regex.IsMatch(g, @\"^\\d*$\") ? g : \"World\";
                    else
                    {
                        System.Text.RegularExpressions.Match mm = System.Text.RegularExpressions.Regex.Match(m.Name, @\"^(.*)_(\\d+)$\");
                        owner = mm.Success && meshNames.Contains(mm.Groups[1].Value) ? mm.Groups[1].Value : m.Name;
                    }
                    for (int t = (int)r[1]; t < (int)r[2]; t++)
                    {
                        int[] tri = m.T[t];
                        List<int[]> fr = Frames(aType, aIndex, matTex, tri[3]);
                        foreach (int[] f in fr) { if (!use.ContainsKey(f[0])) use[f[0]] = new OC<Use>(); use[f[0]].Add(new Use(owner, f[1], f[2]), 1); }
                        if (bn == null) continue;
                        foreach (int[] f in fr)
                        {
                            string key = f[0] + \"|\" + owner; if (!bones.ContainsKey(key)) bones[key] = new OC<string>(); OC<string> C = bones[key];
                            for (int j = 0; j < 3; j++)
                            {
                                if (tri[j] >= m.SkinV.Count) continue;
                                int[] v = m.SkinV[tri[j]]; int b0 = v[6], b1 = v[7], w0 = v[8], w1 = v[9];
                                if (b1 == 255 || w1 == 0) C.Add(bn[b0], 1.0);
                                else { double tw = w0 + w1; if (tw == 0) tw = 1; C.Add(bn[b0], w0 / tw); C.Add(bn[b1], w1 / tw); }
                            }
                        }
                    }
                }
            }
            if (platform == 4 && stao != null)
            {
                Dictionary<int, OC<Use>> scen = new Dictionary<int, OC<Use>>(); List<int> order = new List<int>();
                foreach (object[] sd in stao)
                    foreach (int[] f in Frames(aType, aIndex, matTex, (int)sd[0]))
                    { if (!scen.ContainsKey(f[0])) { scen[f[0]] = new OC<Use>(); order.Add(f[0]); } scen[f[0]].Add(new Use((string)sd[1], f[1], f[2]), (int)sd[2]); }
                // scenery names only textures no object or world group draws, so every platform agrees
                foreach (int ti in order)
                {
                    double su = use.ContainsKey(ti) ? use[ti].Sum() : 0;
                    if (!use.ContainsKey(ti) || su < 0.05 * (su + scen[ti].Sum())) use[ti] = scen[ti];
                }
            }
            Dictionary<int, string> table = platform != 4 && Scenery.ContainsKey(stem) ? Scenery[stem] : new Dictionary<int, string>();
            string[] names = new string[ntex]; string[] dominant = new string[ntex];
            for (int ti = 0; ti < ntex; ti++)
            {
                if (texOff[ti] == 0xFFFFFFFF) { names[ti] = \"empty_\" + ti.ToString(\"00\"); continue; }
                if (table.ContainsKey(ti)) { names[ti] = table[ti]; continue; }
                if (!use.ContainsKey(ti)) { names[ti] = \"unused_\" + ti.ToString(\"00\"); continue; }
                OC<Use> u = use[ti];
                OC<string> byOwner = new OC<string>(); foreach (Use k in u.Keys) byOwner.Add(k.Owner, u.V[k]);
                double total = byOwner.Sum(); List<string> stray = new List<string>();
                foreach (string o in byOwner.Keys) if (byOwner.V[o] < 0.02 * total) stray.Add(o);
                if (stray.Count < byOwner.Keys.Count)        // a few stray triangles don't decide a name
                {
                    OC<string> b2 = new OC<string>(); foreach (string o in byOwner.Keys) if (!stray.Contains(o)) b2.Add(o, byOwner.V[o]); byOwner = b2;
                    OC<Use> u2 = new OC<Use>(); foreach (Use k in u.Keys) if (byOwner.V.ContainsKey(k.Owner)) u2.Add(k, u.V[k]); u = u2;
                }
                List<string> owners = byOwner.Keys; HashSet<string> fams = new HashSet<string>(); foreach (string o in owners) fams.Add(Family(o));
                string top = byOwner.Top();
                List<string> common = new List<string>(); List<string[]> parts = new List<string[]>(); int minLen = int.MaxValue;
                foreach (string o in owners) { string[] ps = o.Split('_'); parts.Add(ps); minLen = Math.Min(minLen, ps.Length); }
                for (int i = 0; i < minLen; i++) { bool same = true; foreach (string[] ps in parts) if (ps[i] != parts[0][i]) same = false; if (same) common.Add(parts[0][i]); else break; }
                bool allWorld = true; foreach (string o in owners) if (o != \"World\") allWorld = false;
                string bse;
                if (owners.Count > 1 && fams.Count == 1) { bse = null; foreach (string f in fams) bse = f; }
                else if (owners.Count > 1 && common.Count >= 2 && !allWorld) bse = string.Join(\"_\", common.ToArray());
                else bse = top;
                // mostly a flip-book frame for its main owner: its place in the first sequence it plays in
                double fN = 0, sN = 0; int ma = int.MaxValue, mk = int.MaxValue;
                foreach (Use k in u.Keys)
                {
                    if (k.Owner != top) continue;
                    if (k.Anim < 0) { sN += u.V[k]; continue; }
                    fN += u.V[k];
                    if (k.Anim < ma || (k.Anim == ma && k.Frame < mk)) { ma = k.Anim; mk = k.Frame; }
                }
                if (ma != int.MaxValue && fN > sN) bse += \"_frame\" + mk;
                names[ti] = bse; dominant[ti] = owners.Count == 1 ? top : null;
            }
            for (int pass = 0; pass < 2; pass++)
            {
                Dictionary<string, List<int>> groups = new Dictionary<string, List<int>>(); List<string> order = new List<string>();
                for (int ti = 0; ti < ntex; ti++) { if (!groups.ContainsKey(names[ti])) { groups[names[ti]] = new List<int>(); order.Add(names[ti]); } groups[names[ti]].Add(ti); }
                foreach (string n in order)
                {
                    List<int> tis = groups[n]; if (tis.Count < 2) continue;
                    for (int j = 0; j < tis.Count; j++)
                    {
                        int ti = tis[j];
                        if (pass == 0)
                        {
                            string o = dominant[ti]; string key = ti + \"|\" + o;
                            string r = o != null && bones.ContainsKey(key) && bones[key].Keys.Count > 0 ? Region(bones[key]) : null;
                            if (r != null) names[ti] = n + \"_\" + r;
                        }
                        else names[ti] = n + \"_\" + (j + 1).ToString(\"00\");
                    }
                }
            }
            for (int ti = 0; ti < ntex; ti++) names[ti] = System.Text.RegularExpressions.Regex.Replace(names[ti], \"[^A-Za-z0-9_]\", \"_\");
            return names;
        }
    }

    class Gm   // game-space mesh builder
    {
        public string Name, Kind, Source = \"\";
        public double Scale = 1.0;
        public List<int[]> P = new List<int[]>();
        public List<double[]> N = new List<double[]>();
        public List<double[]> UV = new List<double[]>();
        public List<int[]> C = new List<int[]>();
        public List<int[]> T = new List<int[]>();   // a,b,c,mat
        public List<int[]> Generic = new List<int[]>();
        public string Space = \"world\";
        public Skel Sk;                                  // skeleton (null if static)
        public List<int[]> SkinV = new List<int[]>();    // p1(3), p2(3), b0, b1, w0, w1
        public List<double[]> BindP;                     // bind-pose positions (game units)
        public List<Clip> Clips = new List<Clip>();
        public List<object[]> GroupTris;                 // world: {group name, first triangle, end} per group
        public int Add(int[] p, double[] uv, int[] c, double[] n)
        {
            P.Add(p); UV.Add(uv); C.Add(c); N.Add(n); return P.Count - 1;
        }
    }

    public class Scene
    {
        public int Platform;
        public bool BigEndian;
        public MeshData[] Meshes = new MeshData[0];
        public TexData[] Textures = new TexData[0];
        public int[] MaterialTexture = new int[0];
        public bool[] MaterialSingle = new bool[0];   // always single-sided (Ninja outline hulls)
        public string Log = \"\";
        // level chunks besides MWLD/DYNO (positions in LIGT/STAO are stored as read: their mapping onto the world is unresolved)
        public string[] SonaNames = new string[0];          // SONA: one name per STAO prototype
        int staoStart = -1, staoEnd = -1;
        public int[] StaoCounts = new int[0];               // STAO: faces, vertices, colours, prototypes, instances
        public int[] LightRaw = new int[0];                 // LIGT: s32 x,y,z per light (raw)
        public int[] LightColors = new int[0];              // LIGT: r,g,b,a per light
        public int[] VoxHeader = new int[0];                // VOX1: four header words
        public int[] EngdColor = new int[0];                // ENGD: r,g,b,a
        Gm Collision;
        public double WorldScale = 1.0 / 256.0;
        public double DynScale = 1.0 / 4096.0;

        byte[] d; bool be;

        // ------------------------------------------------------------- LZSS
        public static byte[] Load(string path, out bool bigEndian)
        {
            byte[] data = File.ReadAllBytes(path);
            bigEndian = false;
            if (data.Length < 8) return data;
            uint le = BitConverter.ToUInt32(data, 0);
            uint bev = (uint)((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]);
            int dsize;
            // stored container: u32 0 (no compression), u32 size, then the raw payload (PC L104 files)
            if (le == 0 && BitConverter.ToUInt32(data, 4) == data.Length - 8) { byte[] raw = new byte[data.Length - 8]; Array.Copy(data, 8, raw, 0, raw.Length); return raw; }
            if (le == 0 && (uint)((data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7]) == data.Length - 8) { bigEndian = true; byte[] raw = new byte[data.Length - 8]; Array.Copy(data, 8, raw, 0, raw.Length); return raw; }
            if (le == data.Length - 8) dsize = (int)BitConverter.ToUInt32(data, 4);
            else if (bev == data.Length - 8) { bigEndian = true; dsize = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7]; }
            else { bigEndian = BitConverter.ToUInt32(data, 0) > 0x10000; return data; }
            byte[] ring = new byte[4096]; int r = 0xFEE;
            byte[] o = new byte[dsize]; int op = 0, i = 8, flags = 0, n = data.Length;
            while (i < n && op < dsize)
            {
                flags >>= 1;
                if ((flags & 0x100) == 0) { flags = data[i++] | 0xFF00; if (i >= n) break; }
                if ((flags & 1) != 0)
                {
                    byte c = data[i++]; o[op++] = c; ring[r] = c; r = (r + 1) & 0xFFF;
                }
                else
                {
                    if (i + 1 >= n) break;
                    int b0 = data[i], b1 = data[i + 1]; i += 2;
                    int off = b0 | ((b1 & 0xF0) << 4), len = (b1 & 0x0F) + 3;
                    for (int k = 0; k < len && op < dsize; k++)
                    {
                        byte c = ring[(off + k) & 0xFFF]; o[op++] = c; ring[r] = c; r = (r + 1) & 0xFFF;
                    }
                }
            }
            return o;
        }

        // ------------------------------------------------------------- readers
        int U16(int o) { return be ? (d[o] << 8) | d[o + 1] : d[o] | (d[o + 1] << 8); }
        int S16(int o) { return (short)U16(o); }
        int U32(int o) { return be ? (d[o] << 24) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3] : BitConverter.ToInt32(d, o); }
        static int LE32(byte[] b, int o) { return BitConverter.ToInt32(b, o); }
        static int BE16(byte[] b, int o) { return (b[o] << 8) | b[o + 1]; }
        static int BE32(byte[] b, int o) { return (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]; }
        string Tag(int o)
        {
            char[] c = new char[4];
            for (int k = 0; k < 4; k++) c[k] = (char)(be ? d[o + k] : d[o + 3 - k]);
            return new string(c);
        }
        static bool IsAlnum(string s)
        {
            foreach (char c in s) if (!char.IsLetterOrDigit(c)) return false;
            return true;
        }
        static string CStr(byte[] b, int o, int len)
        {
            StringBuilder sb = new StringBuilder();
            for (int k = 0; k < len && o + k < b.Length && b[o + k] != 0; k++) sb.Append((char)b[o + k]);
            return sb.ToString();
        }

        // ------------------------------------------------------------- Sega Ninja (PSP) FMDX packs
        // FMDX: entries at 0x54 + i*0x90 (path[0x80], u32 offset, u32 size). .uno models (NUIF/NUTL/NUOB),
        // .una node names (NUNN), .uvr textures (GBIX/UVRT, BGR565 palette, 4/8-bit indices, PSP swizzle).
        static int L32(byte[] b, int o) { return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24); }
        static float LF(byte[] b, int o) { return BitConverter.ToSingle(b, o); }
        static string NStr(byte[] b, int o) { StringBuilder sb = new StringBuilder(); while (o < b.Length && b[o] != 0) sb.Append((char)b[o++]); return sb.ToString(); }
        class NFile
        {
            public byte[] D; public int Base; public Dictionary<string, int> Ch = new Dictionary<string, int>();
            public NFile(byte[] d)
            {
                D = d; Base = L32(d, 0x0C); int o = 0;
                while (o + 8 <= d.Length) { string t = Encoding.ASCII.GetString(d, o, 4); Ch[t] = o; if (t == \"NEND\") break; o += 8 + L32(d, o + 4); }
            }
            public int U(int p) { return L32(D, Base + p); }
            public int S16(int p) { return (short)(D[Base + p] | (D[Base + p + 1] << 8)); }
            public int U16(int p) { return D[Base + p] | (D[Base + p + 1] << 8); }
            public float F(int p) { return LF(D, Base + p); }
            public string Str(int p) { return NStr(D, Base + p); }
            public int Chunk(string t) { return U(Ch[t] + 8 - Base); }
        }
        static byte[] DecodeUvr(byte[] b, out int w, out int h)
        {
            int o = 0; while (o + 4 <= b.Length && !(b[o] == 'U' && b[o + 1] == 'V' && b[o + 2] == 'R' && b[o + 3] == 'T')) o++;
            int pf = b[o + 8], df = b[o + 9]; w = b[o + 12] | (b[o + 13] << 8); h = b[o + 14] | (b[o + 15] << 8);
            int bits = (df & 0xF) == 6 || (df & 0xF) == 8 ? 4 : 8, n = 1 << bits, p = o + 16;   // 8: 4-bit with a 32-bit palette
            byte[][] pal = new byte[n][];
            for (int i = 0; i < n; i++)
            {
                if (pf == 3) { pal[i] = new byte[] { b[p], b[p + 1], b[p + 2], b[p + 3] }; p += 4; continue; }
                int cc = b[p] | (b[p + 1] << 8); p += 2;
                if (pf == 0) pal[i] = new byte[] { (byte)((cc & 31) * 255 / 31), (byte)(((cc >> 5) & 31) * 255 / 31), (byte)(((cc >> 10) & 31) * 255 / 31), (byte)((cc & 0x8000) != 0 ? 255 : 0) };
                else if (pf == 2) pal[i] = new byte[] { (byte)((cc & 15) * 17), (byte)(((cc >> 4) & 15) * 17), (byte)(((cc >> 8) & 15) * 17), (byte)(((cc >> 12) & 15) * 17) };
                else pal[i] = new byte[] { (byte)((cc & 31) * 255 / 31), (byte)(((cc >> 5) & 63) * 255 / 63), (byte)(((cc >> 11) & 31) * 255 / 31), 255 };
            }
            int nbytes = w * h * bits / 8; byte[] data = new byte[nbytes]; Array.Copy(b, p, data, 0, Math.Min(nbytes, b.Length - p));
            int rowb = w * bits / 8;
            if ((df & 0x80) != 0 && rowb >= 16)
            {
                byte[] u = new byte[nbytes]; int i = 0;
                for (int by = 0; by < h; by += 8) for (int bx = 0; bx < rowb; bx += 16) for (int y = 0; y < 8; y++)
                { if (by + y < h) Array.Copy(data, i, u, (by + y) * rowb + bx, 16); i += 16; }
                data = u;
            }
            byte[] rgba = new byte[w * h * 4];
            for (int i = 0; i < w * h; i++)
            {
                int v = bits == 4 ? (data[i >> 1] >> ((i & 1) * 4)) & 15 : data[i];
                Array.Copy(pal[v], 0, rgba, i * 4, 4);
            }
            return rgba;
        }
        class NModel
        {
            public string Name; public List<string> Tex = new List<string>(); public List<int> MatTex = new List<int>();
            public List<double[]> P = new List<double[]>(), UV = new List<double[]>(); public List<int[]> T = new List<int[]>();
            public List<int> TriNode = new List<int>(); public List<string> TriGroup; public bool Hidden, Outline; public NModel Rig;
            public List<List<KeyValuePair<int, double>>> W = new List<List<KeyValuePair<int, double>>>();
            public List<int> Parents = new List<int>(); public List<string> Names = new List<string>(); public List<double[]> BindW = new List<double[]>();
        }
        static NModel ParseUno(byte[] data, string name, List<string> names)
        {
            NFile f = new NFile(data); NModel m = new NModel(); m.Name = name;
            int tl = f.Chunk(\"NUTL\"), nt = f.U(tl), pt = f.U(tl + 4);
            for (int i = 0; i < nt; i++) m.Tex.Add(f.Str(f.U(pt + 20 * i + 4)));
            int ob = f.Chunk(\"NUOB\"); int[] h = new int[13]; for (int k = 0; k < 13; k++) h[k] = f.U(ob + 16 + 4 * k);
            int nmat = h[0], pmat = h[1], nvl = h[2], pvl = h[3], nnode = h[6], pnode = h[8], nsub = h[10], psub = h[11];
            Dictionary<int, int> mtx = new Dictionary<int, int>();
            for (int i = 0; i < nnode; i++)
            {
                int p = pnode + 0x90 * i, mi = f.S16(p + 4), par = f.S16(p + 6);
                if (mi >= 0 && !mtx.ContainsKey(mi)) mtx[mi] = i;
                m.Parents.Add(par >= 0 && par < nnode ? par : -1);
                m.Names.Add(names != null && i < names.Count ? names[i] : \"node\" + i.ToString(\"00\"));
                double[] inv = new double[16]; for (int k = 0; k < 16; k++) inv[k] = f.F(p + 0x30 + 4 * k);
                // row-vector matrix (translation in the last row) -> column-vector 4x4
                double[] cm = { inv[0], inv[4], inv[8], inv[12], inv[1], inv[5], inv[9], inv[13], inv[2], inv[6], inv[10], inv[14], 0, 0, 0, 1 };
                m.BindW.Add(M.InvGeneral(cm));
            }
            List<int> subTex = new List<int>();
            if (nsub > 0) { int n2 = f.U(psub + 12), p2 = f.U(psub + 16); for (int k = 0; k < n2; k++) subTex.Add(f.U(p2 + 4 * k)); }
            for (int i = 0; i < nmat; i++) { int t = f.U(f.U(pmat + 8 * i + 4) + 0xBC); m.MatTex.Add(t < subTex.Count ? subTex[t] : t); }
            int setNo = 0;
            for (int s = 0; s < nsub; s++)
            {
                int so = psub + 20 * s, ns = f.U(so + 4), ps = f.U(so + 8);
                for (int k = 0; k < ns; k++)
                {
                    int q = ps + 0x24 * k, node = f.U(q + 16), mat = f.U(q + 24), vli = f.U(q + 28);
                    int setT0 = m.T.Count;
                    int vp = f.U(pvl + 8 * vli + 4), vt = f.U(vp + 4), stride = f.D[f.Base + vp + 13], nstrip = f.D[f.Base + vp + 14];
                    int pstr = f.U(vp + 16), pdat = f.U(vp + 20), ppal = f.U(vp + 24), npal = f.U(vp + 28), nv = f.U(vp + 32);
                    int tc = vt & 3, col = (vt >> 2) & 7, nrm = (vt >> 5) & 3, pos = (vt >> 7) & 3, wt = (vt >> 9) & 3, wc = ((vt >> 14) & 7) + 1;
                    // component offsets (weights, uv, colour, normal, position), each aligned to its own size
                    int off = 0, wo = -1, to = -1, po = -1, al = 1; int[] sz = { 0, 1, 2, 4 };
                    Func<int, int, int> place = delegate (int n, int s1) { off = (off + s1 - 1) / s1 * s1; int r = off; off += n * s1; al = Math.Max(al, s1); return r; };
                    if (wt != 0) wo = place(wc, sz[wt]);
                    if (tc != 0) to = place(2, sz[tc]);
                    if (col != 0) place(1, col == 7 ? 4 : 2);
                    if (nrm != 0) place(3, sz[nrm]);
                    if (pos != 0) po = place(3, sz[pos]);
                    if (stride == 0) stride = (off + al - 1) / al * al;
                    List<int> pal = new List<int>(); for (int j = 0; j < npal; j++) { int x = f.U(ppal + 4 * j); pal.Add(mtx.ContainsKey(x) ? mtx[x] : (x < nnode ? x : 0)); }
                    int baseV = m.P.Count;
                    Func<int, int, int, double> rd = delegate (int at, int s1, int sgn)
                    {
                        if (s1 == 4) return f.F(at);
                        if (s1 == 2) return sgn != 0 ? f.S16(at) / 32767.0 : f.U16(at) / 32768.0;
                        int bb = f.D[f.Base + at]; return sgn != 0 ? (sbyte)bb / 127.0 : bb / 128.0;
                    };
                    for (int v = 0; v < nv; v++)
                    {
                        int a = pdat + stride * v;
                        m.P.Add(po < 0 ? new double[3] : new double[] { rd(a + po, sz[pos], 1), rd(a + po + sz[pos], sz[pos], 1), rd(a + po + 2 * sz[pos], sz[pos], 1) });
                        m.UV.Add(to < 0 ? new double[2] : new double[] { rd(a + to, sz[tc], 0), rd(a + to + sz[tc], sz[tc], 0) });
                        List<KeyValuePair<int, double>> ws = new List<KeyValuePair<int, double>>();
                        if (wo >= 0 && pal.Count > 0)
                        {
                            double tot = 0;
                            for (int j = 0; j < wc && j < pal.Count; j++) { double w = rd(a + wo + j * sz[wt], sz[wt], 0); if (w > 0) { ws.Add(new KeyValuePair<int, double>(pal[j], w)); tot += w; } }
                            for (int j = 0; j < ws.Count; j++) ws[j] = new KeyValuePair<int, double>(ws[j].Key, ws[j].Value / (tot > 0 ? tot : 1));
                            ws.Sort(delegate (KeyValuePair<int, double> x, KeyValuePair<int, double> y) { return y.Value.CompareTo(x.Value); });
                            if (ws.Count > 4) ws.RemoveRange(4, ws.Count - 4);
                        }
                        if (ws.Count == 0) ws.Add(new KeyValuePair<int, double>(node < nnode ? node : 0, 1.0));
                        m.W.Add(ws);
                    }
                    int o2 = baseV;
                    for (int j = 0; j < Math.Max(1, nstrip); j++)
                    {
                        int cnt = nstrip > 0 ? f.U(pstr + 4 * j) : nv;
                        for (int t = 0; t + 2 < cnt; t++)
                        {
                            int a = o2 + t, b = o2 + t + 1, c2 = o2 + t + 2;
                            if (SameD(m.P[a], m.P[b]) || SameD(m.P[b], m.P[c2]) || SameD(m.P[a], m.P[c2])) continue;
                            // GE strips alternate winding; store clockwise (GX) fronts like every other mesh here
                            if (t % 2 == 0) m.T.Add(new int[] { a, c2, b, mat }); else m.T.Add(new int[] { a, b, c2, mat });
                            m.TriNode.Add(node);
                        }
                        o2 += cnt;
                    }
                    TriSets.Tag(m.T, setT0, setNo++);
                }
            }
            return m;
        }
        // Faces carry every expression at once. The plain face (+ open eyes) gets its own visible mesh, alternates
        // (smile, failure, blush) hidden meshes, *_OL outline hulls a visible single-sided mesh; all share one rig.
        static readonly string[][] Expressions = { new[] { \"smile_face\", \"smile\" }, new[] { \"failure_face\", \"failure\" }, new[] { \"hi_face\", \"blush\" } };
        static List<string> TriGroups(NModel m)
        {
            if (m.TriGroup != null && m.TriGroup.Count == m.T.Count) return m.TriGroup;
            List<string> o = new List<string>();
            for (int i = 0; i < m.T.Count; i++)
            {
                int n = i < m.TriNode.Count ? m.TriNode[i] : -1; string lab = \"\";
                if (n >= 0 && n < m.Names.Count && m.Names[n].EndsWith(\"_OL\")) lab = \"outline\";
                else if (n >= 0 && n < m.Names.Count && (m.Names[n] == \"face\" || m.Names[n].StartsWith(\"R_eye\") || m.Names[n].StartsWith(\"L_eye\"))) lab = \"face\";
                while (lab == \"\" && n >= 0 && n < m.Names.Count)
                {
                    foreach (string[] e in Expressions) if (m.Names[n] == e[0]) { lab = e[1]; break; }
                    n = m.Parents[n];
                }
                o.Add(lab);
            }
            return o;
        }
        static NModel SubModel(NModel m, List<bool> keep, string name)
        {
            NModel o = new NModel(); o.Name = name; o.Tex = m.Tex; o.MatTex = m.MatTex; o.Parents = m.Parents; o.Names = m.Names; o.BindW = m.BindW;
            Dictionary<int, int> idx = new Dictionary<int, int>(); List<int> used = new List<int>();
            for (int i = 0; i < m.T.Count; i++) if (keep[i]) for (int k = 0; k < 3; k++) if (!idx.ContainsKey(m.T[i][k])) { idx[m.T[i][k]] = -1; used.Add(m.T[i][k]); }
            used.Sort(); for (int n = 0; n < used.Count; n++) idx[used[n]] = n;
            foreach (int u in used) { o.P.Add(m.P[u]); o.UV.Add(m.UV[u]); o.W.Add(m.W[u]); }
            o.TriGroup = new List<string>();
            for (int i = 0; i < m.T.Count; i++) if (keep[i]) { int[] t = m.T[i]; o.T.Add(new int[] { idx[t[0]], idx[t[1]], idx[t[2]], t[3], TriSets.Of(t) }); o.TriGroup.Add(m.TriGroup[i]); }
            return o;
        }
        static List<NModel> SplitExpressions(List<NModel> models, List<int> matTex, List<bool> matSingle)
        {
            List<NModel> outL = new List<NModel>();
            string[] order = { \"face\", \"outline\", \"smile\", \"failure\", \"blush\" };
            foreach (NModel m in models)
            {
                m.TriGroup = TriGroups(m);
                List<string> labels = new List<string>(); foreach (string l in order) if (m.TriGroup.Contains(l)) labels.Add(l);
                if (labels.Count == 0) { outL.Add(m); continue; }
                List<bool> keep = new List<bool>(); foreach (string g in m.TriGroup) keep.Add(g == \"\");
                NModel bas = SubModel(m, keep, m.Name); outL.Add(bas);
                foreach (string lab in labels)
                {
                    keep = new List<bool>(); foreach (string g in m.TriGroup) keep.Add(g == lab);
                    NModel x = SubModel(m, keep, m.Name + \"_\" + lab); x.Rig = bas;
                    if (lab == \"outline\")
                    {
                        Dictionary<int, int> remap = new Dictionary<int, int>();
                        foreach (int[] t in x.T) { if (!remap.ContainsKey(t[3])) { remap[t[3]] = matTex.Count; matTex.Add(matTex[t[3]]); matSingle.Add(true); } t[3] = remap[t[3]]; }
                        x.Outline = true;
                    }
                    else if (lab != \"face\") x.Hidden = true;
                    outL.Add(x);
                }
            }
            return outL;
        }
        static bool SameD(double[] a, double[] b) { return a[0] == b[0] && a[1] == b[1] && a[2] == b[2]; }
        static List<string> ParseUna(byte[] data)
        {
            NFile f = new NFile(data); int h = f.Chunk(\"NUNN\"), n = f.U(h + 4), p = f.U(h + 8);
            string[] o = new string[n];
            for (int i = 0; i < n; i++) { int idx = f.U(p + 8 * i); if (idx >= 0 && idx < n) o[idx] = f.Str(f.U(p + 8 * i + 4)); }
            List<string> r = new List<string>(); for (int i = 0; i < n; i++) r.Add(o[i] ?? (\"node\" + i.ToString(\"00\"))); return r;
        }
        static bool IsFmdx(byte[] h) { return h.Length > 0x54 && h[0] == 'F' && h[1] == 'M' && h[2] == 'D' && h[3] == 'X'; }
        static List<byte[]> ReadPacks(string[] packPaths)
        {
            List<byte[]> packs = new List<byte[]>();
            foreach (string p in packPaths)
                if (!string.IsNullOrEmpty(p) && File.Exists(p)) { byte[] x = File.ReadAllBytes(p); if (IsFmdx(x)) packs.Add(x); }
            if (packs.Count == 0) throw new Exception(\"No K-On! (FMDX) packs among the given files\");
            return packs;
        }
        public static string[] ListParts(string[] packPaths)
        {
            List<byte[]> packs = ReadPacks(packPaths); List<string> res = new List<string>();
            for (int pk = 0; pk < packs.Count; pk++)
            {
                byte[] d = packs[pk]; int n0 = L32(d, 8);
                List<string> paths = new List<string>(); List<byte[]> blobs = new List<byte[]>();
                for (int i = 0; i < n0; i++)
                {
                    int b = 0x54 + i * 0x90; int off = L32(d, b + 0x80), size = L32(d, b + 0x84);
                    byte[] x = new byte[size]; Array.Copy(d, off, x, 0, size); paths.Add(NStr(d, b)); blobs.Add(x);
                }
                for (int i = 0; i < paths.Count; i++)
                {
                    if (!paths[i].ToLower().EndsWith(\".uno\")) continue;
                    int k = paths[i].LastIndexOf('/'); string fn = k < 0 ? paths[i] : paths[i].Substring(k + 1), dir = k < 0 ? \"\" : paths[i].Substring(0, k);
                    List<string> names = null;
                    for (int j = 0; j < paths.Count; j++) { int kj = paths[j].LastIndexOf('/'); if ((kj < 0 ? \"\" : paths[j].Substring(0, kj)) == dir && paths[j].ToLower().EndsWith(\".una\")) names = ParseUna(blobs[j]); }
                    NModel m = ParseUno(blobs[i], fn.Substring(0, fn.Length - 4), names);
                    res.Add(pk + \"\\t\" + m.Name + \"\\t\" + m.T.Count + \"\\t\" + m.Parents.Count);
                }
            }
            return res.ToArray();
        }
        public Scene(string[] packPaths, string[] parts, string texDir, double unitScale)
        {
            HashSet<string> only = new HashSet<string>(); if (parts != null) foreach (string p in parts) only.Add(p);
            LoadFmdx(ReadPacks(packPaths), texDir, unitScale, only);
        }
        void LoadFmdx(List<byte[]> packs, string texDir, double unitScale, HashSet<string> only = null)
        {
            Platform = 6; Log = \"\";
            List<string> paths = new List<string>(); List<byte[]> blobs = new List<byte[]>(); List<int> packOf = new List<int>();
            for (int pk = 0; pk < packs.Count; pk++)
            {
                byte[] d = packs[pk]; int n0 = L32(d, 8); Log += \"FMDX(\" + n0 + \" files) \";
                for (int i = 0; i < n0; i++)
                {
                    int b = 0x54 + i * 0x90; string p = NStr(d, b); int off = L32(d, b + 0x80), size = L32(d, b + 0x84);
                    byte[] x = new byte[size]; Array.Copy(d, off, x, 0, size); paths.Add(p); blobs.Add(x); packOf.Add(pk);
                }
            }
            int n = paths.Count;
            Func<string, string> fileOf = delegate (string p) { int k = p.LastIndexOf('/'); return k < 0 ? p : p.Substring(k + 1); };
            Func<string, string> dirOf = delegate (string p) { int k = p.LastIndexOf('/'); return k < 0 ? \"\" : p.Substring(0, k); };
            Dictionary<string, int> texIndex = new Dictionary<string, int>(); List<TexData> texs = new List<TexData>();
            if (!string.IsNullOrEmpty(texDir)) Directory.CreateDirectory(texDir);
            for (int i = 0; i < n; i++)
            {
                string fn = fileOf(paths[i]); if (!fn.ToLower().EndsWith(\".uvr\") || texIndex.ContainsKey(fn)) continue;
                int w, h; byte[] rgba = DecodeUvr(blobs[i], out w, out h);
                TexData td = new TexData(); td.Index = texs.Count; td.Width = w; td.Height = h; td.Mips = 1;
                for (int q = 3; q < rgba.Length; q += 4) if (rgba[q] < 255) { td.HasAlpha = true; break; }
                if (!string.IsNullOrEmpty(texDir)) { td.Path = System.IO.Path.Combine(texDir, fn.Substring(0, fn.Length - 4) + \".png\"); File.WriteAllBytes(td.Path, Png(rgba, w, h)); }
                texIndex[fn] = texs.Count; texs.Add(td);
            }
            List<NModel> models = new List<NModel>();
            for (int i = 0; i < n; i++)
            {
                string fn = fileOf(paths[i]); if (!fn.ToLower().EndsWith(\".uno\")) continue;
                if (only != null && !only.Contains(packOf[i] + \":\" + fn.Substring(0, fn.Length - 4))) continue;   // part picking
                List<string> names = null;
                for (int j = 0; j < n; j++) if (packOf[j] == packOf[i] && dirOf(paths[j]) == dirOf(paths[i]) && paths[j].ToLower().EndsWith(\".una\")) names = ParseUna(blobs[j]);
                models.Add(ParseUno(blobs[i], fn.Substring(0, fn.Length - 4), names));
            }
            if (models.Count == 0) throw new Exception(\"None of the picked parts are in these packs\");
            // scene-wide material ids: one per (model, material)
            List<int> matTex = new List<int>();
            foreach (NModel m in models)
            {
                int baseM = matTex.Count;
                foreach (int t in m.MatTex) matTex.Add(t < m.Tex.Count && texIndex.ContainsKey(m.Tex[t]) ? texIndex[m.Tex[t]] : -1);
                foreach (int[] t in m.T) t[3] += baseM;
            }
            foreach (NModel x in models) x.TriGroup = TriGroups(x);
            // fold the hands into the body: they share the wrist bone (same name and bind matrix)
            // base = the fullest rig (the body; a hair pack's head rig when no body is loaded); parts join it by bone name
            NModel body = null;
            foreach (NModel x in models)
                if (body == null || x.Parents.Count > body.Parents.Count || (x.Parents.Count == body.Parents.Count && x.Name.ToLower().Contains(\"body\") && !body.Name.ToLower().Contains(\"body\"))) body = x;
            if (body != null && body.Parents.Count >= 50)
                foreach (NModel part in models.ToArray())
                {
                    if (part == body) continue;
                    Dictionary<string, int> index = new Dictionary<string, int>(); for (int b = 0; b < body.Names.Count; b++) if (!index.ContainsKey(body.Names[b])) index[body.Names[b]] = b;
                    bool sharesAny = false; foreach (string nm in part.Names) if (index.ContainsKey(nm)) { sharesAny = true; break; }
                    if (!sharesAny) continue;
                    HashSet<int> keep = new HashSet<int>();
                    foreach (List<KeyValuePair<int, double>> ws in part.W) foreach (KeyValuePair<int, double> kv in ws)
                        { int b = kv.Key; while (b >= 0 && !index.ContainsKey(part.Names[b])) { keep.Add(b); b = part.Parents[b]; } }
                    Dictionary<int, int> remap = new Dictionary<int, int>();
                    for (int b = 0; b < part.Names.Count; b++)
                    {
                        if (index.ContainsKey(part.Names[b])) remap[b] = index[part.Names[b]];
                        else if (keep.Contains(b))
                        {
                            int pp = part.Parents[b]; remap[b] = body.Names.Count;
                            body.Parents.Add(pp >= 0 && remap.ContainsKey(pp) ? remap[pp] : -1); body.Names.Add(part.Names[b]); body.BindW.Add(part.BindW[b]);
                        }
                    }
                    int bv = body.P.Count;
                    List<string> groups = new List<string>(TriGroups(body)); groups.AddRange(TriGroups(part));
                    body.P.AddRange(part.P); body.UV.AddRange(part.UV);
                    int bset = 0; foreach (int[] t in body.T) bset = Math.Max(bset, TriSets.Of(t) + 1);
                    foreach (int[] t in part.T) body.T.Add(new int[] { t[0] + bv, t[1] + bv, t[2] + bv, t[3], TriSets.Of(t) + bset });
                    body.TriGroup = groups;
                    if (!body.Name.ToLower().Contains(\"body\") && (body.Name + \" \" + part.Name).ToLower().Contains(\"_face\"))
                    { string[] sp = body.Name.Split('_'); body.Name = (sp.Length >= 2 ? sp[0] + \"_\" + sp[1] : body.Name) + \"_head\"; }
                    foreach (List<KeyValuePair<int, double>> ws in part.W)
                    {
                        List<KeyValuePair<int, double>> nw = new List<KeyValuePair<int, double>>();
                        foreach (KeyValuePair<int, double> kv in ws) nw.Add(new KeyValuePair<int, double>(remap.ContainsKey(kv.Key) ? remap[kv.Key] : 0, kv.Value));
                        body.W.Add(nw);
                    }
                    models.Remove(part);
                }
            List<bool> matSingle = new List<bool>(); foreach (int t in matTex) matSingle.Add(false);
            models = SplitExpressions(models, matTex, matSingle);
            List<MeshData> outm = new List<MeshData>();
            foreach (NModel m in models)
            {
                MeshData r = new MeshData(); r.Name = m.Name; r.Kind = \"dynamic\"; r.Source = \"ninja-uno\"; r.Space = \"world\";
                r.Hidden = m.Hidden; r.ShareSkinOf = m.Rig != null ? models.IndexOf(m.Rig) : -1;
                int nv = m.P.Count; double s = 0.01 * unitScale;      // centimetres -> metres -> Max units
                Gm g = new Gm(); g.Name = m.Name; g.Space = \"world\";
                foreach (double[] p in m.P) { g.P.Add(new int[3]); g.N.Add(new double[3]); }
                foreach (int[] t in m.T) g.T.Add(t);
                g.BindP = new List<double[]>(m.P); ComputeNormals(g, NinjaCreaseDeg);
                r.Positions = new float[nv * 3]; r.Normals = new float[nv * 3]; r.UVs = new float[nv * 2]; r.Colors = new int[nv * 4];
                for (int i = 0; i < nv; i++)
                {
                    double[] p = ToMaxV(\"world\", m.P[i][0], m.P[i][1], m.P[i][2]), nn = ToMaxV(\"world\", g.N[i][0], g.N[i][1], g.N[i][2]);
                    for (int k = 0; k < 3; k++) { r.Positions[i * 3 + k] = (float)(p[k] * s); r.Normals[i * 3 + k] = (float)nn[k]; }
                    r.UVs[i * 2] = (float)m.UV[i][0]; r.UVs[i * 2 + 1] = (float)(1.0 - m.UV[i][1]);
                    for (int k = 0; k < 4; k++) r.Colors[i * 4 + k] = 255;
                }
                r.Faces = new int[m.T.Count * 3]; r.FaceMats = new int[m.T.Count]; r.FaceSets = new int[m.T.Count];
                for (int fi = 0; fi < m.T.Count; fi++) r.FaceSets[fi] = TriSets.Of(m.T[fi]);
                for (int i = 0; i < m.T.Count; i++) { r.Faces[i * 3] = m.T[i][0]; r.Faces[i * 3 + 1] = m.T[i][2]; r.Faces[i * 3 + 2] = m.T[i][1]; r.FaceMats[i] = m.T[i][3]; }
                int nb = m.Parents.Count;
                r.BoneParents = m.Parents.ToArray(); r.BoneNames = new string[nb]; r.BoneBind = new float[nb * 12];
                for (int b = 0; b < nb; b++) { r.BoneNames[b] = m.Names[b]; Array.Copy(MaxMatrix(\"world\", m.BindW[b], s), 0, r.BoneBind, b * 12, 12); }
                r.WeightsPerVertex = 4; r.VertBones = new int[nv * 4]; r.VertWeights = new float[nv * 4];
                for (int i = 0; i < nv; i++) for (int k = 0; k < 4; k++)
                {
                    bool has = k < m.W[i].Count;
                    r.VertBones[i * 4 + k] = has ? m.W[i][k].Key : -1; r.VertWeights[i * 4 + k] = has ? (float)m.W[i][k].Value : 0f;
                }
                outm.Add(r); outGm.Add(new Gm()); outScale.Add(s);
            }
            Meshes = outm.ToArray(); Textures = texs.ToArray(); MaterialTexture = matTex.ToArray(); MaterialSingle = matSingle.ToArray();
        }

        // ------------------------------------------------------------- construction
        // K-On! character packs (Sega Ninja FMDX .bin): any number of packs, combined into one rig
        // when they share bones (body + hair, std + hair)
        public Scene(string[] packPaths, string texDir, double unitScale)
        {
            List<byte[]> packs = new List<byte[]>();
            foreach (string p in packPaths)
                if (!string.IsNullOrEmpty(p) && File.Exists(p)) { byte[] x = File.ReadAllBytes(p); if (IsFmdx(x)) packs.Add(x); }
            if (packs.Count == 0) throw new Exception(\"No K-On! (FMDX) packs among the given files\");
            LoadFmdx(packs, texDir, unitScale);
        }
        public Scene(string levelPath, string tinPath, string gfxPath, string texDir, double unitScale)
        {
            List<Gm> meshes = new List<Gm>();
            if (!string.IsNullOrEmpty(levelPath) && File.Exists(levelPath))
            {
                byte[] head = File.ReadAllBytes(levelPath);
                if (IsFmdx(head))
                {
                    // character packs: extra packs (hair, ...) may be given in the TIN / GFX slots and combine into one rig
                    List<byte[]> packs = new List<byte[]>(); packs.Add(head);
                    foreach (string extra in new string[] { tinPath, gfxPath })
                        if (!string.IsNullOrEmpty(extra) && File.Exists(extra)) { byte[] x = File.ReadAllBytes(extra); if (IsFmdx(x)) packs.Add(x); }
                    LoadFmdx(packs, texDir, unitScale); return;
                }
                d = Load(levelPath, out be); BigEndian = be;
                Platform = U32(4);
                int o = 12;
                string[] known = { \"MWLD\", \"STAO\", \"SONA\", \"DYNO\", \"VOX1\", \"LIGT\", \"ENGD\" };
                while (o + 8 <= d.Length)
                {
                    string tag = Tag(o); int size = U32(o + 4);
                    if (!IsAlnum(tag)) break;
                    int start = o + 8, nxt = start + size;
                    while (nxt + 8 <= d.Length && Array.IndexOf(known, Tag(nxt)) < 0) nxt += 4;
                    int end = Math.Min(nxt, d.Length);
                    Log += tag + \"(\" + size + \") \";
                    if (tag == \"MWLD\") { meshes.Add(ParseMwld(start, end)); if (Collision != null) meshes.Add(Collision); }
                    else if (tag == \"DYNO\") meshes.AddRange(ParseDyno(start, end));
                    else if (tag == \"SONA\") ParseSona(start, end);
                    else if (tag == \"STAO\" && start + 20 <= end) { StaoCounts = new int[] { U32(start), U32(start + 4), U32(start + 8), U32(start + 12), U32(start + 16) }; staoStart = start; staoEnd = end; }
                    else if (tag == \"VOX1\" && start + 16 <= end) VoxHeader = new int[] { U32(start), U32(start + 4), U32(start + 8), U32(start + 12) };
                    else if (tag == \"LIGT\") ParseLigt(start, end);
                    else if (tag == \"ENGD\" && start + 12 <= end) EngdColor = new int[] { d[start + 8], d[start + 9], d[start + 10], d[start + 11] };
                    if (tag == \"ENGD\") break;
                    o = nxt;
                }
            }
            List<TexData> texs = new List<TexData>();
            if (!string.IsNullOrEmpty(tinPath) && File.Exists(tinPath))
            {
                bool tbe; byte[] t = Load(tinPath, out tbe);
                Func<int, int> u32 = delegate (int q) { return tbe ? BE32(t, q) : LE32(t, q); };
                Func<int, int> u16 = delegate (int q) { return tbe ? BE16(t, q) : (t[q] | (t[q + 1] << 8)); };
                int plat = u32(4), nmat = u32(8), nanim = u32(12), ntex = u32(16);
                if (Platform == 0) Platform = plat;
                int[] matTex = new int[nmat];
                int p = 0x20;
                for (int k = 0; k < nmat; k++) { matTex[k] = u16(p); p += 8; }
                int[] aType = new int[nanim], aIndex = new int[nanim]; uint[] texOff = new uint[ntex];
                for (int k = 0; k < nanim; k++) { aType[k] = u16(p + k * 16); aIndex[k] = u16(p + k * 16 + 2); }
                for (int k = 0; k < ntex; k++) texOff[k] = (uint)u32(p + nanim * 16 + k * 16 + 12);
                string[] texNames = null;
                if (meshes.Count > 0)
                {
                    try
                    {
                        string stem = System.IO.Path.GetFileNameWithoutExtension(levelPath).ToUpperInvariant();
                        texNames = TexNamer.Names(meshes, delegate (Gm gm)
                        {
                            int nb = gm.Sk.Parents.Length; double[][] bw = new double[nb][];
                            for (int b = 0; b < nb; b++) bw[b] = new double[] { gm.Sk.BindWorld[b][3], gm.Sk.BindWorld[b][7], gm.Sk.BindWorld[b][11] };
                            return BoneNamer.Names(gm.Name, gm.Sk.Parents, bw);
                        }, aType, aIndex, matTex, texOff, StaoDraws(), Platform, stem);
                    }
                    catch (Exception) { texNames = null; }
                }
                // mesh material ids index the animation table; each entry names its first material
                if (nanim > 0)
                {
                    MaterialTexture = new int[nanim];
                    for (int k = 0; k < nanim; k++) { int mi = u16(p + 2); MaterialTexture[k] = mi < nmat ? matTex[mi] : -1; p += 16; }
                }
                else MaterialTexture = matTex;
                byte[] g = null; bool gbe = false;
                if (!string.IsNullOrEmpty(gfxPath) && File.Exists(gfxPath)) g = Load(gfxPath, out gbe);
                if (!string.IsNullOrEmpty(texDir)) Directory.CreateDirectory(texDir);
                for (int k = 0; k < ntex; k++)
                {
                    int fmt = u32(p), size = u32(p + 4), width = u32(p + 8), off = u32(p + 12); p += 16;
                    TexData td = new TexData(); td.Index = k; td.Format = fmt; td.Width = width;
                    td.Name = texNames != null && k < texNames.Length ? texNames[k] : \"tex\" + k.ToString(\"00\");
                    if (g != null && off >= 0 && off + size <= g.Length)   // offset 0xFFFFFFFF = unused slot (PSP L2)
                    {
                        int w, h, mips; byte[] rgba = DecodeTexture(plat, fmt, width, size, g, off, out w, out h, out mips);
                        td.Width = w; td.Height = h; td.Mips = mips;
                        for (int q = 3; q < rgba.Length; q += 4) if (rgba[q] < 255) { td.HasAlpha = true; break; }
                        if (!string.IsNullOrEmpty(texDir))
                        {
                            td.Path = System.IO.Path.Combine(texDir, td.Name + \".png\");
                            File.WriteAllBytes(td.Path, Png(rgba, w, h));
                        }
                    }
                    texs.Add(td);
                }
            }
            Textures = texs.ToArray();
            List<MeshData> outm = new List<MeshData>();
            Dictionary<string, int> seen = new Dictionary<string, int>();
            foreach (Gm m in meshes)
            {
                if (m.T.Count == 0) continue;
                if (m.Name != null && m.Name.ToUpper().StartsWith(\"HUD\")) m.Space = \"screen\";
                string nm = m.Name;
                if (seen.ContainsKey(nm)) { seen[nm]++; nm = nm + \"_\" + seen[nm]; } else seen[nm] = 0;
                outm.Add(ToMax(m, nm, unitScale));
            }
            Meshes = outm.ToArray();
        }

        // game (right-handed, Y up, clockwise fronts) -> Max (right-handed, Z up): rotation (x, -z, y)
        static double[] ToMaxV(string space, double x, double y, double z)
        {
            return new double[] { x, -z, y };
        }
        static float[] MaxMatrix(string space, double[] m, double s)
        {
            // columns of the game rotation are the images of the axes; convert each as a vector
            float[] o = new float[12];
            for (int c = 0; c < 3; c++)
            {
                double[] gx = ToMaxV(space, m[c], m[4 + c], m[8 + c]);
                // Max rows = images of Max axes: X <- game X, Y <- game -Z, Z <- game Y
                int row = c == 0 ? 0 : c == 1 ? 2 : 1;
                double sign = c == 2 ? -1 : 1;
                for (int k = 0; k < 3; k++) o[row * 3 + k] = (float)(gx[k] * sign);
            }
            double[] t = ToMaxV(space, m[3], m[7], m[11]);
            for (int k = 0; k < 3; k++) o[9 + k] = (float)(t[k] * s);
            return o;
        }

        MeshData ToMax(Gm m, string name, double unitScale)
        {
            MeshData r = new MeshData(); r.Name = name; r.Kind = m.Kind; r.Source = m.Source; r.Space = m.Space;
            int n = m.P.Count; double s = m.Scale * unitScale;
            r.Positions = new float[n * 3]; r.Normals = new float[n * 3]; r.UVs = new float[n * 2]; r.Colors = new int[n * 4];
            ComputeNormals(m);
            for (int i = 0; i < n; i++)
            {
                double[] gp = m.BindP != null ? m.BindP[i] : new double[] { m.P[i][0], m.P[i][1], m.P[i][2] };
                double[] p = ToMaxV(m.Space, gp[0], gp[1], gp[2]), nn = ToMaxV(m.Space, m.N[i][0], m.N[i][1], m.N[i][2]);
                for (int k = 0; k < 3; k++) { r.Positions[i * 3 + k] = (float)(p[k] * s); r.Normals[i * 3 + k] = (float)nn[k]; }
                r.UVs[i * 2] = (float)m.UV[i][0]; r.UVs[i * 2 + 1] = (float)(-m.UV[i][1]);   // texture row = 1 + v
                for (int k = 0; k < 4; k++) r.Colors[i * 4 + k] = m.C[i][k];
            }
            r.Faces = new int[m.T.Count * 3]; r.FaceMats = new int[m.T.Count]; r.FaceSets = new int[m.T.Count];
                for (int fi = 0; fi < m.T.Count; fi++) r.FaceSets[fi] = TriSets.Of(m.T[fi]);
            for (int i = 0; i < m.T.Count; i++)
            {
                // game fronts are clockwise -> counter-clockwise for Max
                r.Faces[i * 3] = m.T[i][0]; r.Faces[i * 3 + 1] = m.T[i][2]; r.Faces[i * 3 + 2] = m.T[i][1]; r.FaceMats[i] = m.T[i][3];
            }
            if (m.Sk != null && m.Sk.BindWorld != null)
            {
                int nb = m.Sk.Parents.Length;
                r.BoneParents = (int[])m.Sk.Parents.Clone(); r.BoneNames = new string[nb]; r.BoneBind = new float[nb * 12];
                double[][] bw = new double[nb][];
                for (int b = 0; b < nb; b++) bw[b] = new double[] { m.Sk.BindWorld[b][3], m.Sk.BindWorld[b][7], m.Sk.BindWorld[b][11] };
                string[] bn = BoneNamer.Names(name, m.Sk.Parents, bw);      // Biped names recovered from the structure
                for (int b = 0; b < nb; b++)
                {
                    r.BoneNames[b] = bn[b];                                    // no model prefix
                    Array.Copy(MaxMatrix(m.Space, m.Sk.BindWorld[b], s), 0, r.BoneBind, b * 12, 12);
                }
                r.VertBones = new int[n * 2]; r.VertWeights = new float[n * 2];
                for (int i = 0; i < n; i++)
                {
                    int[] v = m.SkinV[i]; bool two = v[7] != 255 && v[9] > 0; double tot = two ? v[8] + v[9] : 1;
                    r.VertBones[i * 2] = v[6]; r.VertWeights[i * 2] = two ? (float)(v[8] / tot) : 1f;
                    r.VertBones[i * 2 + 1] = two ? v[7] : -1; r.VertWeights[i * 2 + 1] = two ? (float)(v[9] / tot) : 0f;
                }
                r.ClipNames = new string[m.Clips.Count]; r.ClipFrames = new int[m.Clips.Count];
                for (int c = 0; c < m.Clips.Count; c++) { r.ClipNames[c] = m.Clips[c].Name; r.ClipFrames[c] = m.Clips[c].Frames; }
            }
            r.Source = m.Source; outGm.Add(m); outScale.Add(s);
            return r;
        }

        List<Gm> outGm = new List<Gm>(); List<double> outScale = new List<double>();

        /// World matrices (Max matrix3 rows, 12 floats per bone) of mesh `mesh`'s skeleton at a clip frame.
        public float[] ClipPose(int mesh, int clip, int frame)
        {
            Gm m = outGm[mesh]; if (m.Sk == null) return new float[0];
            double[][] W = World(m.Sk, ClipLocal(m.Sk, clip >= 0 && clip < m.Clips.Count ? m.Clips[clip] : null, frame));
            if (clip < 0) W = m.Sk.BindWorld;
            int nb = W.Length; float[] o = new float[nb * 12];
            for (int b = 0; b < nb; b++) Array.Copy(MaxMatrix(m.Space, W[b], outScale[mesh]), 0, o, b * 12, 12);
            return o;
        }

        // Front faces are clockwise: face normal = -(b-a)x(c-a). Stored per-vertex bytes are not used.
        // The game splits vertices at texture/material seams: average (angle-weighted) over every face at the
        // same position, leaving out faces more than CreaseDeg away from the vertex's own faces.
        const double CreaseDeg = 60.0;
        const double NinjaCreaseDeg = 135.0;   // K-On! meshes carry no normals; spiky hair needs a wider crease
        static void ComputeNormals(Gm m, double creaseDeg = CreaseDeg)
        {
            List<double[]> P = new List<double[]>();
            for (int i = 0; i < m.P.Count; i++) P.Add(m.BindP != null ? m.BindP[i] : new double[] { m.P[i][0], m.P[i][1], m.P[i][2] });
            int nf = m.T.Count; double[][] fn = new double[nf][]; double[][] cw = new double[nf][];
            for (int f = 0; f < nf; f++)
            {
                int[] t = m.T[f]; double[] a = P[t[0]], b = P[t[1]], c = P[t[2]];
                double ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
                double nx = -(uy * vz - uz * vy), ny = -(uz * vx - ux * vz), nz = -(ux * vy - uy * vx), l = Math.Sqrt(nx * nx + ny * ny + nz * nz);
                fn[f] = l > 1e-12 ? new double[] { nx / l, ny / l, nz / l } : null;
                double[][] q = { a, b, c }; cw[f] = new double[3];
                for (int k = 0; k < 3; k++)
                {
                    double[] p0 = q[k], p1 = q[(k + 1) % 3], p2 = q[(k + 2) % 3];
                    double e1x = p1[0] - p0[0], e1y = p1[1] - p0[1], e1z = p1[2] - p0[2], e2x = p2[0] - p0[0], e2y = p2[1] - p0[1], e2z = p2[2] - p0[2];
                    double l1 = Math.Sqrt(e1x * e1x + e1y * e1y + e1z * e1z), l2 = Math.Sqrt(e2x * e2x + e2y * e2y + e2z * e2z);
                    cw[f][k] = l1 > 0 && l2 > 0 ? Math.Acos(Math.Max(-1, Math.Min(1, (e1x * e2x + e1y * e2y + e1z * e2z) / (l1 * l2)))) : 0;
                }
            }
            List<int[]>[] own = new List<int[]>[P.Count]; for (int i = 0; i < P.Count; i++) own[i] = new List<int[]>();
            Dictionary<string, List<int[]>> at = new Dictionary<string, List<int[]>>();
            Func<double[], string> key = delegate (double[] p) { return p[0].ToString(\"R\") + \",\" + p[1].ToString(\"R\") + \",\" + p[2].ToString(\"R\"); };
            for (int f = 0; f < nf; f++)
            {
                if (fn[f] == null) continue;
                for (int k = 0; k < 3; k++)
                {
                    int vi = m.T[f][k]; int[] e = { f, k }; own[vi].Add(e);
                    string kk = key(P[vi]); if (!at.ContainsKey(kk)) at[kk] = new List<int[]>(); at[kk].Add(e);
                }
            }
            double cosC = Math.Cos(creaseDeg * Math.PI / 180);
            for (int vi = 0; vi < P.Count; vi++)
            {
                double[] bs = new double[3];
                foreach (int[] e in own[vi]) for (int i = 0; i < 3; i++) bs[i] += fn[e[0]][i] * cw[e[0]][e[1]];
                double lb = Math.Sqrt(bs[0] * bs[0] + bs[1] * bs[1] + bs[2] * bs[2]);
                if (lb < 1e-12) { m.N[vi] = new double[] { 0, 1, 0 }; continue; }
                for (int i = 0; i < 3; i++) bs[i] /= lb;
                double[] acc = new double[3]; List<int[]> list;
                if (at.TryGetValue(key(P[vi]), out list))
                    foreach (int[] e in list)
                    {
                        double[] g = fn[e[0]];
                        if (g[0] * bs[0] + g[1] * bs[1] + g[2] * bs[2] >= cosC) for (int i = 0; i < 3; i++) acc[i] += g[i] * cw[e[0]][e[1]];
                    }
                double l = Math.Sqrt(acc[0] * acc[0] + acc[1] * acc[1] + acc[2] * acc[2]);
                // faces that point opposite ways can cancel out: fall back to the vertex's own direction
                m.N[vi] = l > 1e-9 ? new double[] { acc[0] / l, acc[1] / l, acc[2] / l } : new double[] { bs[0], bs[1], bs[2] };
            }
        }

        // ------------------------------------------------------------- strips
        static void Strip(List<int> idx, bool[] kick, int mat, List<int[]> outT, List<int[]> P, bool ps2, bool[] wind = null)
        {
            int start = 0;
            for (int i = 0; i < idx.Count; i++)
            {
                // two kicked vertices in a row start a strip; a single kick only skips its own triangle
                if (kick[i]) { if (i == 0) start = 0; else if (kick[i - 1] && (i < 2 || !kick[i - 2])) start = i - 1; continue; }
                int k = i - start; if (k < 2) continue;
                int a = idx[i - 2], b = idx[i - 1], c = idx[i];
                if (a == b || b == c || a == c) continue;
                if (P != null && (Same(P[a], P[b]) || Same(P[b], P[c]) || Same(P[a], P[c]))) continue;
                if (wind != null) { if (wind[i]) outT.Add(new int[] { a, b, c, mat }); else outT.Add(new int[] { b, a, c, mat }); continue; }   // PC characters: per-vertex winding flag
                bool even = (k % 2 == 0);
                if (even == ps2) outT.Add(new int[] { b, a, c, mat }); else outT.Add(new int[] { a, b, c, mat });
            }
        }
        static bool Same(int[] a, int[] b) { return a[0] == b[0] && a[1] == b[1] && a[2] == b[2]; }

        // ------------------------------------------------------------- PC VIF
        class VifBatch { public int Offset, Material, Count, End; public List<int[]> Unpacks = new List<int[]>(); }

        static int UnpackSize(int cmd, int num)
        {
            int vn = (cmd >> 2) & 3, vl = cmd & 3;
            if (vl == 3) return ((num * 2) + 3) / 4 * 4;
            int bits = vl == 0 ? 32 : vl == 1 ? 16 : 8;
            return ((num * (vn + 1) * bits / 8) + 3) / 4 * 4;
        }

        List<VifBatch> VifBatches(int start, int end)
        {
            List<VifBatch> res = new List<VifBatch>();
            int p = start;
            while (p + 8 <= end)
            {
                if (d[p + 3] == 0x60 && d[p + 2] == 1 && (d[p + 1] & 0x80) != 0)
                {
                    int count = LE32(d, p + 4);
                    if (count > 0 && count <= 256)
                    {
                        VifBatch b = new VifBatch(); b.Offset = p; b.Count = count; b.Material = p >= 4 ? LE32(d, p - 4) : 0;
                        int q = p + 8;
                        while (q + 4 <= end)
                        {
                            int imm = d[q] | (d[q + 1] << 8), num = d[q + 2], cmd = d[q + 3];
                            if ((cmd & 0x60) != 0x60) break;
                            if (num == 0) num = 256;
                            int sz = UnpackSize(cmd & 0x0F, num);
                            b.Unpacks.Add(new int[] { cmd, imm, num, q + 4, sz });
                            q += 4 + sz;
                        }
                        if (b.Unpacks.Count > 0) { b.End = q; res.Add(b); p = q; continue; }
                    }
                }
                p += 4;
            }
            return res;
        }

        void VifToMesh(VifBatch b, Gm m)
        {
            int n = b.Count; int[] flags = new int[n];
            int[][] pos = null, col = null; double[][] uv = null, nrm = null; int v48 = 0;
            foreach (int[] u in b.Unpacks)
            {
                int c = u[0] & 0x0F, o = u[3]; bool usn = (u[1] & 0x4000) != 0;
                if (c == 0x0E)
                {
                    if (v48 == 0) for (int i = 0; i < n; i++) flags[i] = d[o + i * 4 + 3];
                    else if (usn) { col = new int[n][]; for (int i = 0; i < n; i++) col[i] = new int[] { d[o + i * 4], d[o + i * 4 + 1], d[o + i * 4 + 2], d[o + i * 4 + 3] }; }
                    else { nrm = new double[n][]; for (int i = 0; i < n; i++) nrm[i] = new double[] { (sbyte)d[o + i * 4] / 127.0, (sbyte)d[o + i * 4 + 1] / 127.0, (sbyte)d[o + i * 4 + 2] / 127.0 }; }
                    v48++;
                }
                else if (c == 0x0D)
                {
                    if (pos == null) { pos = new int[n][]; for (int i = 0; i < n; i++) pos[i] = new int[] { (short)(d[o + i * 8] | d[o + i * 8 + 1] << 8), (short)(d[o + i * 8 + 2] | d[o + i * 8 + 3] << 8), (short)(d[o + i * 8 + 4] | d[o + i * 8 + 5] << 8) }; }
                    else { uv = new double[n][]; for (int i = 0; i < n; i++) uv[i] = new double[] { (short)(d[o + i * 8] | d[o + i * 8 + 1] << 8) / 4096.0, (short)(d[o + i * 8 + 2] | d[o + i * 8 + 3] << 8) / 4096.0 }; }
                }
                else if (c == 0x05)
                {
                    uv = new double[n][]; for (int i = 0; i < n; i++) uv[i] = new double[] { (short)(d[o + i * 4] | d[o + i * 4 + 1] << 8) / 4096.0, (short)(d[o + i * 4 + 2] | d[o + i * 4 + 3] << 8) / 4096.0 };
                }
                else if ((c == 0x0C || c == 0x08) && pos == null)
                {
                    int st = c == 0x0C ? 16 : 12; pos = new int[n][];
                    for (int i = 0; i < n; i++) pos[i] = new int[] { (int)BitConverter.ToSingle(d, o + i * st), (int)BitConverter.ToSingle(d, o + i * st + 4), (int)BitConverter.ToSingle(d, o + i * st + 8) };
                }
            }
            if (pos == null) return;
            List<int> idx = new List<int>(); bool[] kick = new bool[n];
            for (int i = 0; i < n; i++)
            {
                int[] cc = col != null ? col[i] : new int[] { 128, 128, 128, 128 };
                int[] c2 = new int[] { Math.Min(255, cc[0] * 2), Math.Min(255, cc[1] * 2), Math.Min(255, cc[2] * 2), Math.Min(255, cc[3] * 2) };
                idx.Add(m.Add(pos[i], uv != null ? uv[i] : new double[] { 0, 0 }, c2, nrm != null ? nrm[i] : null));
                kick[i] = (flags[i] & 1) != 0;
            }
            Strip(idx, kick, b.Material, m.T, m.P, true);
        }

        // ------------------------------------------------------------- PSP GE
        class GeBlock { public int Offset, Material, VOff, Stride, Count, Next; public List<int[]> Prims = new List<int[]>(); }

        List<GeBlock> GeBlocks(int start, int end)
        {
            List<GeBlock> res = new List<GeBlock>(); int p = start;
            while (p + 20 <= end)
            {
                int size = LE32(d, p), z = LE32(d, p + 4), mat = LE32(d, p + 8), first = LE32(d, p + 16);
                // z = offset of the next block in a PSP world group's chain (size + 16), 0 on the last one
                if ((z == 0 || z == size + 16) && size > 8 && size < 0x100000 && ((first >> 24) & 0xFF) == 0x1D && mat >= 0 && mat < 4096 && p + 16 + size <= d.Length)
                {
                    int q = p + 20; GeBlock b = new GeBlock(); b.Offset = p; b.Material = mat; b.Next = z;
                    while (q + 4 <= p + 16 + size)
                    {
                        int w = LE32(d, q); q += 4; int cmd = (w >> 24) & 0xFF;
                        if (cmd == 0x04) b.Prims.Add(new int[] { (w >> 16) & 7, w & 0xFFFF });
                        else if (cmd == 0x0B) break;
                    }
                    int total = 0; foreach (int[] pr in b.Prims) total += pr[1];
                    int vbytes = p + 16 + size - q;
                    if (total > 0 && vbytes > 0 && vbytes % total == 0)
                    {
                        b.VOff = q; b.Stride = vbytes / total; b.Count = total; res.Add(b);
                        p = (p + 16 + size + 3) & ~3; continue;
                    }
                }
                p += 4;
            }
            return res;
        }

        void GeToMesh(GeBlock b, Gm m)
        {
            List<int> verts = new List<int>();
            for (int i = 0; i < b.Count; i++)
            {
                int q = b.VOff + i * b.Stride;
                double[] uv = { ((d[q] | d[q + 1] << 8) - 0x8000) / 4096.0, ((d[q + 2] | d[q + 3] << 8) - 0x8000) / 4096.0 };
                int c16 = d[q + 4] | d[q + 5] << 8;
                int[] col = { (c16 & 15) * 17, ((c16 >> 4) & 15) * 17, ((c16 >> 8) & 15) * 17, ((c16 >> 12) & 15) * 17 };
                double[] n = null; int po = q + 6;
                if (b.Stride >= 16) { n = new double[] { (sbyte)d[q + 6] / 127.0, (sbyte)d[q + 7] / 127.0, (sbyte)d[q + 8] / 127.0 }; po = q + 10; }
                int[] p = { (short)(d[po] | d[po + 1] << 8), (short)(d[po + 2] | d[po + 3] << 8), (short)(d[po + 4] | d[po + 5] << 8) };
                verts.Add(m.Add(p, uv, col, n));
            }
            int k = 0;
            foreach (int[] pr in b.Prims)
            {
                List<int> idx = verts.GetRange(k, pr[1]); k += pr[1];
                if (pr[0] == 4) Strip(idx, new bool[idx.Count], b.Material, m.T, m.P, false);
                else if (pr[0] == 3) for (int j = 0; j + 2 < idx.Count; j += 3) m.T.Add(new int[] { idx[j], idx[j + 1], idx[j + 2], b.Material });
                else if (pr[0] == 5) for (int j = 2; j < idx.Count; j++) m.T.Add(new int[] { idx[0], idx[j - 1], idx[j], b.Material });
            }
        }

        // ------------------------------------------------------------- GCN GX display lists
        class GxBlock { public string Tag; public int Offset, Material, Dl, End; }

        List<GxBlock> GxBlocks(int start, int end)
        {
            List<GxBlock> res = new List<GxBlock>();
            for (int p = start; p + 4 <= end; p++)
            {
                if (d[p] != 'L' || d[p + 1] != 'D') continue;
                string t = new string(new char[] { (char)d[p + 3], (char)d[p + 2], (char)d[p + 1], (char)d[p] });
                if (t != \"MWDL\" && t != \"DYDL\" && t != \"SHDL\") continue;
                if (p < 16) continue;
                GxBlock b = new GxBlock(); b.Tag = t; b.Offset = p; b.Material = BE32(d, p - 4); b.Dl = p + 16;
                int size = BE32(d, p - 16); if (size == 0) size = BE32(d, p - 8);
                b.End = Math.Min(end, p + 16 + size); res.Add(b);
            }
            for (int i = 0; i + 1 < res.Count; i++) res[i].End = Math.Min(res[i].End, res[i + 1].Offset - 16);
            return res;
        }

        List<KeyValuePair<int, List<int>>> GxTry(int p, int end, int nattr, int nverts)
        {
            List<KeyValuePair<int, List<int>>> prims = new List<KeyValuePair<int, List<int>>>(); int q = p;
            while (q < end)
            {
                int op = d[q]; if (op == 0) break;
                int kind = op & 0xF8; if (kind != 0x80 && kind != 0x90 && kind != 0x98 && kind != 0xA0 && kind != 0xA8 && kind != 0xB0 && kind != 0xB8) return null;
                if (q + 3 > end) return null;
                int cnt = BE16(d, q + 1); q += 3;
                if (cnt == 0 || q + cnt * nattr * 2 > end) return null;
                List<int> idx = new List<int>();
                for (int i = 0; i < cnt; i++) { int v = BE16(d, q + i * nattr * 2); if (nverts > 0 && v >= nverts) return null; idx.Add(v); }
                prims.Add(new KeyValuePair<int, List<int>>(kind, idx)); q += cnt * nattr * 2;
            }
            for (int k = q; k < end; k++) if (d[k] != 0) return null;
            return prims.Count > 0 ? prims : null;
        }

        void GxToTris(GxBlock b, int nverts, List<int[]> outT, List<int[]> P)
        {
            for (int na = 1; na <= 8; na++)
            {
                List<KeyValuePair<int, List<int>>> pr = GxTry(b.Dl, b.End, na, nverts);
                if (pr == null) continue;
                foreach (KeyValuePair<int, List<int>> kv in pr)
                {
                    List<int> idx = kv.Value;
                    if (kv.Key == 0x98)
                        for (int j = 2; j < idx.Count; j++)
                        {
                            int a = idx[j - 2], bb = idx[j - 1], c = idx[j];
                            if (a == bb || bb == c || a == c) continue;
                            if (Same(P[a], P[bb]) || Same(P[bb], P[c]) || Same(P[a], P[c])) continue;
                            if (j % 2 == 0) outT.Add(new int[] { a, bb, c, b.Material }); else outT.Add(new int[] { bb, a, c, b.Material });
                        }
                    else if (kv.Key == 0x90)
                        for (int j = 0; j + 2 < idx.Count; j += 3) outT.Add(new int[] { idx[j], idx[j + 1], idx[j + 2], b.Material });
                    else if (kv.Key == 0xA0)
                        for (int j = 2; j < idx.Count; j++) outT.Add(new int[] { idx[0], idx[j - 1], idx[j], b.Material });
                    else if (kv.Key == 0x80)
                        for (int j = 0; j + 3 < idx.Count; j += 4)
                        {
                            outT.Add(new int[] { idx[j], idx[j + 1], idx[j + 2], b.Material });
                            outT.Add(new int[] { idx[j], idx[j + 2], idx[j + 3], b.Material });
                        }
                }
                return;
            }
        }

        // ------------------------------------------------------------- MWLD
        // GameCube STAO: {material, prototype name, triangles} per STDL display list. Each 0x34-byte prototype record
        // holds 8 slot offsets (+0x08, -1 = none) into the STDL area, which starts at the first list.
        List<object[]> StaoDraws()
        {
            List<object[]> res = new List<object[]>();
            if (staoStart < 0 || Platform != 4) return res;
            List<GxBlock> blocks = new List<GxBlock>();
            for (int p = Math.Max(staoStart, 16); p + 4 <= staoEnd; p++)
            {
                if (d[p] != 'L' || d[p + 1] != 'D' || d[p + 2] != 'T' || d[p + 3] != 'S') continue;
                GxBlock b = new GxBlock(); b.Tag = \"STDL\"; b.Offset = p; b.Material = BE32(d, p - 4); b.Dl = p + 16;
                int size = BE32(d, p - 16); if (size == 0) size = BE32(d, p - 8);
                b.End = Math.Min(staoEnd, p + 16 + size); blocks.Add(b);
            }
            for (int i = 0; i + 1 < blocks.Count; i++) blocks[i].End = Math.Min(blocks[i].End, blocks[i + 1].Offset - 16);
            if (blocks.Count == 0) return res;
            int s0 = staoStart, nf = U32(s0), nv = U32(s0 + 4), nc = U32(s0 + 8), npro = U32(s0 + 12), p0 = s0 + 24 + nf * 20 + nv * 12 + nc * 8;
            List<KeyValuePair<long, string>> starts = new List<KeyValuePair<long, string>>();
            for (int i = 0; i < npro; i++) for (int k = 0; k < 8; k++)
            {
                uint off = (uint)U32(p0 + i * 0x34 + 8 + k * 4);
                if (off != 0xFFFFFFFF) starts.Add(new KeyValuePair<long, string>(off, i < SonaNames.Length ? SonaNames[i] : \"STAO_\" + i.ToString(\"00\")));
            }
            starts.Sort(delegate (KeyValuePair<long, string> a, KeyValuePair<long, string> b) { int c = a.Key.CompareTo(b.Key); return c != 0 ? c : string.CompareOrdinal(a.Value, b.Value); });
            int bse = blocks[0].Offset - 16;
            foreach (GxBlock b in blocks)
            {
                long rel = b.Offset - 16 - bse; string owner = \"STAO\";
                foreach (KeyValuePair<long, string> st in starts) { if (st.Key <= rel) owner = st.Value; else break; }
                int tris = 0;
                for (int na = 1; na <= 8; na++)
                {
                    List<KeyValuePair<int, List<int>>> pr = GxTry(b.Dl, b.End, na, 0x10000); if (pr == null) continue;
                    foreach (KeyValuePair<int, List<int>> kv in pr) tris += kv.Key == 0x90 ? kv.Value.Count / 3 : kv.Key == 0x80 ? kv.Value.Count / 2 : Math.Max(0, kv.Value.Count - 2);
                    break;
                }
                res.Add(new object[] { b.Material, owner, Math.Max(1, tris) });
            }
            return res;
        }

        void ParseSona(int start, int end)
        {
            // runs of capital letters / digits / '_' (NUL separated): one per STAO prototype
            List<string> names = new List<string>(); StringBuilder sb = new StringBuilder();
            for (int q = start; q <= end; q++)
            {
                char c = q < end ? (char)d[q] : '\\0';
                if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_') sb.Append(c);
                else { if (sb.Length >= 3 && sb[0] >= 'A' && sb[0] <= 'Z') names.Add(sb.ToString()); sb.Length = 0; }
            }
            SonaNames = names.ToArray();
        }
        void ParseLigt(int start, int end)
        {
            // u32 nlights, u32 0, u32 nvalues; nlights x 32: s32 x,y,z, u8 r,g,b,a, u32 flags, 12 bytes 0; then nvalues x 8
            int n = U32(start); if (n < 0 || n > 4096) return;
            List<int> pos = new List<int>(), col = new List<int>();
            for (int i = 0; i < n; i++)
            {
                int q = start + 12 + 32 * i; if (q + 32 > end) break;
                pos.Add(U32(q)); pos.Add(U32(q + 4)); pos.Add(U32(q + 8));
                for (int k = 0; k < 4; k++) col.Add(BigEndian ? d[q + 12 + k] : d[q + 15 - k]);
            }
            LightRaw = pos.ToArray(); LightColors = col.ToArray();
        }
        Gm ParseMwld(int o, int end)
        {
            int nfaces = U32(o), nverts = U32(o + 4), ngroups = U32(o + 12);
            int p = o + 20;
            List<int[]> faces = new List<int[]>();
            for (int i = 0; i < nfaces; i++) { faces.Add(new int[] { U16(p + 4), U16(p + 8), U16(p + 12), U16(p + 16) }); p += 20; }
            Gm m = new Gm(); m.Kind = \"world\"; m.Scale = WorldScale;
            List<int[]> vp = new List<int[]>(); List<double[]> vuv = new List<double[]>(); List<int[]> vc = new List<int[]>();
            for (int i = 0; i < nverts; i++)
            {
                vp.Add(new int[] { S16(p), S16(p + 2), S16(p + 4) });
                vuv.Add(new double[] { S16(p + 8) / 4096.0, S16(p + 10) / 4096.0 });
                vc.Add(new int[] { d[p + 12], d[p + 13], d[p + 14], d[p + 15] }); p += 16;
            }
            if (nfaces > 0) p += 8 * U32(o + 8);   // collision planes: s16 normal x3 (4.12) + u16
            int groupStart = p;
            // 0x94-byte group records: +0x24 vertex base, +0x28 first face, +0x2C face count; each group's
            // face and display-list indices count from its own vertex base (see codek/formats.py parse_mwld)
            List<int[]> groups = new List<int[]>(); int fsum = 0; List<string> gnames = new List<string>();
            for (int g = 0; g < ngroups; g++) { int q = p + g * 0x94; groups.Add(new int[] { U32(q + 0x24), U32(q + 0x28), U16(q + 0x2C) }); fsum += U16(q + 0x2C); gnames.Add(CStr(d, q, 16)); }
            string g0name = ngroups > 0 ? gnames[0] : \"\";
            bool fallback = !(nfaces > 0 && ngroups > 0 && fsum == nfaces);
            if (fallback) { groups.Clear(); groups.Add(new int[] { 0, 0, nfaces }); }
            m.Name = \"World_\" + (ngroups > 0 ? CStr(d, p, 16) : \"MWLD\");
            if (nfaces > 0)
            {
                m.Source = \"generic\";
                for (int i = 0; i < nverts; i++) m.Add(vp[i], vuv[i], vc[i], null);
                List<int[]> colT = new List<int[]>(); m.GroupTris = new List<object[]>();
                for (int gi = 0; gi < groups.Count; gi++)
                {
                    int[] g = groups[gi]; int gt0 = m.T.Count;
                    for (int k = g[1]; k < g[1] + g[2]; k++)
                    {
                        int[] f = faces[k]; int vb = g[0];
                        if (f[0] + vb >= nverts || f[1] + vb >= nverts || f[2] + vb >= nverts) continue;
                        if (f[3] != 0xFFFF) m.T.Add(new int[] { f[0] + vb, f[1] + vb, f[2] + vb, f[3] });
                        else colT.Add(new int[] { f[0] + vb, f[1] + vb, f[2] + vb, 0, gi });   // 0xFFFF = collision only
                    }
                    TriSets.Tag(m.T, gt0, gi);
                    m.GroupTris.Add(new object[] { fallback ? g0name : gnames[gi], gt0, m.T.Count });
                }
                if (colT.Count > 0)
                {
                    // collision-only faces as their own mesh (imported with the VOX1 / collision option)
                    Gm cm = new Gm(); cm.Name = m.Name + \"_collision\"; cm.Kind = \"collision\"; cm.Scale = m.Scale; cm.Source = \"generic\";
                    cm.P = new List<int[]>(m.P); cm.UV = new List<double[]>(m.UV); cm.C = new List<int[]>(m.C);
                    cm.N = new List<double[]>(m.N); cm.T = colT;
                    Collision = cm;
                }
                if (Platform == 4 && groups.Count == 1)
                {
                    List<int[]> tris = new List<int[]>();
                    int bi = 0;
                    foreach (GxBlock b in GxBlocks(groupStart, end)) if (b.Tag == \"MWDL\") { int t0 = tris.Count; GxToTris(b, nverts, tris, m.P); TriSets.Tag(tris, t0, bi++); }
                    if (tris.Count > 0) { m.T = tris; m.Source = \"gx-dl\"; m.GroupTris = new List<object[]> { new object[] { g0name, 0, tris.Count } }; }
                }
                if (Platform == 3)
                {
                    // PC world levels: the face list holds only collision faces; the drawn world is VIF packets
                    // per group (8 slot headers each, like PC DYNO objects) after the group table and unk1 x 64 bytes
                    m.P = new List<int[]>(); m.UV = new List<double[]>(); m.C = new List<int[]>(); m.N = new List<double[]>();
                    m.T = new List<int[]>(); m.Source = \"vif\";
                    List<int[]> grecs = new List<int[]>(); for (int g = 0; g < ngroups; g++) grecs.Add(new int[] { 0, 0, 0 });
                    int after; List<PcObj> wobjs = PcDyno(groupStart + ngroups * 0x94 + U32(o + 16) * 64, end, grecs, out after);
                    m.GroupTris = new List<object[]>();
                    for (int gi = 0; gi < wobjs.Count; gi++)
                    {
                        int t0 = m.T.Count; PcWorldGroup(wobjs[gi], m); TriSets.Tag(m.T, t0, gi);
                        if (gi < gnames.Count) m.GroupTris.Add(new object[] { gnames[gi], t0, m.T.Count });
                    }
                }
                if (Platform == 6 && m.T.Count == 0 && colT.Count > 0)
                {
                    // PSP world levels (L2): collision-only face list; the drawn world is GE block chains per
                    // group after the group table and unk1 x 64 bytes (second header word = next block, 0 = last)
                    m.P = new List<int[]>(); m.UV = new List<double[]>(); m.C = new List<int[]>(); m.N = new List<double[]>();
                    m.T = new List<int[]>(); m.Source = \"ge\";
                    // each group record holds 8 slot offsets at +0x64 (-1 = none) to its block chains, relative to start
                    int wstart = groupStart + ngroups * 0x94 + U32(o + 16) * 64;
                    List<long[]> slots = new List<long[]>();
                    for (int g = 0; g < ngroups; g++) for (int k = 0; k < 8; k++)
                    {
                        uint off = (uint)U32(groupStart + g * 0x94 + 0x64 + k * 4);
                        if (off != 0xFFFFFFFF) slots.Add(new long[] { off, g });
                    }
                    slots.Sort(delegate (long[] a, long[] b) { int c = a[0].CompareTo(b[0]); return c != 0 ? c : a[1].CompareTo(b[1]); });
                    SortedDictionary<int, int[]> spans = new SortedDictionary<int, int[]>();
                    foreach (GeBlock b in GeBlocks(wstart, end))
                    {
                        long rel = b.Offset - wstart; int gi = 0;
                        foreach (long[] sl in slots) { if (sl[0] <= rel) gi = (int)sl[1]; else break; }
                        int t0 = m.T.Count; GeToMesh(b, m); TriSets.Tag(m.T, t0, gi);
                        if (!spans.ContainsKey(gi)) spans[gi] = new int[] { t0, m.T.Count }; else spans[gi][1] = m.T.Count;
                    }
                    m.GroupTris = new List<object[]>();
                    foreach (KeyValuePair<int, int[]> kv in spans) m.GroupTris.Add(new object[] { gnames[kv.Key], kv.Value[0], kv.Value[1] });
                }
            }
            else if (Platform == 3) { m.Source = \"vif\"; int bi = 0; foreach (VifBatch b in VifBatches(groupStart, end)) { int t0 = m.T.Count; VifToMesh(b, m); TriSets.Tag(m.T, t0, bi++); } }
            else if (Platform == 6) { m.Source = \"ge\"; int bi = 0; foreach (GeBlock b in GeBlocks(groupStart, end)) { int t0 = m.T.Count; GeToMesh(b, m); TriSets.Tag(m.T, t0, bi++); } }
            return m;
        }

        // ------------------------------------------------------------- DYNO
        // ------------------------------------------------------------- skeleton / clips
        static double[][] World(Skel sk, double[][] local)
        {
            double[][] W = new double[local.Length][];
            for (int b = 0; b < local.Length; b++) W[b] = sk.Parents[b] < 0 ? local[b] : M.Mul(W[sk.Parents[b]], local[b]);
            return W;
        }
        static List<int> Subtree(Skel sk, int b)
        {
            List<int> o = new List<int>(); o.Add(b);
            for (int c = 0; c < sk.Parents.Length; c++) if (sk.Parents[c] == b) o.AddRange(Subtree(sk, c));
            return o;
        }
        static double[] Sample(List<int[]> keys, double f)
        {
            if (keys.Count == 0) return null;
            if (f <= keys[0][0]) return new double[] { keys[0][1], keys[0][2], keys[0][3] };
            for (int i = 0; i + 1 < keys.Count; i++)
                if (keys[i][0] <= f && f <= keys[i + 1][0])
                {
                    double t = (f - keys[i][0]) / Math.Max(1, keys[i + 1][0] - keys[i][0]);
                    return new double[] { keys[i][1] + (keys[i + 1][1] - keys[i][1]) * t, keys[i][2] + (keys[i + 1][2] - keys[i][2]) * t, keys[i][3] + (keys[i + 1][3] - keys[i][3]) * t };
                }
            int[] l = keys[keys.Count - 1]; return new double[] { l[1], l[2], l[3] };
        }
        static double[] SampleQ(List<double[]> keys, double f)
        {
            if (keys.Count == 0) return new double[] { 0, 0, 0, 1 };
            double[] v = null;
            if (f <= keys[0][0]) v = keys[0];
            else if (f >= keys[keys.Count - 1][0]) v = keys[keys.Count - 1];
            else for (int i = 0; i + 1 < keys.Count; i++)
                if (keys[i][0] <= f && f <= keys[i + 1][0])
                {
                    double t = (f - keys[i][0]) / Math.Max(1, keys[i + 1][0] - keys[i][0]); double[] A = keys[i], B = keys[i + 1];
                    double dot = A[1] * B[1] + A[2] * B[2] + A[3] * B[3] + A[4] * B[4], sg = dot < 0 ? -1 : 1;
                    v = new double[5]; for (int k = 1; k < 5; k++) v[k] = A[k] + (B[k] * sg - A[k]) * t; break;
                }
            return new double[] { v[1], v[2], v[3], v[4] };
        }
        static double[][] ClipLocal(Skel sk, Clip c, double f)
        {
            int nb = sk.Parents.Length; double[][] L = new double[nb][];
            for (int b = 0; b < nb; b++)
            {
                if (c != null && b < c.NB)
                {
                    double[] q = SampleQ(c.Rot[b], f), dv = Sample(c.Pos[b], f);
                    double[] t = dv == null ? sk.Off[b] : new double[] { dv[0] / 4096.0 * sk.Len[b], dv[1] / 4096.0 * sk.Len[b], dv[2] / 4096.0 * sk.Len[b] };
                    L[b] = M.Make(M.Quat(-q[0], -q[1], -q[2], q[3]), t);     // stored conjugated
                }
                else L[b] = M.Make(null, sk.Off[b]);
            }
            return L;
        }
        static double[] SkinPoint(double[][] W, int[] sv)
        {
            double[] a = M.Apply(W[sv[6]], new double[] { sv[0], sv[1], sv[2] });
            if (sv[7] == 255 || sv[9] == 0) return a;
            double[] b = M.Apply(W[sv[7]], new double[] { sv[3], sv[4], sv[5] }); double s = sv[8] + sv[9];
            return new double[] { (a[0] * sv[8] + b[0] * sv[9]) / s, (a[1] * sv[8] + b[1] * sv[9]) / s, (a[2] * sv[8] + b[2] * sv[9]) / s };
        }
        static void SolveBind(Skel sk, List<int[]> sv, Clip first)
        {
            int nb = sk.Parents.Length; double[][] init = ClipLocal(sk, first, 0), local = new double[nb][];
            for (int b = 0; b < nb; b++) local[b] = M.Make(M.R3(init[b]), sk.Off[b]);
            List<int[]> pairs = new List<int[]>();
            foreach (int[] v in sv) if (v[7] != 255 && v[9] > 0 && v[6] < nb && v[7] < nb) pairs.Add(v);
            double[][] W = World(sk, local);
            HashSet<int> solved = new HashSet<int>();
            Action<int, int> fit = delegate (int b, int pass)
            {
                int p = sk.Parents[b];
                double[] F = p < 0 ? M.Make(null, sk.Off[b]) : M.Mul(W[p], M.Make(null, sk.Off[b])), Fi = M.Inv(F);
                double[,] Rc = M.R3(local[b]);
                HashSet<int> st = new HashSet<int>(pass == 0 ? new List<int> { b } : Subtree(sk, b));
                List<double[]> src = new List<double[]>(), dst = new List<double[]>();
                foreach (int[] v in pairs)
                {
                    bool ii = st.Contains(v[6]), jj = st.Contains(v[7]); if (ii == jj) continue;
                    int bi = ii ? v[6] : v[7], bj = ii ? v[7] : v[6];
                    double[] pi = ii ? new double[] { v[0], v[1], v[2] } : new double[] { v[3], v[4], v[5] };
                    double[] pj = ii ? new double[] { v[3], v[4], v[5] } : new double[] { v[0], v[1], v[2] };
                    if (pass == 0 && !solved.Contains(bj)) continue;
                    double[] y = M.Apply(Fi, M.Apply(W[bi], pi));
                    src.Add(new double[] { Rc[0, 0] * y[0] + Rc[1, 0] * y[1] + Rc[2, 0] * y[2], Rc[0, 1] * y[0] + Rc[1, 1] * y[1] + Rc[2, 1] * y[2], Rc[0, 2] * y[0] + Rc[1, 2] * y[1] + Rc[2, 2] * y[2] });
                    dst.Add(M.Apply(Fi, M.Apply(W[bj], pj)));
                }
                if (src.Count > 0) { local[b] = M.Make(M.Horn(src, dst, Rc), sk.Off[b]); W = World(sk, local); }
            };
            for (int pass = 0; pass < 7; pass++)
                for (int b = (pass == 0 ? 0 : 1); b < nb; b++) { fit(b, pass); if (pass == 0) solved.Add(b); }
            CanonicalRoot(sk, local);
            HeadUpright(sk, local, pairs, delegate (int b) { W = World(sk, local); fit(b, 1); });
            if (!StraightenTpose(sk, local)) ClipRoot(sk, local, first, sv);
            sk.BindLocal = local; sk.BindWorld = World(sk, local);
        }
        // Shipped bind poses are relaxed: swing upper arm, forearm and hand onto +-X, thigh and shin onto -Y.
        static double[,] Swing(double[] d, double[] t)
        {
            double ax = d[1] * t[2] - d[2] * t[1], ay = d[2] * t[0] - d[0] * t[2], az = d[0] * t[1] - d[1] * t[0];
            double s = Math.Sqrt(ax * ax + ay * ay + az * az), c = d[0] * t[0] + d[1] * t[1] + d[2] * t[2];
            if (s < 1e-9) return new double[,] { { 1, 0, 0 }, { 0, 1, 0 }, { 0, 0, 1 } };
            double a = Math.Atan2(s, c) / 2, k = Math.Sin(a) / s;
            return M.Quat(ax * k, ay * k, az * k, Math.Cos(a));
        }
        static List<int> Kids(Skel sk, int b) { List<int> o = new List<int>(); for (int c = 0; c < sk.Parents.Length; c++) if (sk.Parents[c] == b) o.Add(c); return o; }
        static double[] JP(double[] m) { return new double[] { m[3], m[7], m[11] }; }
        static bool Chain(Skel sk, int leaf, bool hand, out List<int> segs, out int ext)
        {
            ext = sk.Parents[leaf];
            if (hand) for (int b = sk.Parents[leaf]; b >= 0; b = sk.Parents[b]) if (Kids(sk, b).Count >= 3) { ext = b; break; }
            segs = new List<int>(); int x = sk.Parents[ext];
            while (x >= 0 && Kids(sk, x).Count == 1 && segs.Count < 2) { segs.Insert(0, x); x = sk.Parents[x]; }
            return segs.Count == 2;
        }
        static bool StraightenTpose(Skel sk, double[][] local)
        {
            int nb = sk.Parents.Length; if (nb < 16) return false;
            double[][] W = World(sk, local);
            double ymin = 1e30, ymax = -1e30; foreach (double[] m in W) { ymin = Math.Min(ymin, m[7]); ymax = Math.Max(ymax, m[7]); }
            double H = ymax - ymin; if (H <= 0) H = 1;
            List<int> leaves = new List<int>(); for (int b = 0; b < nb; b++) if (sk.Parents[b] >= 0 && Kids(sk, b).Count == 0) leaves.Add(b);
            List<object[]> arms = new List<object[]>(), legs = new List<object[]>();
            List<int> feet = new List<int>(); foreach (int b in leaves) if (W[b][7] - ymin < 0.12 * H) feet.Add(b);
            feet.Sort(delegate (int a, int b) { return W[a][7].CompareTo(W[b][7]); });
            for (int side = 0; side < 2; side++)
                foreach (int f in feet) if (side == 0 ? W[f][3] > 0 : W[f][3] < 0)
                    { List<int> sg; int ex; if (Chain(sk, f, false, out sg, out ex)) legs.Add(new object[] { sg, ex, new double[] { 0, -1, 0 } }); break; }
            foreach (int sgn in new int[] { 1, -1 })
            {
                int leaf = -1;
                foreach (int b in leaves) if (sgn * W[b][3] > 0.25 * H && W[b][7] - ymin > 0.5 * H && (leaf < 0 || sgn * W[b][3] > sgn * W[leaf][3])) leaf = b;
                if (leaf < 0) continue;
                List<int> sg; int ex; if (Chain(sk, leaf, true, out sg, out ex)) arms.Add(new object[] { sg, ex, new double[] { sgn, 0, 0 } });
            }
            if (arms.Count != 2 || legs.Count != 2) return false;
            List<object[]> all = new List<object[]>(arms); all.AddRange(legs);
            foreach (object[] c in all) foreach (int b in (List<int>)c[0]) Aim(sk, local, ref W, b, JP(W[Kids(sk, b)[0]]), (double[])c[2]);
            foreach (object[] c in arms)
            {
                int ext = (int)c[1]; List<double[]> P = new List<double[]>(); foreach (int k in Kids(sk, ext)) P.Add(JP(W[k]));
                if (P.Count >= 4)
                {
                    double[] mn = new double[3]; foreach (double[] p in P) for (int i = 0; i < 3; i++) mn[i] += p[i] / P.Count;
                    int far = 0; double fd = -1;
                    for (int i = 0; i < P.Count; i++) { double dd = Math.Sqrt(Math.Pow(P[i][0] - mn[0], 2) + Math.Pow(P[i][1] - mn[1], 2) + Math.Pow(P[i][2] - mn[2], 2)); if (dd > fd) { fd = dd; far = i; } }
                    P.RemoveAt(far);
                }
                if (P.Count == 0) continue;
                double[] tip = new double[3]; foreach (double[] p in P) for (int i = 0; i < 3; i++) tip[i] += p[i] / P.Count;
                double[] t = (double[])c[2];
                Aim(sk, local, ref W, ext, tip, t);
                // palm flat: twist the hand about its length so its most vertical axis is exactly vertical
                double[,] Rw = M.R3(W[ext]); int kk = -1; double bk = -2;
                for (int cc = 0; cc < 3; cc++) { double along = Math.Abs(Rw[0, cc] * t[0] + Rw[1, cc] * t[1] + Rw[2, cc] * t[2]); double sc = along < 0.7 ? Math.Abs(Rw[1, cc]) : -1; if (sc > bk) { bk = sc; kk = cc; } }
                double[] av = { Rw[0, kk], Rw[1, kk], Rw[2, kk] }; double da = av[0] * t[0] + av[1] * t[1] + av[2] * t[2];
                for (int i = 0; i < 3; i++) av[i] -= da * t[i];
                double na = Math.Sqrt(av[0] * av[0] + av[1] * av[1] + av[2] * av[2]);
                if (na > 1e-6)
                {
                    double[,] S = Swing(new double[] { av[0] / na, av[1] / na, av[2] / na }, new double[] { 0, av[1] > 0 ? 1 : -1, 0 }), Rn = new double[3, 3];
                    for (int i = 0; i < 3; i++) for (int j = 0; j < 3; j++) Rn[i, j] = S[i, 0] * Rw[0, j] + S[i, 1] * Rw[1, j] + S[i, 2] * Rw[2, j];
                    local[ext] = M.Mul(M.Inv(W[sk.Parents[ext]]), M.Make(Rn, JP(W[ext]))); W = World(sk, local);
                }
                // fingers straight along the hand; the thumb (child farthest from the others) kept level
                List<int> ks = Kids(sk, ext);
                if (ks.Count >= 3)
                {
                    double[] mn = new double[3]; foreach (int k in ks) { double[] q = JP(W[k]); for (int i = 0; i < 3; i++) mn[i] += q[i] / ks.Count; }
                    int thumb = ks[0]; double fdist = -1;
                    foreach (int k in ks) { double[] q = JP(W[k]); double dd = Math.Sqrt(Math.Pow(q[0] - mn[0], 2) + Math.Pow(q[1] - mn[1], 2) + Math.Pow(q[2] - mn[2], 2)); if (dd > fdist) { fdist = dd; thumb = k; } }
                    foreach (int k0 in ks)
                        for (int bb = k0; Kids(sk, bb).Count == 1; bb = Kids(sk, bb)[0])
                        {
                            double[] tp = JP(W[Kids(sk, bb)[0]]), p0 = JP(W[bb]);
                            if (bb == thumb)
                            {
                                double[] dv = { tp[0] - p0[0], 0, tp[2] - p0[2] }; double nn = Math.Sqrt(dv[0] * dv[0] + dv[2] * dv[2]); if (nn == 0) nn = 1;
                                Aim(sk, local, ref W, bb, new double[] { p0[0] + dv[0] / nn, p0[1], p0[2] + dv[2] / nn }, new double[] { dv[0] / nn, 0, dv[2] / nn });
                            }
                            else Aim(sk, local, ref W, bb, tp, t);
                        }
                }
            }
            return true;
        }
        // Heads: upright = pelvis frame tipped back HeadTilt degrees about X (no yaw or roll). If the head
        // is seamed to the neck, turn the neck instead, then re-fit the clavicles to the spine.
        const double HeadTilt = 10.0;
        static bool HeadUpright(Skel sk, double[][] local, List<int[]> pairs, Action<int> refit)
        {
            int nb = sk.Parents.Length; if (nb < 16) return false;
            double[][] W = World(sk, local);
            int[] arms, legs; if (!LimbRoots(sk, W, out arms, out legs)) return false;
            int pelvis = sk.Parents[legs[0]];
            List<int> clavs = new List<int>(); foreach (int a in arms) clavs.Add(sk.Parents[a]);
            int neck = sk.Parents[clavs[0]], head = -1;
            foreach (int k in Kids(sk, neck)) if (!clavs.Contains(k) && (head < 0 || W[k][7] > W[head][7])) head = k;
            if (head < 0) return false;
            bool seamed = false; foreach (int[] v in pairs) if ((v[6] == head && v[7] == neck) || (v[6] == neck && v[7] == head)) { seamed = true; break; }
            double an = -HeadTilt * Math.PI / 180, ca = Math.Cos(an), sa = Math.Sin(an);
            double[,] Sx = { { 1, 0, 0 }, { 0, ca, -sa }, { 0, sa, ca } }, P0 = M.R3(W[pelvis]), Rp = new double[3, 3];
            for (int i = 0; i < 3; i++) for (int j = 0; j < 3; j++) Rp[i, j] = Sx[i, 0] * P0[0, j] + Sx[i, 1] * P0[1, j] + Sx[i, 2] * P0[2, j];
            if (seamed)
            {
                double[,] Lh = M.R3(local[head]), Rn = new double[3, 3];
                for (int i = 0; i < 3; i++) for (int j = 0; j < 3; j++) Rn[i, j] = Rp[i, 0] * Lh[j, 0] + Rp[i, 1] * Lh[j, 1] + Rp[i, 2] * Lh[j, 2];
                local[neck] = M.Mul(M.Inv(W[sk.Parents[neck]]), M.Make(Rn, JP(W[neck])));
                foreach (int cv in clavs) refit(cv);
            }
            else local[head] = M.Mul(M.Inv(W[neck]), M.Make(Rp, JP(W[head])));
            return true;
        }
        // first straightened bone of each arm and each leg (same detection as StraightenTpose)
        static bool LimbRoots(Skel sk, double[][] W, out int[] arms, out int[] legs)
        {
            arms = legs = null; int nb = sk.Parents.Length;
            double ymin = 1e30, ymax = -1e30; foreach (double[] m in W) { ymin = Math.Min(ymin, m[7]); ymax = Math.Max(ymax, m[7]); }
            double H = ymax - ymin; if (H <= 0) H = 1;
            List<int> leaves = new List<int>(); for (int b = 0; b < nb; b++) if (sk.Parents[b] >= 0 && Kids(sk, b).Count == 0) leaves.Add(b);
            List<int> feet = new List<int>(); foreach (int b in leaves) if (W[b][7] - ymin < 0.12 * H) feet.Add(b);
            feet.Sort(delegate (int a, int b) { return W[a][7].CompareTo(W[b][7]); });
            List<int> L = new List<int>(), A = new List<int>();
            for (int side = 0; side < 2; side++)
                foreach (int f in feet) if (side == 0 ? W[f][3] > 0 : W[f][3] < 0) { List<int> sg; int ex; if (Chain(sk, f, false, out sg, out ex)) L.Add(sg[0]); break; }
            foreach (int sgn in new int[] { 1, -1 })
            {
                int leaf = -1;
                foreach (int b in leaves) if (sgn * W[b][3] > 0.25 * H && W[b][7] - ymin > 0.5 * H && (leaf < 0 || sgn * W[b][3] > sgn * W[leaf][3])) leaf = b;
                if (leaf < 0) continue;
                List<int> sg; int ex; if (Chain(sk, leaf, true, out sg, out ex)) A.Add(sg[0]);
            }
            if (A.Count != 2 || L.Count != 2) return false;
            arms = A.ToArray(); legs = L.ToArray(); return true;
        }
        static void Aim(Skel sk, double[][] local, ref double[][] W, int b, double[] tip, double[] t)
        {
            double[] p0 = JP(W[b]), d = { tip[0] - p0[0], tip[1] - p0[1], tip[2] - p0[2] };
            double n = Math.Sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]); if (n < 1e-6) return;
            double[,] S = Swing(new double[] { d[0] / n, d[1] / n, d[2] / n }, t), Rw = M.R3(W[b]), Rn = new double[3, 3];
            for (int i = 0; i < 3; i++) for (int j = 0; j < 3; j++) Rn[i, j] = S[i, 0] * Rw[0, j] + S[i, 1] * Rw[1, j] + S[i, 2] * Rw[2, j];
            int p = sk.Parents[b]; double[] Wn = M.Make(Rn, p0);
            local[b] = p < 0 ? Wn : M.Mul(M.Inv(W[p]), Wn); W = World(sk, local);
        }
        // Non-humanoids: root rotation of the first clip's first frame, snapped to the nearest axis-aligned
        // rotation, then lifted so the object rests on the ground (clips carry their own root position).
        static bool ClipRoot(Skel sk, double[][] local, Clip clip, List<int[]> sv)
        {
            if (clip == null) return false;
            double[][] L0 = ClipLocal(sk, clip, 0); int nb = sk.Parents.Length;
            int[][] P = { new[] { 0, 1, 2 }, new[] { 0, 2, 1 }, new[] { 1, 0, 2 }, new[] { 1, 2, 0 }, new[] { 2, 0, 1 }, new[] { 2, 1, 0 } };
            for (int r = 0; r < nb; r++)
            {
                if (sk.Parents[r] >= 0) continue;
                double[,] Rc = M.R3(L0[r]), best = null; double bs = -9;
                foreach (int[] p in P) for (int m = 0; m < 8; m++)
                {
                    double[,] R = new double[3, 3]; for (int i = 0; i < 3; i++) R[i, p[i]] = ((m >> i) & 1) == 1 ? -1 : 1;
                    double det = R[0, 0] * (R[1, 1] * R[2, 2] - R[1, 2] * R[2, 1]) - R[0, 1] * (R[1, 0] * R[2, 2] - R[1, 2] * R[2, 0]) + R[0, 2] * (R[1, 0] * R[2, 1] - R[1, 1] * R[2, 0]);
                    if (det <= 0) continue;
                    double s = 0; for (int i = 0; i < 3; i++) for (int j = 0; j < 3; j++) s += R[i, j] * Rc[i, j];
                    if (s > bs) { bs = s; best = R; }
                }
                local[r] = M.Make(best, sk.Off[r]);
            }
            if (sv != null && sv.Count > 0)
            {
                double[][] W = World(sk, local); double low = double.MaxValue;
                foreach (int[] v in sv) low = Math.Min(low, SkinPoint(W, v)[1]);
                if (low < 0) for (int r = 0; r < nb; r++) if (sk.Parents[r] < 0) local[r][7] -= low;
            }
            return true;
        }
        // Root bones carry no vertices: give them an upright bind orientation, yaw snapped to 90 degrees
        // so the feet (lowest leaf bones) point down +Z.
        static void CanonicalRoot(Skel sk, double[][] local)
        {
            int nb = sk.Parents.Length; List<int> roots = new List<int>(), leaves = new List<int>();
            for (int b = 0; b < nb; b++) if (sk.Parents[b] < 0) { roots.Add(b); local[b] = M.Make(null, sk.Off[b]); }
            double[][] W = World(sk, local);
            for (int b = 0; b < nb; b++)
            {
                bool leaf = true; for (int c = 0; c < nb; c++) if (sk.Parents[c] == b) leaf = false;
                if (leaf && sk.Parents[b] >= 0) leaves.Add(b);
            }
            leaves.Sort(delegate (int a, int b) { return W[a][7].CompareTo(W[b][7]); });
            double fx = 0, fz = 0;
            for (int k = 0; k < Math.Min(2, leaves.Count); k++) { int b = leaves[k], p = sk.Parents[b]; fx += W[b][3] - W[p][3]; fz += W[b][11] - W[p][11]; }
            if (Math.Abs(fx) + Math.Abs(fz) < 1e-6) return;
            double bestScore = -9; double[,] best = null;
            for (int k = 0; k < 4; k++)
            {
                double a = k * Math.PI / 2, c = Math.Cos(a), sn = Math.Sin(a);
                double[,] R = { { c, 0, sn }, { 0, 1, 0 }, { -sn, 0, c } };
                double rx = c * fx + sn * fz, rz = -sn * fx + c * fz, score = rz / Math.Max(1e-12, Math.Sqrt(rx * rx + rz * rz));   // feet toward +Z
                if (score > bestScore) { bestScore = score; best = R; }
            }
            foreach (int r in roots) local[r] = M.Make(best, sk.Off[r]);
        }
        int clipsEnd;
        List<Clip> ParseClips(int start, int end, int count)
        {
            List<Clip> res = new List<Clip>(); int o = start, first = -1; clipsEnd = start;
            for (int i = 0; i < count; i++)
            {
                int k = 0;
                while (o + 44 <= end && !(d[o] == 5 && d[o + 2] == 0 && d[o + 3] == 1 && d[o + 1] > 0 && d[o + 1] < 255) && k < 64) { o += 4; k++; }
                if (o + 44 > end) break;
                if (first < 0) first = o;
                Clip c = new Clip(); c.NB = d[o + 1]; c.Frames = U16(o + 8); int size = U32(o + 4);
                c.Name = CStr(d, o + 12, 32).Replace(\".ANI\", \"\");
                c.Pos = new List<int[]>[c.NB]; c.Rot = new List<double[]>[c.NB];
                int p = o + 44;
                for (int b = 0; b < c.NB; b++)
                {
                    int nr = U16(p), np = U16(p + 2); p += 4;
                    c.Pos[b] = new List<int[]>(); c.Rot[b] = new List<double[]>();
                    for (int j = 0; j < np; j++) { c.Pos[b].Add(new int[] { U16(p), S16(p + 2), S16(p + 4), S16(p + 6) }); p += 8; }
                    for (int j = 0; j < nr; j++) { c.Rot[b].Add(new double[] { U16(p), S16(p + 4) / 32767.0, S16(p + 6) / 32767.0, S16(p + 8) / 32767.0, S16(p + 10) / 32767.0 }); p += 12; }
                }
                res.Add(c);
                o = o + 44 + size; clipsEnd = o;
                while ((o - first) % 8 != 0 && o < end) o += 4;
            }
            return res;
        }

        // ------------------------------------------------------------- DYNO
        // ------------------------------------------------------------- PC DYNO objects
        // Per object: 8 slot headers (u32 0x6000_0000|qwc, 0, 0, 0; a non-empty slot holds sub headers
        // [0x6000_0000|qwc, 0, ?, material] each followed by VIF batches), then the skeleton of skinned
        // objects. Batch rows by VU address: count, V4-8 flags (byte0 = bone0*4, byte2&0x20 = winding, byte3 = strip kick),
        // V4-16 pos (w = weight0*4096), [V4-16 pos2 (w = weight1*4096)], V4-16 uv (/4096, w = bone1*4), V4-8 normal.
        class PcBatch { public int Count; public List<int[]> Rows = new List<int[]>(); }   // row: cmd, addr, offset
        class PcSub { public int Material; public List<PcBatch> Batches = new List<PcBatch>(); }
        class PcObj { public List<PcSub> Subs = new List<PcSub>(); public Skel Sk; }
        int dummyQ;
        static bool HasBones(List<int[]> recs) { foreach (int[] r in recs) if (r[2] > 0) return true; return false; }
        uint LE32(int o) { return (uint)(d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)); }
        short LES16(int o) { return (short)(d[o] | (d[o + 1] << 8)); }
        bool PcHdr(int o, out int qwc)
        {
            qwc = 0; if (o + 4 > d.Length) return false;
            uint w = LE32(o); qwc = (int)(w & 0xFFFF); return (w & 0xFFFF0000u) == 0x60000000u;
        }
        List<PcBatch> PcBatches(int o, int end)
        {
            List<PcBatch> res = new List<PcBatch>();
            while (o + 8 <= end)
            {
                if (LE32(o) != 0x6001C000u) { o += 4; continue; }
                PcBatch b = new PcBatch(); b.Count = (int)LE32(o + 4); int q = o + 8;
                while (q + 4 <= end)
                {
                    int imm = d[q] | (d[q + 1] << 8), num = d[q + 2] == 0 ? 256 : d[q + 2], cmd = d[q + 3];
                    if (cmd == 0x17) { q += 4; break; }
                    if ((cmd & 0x60) != 0x60) { q += 4; continue; }
                    b.Rows.Add(new int[] { cmd & 0xF, imm & 0x3FF, q + 4 }); q += 4 + UnpackSize(cmd & 0xF, num);
                }
                b.Rows.Sort((x, y) => x[1].CompareTo(y[1]));
                res.Add(b); o = q;
            }
            return res;
        }
        List<PcObj> PcDyno(int start, int end, List<int[]> recs, out int after)
        {
            List<PcObj> objs = new List<PcObj>(); int o = (start + 15) & ~15; after = o;
            foreach (int[] rc in recs)
            {
                PcObj ob = new PcObj();
                for (int slot = 0; slot < 8; slot++)
                {
                    int qwc; if (!PcHdr(o, out qwc) || o + 16 > end) { after = o; return objs; }
                    int rend = o + 16 + qwc * 16, p = o + 16;
                    while (p + 16 <= rend)
                    {
                        int q2; if (!PcHdr(p, out q2)) break;
                        int mat = (int)LE32(p + 12), send = Math.Min(rend, p + 16 + q2 * 16);
                        if (q2 > 0) { PcSub sb = new PcSub(); sb.Material = mat; sb.Batches = PcBatches(p + 16, send); ob.Subs.Add(sb); }
                        p = send;
                    }
                    o = rend;
                }
                int nb = rc[2];
                if (nb > 0)
                {
                    Skel sk = new Skel(); sk.Off = new double[nb][]; sk.Len = new double[nb]; sk.Parents = new int[nb];
                    for (int b = 0; b < nb; b++)
                    {
                        sk.Off[b] = new double[] { LES16(o + b * 8), LES16(o + b * 8 + 2), LES16(o + b * 8 + 4) };
                        sk.Len[b] = Math.Sqrt(sk.Off[b][0] * sk.Off[b][0] + sk.Off[b][1] * sk.Off[b][1] + sk.Off[b][2] * sk.Off[b][2]);
                        sk.Parents[b] = d[o + nb * 8 + b] == 255 ? -1 : d[o + nb * 8 + b];
                    }
                    ob.Sk = sk; o = (o + nb * 8 + (nb + 7) / 8 * 8 + 15) & ~15;
                }
                objs.Add(ob);
            }
            after = o; return objs;
        }
        void PcWorldGroup(PcObj ob, Gm m)
        {
            // world rows: V4-8 flags (byte2&0x20 winding, byte3 kick), V4-16 position, V4-16 uv (/4096), V4-8 colour (0x80 = 1.0)
            Dictionary<string, int> seen = new Dictionary<string, int>();
            foreach (PcSub sub in ob.Subs)
                foreach (PcBatch bt in sub.Batches)
                {
                    int n = bt.Count; List<int[]> v8 = new List<int[]>(), v16 = new List<int[]>();
                    foreach (int[] r in bt.Rows) { if (r[0] == 0xE) v8.Add(r); else if (r[0] == 0xD) v16.Add(r); }
                    if (v16.Count == 0 || v8.Count == 0) continue;
                    int fl = v8[0][2], cl = v8.Count > 1 ? v8[v8.Count - 1][2] : -1, ps = v16[0][2], uo = v16.Count > 1 ? v16[1][2] : -1;
                    List<int> idx = new List<int>(); bool[] kick = new bool[n], wind = new bool[n];
                    for (int i = 0; i < n; i++)
                    {
                        kick[i] = (d[fl + i * 4 + 3] & 1) != 0; wind[i] = (d[fl + i * 4 + 2] & 0x20) != 0;
                        int[] P = { LES16(ps + i * 8), LES16(ps + i * 8 + 2), LES16(ps + i * 8 + 4), LES16(ps + i * 8 + 6) };
                        int[] U = uo >= 0 ? new int[] { LES16(uo + i * 8), LES16(uo + i * 8 + 2), LES16(uo + i * 8 + 4), LES16(uo + i * 8 + 6) } : null;
                        int[] C = cl >= 0 ? new int[] { d[cl + i * 4], d[cl + i * 4 + 1], d[cl + i * 4 + 2], d[cl + i * 4 + 3] } : null;
                        string key = string.Join(\",\", P) + \"|\" + (U != null ? string.Join(\",\", U) : \"\") + \"|\" + (C != null ? string.Join(\",\", C) : \"\");
                        int k;
                        if (!seen.TryGetValue(key, out k))
                        {
                            k = m.P.Count; seen[key] = k;
                            int[] col = C != null ? new int[] { Math.Min(255, C[0] * 2), Math.Min(255, C[1] * 2), Math.Min(255, C[2] * 2), Math.Min(255, C[3] * 2) } : new int[] { 255, 255, 255, 255 };
                            m.Add(new int[] { P[0], P[1], P[2] }, U != null ? new double[] { U[0] / 4096.0, U[1] / 4096.0 } : new double[] { 0, 0 }, col, null);
                        }
                        idx.Add(k);
                    }
                    Strip(idx, kick, sub.Material, m.T, null, true, wind);
                }
        }
        void PcObjectMesh(PcObj ob, Gm m)
        {
            Dictionary<string, int> seen = new Dictionary<string, int>();
            if (ob.Sk != null) m.Sk = ob.Sk;
            foreach (PcSub sub in ob.Subs)
                foreach (PcBatch bt in sub.Batches)
                {
                    int n = bt.Count; List<int[]> v8 = new List<int[]>(), v16 = new List<int[]>();
                    foreach (int[] r in bt.Rows) { if (r[0] == 0xE) v8.Add(r); else if (r[0] == 0xD) v16.Add(r); }
                    if (v16.Count == 0) continue;
                    int fl = v8.Count > 0 ? v8[0][2] : -1, nr = v8.Count > 1 ? v8[v8.Count - 1][2] : -1;
                    int p1 = v16[0][2], p2 = v16.Count > 2 ? v16[1][2] : -1, uv = v16.Count > 1 ? v16[v16.Count - 1][2] : -1;
                    // last V4-8 row: normals on textured characters, vertex colours (0x80 = 1.0) elsewhere
                    bool isCol = false;
                    if (nr >= 0)
                    {
                        double sl = 0;
                        for (int i = 0; i < n; i++) { double a0 = (sbyte)d[nr + i * 4] / 127.0, a1 = (sbyte)d[nr + i * 4 + 1] / 127.0, a2 = (sbyte)d[nr + i * 4 + 2] / 127.0; sl += Math.Sqrt(a0 * a0 + a1 * a1 + a2 * a2); }
                        sl /= n; isCol = !(sl > 0.85 && sl < 1.15);
                    }
                    List<int> idx = new List<int>(); bool[] kick = new bool[n], wind = new bool[n];
                    for (int i = 0; i < n; i++)
                    {
                        wind[i] = fl >= 0 && (d[fl + i * 4 + 2] & 0x20) != 0;
                        int[] P1 = { LES16(p1 + i * 8), LES16(p1 + i * 8 + 2), LES16(p1 + i * 8 + 4), LES16(p1 + i * 8 + 6) };
                        int[] P2 = p2 >= 0 ? new int[] { LES16(p2 + i * 8), LES16(p2 + i * 8 + 2), LES16(p2 + i * 8 + 4), LES16(p2 + i * 8 + 6) } : null;
                        int[] U = uv >= 0 ? new int[] { LES16(uv + i * 8), LES16(uv + i * 8 + 2), LES16(uv + i * 8 + 4), LES16(uv + i * 8 + 6) } : null;
                        kick[i] = fl >= 0 && (d[fl + i * 4 + 3] & 1) != 0;
                        // the bone (flags byte 0) belongs in the key: mirrored left / right vertices share local position and uv
                        string key = (fl >= 0 ? d[fl + i * 4] : 0) + \"|\" + string.Join(\",\", P1) + \"|\" + (P2 != null ? string.Join(\",\", P2) : \"\") + \"|\" + (U != null ? string.Join(\",\", U) : \"\");
                        int k;
                        if (seen.TryGetValue(key, out k)) { idx.Add(k); continue; }
                        double[] nn = nr >= 0 && !isCol ? new double[] { (sbyte)d[nr + i * 4] / 127.0, (sbyte)d[nr + i * 4 + 1] / 127.0, (sbyte)d[nr + i * 4 + 2] / 127.0 } : null;
                        int[] col = isCol ? new int[] { d[nr + i * 4] >= 127 ? 255 : d[nr + i * 4] * 2, d[nr + i * 4 + 1] >= 127 ? 255 : d[nr + i * 4 + 1] * 2, d[nr + i * 4 + 2] >= 127 ? 255 : d[nr + i * 4 + 2] * 2, 255 } : new int[] { 255, 255, 255, 255 };
                        k = m.P.Count;
                        m.Add(new int[] { P1[0], P1[1], P1[2] }, U != null ? new double[] { U[0] / 4096.0, U[1] / 4096.0 } : new double[] { 0, 0 }, col, nn);
                        if (ob.Sk != null)
                        {
                            int b0 = d[fl + i * 4] >> 2, w0 = Math.Min(255, (int)Math.Round(P1[3] * 255.0 / 4096, MidpointRounding.ToEven));
                            if (P2 != null && P2[3] != 0)
                                m.SkinV.Add(new int[] { P1[0], P1[1], P1[2], P2[0], P2[1], P2[2], b0, U[3] >> 2, w0, Math.Min(255, (int)Math.Round(P2[3] * 255.0 / 4096, MidpointRounding.ToEven)) });
                            else
                                m.SkinV.Add(new int[] { P1[0], P1[1], P1[2], 0, 0, 0, b0, 255, 255, 0 });
                        }
                        seen[key] = k; idx.Add(k);
                    }
                    Strip(idx, kick, sub.Material, m.T, null, true, wind);
                }
        }

        List<Gm> ParseDyno(int o, int end)
        {
            int count = U32(o), nclips = U32(o + 4), nslots = U32(o + 8); int p = o + 12;
            List<int[]> recs = new List<int[]>(); List<string> names = new List<string>();
            for (int i = 0; i < count && p + 0x2BC <= d.Length; i++)
            {
                StringBuilder sb = new StringBuilder(); bool stop = false;
                for (int k = 0; k < 8 && !stop; k++)
                    for (int j = 0; j < 2 && !stop; j++) { byte c = d[p + 0x1DA + 24 * k + j]; if (c == 0) stop = true; else sb.Append((char)c); }
                names.Add(sb.Length > 0 ? sb.ToString() : \"DYNO\");
                recs.Add(new int[] { U16(p + 0x1C), U16(p + 0x1E), d[p + 6] });
                p += 0x2BC;
            }
            List<Gm> res = new List<Gm>();
            bool generic = (Platform == 4 || Platform == 6) && recs.Count > 0;
            foreach (int[] r in recs) if (r[0] == 0 && r[1] == 0) generic = false;
            int q = p;
            if (generic)
            {
                for (int i = 0; i < recs.Count; i++)
                {
                    Gm m = new Gm(); m.Name = names[i]; m.Kind = \"dynamic\"; m.Scale = DynScale; m.Source = \"generic\";
                    m.Space = names[i].ToUpper().StartsWith(\"HUD\") ? \"screen\" : \"world\";
                    List<int[]> fl = new List<int[]>();
                    for (int f = 0; f < recs[i][1]; f++) { fl.Add(new int[] { U16(q + 8), U16(q + 10), U16(q + 12), U16(q + 16) }); q += 20; }
                    for (int v = 0; v < recs[i][0]; v++)
                    {
                        int[] pos = { S16(q), S16(q + 2), S16(q + 4) }; int[] col; double[] n;
                        if (Platform == 4)
                        {
                            col = new int[] { d[q + 16], d[q + 17], d[q + 18], d[q + 19] };
                            n = new double[] { (sbyte)d[q + 20] / 127.0, (sbyte)d[q + 21] / 127.0, (sbyte)d[q + 22] / 127.0 };
                        }
                        else
                        {
                            col = new int[] { 255, 255, 255, 255 };
                            n = new double[] { S16(q + 16) / 4096.0, S16(q + 18) / 4096.0, S16(q + 20) / 4096.0 };
                        }
                        if (n[0] == 0 && n[1] == 0 && n[2] == 0) n = null;
                        m.Add(pos, new double[] { S16(q + 24) / 4096.0, S16(q + 26) / 4096.0 }, col, n);
                        m.SkinV.Add(new int[] { pos[0], pos[1], pos[2], S16(q + 8), S16(q + 10), S16(q + 12), d[q + 28], d[q + 29], d[q + 30], d[q + 31] });
                        q += 32;
                    }
                    int nb = recs[i][2];
                    if (nb > 0)
                    {
                        Skel sk = new Skel(); sk.Off = new double[nb][]; sk.Len = new double[nb]; sk.Parents = new int[nb];
                        for (int b = 0; b < nb; b++)
                        {
                            sk.Off[b] = new double[] { S16(q + b * 8), S16(q + b * 8 + 2), S16(q + b * 8 + 4) };
                            sk.Len[b] = Math.Sqrt(sk.Off[b][0] * sk.Off[b][0] + sk.Off[b][1] * sk.Off[b][1] + sk.Off[b][2] * sk.Off[b][2]);
                        }
                        q += nb * 8;
                        for (int b = 0; b < nb; b++) sk.Parents[b] = d[q + b] == 255 ? -1 : d[q + b];
                        q += (nb + 7) / 8 * 8;
                        m.Sk = sk;
                    }
                    foreach (int[] f in fl) if (f[0] < recs[i][0] && f[1] < recs[i][0] && f[2] < recs[i][0]) m.Generic.Add(f);
                    m.T = new List<int[]>(m.Generic);
                    res.Add(m);
                }
                if (nclips > 0)
                {
                    q += nslots * 2; q = (q + 3) & ~3;
                    List<Clip> clips = ParseClips(q, end, nclips);
                    if (clips.Count > 0) q = clipsEnd;    // display lists follow the last clip
                    foreach (Gm m in res)
                        if (m.Sk != null)
                        {
                            foreach (Clip c in clips) if (c.NB == m.Sk.Parents.Length) m.Clips.Add(c);
                        }
                }
                foreach (Gm m in res)
                    if (m.Sk != null)
                    {
                        SolveBind(m.Sk, m.SkinV, m.Clips.Count > 0 ? m.Clips[0] : null);
                        m.BindP = new List<double[]>();
                        for (int v = 0; v < m.SkinV.Count; v++)
                        {
                            m.BindP.Add(SkinPoint(m.Sk.BindWorld, m.SkinV[v]));
                        }
                    }
                if (Platform == 4)
                {
                    List<GxBlock> blocks = GxBlocks(q, end); int oi = 0;
                    List<List<GxBlock>> per = new List<List<GxBlock>>(); foreach (Gm m in res) per.Add(new List<GxBlock>());
                    foreach (GxBlock b in blocks)
                    {
                        if (oi >= res.Count) break;
                        if (b.Tag == \"SHDL\") { oi++; continue; }
                        per[oi].Add(b);
                    }
                    for (int i = 0; i < res.Count; i++)
                    {
                        if (per[i].Count == 0) continue;
                        List<int[]> tris = new List<int[]>(); HashSet<int> covered = new HashSet<int>();
                        int bi = 0;
                        foreach (GxBlock b in per[i]) { int t0 = tris.Count; GxToTris(b, res[i].P.Count, tris, res[i].P); TriSets.Tag(tris, t0, bi++); covered.Add(b.Material); }
                        { int t0 = tris.Count; foreach (int[] t in res[i].Generic) if (!covered.Contains(t[3])) tris.Add(t); TriSets.Tag(tris, t0, bi); }
                        if (tris.Count > 0) { res[i].T = tris; res[i].Source = \"gx-dl\"; }
                    }
                }
            }
            else if (Platform == 3 && recs.Count > 0 && (HasBones(recs) || PcHdr(((q + 15) & ~15), out dummyQ)))
            {
                int q2; List<PcObj> objs = PcDyno(q, end, recs, out q2);
                for (int i = 0; i < recs.Count && i < objs.Count; i++)
                {
                    Gm m = new Gm(); m.Name = names[i]; m.Kind = \"dynamic\"; m.Scale = DynScale; m.Source = \"vif\";
                    m.Space = names[i].ToUpper().StartsWith(\"HUD\") ? \"screen\" : \"world\";
                    PcObjectMesh(objs[i], m);
                    m.Generic = new List<int[]>(m.T);
                    res.Add(m);
                }
                List<Clip> clips = new List<Clip>();
                if (nclips > 0) { int c0 = q2 + nslots * 2; c0 = (c0 + 3) & ~3; clips = ParseClips(c0, end, nclips); }
                foreach (Gm m in res)
                    if (m.Sk != null)
                    {
                        foreach (Clip c in clips) if (c.NB == m.Sk.Parents.Length) m.Clips.Add(c);
                        SolveBind(m.Sk, m.SkinV, m.Clips.Count > 0 ? m.Clips[0] : null);
                        m.BindP = new List<double[]>();
                        for (int v = 0; v < m.SkinV.Count; v++) m.BindP.Add(SkinPoint(m.Sk.BindWorld, m.SkinV[v]));
                    }
            }
            else if (Platform == 3)
            {
                List<VifBatch> batches = VifBatches(q, end);
                List<List<VifBatch>> groups = new List<List<VifBatch>>();
                for (int i = 0; i < Math.Max(1, recs.Count); i++) groups.Add(new List<VifBatch>());
                int gi = 0;
                foreach (VifBatch b in batches)
                {
                    if (groups[gi].Count > 0 && gi + 1 < groups.Count)
                    {
                        int s0 = groups[gi][groups[gi].Count - 1].End;
                        for (int k = s0; k + 4 <= b.Offset; k++)
                            if (d[k] == 0 && d[k + 1] == 0 && d[k + 2] == 0 && d[k + 3] == 0x17) { gi++; break; }
                    }
                    groups[gi].Add(b);
                }
                for (int i = 0; i < recs.Count; i++)
                {
                    Gm m = new Gm(); m.Name = names[i]; m.Kind = \"dynamic\"; m.Scale = DynScale; m.Source = \"vif\";
                    int bi = 0; foreach (VifBatch b in groups[i]) { int t0 = m.T.Count; VifToMesh(b, m); TriSets.Tag(m.T, t0, bi++); }
                    res.Add(m);
                }
            }
            else if (Platform == 6)
            {
                List<GeBlock> blocks = GeBlocks(q, end);
                for (int i = 0; i < recs.Count; i++)
                {
                    Gm m = new Gm(); m.Name = names[i]; m.Kind = \"dynamic\"; m.Scale = DynScale; m.Source = \"ge\";
                    if (i < blocks.Count) GeToMesh(blocks[i], m);
                    res.Add(m);
                }
            }
            return res;
        }

        // ------------------------------------------------------------- textures
        static int Align(int plat, int n) { return plat == 3 ? (n + 127) / 128 * 128 : plat == 6 ? (n + 15) / 16 * 16 : n; }
        static int LevelSize(int plat, int bas, int w, int h)
        {
            if (plat == 4) return bas == 1 ? ((w + 7) / 8 * 8) * ((h + 7) / 8 * 8) / 2 : ((w + 3) / 4 * 4) * ((h + 3) / 4 * 4) * 4;
            return w * h * (bas == 1 ? 1 : 4);
        }

        public static byte[] DecodeTexture(int plat, int fmt, int width, int size, byte[] g, int off, out int W, out int H, out int Mips)
        {
            int bas = fmt & 0xF; bool gxAlpha = plat == 4 && (fmt & 0x80) != 0;
            int chain = gxAlpha ? size / 2 : size;
            int pal = (bas == 1 && (plat == 3 || plat == 6)) ? 1024 : 0;
            int bestH = -1, bestM = 0, bestScore = 999, bestOff = pal;
            int wl = 0; while ((1 << (wl + 1)) <= width) wl++;
            for (int hl = 0; hl < 13; hl++)
                for (int mips = 1; mips < 13; mips++)
                {
                    int tot = pal, w = width, h = 1 << hl;
                    for (int m = 0; m < mips; m++) { tot += Align(plat, LevelSize(plat, bas, w, h)); w = Math.Max(1, w / 2); h = Math.Max(1, h / 2); }
                    if (tot == chain)
                    {
                        int score = Math.Abs(hl - wl) * 100 + mips;
                        if (score < bestScore) { bestScore = score; bestH = 1 << hl; bestM = mips; }
                    }
                }
            if (bestH < 0) { int lv = Math.Max(1, LevelSize(plat, bas, width, 1)); bestH = Math.Max(1, (chain - pal) / lv); bestM = 1; }
            W = width; H = bestH; Mips = bestM;
            int n = W * H; byte[] img = new byte[n * 4];
            int o = off + bestOff;
            if (plat == 4)
            {
                if (bas == 1)
                {
                    Cmpr(g, o, W, H, img);
                    if (gxAlpha) { byte[] a = new byte[n * 4]; Cmpr(g, off + chain + bestOff, W, H, a); for (int i = 0; i < n; i++) img[i * 4 + 3] = a[i * 4 + 1]; }
                }
                else Rgba8(g, o, W, H, img);
                return img;
            }
            if (bas == 1)
            {
                byte[][] palette = new byte[256][];
                for (int i = 0; i < 256; i++) palette[i] = new byte[] { g[off + i * 4], g[off + i * 4 + 1], g[off + i * 4 + 2], g[off + i * 4 + 3] };
                if (plat == 3)
                    for (int i = 0; i < 256; i += 32) for (int k = 0; k < 8; k++) { byte[] t = palette[i + 8 + k]; palette[i + 8 + k] = palette[i + 16 + k]; palette[i + 16 + k] = t; }
                for (int y = 0; y < H; y++)
                    for (int x = 0; x < W; x++)
                    {
                        int src;
                        if (plat == 3)
                        {
                            int block = (y & ~0xF) * W + (x & ~0xF) * 2, swap = (((y + 2) >> 2) & 1) * 4;
                            int posy = (((y & ~3) >> 1) + (y & 1)) & 7, col = posy * W * 2 + ((x + swap) & 7) * 4;
                            src = block + col + ((y >> 1) & 1) + ((x >> 2) & 2);
                        }
                        else src = PspIdx(x, y, W, 1);
                        byte c = g[o + src]; Buffer.BlockCopy(palette[c], 0, img, (y * W + x) * 4, 4);
                    }
            }
            else
            {
                for (int y = 0; y < H; y++)
                    for (int x = 0; x < W; x++)
                    {
                        int src = plat == 6 ? PspIdx(x * 4, y, W * 4, 1) : (y * W + x) * 4;
                        Buffer.BlockCopy(g, o + src, img, (y * W + x) * 4, 4);
                    }
            }
            if (plat == 3) for (int i = 3; i < img.Length; i += 4) img[i] = (byte)Math.Min(255, img[i] * 2);
            return img;
        }

        static int PspIdx(int xb, int y, int wbytes, int dummy)
        {
            int blocksPerRow = wbytes / 16;
            int bx = xb / 16, by = y / 8;
            return ((by * blocksPerRow + bx) * 8 + (y & 7)) * 16 + (xb & 15);
        }

        static void C565(int c, out int r, out int g, out int b)
        {
            r = (c >> 11) & 31; g = (c >> 5) & 63; b = c & 31; r = (r << 3) | (r >> 2); g = (g << 2) | (g >> 4); b = (b << 3) | (b >> 2);
        }

        static void Cmpr(byte[] s, int p, int w, int h, byte[] img)
        {
            int[,] pal = new int[4, 4];
            for (int ty = 0; ty < h; ty += 8)
                for (int tx = 0; tx < w; tx += 8)
                    for (int sub = 0; sub < 4; sub++)
                    {
                        int sx = tx + (sub & 1) * 4, sy = ty + (sub >> 1) * 4;
                        int c0 = BE16(s, p), c1 = BE16(s, p + 2); uint bits = (uint)BE32(s, p + 4); p += 8;
                        int r0, g0, b0, r1, g1, b1; C565(c0, out r0, out g0, out b0); C565(c1, out r1, out g1, out b1);
                        int[] a = { r0, g0, b0 }, b = { r1, g1, b1 };
                        for (int k = 0; k < 3; k++)
                        {
                            pal[0, k] = a[k]; pal[1, k] = b[k];
                            if (c0 > c1) { pal[2, k] = (2 * a[k] + b[k]) / 3; pal[3, k] = (a[k] + 2 * b[k]) / 3; }
                            else { pal[2, k] = (a[k] + b[k]) / 2; pal[3, k] = 0; }
                        }
                        pal[0, 3] = pal[1, 3] = pal[2, 3] = 255; pal[3, 3] = c0 > c1 ? 255 : 0;
                        for (int k = 0; k < 16; k++)
                        {
                            int X = sx + (k & 3), Y = sy + (k >> 2); if (X >= w || Y >= h) continue;
                            int idx = (int)((bits >> (30 - 2 * k)) & 3), q = (Y * w + X) * 4;
                            for (int c = 0; c < 4; c++) img[q + c] = (byte)pal[idx, c];
                        }
                    }
        }

        static void Rgba8(byte[] s, int p, int w, int h, byte[] img)
        {
            for (int ty = 0; ty < h; ty += 4)
                for (int tx = 0; tx < w; tx += 4)
                {
                    for (int i = 0; i < 16; i++)
                    {
                        int X = tx + (i & 3), Y = ty + (i >> 2); if (X >= w || Y >= h) continue;
                        int q = (Y * w + X) * 4;
                        img[q] = s[p + 2 * i + 1]; img[q + 1] = s[p + 32 + 2 * i]; img[q + 2] = s[p + 33 + 2 * i]; img[q + 3] = s[p + 2 * i];
                    }
                    p += 64;
                }
        }

        // ------------------------------------------------------------- PNG
        static uint[] crcTable;
        static uint Crc(byte[] b, int o, int n, uint c)
        {
            if (crcTable == null)
            {
                crcTable = new uint[256];
                for (uint i = 0; i < 256; i++) { uint x = i; for (int k = 0; k < 8; k++) x = (x & 1) != 0 ? 0xEDB88320 ^ (x >> 1) : x >> 1; crcTable[i] = x; }
            }
            for (int i = 0; i < n; i++) c = crcTable[(c ^ b[o + i]) & 0xFF] ^ (c >> 8);
            return c;
        }
        static void BE(Stream s, uint v) { s.WriteByte((byte)(v >> 24)); s.WriteByte((byte)(v >> 16)); s.WriteByte((byte)(v >> 8)); s.WriteByte((byte)v); }
        static void Chunk(Stream s, string type, byte[] data)
        {
            byte[] t = Encoding.ASCII.GetBytes(type);
            BE(s, (uint)data.Length); s.Write(t, 0, 4); s.Write(data, 0, data.Length);
            uint c = Crc(t, 0, 4, 0xFFFFFFFF); c = Crc(data, 0, data.Length, c); BE(s, c ^ 0xFFFFFFFF);
        }
        public static byte[] Png(byte[] rgba, int w, int h)
        {
            byte[] raw = new byte[(w * 4 + 1) * h];
            for (int y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; Buffer.BlockCopy(rgba, y * w * 4, raw, y * (w * 4 + 1) + 1, w * 4); }
            MemoryStream z = new MemoryStream(); z.WriteByte(0x78); z.WriteByte(0x9C);
            using (DeflateStream ds = new DeflateStream(z, CompressionMode.Compress, true)) ds.Write(raw, 0, raw.Length);
            uint a = 1, b = 0; foreach (byte x in raw) { a = (a + x) % 65521; b = (b + a) % 65521; }
            BE(z, (b << 16) | a);
            MemoryStream s = new MemoryStream();
            s.Write(new byte[] { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A }, 0, 8);
            MemoryStream ih = new MemoryStream(); BE(ih, (uint)w); BE(ih, (uint)h); ih.WriteByte(8); ih.WriteByte(6); ih.WriteByte(0); ih.WriteByte(0); ih.WriteByte(0);
            Chunk(s, \"IHDR\", ih.ToArray()); Chunk(s, \"IDAT\", z.ToArray()); Chunk(s, \"IEND\", new byte[0]);
            return s.ToArray();
        }
    }
}
"
)

fn CodeK_Init = (
    -- reuse the compiled helper only if it was built from this exact source; a newer script
    -- run in the same 3ds Max session recompiles (each build is its own in-memory assembly)
    local src = CodeK_Source()
    if CodeK_Factory != undefined and CodeK_FactorySrc == src do return CodeK_Factory
    CodeK_Factory = undefined
    local provider = dotNetObject "Microsoft.CSharp.CSharpCodeProvider"
    local params = dotNetObject "System.CodeDom.Compiler.CompilerParameters"
    params.ReferencedAssemblies.Add "System.dll"
    params.ReferencedAssemblies.Add "System.Core.dll"
    params.ReferencedAssemblies.Add "System.Drawing.dll"   -- export: alpha mode from the texture PNGs
    params.GenerateInMemory = true
    params.GenerateExecutable = false
    local res = provider.CompileAssemblyFromSource params #(src)
    if res.Errors.Count > 0 then (
        local msg = "Code K-On! helper failed to compile:\n"
        for i = 0 to res.Errors.Count - 1 do msg += (res.Errors.Item[i].ToString()) + "\n"
        messageBox msg title:"Code K-On! Importer"
        return undefined
    )
    CodeK_Asm = res.CompiledAssembly
    CodeK_Factory = CodeK_Asm.CreateInstance "CodeK.Factory"
    CodeK_FactorySrc = src
    CodeK_Factory
)

global CodeK_LastRoot = undefined

-- Code Lyoko: Quest for Infinity levels (what each file holds)
global CodeK_LevelNames = #(
    #(1, "Test sector (monster spawners)"), #(2, "Desert sector"), #(14, "Ice sector"),
    #(100, "Odd"), #(101, "Odd (boss)"), #(102, "Ulrich"), #(103, "Ulrich (boss)"),
    #(104, "Aelita"), #(105, "Aelita (boss)"), #(106, "Yumi"), #(107, "Yumi (boss)"),
    #(110, "Block monster"), #(123, "William"), #(150, "Desert sector boss"), #(230, "HUD images"), #(245, "Gallery"))

fn CodeK_LevelNumber p = (
    -- "L104.GCN" -> 104; undefined for anything that is not a level (tin/gfx banks, CAM.BIN, packs)
    local nm = toUpper (getFilenameFile p)
    local ext = toLower (getFilenameType p)
    if findItem #(".gcn", ".pc", ".psp") ext == 0 or nm.count < 2 or nm[1] != "L" do return undefined
    local digits = substring nm 2 -1
    for i = 1 to digits.count where findString "0123456789" digits[i] == undefined do return undefined
    digits as integer
)

fn CodeK_LevelLabel p = (
    local n = CodeK_LevelNumber p
    local what = "Level " + (n as string)
    for e in CodeK_LevelNames where e[1] == n do what = e[2]
    local plat = case (toLower (getFilenameType p)) of (".gcn": "GameCube"; ".pc": "PC"; ".psp": "PSP"; default: "")
    local folder = getFilenamePath p, nm = getFilenameFile p
    local tex = if (CodeK_FindCompanion folder nm "tin.pc") != "" and (CodeK_FindCompanion folder nm "gfx.pc") != "" then "" else "  [no textures found]"
    (getFilenameFile p) + "  " + what + "  (" + plat + ")" + tex
)

fn CodeK_ScanLevels folder recurse:true = (
    -- every level file under folder, sorted by level number then platform
    local found = #()
    local dirs = #(folder)
    local i = 1
    while i <= dirs.count do (
        local d = dirs[i]
        if d[d.count] != "\\" do d += "\\"
        for ext in #("*.gcn", "*.pc", "*.psp") do
            for f in getFiles (d + ext) where CodeK_LevelNumber f != undefined do append found f
        if recurse do join dirs (getDirectories (d + "*"))
        i += 1
    )
    fn byLevel a b = (
        local na = CodeK_LevelNumber a, nb = CodeK_LevelNumber b
        if na != nb then na - nb else stricmp a b
    )
    qsort found byLevel
    found
)

fn CodeK_FindCompanion folder name suffix = (
    local p = folder + name + suffix
    if doesFileExist p then p else ""
)

global CodeK_SharedMaterial = false   -- true: every object gets the level's one Multi/Sub material (old behaviour)

-- the object's own material: the game material itself when it uses one, else a Multi/Sub of just the ones it
-- uses (face material IDs stay the game's material number + 1)
fn CodeK_ObjectMaterial mm mids objName = (
    if mm == undefined or CodeK_SharedMaterial then mm else (
        local ids = makeUniqueArray mids
        sort ids
        local subs = for i in ids collect (if i >= 1 and i <= mm.materialList.count then mm.materialList[i] else undefined)
        if ids.count == 1 then subs[1] else (
            local om = Multimaterial numsubs:ids.count name:(objName + "_materials")
            om.materialIDList = ids
            for k = 1 to ids.count do (om.materialList[k] = subs[k]; om.names[k] = if subs[k] != undefined then subs[k].name else "")
            om
        )
    )
)

fn CodeK_MakeMaterial sc levelName doCull:true = (
    local mt = sc.MaterialTexture
    local single = sc.MaterialSingle
    local texs = sc.Textures
    local n = amax #(1, mt.count)
    local mm = Multimaterial numsubs:n name:levelName
    for i = 1 to n do (
        local sm = StandardMaterial name:(levelName + "_mat" + (formattedPrint (i - 1) format:"02d"))
        -- back-face culling: the games draw only front faces; outline hulls are always single-sided
        sm.twoSided = not (doCull or (i <= single.count and single[i]))
        sm.diffuse = white
        if i <= mt.count do (
            local ti = mt[i] + 1
            if ti >= 1 and ti <= texs.count do (
                local td = texs[ti]
                if td.Path != undefined and doesFileExist td.Path do (
                    local bt = Bitmaptexture fileName:td.Path name:(getFilenameFile td.Path)
                    sm.diffuseMap = bt
                    showTextureMap sm bt true
                    if td.HasAlpha do (
                        local ot = Bitmaptexture fileName:td.Path name:((getFilenameFile td.Path) + "_alpha")
                        ot.monoOutput = 1     -- alpha
                        sm.opacityMap = ot
                    )
                )
            )
        )
        mm.materialList[i] = sm
        mm.names[i] = sm.name
    )
    mm
)

fn CodeK_ApplyNormals obj cornerN = (
    -- explicit game normals through Edit_Normals, one per face corner. Needs the modify panel, so it
    -- runs after the build with redraw on. Explicit normals do not turn with Skin deformation in
    -- 3ds Max, so for animated characters the welded, smoothed mesh is usually the better choice.
    select obj
    max modify mode
    local en = Edit_Normals()
    addModifier obj en
    modPanel.setCurrentObject en
    classOf obj
    local nf = en.GetNumFaces node:obj
    for f = 1 to nf do (
        for c = 1 to 3 do (
            local id = en.GetNormalID f c node:obj
            en.SetNormal id cornerN[(f - 1) * 3 + c] node:obj
            en.SetNormalExplicit id explicit:true node:obj
        )
    )
    collapseStack obj
)

fn CodeK_M3 arr b = (
    local o = (b - 1) * 12
    matrix3 [arr[o+1], arr[o+2], arr[o+3]] [arr[o+4], arr[o+5], arr[o+6]] [arr[o+7], arr[o+8], arr[o+9]] [arr[o+10], arr[o+11], arr[o+12]]
)

fn CodeK_BuildBones md parentNode unitScale wireBones:false = (
    local nb = md.BoneCount
    -- MaxScript names ignore case: a bind array called "B" would be overwritten by the loop counter "b"
    local parentIdx = md.BoneParents
    local bindArr = md.BoneBind
    local names = md.BoneNames
    local bones = #()
    local sz = 0.06 * unitScale
    for b = 1 to nb do (
        local tm = CodeK_M3 bindArr b
        -- length: distance to the first child, else a small default
        local len = sz
        for c = 1 to nb do if parentIdx[c] == b - 1 do (len = amax #(sz * 0.5, distance tm.row4 (CodeK_M3 bindArr c).row4); exit)
        local bn = BoneSys.createBone tm.row4 (tm.row4 + (normalize tm.row1) * len) (normalize tm.row3)
        bn.name = names[b]
        bn.width = sz * 0.35; bn.height = sz * 0.35
        bn.boneEnable = false
        bn.transform = tm
        if wireBones then (
            -- yellow bones, the usual look of imported game skeletons: a tiny Bone object at each joint, and
            -- 3ds Max's link display drawing the yellow wire shape from each joint to its children. Skin binds
            -- to these Bone objects directly. Bones with no children stay a little larger so they still show.
            local leaf = true
            for c = 1 to nb where parentIdx[c] == b - 1 do (leaf = false; exit)
            local tiny = if leaf then sz * 0.3 else sz * 0.05
            bn.length = tiny; bn.width = tiny * 0.5; bn.height = tiny * 0.5
            bn.sidefins = false; bn.frontfin = false; bn.backfin = false
            bn.wirecolor = color 255 255 0
            bn.showLinks = true
        ) else bn.wirecolor = color 122 82 209
        append bones bn
    )
    for b = 1 to nb do bones[b].parent = (if parentIdx[b] >= 0 then bones[parentIdx[b] + 1] else parentNode)
    bones
)

fn CodeK_ApplySkin obj md bones vmap = (
    select obj
    max modify mode
    local sk = Skin()
    addModifier obj sk
    modPanel.setCurrentObject sk
    local skinNodes = bones
    for i = 1 to skinNodes.count do skinOps.addBone sk skinNodes[i] (if i == skinNodes.count then 1 else 0)
    -- map Skin bone id -> our bone index (bone names are unique within a rig)
    local idOf = #()
    for i = 1 to skinOps.GetNumberBones sk do (
        local nm = skinOps.GetBoneName sk i 1
        for b = 1 to skinNodes.count where skinNodes[b].name == nm and idOf[b] == undefined do (idOf[b] = i; exit)
    )
    -- Skin only knows its vertex count once the stack has been evaluated (not under 'redraw off')
    classOf obj
    forceCompleteRedraw()
    local VB = md.VertBones
    local VW = md.VertWeights
    local wpv = md.WeightsPerVertex
    local nv = vmap.count
    local skv = skinOps.GetNumberVertices sk
    if skv != nv do format "Code K-On!: % has % vertices in Skin, % in the weight list\n" obj.name skv nv
    nv = amin #(nv, skv)
    for v = 1 to nv do (
        local ids = #(); local ws = #()
        local src = vmap[v]
        for k = 0 to wpv - 1 do (
            local bi = VB[(src - 1) * wpv + 1 + k]
            local w = VW[(src - 1) * wpv + 1 + k]
            if bi >= 0 and w > 0 do (append ids idOf[bi + 1]; append ws w)
        )
        if ids.count > 0 do skinOps.ReplaceVertexWeights sk v ids ws
    )
    sk
)

fn CodeK_KeyClips sc clipIdx = (
    -- clipIdx: 1-based indices into the first skinned mesh's clip list
    if CodeK_LastBones.count == 0 do (messageBox "Import a level with a skeleton first." title:"Code K-On!"; return 0)
    frameRate = 30
    local t = 0
    local nt = undefined
    try (nt = notetrack "Code K-On! clips"; addNoteTrack rootNode nt) catch ()
    local md0 = sc.Meshes[CodeK_LastBones[1][1] + 1]
    with animate on (
        for ci in clipIdx do (
            local nf = md0.ClipFrames[ci]
            for f = 0 to nf - 1 do (
                at time (t + f) (
                    for entry in CodeK_LastBones do (
                        local pose = sc.ClipPose entry[1] (ci - 1) f
                        local bones = entry[2]
                        for b = 1 to bones.count do bones[b].transform = CodeK_M3 pose b
                    )
                )
            )
            if nt != undefined do try ((addNewNoteKey nt.keys t).value = md0.ClipNames[ci]) catch ()
            t += nf
        )
    )
    animationRange = interval 0 (amax #(1, t - 1))
    t
)

fn CodeK_BuildMesh md mat parentNode doColors doNormals faceSel:undefined suffix:"" = (
    -- faceSel: 1-based face indices to build (undefined = all). Returns #(node, vmap, cornerNormals):
    -- vmap[i] is the 1-based source vertex of the node's geometry vertex i (for skin weights).
    -- Geometry vertices are welded where the game only split them for UV seams (same position and
    -- normal), so 3ds Max smooths across seams; UVs and colours keep one map vertex per source vertex.
    local P = md.Positions
    local nvAll = P.count / 3
    local Fc = md.Faces
    local FM = md.FaceMats
    local UV = md.UVs
    local C = md.Colors
    local NA = md.Normals
    local weld = CodeK_Factory.WeldMap md          -- 0-based representative per source vertex
    local hasN = doNormals and NA.count == P.count
    if faceSel == undefined do faceSel = for f = 1 to (Fc.count / 3) collect f
    local geoOf = #(); geoOf[nvAll] = 0
    local mapOf = #(); mapOf[nvAll] = 0
    local vmap = #(); local mapSrc = #()
    local faces = #(); local mfaces = #(); local mids = #(); local cornerN = #()
    for fi in faceSel do (
        local fv = [0, 0, 0]; local mv = [0, 0, 0]
        for k = 1 to 3 do (
            local sv = Fc[fi*3-3+k] + 1
            local gv = weld[sv] + 1
            if geoOf[gv] == undefined or geoOf[gv] == 0 do (append vmap gv; geoOf[gv] = vmap.count)
            if mapOf[sv] == undefined or mapOf[sv] == 0 do (append mapSrc sv; mapOf[sv] = mapSrc.count)
            fv[k] = geoOf[gv]; mv[k] = mapOf[sv]
            if hasN do append cornerN [NA[sv*3-2], NA[sv*3-1], NA[sv*3]]
        )
        append faces fv; append mfaces mv
        append mids (FM[fi] + 1)
    )
    local nv = vmap.count
    local nm = mapSrc.count
    local nf = faces.count
    local verts = for i in vmap collect [P[i*3-2], P[i*3-1], P[i*3]]
    local m = mesh vertices:verts faces:faces materialIDs:mids
    m.name = md.Name + suffix
    -- UV channel 1
    meshop.setMapSupport m 1 true
    meshop.setNumMapVerts m 1 nm
    for i = 1 to nm do (local sv = mapSrc[i]; meshop.setMapVert m 1 i [UV[sv*2-1], UV[sv*2], 0])
    for f = 1 to nf do meshop.setMapFace m 1 f mfaces[f]
    if doColors do (
        meshop.setMapSupport m 0 true
        meshop.setNumMapVerts m 0 nm
        meshop.setMapSupport m -2 true
        meshop.setNumMapVerts m -2 nm
        for i = 1 to nm do (
            local sv = mapSrc[i]
            meshop.setMapVert m 0 i [C[sv*4-3] / 255.0, C[sv*4-2] / 255.0, C[sv*4-1] / 255.0]
            local a = C[sv*4] / 255.0
            meshop.setMapVert m -2 i [a, a, a]
        )
        for f = 1 to nf do (
            meshop.setMapFace m 0 f mfaces[f]
            meshop.setMapFace m -2 f mfaces[f]
        )
    )
    for f = 1 to nf do setFaceSmoothGroup m f 1
    update m
    m.material = CodeK_ObjectMaterial mat mids m.name
    m.parent = parentNode
    setUserProp m "codek_kind" md.Kind
    setUserProp m "codek_source" md.Source
    #(m, vmap, (if hasN then cornerN else undefined))
)

fn CodeK_SplitFaces md splitMode = (
    -- splitMode 1 = off, 2 = by material, 3 = by triangle set (the game's draw batches).
    -- Returns #(#(suffix, faceIndices), ...); a single entry means no split.
    local nf = md.Faces.count / 3
    if splitMode == 1 or nf == 0 do return #(#("", undefined))
    local faceKeys = if splitMode == 2 then md.FaceMats else md.FaceSets
    if faceKeys.count != nf do return #(#("", undefined))
    local ids = #(); local lists = #()
    for f = 1 to nf do (
        local k = faceKeys[f]
        local j = findItem ids k
        if j == 0 do (append ids k; append lists #(); j = ids.count)
        append lists[j] f
    )
    if ids.count < 2 do return #(#("", undefined))
    local tag = if splitMode == 2 then "_mat" else "_set"
    for j = 1 to ids.count collect #(tag + (formattedPrint ids[j] format:"02d"), lists[j])
)

fn CodeK_ImportChunks sc root unitScale doStao doSona doVox doLigt doEngd = (
    -- level chunks besides MWLD / DYNO. LIGT and STAO positions are stored as read: how they map onto the
    -- world is not solved yet, so nothing is placed by guesswork (lights stand in a row, prototypes at the root)
    local made = #()
    local names = sc.SonaNames
    if doSona do (
        local txt = ""
        for i = 1 to names.count do txt += (if i > 1 then ";" else "") + names[i]
        setUserProp root "codek_sona" txt
        format "Code K-On!: SONA (% names): %\n" names.count txt
    )
    local sc5 = sc.StaoCounts
    if doStao and sc5.count == 5 and sc5[4] > 0 do (
        setUserProp root "codek_stao" ("faces " + sc5[1] as string + ", vertices " + sc5[2] as string + ", prototypes " + sc5[4] as string + ", instances " + sc5[5] as string)
        local grp = Dummy name:"STAO_prototypes" boxsize:([1,1,1] * 0.2 * unitScale)
        grp.parent = root
        append made grp
        for i = 1 to sc5[4] do (
            local nm = if doSona and i <= names.count then names[i] else ("STAO_proto_" + (formattedPrint (i - 1) format:"02d"))
            local pt = Point name:nm size:(0.1 * unitScale) box:true cross:false centermarker:false
            pt.parent = grp; pt.wirecolor = color 255 150 0; pt.renderable = false
            setUserProp pt "codek_stao_prototype" (i - 1)
            setUserProp pt "codek_note" "STAO prototype; its geometry and placement are not decoded yet"
            append made pt
        )
    )
    if doVox do (
        local vh = sc.VoxHeader
        if vh.count == 4 do setUserProp root "codek_vox1" (vh[1] as string + "," + vh[2] as string + "," + vh[3] as string + "," + vh[4] as string)
    )
    local lc = sc.LightColors
    local lp = sc.LightRaw
    if doLigt and lc.count >= 4 do (
        local grp = Dummy name:"LIGT_lights" boxsize:([1,1,1] * 0.2 * unitScale)
        grp.parent = root
        append made grp
        for i = 1 to lc.count / 4 do (
            local o = (i - 1) * 4
            local lt = Omnilight name:("LIGT_light_" + (formattedPrint (i - 1) format:"02d")) rgb:(color lc[o+1] lc[o+2] lc[o+3])
            lt.on = false                          -- off until placement is known; switch on to use the colour
            lt.parent = grp
            lt.pos = grp.pos + [(i - 1) * 0.5 * unitScale, 0, 0]
            setUserProp lt "codek_alpha" lc[o+4]
            setUserProp lt "codek_raw_position" (lp[(i-1)*3+1] as string + "," + lp[(i-1)*3+2] as string + "," + lp[(i-1)*3+3] as string)
            append made lt
        )
    )
    local ec = sc.EngdColor
    if doEngd and ec.count == 4 do (
        ambientColor = color ec[1] ec[2] ec[3]
        setUserProp root "codek_engd" (ec[1] as string + "," + ec[2] as string + "," + ec[3] as string + "," + ec[4] as string)
        format "Code K-On!: ENGD colour % set as the scene ambient colour\n" ambientColor
    )
    made
)

fn CodeK_Import levelPath tinPath gfxPath unitScale doWorld doDyn doTex doColors doNormals doSkin:true doCull:true splitMode:2 packs:undefined wireBones:false doStao:false doSona:false doVox:false doLigt:false doEngd:false only:undefined parts:undefined sharedMat:false = (
    -- only: array of 1-based indices into the level's meshes (from CodeK_ListModels); imports just those,
    -- whatever their kind, and skips the extra chunks (STAO / SONA / LIGT / ENGD)
    -- parts: K-On! packs only, array of "pack index:model name" (from CodeK_ListPackModels); the picked models still share one rig
    local fac = CodeK_Init()
    if fac == undefined do return undefined
    -- packs: array of K-On! (Ninja FMDX) .bin paths loaded together as one character
    if packs != undefined do levelPath = packs[1]
    local folder = getFilenamePath levelPath
    local levelName = if packs == undefined then getFilenameFile levelPath else (
        local nm = getFilenameFile packs[1]
        for i = 2 to packs.count do nm += "_" + (getFilenameFile packs[i])
        nm
    )
    local texDir = if doTex then (folder + levelName + "_textures\\") else ""
    local t0 = timeStamp()
    local sc = if packs == undefined then (fac.Load levelPath tinPath gfxPath texDir unitScale) else if parts != undefined then (fac.LoadPackParts packs parts texDir unitScale) else (fac.LoadPacks packs texDir unitScale)
    local mat = CodeK_MakeMaterial sc levelName doCull:doCull
    CodeK_SharedMaterial = sharedMat
    -- the level's root is a bone too (L100_GCN), styled like the rig bones; models and rigs hang under it
    local root = BoneSys.createBone [0, 0, 0] [0.06 * unitScale, 0, 0] [0, 0, 1]
    root.name = levelName + (if packs == undefined then ("_" + (toUpper (substring (getFilenameType levelPath) 2 -1))) else "")
    root.boneEnable = false
    root.sidefins = false; root.frontfin = false; root.backfin = false
    if wireBones then (
        root.length = 0.06 * unitScale * 0.3; root.width = root.length * 0.5; root.height = root.length * 0.5
        root.wirecolor = color 255 255 0; root.showLinks = true
    ) else (
        root.width = 0.06 * unitScale * 0.35; root.height = root.width; root.wirecolor = color 122 82 209
    )
    CodeK_LastRoot = root
    local exportIdx = #()
    setUserProp root "codek_platform" sc.Platform
    setUserProp root "codek_chunks" sc.Log
    local made = #()
    CodeK_LastScene = sc
    CodeK_LastBones = #()
    local skinJobs = #()
    local normalJobs = #()
    local boneSets = #()                       -- per mesh index: its bones (meshes on a shared rig reuse them)
    with redraw off (
        for mi = 1 to sc.Meshes.count do (
            local md = sc.Meshes[mi]
            local wanted = if only != undefined then (findItem only mi) > 0 else ((md.Kind == "world" and doWorld) or (md.Kind == "dynamic" and doDyn) or (md.Kind == "collision" and doVox))
            if wanted do (
                if md.Kind != "collision" and not md.Hidden and md.FaceCount > 0 do append exportIdx (mi - 1)
                local pieces = #()
                for part in (CodeK_SplitFaces md splitMode) do (
                    local built = CodeK_BuildMesh md mat root doColors doNormals faceSel:part[2] suffix:part[1]
                    local obj = built[1]
                    if built[3] != undefined do append normalJobs #(obj, built[3])
                    obj.backfacecull = doCull
                    if md.Kind == "collision" do (        -- VOX1 / collision: see-through, never rendered
                        obj.material = undefined; obj.wirecolor = color 0 180 255
                        obj.xray = true; obj.renderable = false; obj.backfacecull = false
                    )
                    if md.Hidden do setUserProp obj "codek_hidden" true   -- alternate face expressions: hidden after skinning
                    append made obj
                    append pieces built
                )
                if md.BoneCount > 0 and doSkin do (
                    local shared = md.ShareSkinOf
                    local bones = if shared >= 0 and boneSets[shared + 1] != undefined then boneSets[shared + 1] else (
                        local bs = CodeK_BuildBones md root unitScale wireBones:wireBones
                        append CodeK_LastBones #(mi - 1, bs)
                        bs
                    )
                    boneSets[mi] = bones
                    for built in pieces do append skinJobs #(built[1], md, bones, built[2])   -- skinned after redraw is back on
                )
            )
        )
    )
    -- one object failing must not stop the import: report it in the Listener and carry on
    local failed = #()
    for j in normalJobs do (                       -- before Skin: Edit_Normals is collapsed
        try (CodeK_ApplyNormals j[1] j[2])
        catch (append failed (j[1].name + " (normals): " + getCurrentException()); try (collapseStack j[1]) catch ())
    )
    for j in skinJobs do (
        try (CodeK_ApplySkin j[1] j[2] j[3] j[4])
        catch (append failed (j[1].name + " (skin): " + getCurrentException()))
    )
    if failed.count > 0 do (
        for f in failed do format "Code K-On!: %\n" f
        messageBox ("Imported, but " + failed.count as string + " step(s) failed (all listed in the MAXScript Listener, F11). First one:\n\n" + failed[1]) title:"Code K-On!"
    )
    if exportIdx.count > 0 do append CodeK_ExportSets #(sc, exportIdx, root, unitScale)
    if packs == undefined and only == undefined do join made (CodeK_ImportChunks sc root unitScale doStao doSona doVox doLigt doEngd)
    if only == undefined do for obj in made where getUserProp obj "codek_hidden" == true do hide obj   -- picked models stay visible
    select made
    max zoomext sel all
    format "Code K-On!: % meshes, % textures from % in % ms (chunks: %)\n" made.count sc.Textures.count levelPath (timeStamp() - t0) sc.Log
    made
)

fn CodeK_ListModels levelPath unitScale = (
    -- the level's meshes without textures: #(#(label, ...), #(1-based index, ...))
    local fac = CodeK_Init()
    if fac == undefined do return #(#(), #())
    local sc = fac.Load levelPath "" "" "" unitScale
    local labels = #(), idx = #()
    for mi = 1 to sc.Meshes.count do (
        local md = sc.Meshes[mi]
        local kind = case md.Kind of ("world": "world"; "dynamic": "object"; "collision": "collision"; default: md.Kind)
        local lab = md.Name + "  (" + kind + ", " + ((md.Faces.count / 3) as string) + " tris"
        if md.BoneCount > 0 do lab += ", " + (md.BoneCount as string) + " bones"
        if md.ClipNames.count > 0 do lab += ", " + (md.ClipNames.count as string) + " clips"
        append labels (lab + ")"); append idx mi
    )
    #(labels, idx)
)

fn CodeK_PickPacks = (
    -- multi-select file dialog (MaxScript's getOpenFileName takes one file)
    local dlg = dotNetObject "System.Windows.Forms.OpenFileDialog"
    dlg.Title = "K-On! character packs"
    dlg.Filter = "K-On! packs (*.bin)|*.bin|All files (*.*)|*.*"
    dlg.Multiselect = true
    if ((dlg.ShowDialog()).ToString()) == "OK" then (for f in dlg.FileNames collect f) else #()
)

fn CodeK_IsFullCharacter p = (
    local nm = toLower (getFilenameFile p)
    (matchPattern nm pattern:"*_body*") or (matchPattern nm pattern:"*_std*")
)

fn CodeK_MatchingHair p = (
    -- chr_MU_body05.bin -> the first chr_MU_hair*.bin next to it
    local parts = filterString (getFilenameFile p) "_"
    if parts.count < 3 do return undefined
    local hairs = getFiles ((getFilenamePath p) + parts[1] + "_" + parts[2] + "_hair*.bin")
    if hairs.count > 0 then hairs[1] else undefined
)

fn CodeK_PackGroups packList combine = (
    -- combine: body/std + hair (and other parts) become one character on one rig; two full characters
    -- (body or std packs) cannot share a rig, so those are imported side by side instead
    local fulls = for p in packList where CodeK_IsFullCharacter p collect p
    if combine and packList.count > 1 and fulls.count <= 1 then #(packList) else (
        if combine and fulls.count > 1 do format "Code K-On!: % full characters selected; importing each pack separately\n" fulls.count
        for p in packList collect #(p)
    )
)

fn CodeK_ListPackModels packList combine unitScale = (
    -- the models stored in the packs, grouped as CodeK_ImportPacks would import them:
    -- #(#(label, ...), #(#(group, "pack index:model name"), ...))
    local fac = CodeK_Init()
    if fac == undefined do return #(#(), #())
    local groups = CodeK_PackGroups packList combine
    local labels = #(), idx = #()
    for gi = 1 to groups.count do (
        for line in (fac.ListPackParts groups[gi]) do (
            local f = filterString line "\t"         -- pack index, model name, triangles, bones
            local pk = f[1] as integer
            local lab = (getFilenameFile groups[gi][pk + 1]) + ": " + f[2] + "  (" + f[3] + " tris"
            if f[4] != "0" do lab += ", " + f[4] + " bones"
            append labels (lab + ")"); append idx #(gi, f[1] + ":" + f[2])
        )
    )
    #(labels, idx)
)

fn CodeK_ImportPacks packList combine unitScale doTex doColors doNormals doSkin doCull splitMode wireBones:false only:undefined sharedMat:false = (
    -- only: array of #(group, "pack index:model name") from CodeK_ListPackModels; imports just those parts
    local groups = CodeK_PackGroups packList combine
    local made = #()
    local x = 0.0
    for gi = 1 to groups.count do (
        local g = groups[gi]
        local sel = if only == undefined then undefined else (for e in only where e[1] == gi collect e[2])
        if sel != undefined and sel.count == 0 do continue
        local objs = CodeK_Import g[1] "" "" unitScale true true doTex doColors doNormals doSkin:doSkin doCull:doCull splitMode:splitMode packs:g wireBones:wireBones parts:sel sharedMat:sharedMat
        if objs != undefined and objs.count > 0 do (
            local root = objs[1].parent
            if root != undefined and groups.count > 1 do root.pos.x = x
            x += 1.0 * unitScale                         -- one metre apart
            join made objs
        )
    )
    select made
    if made.count > 0 do max zoomext sel all
    made
)

fn CodeK_ImportCamData camPath dataPath unitScale = (
    -- CAM.BIN cameras and DATA.BIN entities. Both use one coordinate space (metres) of a level that is not
    -- L1/L2/L14, so they come in under their own root at that space's origin, not aligned with a level mesh.
    -- View directions use an assumed yaw/pitch convention (yaw about up from +Z, pitch down).
    local fac = CodeK_Init()
    if fac == undefined do return #()
    local made = #()
    local root = Dummy name:"CAM_DATA (own coordinate space)" boxsize:([1,1,1] * 0.5 * unitScale)
    append made root
    fn toMax p unitScale = [p[1], -p[3], p[2]] * unitScale
    if camPath != "" and doesFileExist camPath do (
        local c = fac.LoadCam camPath
        local zones = #()
        for i = 1 to c.count / 10 do (
            local o = (i - 1) * 10
            local zone = c[o+1] as integer
            local zi = findItem (for z in zones collect z[1]) zone
            if zi == 0 do (
                local zd = Dummy name:("CAM_zone_" + (formattedPrint zone format:"02d")) boxsize:([1,1,1] * 0.3 * unitScale)
                zd.parent = root; append zones #(zone, zd); append made zd; zi = zones.count
            )
            local pos = toMax #(c[o+3], c[o+4], c[o+5]) unitScale
            local yaw = c[o+6], pitch = c[o+7]
            local f = [sin yaw * cos pitch, -(cos yaw * cos pitch), -(sin pitch)]   -- game forward (x, y, z) -> Max (x, -z, y)
            local zax = normalize (-f)
            local xax = if abs zax.z > 0.99 then [1,0,0] else normalize (cross [0,0,1] zax)
            local yax = cross zax xax
            local cam = Freecamera name:("CAM_" + (formattedPrint (i - 1) format:"03d")) fov:(radToDeg c[o+9])
            cam.transform = matrix3 xax yax zax pos
            cam.parent = zones[zi][2]
            cam.wirecolor = if c[o+2] > 0 then color 255 80 80 else color 255 200 40
            setUserProp cam "codek_zone" zone
            setUserProp cam "codek_special" (c[o+2] > 0)
            setUserProp cam "codek_yaw_pitch" (yaw as string + "," + pitch as string)
            setUserProp cam "codek_zoom" c[o+8]
            setUserProp cam "codek_speed" c[o+10]
            append made cam
        )
        format "Code K-On!: % cameras in % zones from %\n" (c.count / 10) zones.count camPath
    )
    if dataPath != "" and doesFileExist dataPath do (
        local d = fac.LoadDataBin dataPath
        local secs = #()
        local kindCol = #(color 230 80 80, color 230 160 60, color 220 210 70, color 120 200 80, color 60 190 170, color 70 150 230, color 120 100 230, color 200 90 210)
        -- 14 values per entity: section, kind, position x3, rotation rows (game axes) x9
        fn conv v = [v[1], -v[3], v[2]]
        for i = 1 to d.count / 14 do (
            local o = (i - 1) * 14
            local sec = d[o+1] as integer, kind = d[o+2] as integer
            local si = findItem (for x in secs collect x[1]) sec
            if si == 0 do (
                local sd = Dummy name:("DATA_section_" + (formattedPrint sec format:"02d")) boxsize:([1,1,1] * 0.3 * unitScale)
                sd.parent = root; append secs #(sec, sd); append made sd; si = secs.count
            )
            local pt = Point name:("DATA_s" + (formattedPrint sec format:"02d") + "_k" + kind as string + "_" + (formattedPrint (i - 1) format:"03d")) size:(0.5 * unitScale) box:true cross:true
            -- game rotation R (row vectors) to Max axes: rows conv(R0), -conv(R2), conv(R1)
            local r0 = conv [d[o+6], d[o+7], d[o+8]], r1 = conv [d[o+9], d[o+10], d[o+11]], r2 = conv [d[o+12], d[o+13], d[o+14]]
            pt.transform = matrix3 r0 (-r2) r1 (toMax #(d[o+3], d[o+4], d[o+5]) unitScale)
            pt.parent = secs[si][2]; pt.wirecolor = kindCol[(mod kind 8) as integer + 1]
            setUserProp pt "codek_kind" kind
            append made pt
        )
        format "Code K-On!: % entities in % sections from %\n" (d.count / 14) secs.count dataPath
    )
    select made
    max zoomext sel all
    made
)

try (destroyDialog CodeK_ImporterRollout) catch ()           -- older versions opened a plain dialog
try (closeRolloutFloater CodeK_ImporterFloater) catch ()
-- ------------------------------------------------------------------ export
-- glTF / GLB / SMD are written by CodeKLib from the game data of the last import (the same files as the Model Editor
-- and Extract.bat); FBX / DAE go through 3ds Max's own exporters on the imported hierarchy, so they carry whatever is
-- in the scene now (edits, keyed clips).
fn CodeK_FindExporter pats = (
    for c in exporterPlugin.classes do for p in pats where matchPattern (c as string) pattern:p do return c
    undefined
)
fn CodeK_Descendants n = (
    local out = #(n)
    for c in n.children do join out (CodeK_Descendants c)
    out
)
fn CodeK_SafeName s = (
    local bad = "\\/:*?\"<>|"
    local o = ""
    for i = 1 to s.count do o += if findString bad s[i] != undefined then "_" else s[i]
    o
)
fn CodeK_Export folder fmts cull:true = (
    -- fmts: array of #gltf #glb #fbx #dae #smd. One file set per imported level / pack group, named after its root bone.
    local sets = for e in CodeK_ExportSets where e[3] != undefined and not isDeleted e[3] collect e
    if sets.count == 0 do (messageBox "Import a level or K-On! pack first: the export writes what the last import brought in." title:"Code K-On!"; return #())
    makeDir folder all:true
    local fac = CodeK_Init()
    local done = #(), failed = #()
    local oldSel = selection as array
    for e in sets do (
        local stem = folder + "\\" + (CodeK_SafeName e[3].name)
        local idx = dotNetObject "System.Int32[]" e[2].count
        for i = 1 to e[2].count do idx.SetValue e[2][i] (i - 1)
        for f in fmts do (
            try (
                case f of (
                    #glb:  append done (fac.ExportGltf e[1] idx (stem + ".glb") true e[4] cull)
                    #gltf: append done (fac.ExportGltf e[1] idx (stem + ".gltf") false e[4] cull)
                    #smd:  append done (fac.ExportSmd e[1] idx (stem + ".smd") e[4])
                    default: (
                        local ext = if f == #fbx then ".fbx" else ".dae"
                        local cls = if f == #fbx then (CodeK_FindExporter #("FBXEXP*")) else (CodeK_FindExporter #("*COLLADA*", "*DAE*"))
                        if cls == undefined and f == #dae do cls = CodeK_FindExporter #("FBXEXP*")   -- the FBX plug-in also writes Collada
                        if f == #fbx or (cls != undefined and matchPattern (cls as string) pattern:"FBXEXP*") do (
                            try (
                                FBXExporterSetParam "ResetExport"
                                FBXExporterSetParam "Animation" true
                                FBXExporterSetParam "Skin" true
                                FBXExporterSetParam "Shape" true
                                FBXExporterSetParam "EmbedTextures" (f == #fbx)
                                FBXExporterSetParam "UpAxis" "Y"
                                FBXExporterSetParam "ConvertUnit" "m"
                                FBXExporterSetParam "ScaleFactor" (1.0 / e[4])
                                if f == #dae do FBXExporterSetParam "FileVersion" "FBX201400"
                            ) catch ()
                        )
                        local objs = for n in (CodeK_Descendants e[3]) where not isDeleted n collect n
                        local hid = for n in objs where n.isHidden collect n
                        unhide hid                                      -- alternate faces go along, hidden again below
                        select objs
                        local ok = if cls != undefined then (exportFile (stem + ext) #noPrompt selectedOnly:true using:cls) else (exportFile (stem + ext) #noPrompt selectedOnly:true)
                        hide hid
                        if ok == false or not doesFileExist (stem + ext) then append failed (stem + ext + ": the 3ds Max exporter did not write the file" + (if cls == undefined then " (no " + ext + " exporter installed)" else ""))
                        else append done (stem + ext)
                    )
                )
            ) catch (append failed (stem + " " + f as string + ": " + getCurrentException()))
        )
    )
    if oldSel.count > 0 then select oldSel else clearSelection()
    for d in done do format "Code K-On! export: %\n" d
    for d in failed do format "Code K-On! export failed: %\n" d
    #(done, failed)
)

rollout CodeK_ImporterRollout "Code K-On! Importer" width:330 (
    local modelIdx = #(), modelsFor = ""
    local lyFiles = #()
    local packModelIdx = #(), packModelsFor = ""
    group "Code Lyoko levels" (
        edittext edLyFolder "Folder" width:250 across:2
        button btnLyFolder "..." width:24 offset:[42,0] tooltip:"Pick the folder with the game's level files (subfolders are searched too)"
        multiListBox lbLevels "" height:8
        button btnLyScan "Scan folder" width:96 across:3
        button btnLyUse "Use in Files" width:96 tooltip:"Put the selected level (and its tin/gfx) in the Files fields below and list its models. Double-click a level does the same."
        button btnLyImport "Import selected" width:96 tooltip:"Import each selected level with the Options below, side by side"
    )
    group "Files" (
        edittext edLevel "Level" width:250 across:2
        button btnLevel "..." width:24 offset:[42,0]
        edittext edTin "TIN" width:250 across:2
        button btnTin "..." width:24 offset:[42,0]
        edittext edGfx "GFX" width:250 across:2
        button btnGfx "..." width:24 offset:[42,0]
    )
    group "Options" (
        spinner spScale "Units per metre" range:[0.001, 100000, 100] type:#float
        checkbox chkWorld "MWLD world mesh" checked:true across:2
        checkbox chkDyn "DYNO objects" checked:true
        checkbox chkStao "STAO scenery prototypes" checked:false across:2 tooltip:"One marker per static-object prototype (geometry and placement not decoded yet)"
        checkbox chkSona "SONA names" checked:false tooltip:"Prototype names: label the STAO markers and are stored on the level root"
        checkbox chkVox "VOX1 collision" checked:false across:2 tooltip:"Collision-only faces as a see-through, non-rendering mesh; the VOX1 grid header is stored on the level root"
        checkbox chkLigt "LIGT lights" checked:false tooltip:"Omni lights with the game's colours, switched off and lined up (positions not decoded yet)"
        checkbox chkEngd "ENGD ambient colour" checked:false tooltip:"Sets the scene's ambient colour to the level's ENGD colour"
        checkbox chkTex "Decode textures" checked:true across:2
        checkbox chkCol "Vertex colours" checked:true
        checkbox chkNrm "Explicit game normals" checked:true tooltip:"On (default): locks the game's normals with Edit_Normals. Off: seams are welded and 3ds Max smooths the mesh itself, which follows Skin deformation more closely on animated characters" across:2
        checkbox chkSkin "Bones + Skin" checked:true across:2
        checkbox chkWireBones "Yellow wire bones" checked:true tooltip:"Small yellow Bone objects with 3ds Max link display on, so the skeleton draws as yellow wire shapes from joint to joint; off = standard purple Bone objects. Skin binds to the bones directly either way."
        checkbox chkCull "Backface culling" checked:true tooltip:"Draw only front faces, as the games do (materials single-sided, viewport culling on)"
        checkbox chkSharedMat "One Multi/Sub material for the whole level" checked:false tooltip:"Off: each object gets its own material (the game material itself, or a Multi/Sub of only the materials it uses). On: every object shares one Multi/Sub holding all the level's materials."
        dropdownlist ddSplit "Split objects" items:#("Off (one object per mesh)", "By material", "By triangle set (game draw batches)") selection:2 tooltip:"Break each mesh into one object per material, or per triangle set (world group, display list, mesh set)"
    )
    group "Models in this level" (
        multiListBox lbModels "" height:8
        button btnListModels "List models" width:96 across:3
        button btnModelsAll "Select all" width:96
        button btnModelsNone "Select none" width:96
        checkbox chkOnly "Import only the selected models" checked:false tooltip:"Import just the models picked in this list (any kind; MWLD / DYNO / VOX1 checkboxes are ignored, STAO / SONA / LIGT / ENGD are skipped). Double-click a model to import only that one."
    )
    button btnImport "Import" width:300 height:30
    group "Cameras and entities (CAM.BIN / DATA.BIN)" (
        edittext edCam "CAM" width:250 across:2
        button btnCam "..." width:24 offset:[42,0]
        edittext edData "DATA" width:250 across:2
        button btnData "..." width:24 offset:[42,0]
        button btnImportCam "Import cameras / entities (own coordinate space)" width:300 height:24
    )
    group "K-On! character packs (.bin)" (
        listbox lbPacks "" height:5
        button btnPackAdd "Add packs..." width:96 across:3
        button btnPackHair "Add matching hair" width:96
        button btnPackRemove "Remove" width:96
        checkbox chkCombine "Combine into one character (body/std + hair)" checked:true across:2
        button btnPackClear "Clear list" width:70 align:#right
        multiListBox lbPackModels "Parts" height:7
        button btnPackList "List parts" width:96 across:3
        button btnPackModelsAll "Select all" width:96
        button btnPackModelsNone "Select none" width:96
        checkbox chkPackOnly "Import only the selected parts" checked:false tooltip:"Import just the models picked in this list (body, hands, face/head, hair, instrument); picked parts from one character still share one rig. Double-click a part to import only that one."
        button btnImportPacks "Import K-On! packs" width:300 height:26
    )
    group "Animation clips" (
        checkbox chkAnimAll "Import animations: key every clip on import" checked:false tooltip:"Code Lyoko levels: after the import, every clip of the level's rigs is keyed on the timeline back to back at 30 fps, with a note key naming each clip. Off: pick clips below and press Key selected."
        multiListBox lbClips "" height:12
        button btnAll "Select all" width:96 across:3
        button btnNone "Select none" width:96
        button btnKey "Key selected" width:96
        label lblClips "Import a level with a skeleton to list its clips." align:#left
    )
    group "Export (last import)" (
        checkbox chkExGlb "GLB" checked:true across:5 tooltip:"glTF binary with textures, skins and every clip as an animation"
        checkbox chkExGltf "glTF" checked:false tooltip:"glTF + .bin + textures folder"
        checkbox chkExFbx "FBX" checked:true tooltip:"3ds Max's FBX exporter on the imported objects and bones (key clips first to include animation)"
        checkbox chkExDae "DAE" checked:false tooltip:"Collada through 3ds Max's exporter (OpenCOLLADA or the FBX plug-in)"
        checkbox chkExSmd "SMD" checked:false tooltip:"Source SMD: reference model plus one file per clip"
        edittext edExFolder "Folder" text:"" width:240 across:2
        button btnExFolder "..." width:30 align:#right offset:[0, -2]
        button btnExport "Export" width:300 height:26
        label lblExport "GLB / glTF / SMD are written from the game data, FBX / DAE from the scene." align:#left
    )

    fn autoFill p = (
        local folder = getFilenamePath p
        local nm = getFilenameFile p
        if (toLower (getFilenameType p)) == ".bin" do (   -- Ninja FMDX packs carry their own textures; TIN/GFX may hold extra packs (hair)
            edTin.text = ""; edGfx.text = ""
            local m = (filterString nm "_")
            if m.count >= 3 and (matchPattern m[m.count] pattern:"body*") do (
                local hairs = getFiles (folder + m[1] + "_" + m[2] + "_hair*.bin")
                if hairs.count > 0 do edTin.text = hairs[1]
            )
            return ok
        )
        edTin.text = CodeK_FindCompanion folder nm "tin.pc"
        edGfx.text = CodeK_FindCompanion folder nm "gfx.pc"
    )
    on btnLevel pressed do (
        local p = getOpenFileName caption:"Code K-On! level" types:"Levels and character packs (*.pc;*.psp;*.gcn;*.bin)|*.pc;*.psp;*.gcn;*.bin|All files (*.*)|*.*"
        if p != undefined do (edLevel.text = p; autoFill p; lbModels.items = #(); modelIdx = #(); modelsFor = "")
    )
    on btnTin pressed do (
        local p = getOpenFileName caption:"Texture directory (...tin.pc), or an extra character pack (hair .bin)" types:"All files (*.*)|*.*"
        if p != undefined do edTin.text = p
    )
    on btnGfx pressed do (
        local p = getOpenFileName caption:"Texture bank (...gfx.pc)" types:"All files (*.*)|*.*"
        if p != undefined do edGfx.text = p
    )
    local packPaths = #()
    fn refreshPacks = (lbPacks.items = for p in packPaths collect (filenameFromPath p); lbPackModels.items = #(); packModelIdx = #(); packModelsFor = "")
    on btnPackAdd pressed do (
        for p in CodeK_PickPacks() where findItem packPaths p == 0 do append packPaths p
        refreshPacks()
    )
    on btnPackHair pressed do (
        for p in (for q in packPaths where CodeK_IsFullCharacter q collect q) do (
            local h = CodeK_MatchingHair p
            if h != undefined and findItem packPaths h == 0 do append packPaths h
        )
        refreshPacks()
    )
    on btnPackRemove pressed do (
        if lbPacks.selection > 0 do (deleteItem packPaths lbPacks.selection; refreshPacks())
    )
    on btnPackClear pressed do (packPaths = #(); refreshPacks())
    fn packKey = ((packPaths as string) + (chkCombine.checked as string))   -- the parts list belongs to this pack list + Combine setting
    fn listPackModels = (
        packModelIdx = #(); packModelsFor = ""; lbPackModels.items = #()
        if packPaths.count == 0 do (messageBox "Add one or more K-On! .bin packs first." title:"Code K-On!"; return false)
        local r = CodeK_ListPackModels packPaths chkCombine.checked spScale.value
        lbPackModels.items = r[1]; packModelIdx = r[2]; packModelsFor = packKey()
        true
    )
    fn runPackImport only:undefined = (
        CodeK_ImportPacks packPaths chkCombine.checked spScale.value chkTex.checked chkCol.checked chkNrm.checked chkSkin.checked chkCull.checked ddSplit.selection wireBones:chkWireBones.checked only:only sharedMat:chkSharedMat.checked
        lbClips.items = #()
        lblClips.text = "K-On! packs carry no animation clips."
    )
    on btnPackList pressed do listPackModels()
    on btnPackModelsAll pressed do lbPackModels.selection = #{1..lbPackModels.items.count}
    on btnPackModelsNone pressed do lbPackModels.selection = #{}
    on chkCombine changed st do (lbPackModels.items = #(); packModelIdx = #(); packModelsFor = "")
    on lbPackModels doubleClicked i do (
        CodeK_ExportSets = #()
        if packModelsFor == packKey() and i <= packModelIdx.count do runPackImport only:#(packModelIdx[i])
    )
    on btnImportPacks pressed do (
        CodeK_ExportSets = #()
        if packPaths.count == 0 then messageBox "Add one or more K-On! .bin packs first." title:"Code K-On!"
        else if chkPackOnly.checked then (
            if packModelsFor != packKey() then (   -- the packs changed since the list was made: list them first
                if listPackModels() do messageBox "Pick the parts to import in the list, then press Import K-On! packs again." title:"Code K-On!"
            ) else (
                local sel = lbPackModels.selection as array
                if sel.count == 0 then messageBox "Pick one or more parts in the list (or turn off \"Import only the selected parts\")." title:"Code K-On!"
                else runPackImport only:(for i in sel collect packModelIdx[i])
            )
        ) else runPackImport()
    )
    on btnCam pressed do (local p = getOpenFileName caption:"Cameras (CAM.BIN)" types:"CAM.BIN|*.bin|All files (*.*)|*.*"; if p != undefined do edCam.text = p)
    on btnData pressed do (local p = getOpenFileName caption:"Entities (DATA.BIN / DATAB.BIN)" types:"DATA.BIN|*.bin|All files (*.*)|*.*"; if p != undefined do edData.text = p)
    on btnImportCam pressed do (
        if edCam.text == "" and edData.text == "" then messageBox "Pick a CAM.BIN and/or a DATA.BIN first." title:"Code K-On!"
        else CodeK_ImportCamData edCam.text edData.text spScale.value
    )
    fn listModels = (
        modelIdx = #(); modelsFor = ""; lbModels.items = #()
        if not doesFileExist edLevel.text do (messageBox "Pick a level file first." title:"Code K-On!"; return false)
        if (toLower (getFilenameType edLevel.text)) == ".bin" do (messageBox "This list is for levels (.gcn / .pc / .psp). For K-On! .bin packs, add them in the K-On! character packs section and use its Parts list." title:"Code K-On!"; return false)
        local r = CodeK_ListModels edLevel.text spScale.value
        lbModels.items = r[1]; modelIdx = r[2]; modelsFor = edLevel.text
        true
    )
    fn runImport only:undefined = (
        if not doesFileExist edLevel.text then messageBox "Pick a level file first." title:"Code K-On!"
        else (
            CodeK_Import edLevel.text edTin.text edGfx.text spScale.value chkWorld.checked chkDyn.checked chkTex.checked chkCol.checked chkNrm.checked doSkin:chkSkin.checked doCull:chkCull.checked splitMode:ddSplit.selection wireBones:chkWireBones.checked doStao:chkStao.checked doSona:chkSona.checked doVox:chkVox.checked doLigt:chkLigt.checked doEngd:chkEngd.checked only:only sharedMat:chkSharedMat.checked
            if CodeK_LastBones.count > 0 then (
                local md0 = CodeK_LastScene.Meshes[CodeK_LastBones[1][1] + 1]
                lbClips.items = for i = 1 to md0.ClipNames.count collect (md0.ClipNames[i] + "  (" + (md0.ClipFrames[i] as string) + " f)")
                lblClips.text = (md0.ClipNames.count as string) + " clips. Keys go on the timeline back to back at 30 fps."
                if chkAnimAll.checked and md0.ClipNames.count > 0 do (
                    lbClips.selection = #{1..md0.ClipNames.count}
                    local n = CodeK_KeyClips CodeK_LastScene (for i = 1 to md0.ClipNames.count collect i)
                    lblClips.text = "Keyed all " + (md0.ClipNames.count as string) + " clips, " + (n as string) + " frames (note track \"Code K-On! clips\" names them)."
                )
            ) else (lbClips.items = #(); lblClips.text = if CodeK_LastScene != undefined and CodeK_LastScene.Platform == 6 and (toLower (getFilenameType edLevel.text)) == ".bin" then "K-On! packs carry no animation clips." else "This level has no skeleton.")
        )
    )
    fn scanLevels = (
        lyFiles = #(); lbLevels.items = #()
        if not doesDirectoryExist edLyFolder.text do (messageBox "Pick the folder with the Code Lyoko level files first." title:"Code K-On!"; return false)
        lyFiles = CodeK_ScanLevels edLyFolder.text
        lbLevels.items = for f in lyFiles collect (CodeK_LevelLabel f)
        if lyFiles.count == 0 do messageBox "No level files (L*.gcn / L*.pc / L*.psp) in that folder or its subfolders." title:"Code K-On!"
        true
    )
    fn useLevel i = (
        local p = lyFiles[i]
        edLevel.text = p; autoFill p
        listModels()
    )
    on btnLyFolder pressed do (
        local d = getSavePath caption:"Folder with the Code Lyoko level files" initialDir:edLyFolder.text
        if d != undefined do (edLyFolder.text = d; scanLevels())
    )
    on btnLyScan pressed do scanLevels()
    on lbLevels doubleClicked i do (if i <= lyFiles.count do useLevel i)
    on btnLyUse pressed do (
        local sel = lbLevels.selection as array
        if sel.count == 0 then messageBox "Select a level in the list." title:"Code K-On!" else useLevel sel[1]
    )
    on btnLyImport pressed do (
        CodeK_ExportSets = #()
        local sel = lbLevels.selection as array
        if sel.count == 0 then messageBox "Select one or more levels in the list." title:"Code K-On!"
        else (
            local x = 0.0
            for i in sel do (
                edLevel.text = lyFiles[i]; autoFill lyFiles[i]
                lbModels.items = #(); modelIdx = #(); modelsFor = ""
                CodeK_LastRoot = undefined
                runImport()                                   -- whole level, with the Options below
                if sel.count > 1 and CodeK_LastRoot != undefined do CodeK_LastRoot.pos.x = x
                x += 2.0 * spScale.value                      -- two metres apart
            )
        )
    )
    on btnListModels pressed do listModels()
    on btnModelsAll pressed do lbModels.selection = #{1..lbModels.items.count}
    on btnModelsNone pressed do lbModels.selection = #{}
    on lbModels doubleClicked i do (
        CodeK_ExportSets = #()
        if modelsFor == edLevel.text and i <= modelIdx.count do runImport only:#(modelIdx[i])
    )
    on btnImport pressed do (
        CodeK_ExportSets = #()
        if chkOnly.checked then (
            if modelsFor != edLevel.text then (   -- the list belongs to another level (or none yet): show this one first
                if listModels() do messageBox "Pick the models to import in the list, then press Import again." title:"Code K-On!"
            ) else (
                local sel = lbModels.selection as array
                if sel.count == 0 then messageBox "Pick one or more models in the list (or turn off \"Import only the selected models\")." title:"Code K-On!"
                else runImport only:(for i in sel collect modelIdx[i])
            )
        ) else runImport()
    )
    on btnExFolder pressed do (
        local d = getSavePath caption:"Export folder" initialDir:(if edExFolder.text != "" then edExFolder.text else (getDir #export))
        if d != undefined do edExFolder.text = d
    )
    on btnExport pressed do (
        local fmts = #()
        if chkExGlb.checked do append fmts #glb
        if chkExGltf.checked do append fmts #gltf
        if chkExFbx.checked do append fmts #fbx
        if chkExDae.checked do append fmts #dae
        if chkExSmd.checked do append fmts #smd
        if fmts.count == 0 then messageBox "Tick at least one format." title:"Code K-On!"
        else (
            if edExFolder.text == "" do edExFolder.text = getDir #export
            local r = CodeK_Export edExFolder.text fmts cull:chkCull.checked
            if r.count == 2 do (
                lblExport.text = "Wrote " + r[1].count as string + " file(s)" + (if r[2].count > 0 then ", " + r[2].count as string + " failed (see Listener)" else "") + "."
                if r[2].count > 0 do messageBox ("Some exports failed:\n\n" + r[2][1]) title:"Code K-On!"
            )
        )
    )
    on btnAll pressed do lbClips.selection = #{1..lbClips.items.count}
    on btnNone pressed do lbClips.selection = #{}
    on btnKey pressed do (
        local sel = lbClips.selection as array
        if sel.count == 0 then messageBox "Select one or more clips." title:"Code K-On!"
        else (
            local n = CodeK_KeyClips CodeK_LastScene sel
            lblClips.text = "Keyed " + (sel.count as string) + " clip(s), " + (n as string) + " frames."
        )
    )
)
-- a rollout floater scrolls (scroll bar, mouse wheel, or drag on an empty spot) when the importer is
-- taller than the window; the window fits the screen and can be resized
(
    local h = amin #(1200, (sysInfo.desktopSize[2] as integer) - 140)
    CodeK_ImporterFloater = newRolloutFloater "Code K-On! Importer" 360 h
    addRollout CodeK_ImporterRollout CodeK_ImporterFloater
)
