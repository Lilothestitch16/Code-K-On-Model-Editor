"""Build app/index.html: the editor with three.js and the fonts inlined (works offline)."""
import base64, re
src = open('../editor/Code_K-On_Model_Editor.html', encoding='utf-8').read()
T = 'node_modules/three/'
for url, path in [('build/three.min.js', 'build/three.min.js'), ('examples/js/controls/OrbitControls.js', 'examples/js/controls/OrbitControls.js'),
                  ('examples/js/controls/TransformControls.js', 'examples/js/controls/TransformControls.js'),
                  ('examples/js/helpers/VertexNormalsHelper.js', 'examples/js/helpers/VertexNormalsHelper.js')]:
    tag = '<script src="https://cdn.jsdelivr.net/npm/three@0.147.0/%s"></script>' % url
    assert tag in src, tag
    js = open(T + path, encoding='utf-8').read().replace('</script', '<\\/script')
    src = src.replace(tag, '<script>\n' + js + '\n</script>', 1)
fonts = [('Chakra Petch', 'chakra-petch', (500, 600, 700)), ('IBM Plex Sans', 'ibm-plex-sans', (400, 500, 600)), ('IBM Plex Mono', 'ibm-plex-mono', (400, 500))]
css = []
for fam, pkg, ws in fonts:
    for w in ws:
        b = base64.b64encode(open('node_modules/@fontsource/%s/files/%s-latin-%d-normal.woff2' % (pkg, pkg, w), 'rb').read()).decode()
        css.append("@font-face{font-family:'%s';font-style:normal;font-weight:%d;font-display:swap;src:url(data:font/woff2;base64,%s) format('woff2')}" % (fam, w, b))
link = re.search(r'<link rel="stylesheet" href="https://fonts.googleapis.com[^>]*>', src).group(0)
src = src.replace(link, '<style>' + ''.join(css) + '</style>', 1)
src = re.sub(r'<link rel="preconnect"[^>]*>', '', src)
assert 'https://' not in re.sub(r'<script>.*?</script>', '', src, flags=re.S).split('<body')[0], 'remote reference left in head'
open('index.html', 'w', encoding='utf-8').write(src)
print('index.html', len(src))
