import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { build } from 'esbuild';

const ROOT = path.dirname(new URL(import.meta.url).pathname);
const DIST = path.join(ROOT, 'dist');
const DIST_OPS = path.join(ROOT, 'dist-ops');
const MAPS = path.join(ROOT, 'internal', 'maps');
for (const d of [DIST, path.join(DIST, 'assets'), DIST_OPS, path.join(DIST_OPS, 'assets'), MAPS]) {
  fs.mkdirSync(d, { recursive: true });
}
// Clear previous builds so stale artifacts never linger.
for (const d of [path.join(DIST, 'assets'), path.join(DIST_OPS, 'assets'), MAPS]) {
  for (const f of fs.readdirSync(d)) fs.rmSync(path.join(d, f));
}

function hashOf(files) {
  const h = crypto.createHash('sha256');
  for (const f of files) h.update(fs.readFileSync(f));
  return h.digest('hex').slice(0, 8);
}

const pubEntry = path.join(ROOT, 'src', 'passenger', 'app.js');
const opsEntry = path.join(ROOT, 'src', 'ops', 'app.js');
const pubSources = [pubEntry, path.join(ROOT, 'src', 'passenger', 'api.js')];
const opsSources = [opsEntry];

const pubBuild = hashOf(pubSources);
const opsBuild = hashOf(opsSources);

const pubAsset = 'app.' + pubBuild + '.js';
const opsAsset = 'ops.' + opsBuild + '.js';

// Public bundle: real bundle + external source map. The shipped script must
// carry NO sourceMappingURL (the map is internal-only and never fetchable).
await build({
  entryPoints: [pubEntry],
  outfile: path.join(DIST, 'assets', pubAsset),
  bundle: true,
  format: 'iife',
  target: ['es2019'],
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'silent',
});
await build({
  entryPoints: [pubEntry],
  outfile: path.join(DIST, 'assets', pubAsset + '.gen'),
  bundle: true,
  format: 'iife',
  target: ['es2019'],
  sourcemap: 'external',
  sourcesContent: true,
  minify: true,
  legalComments: 'none',
  logLevel: 'silent',
});
// Move generated map to internal-only; strip any sourceMappingURL from shipped.
const genMap = path.join(DIST, 'assets', pubAsset + '.gen.map');
fs.renameSync(genMap, path.join(MAPS, pubAsset + '.map'));
const genJs = path.join(DIST, 'assets', pubAsset + '.gen');
let pubBody = fs.readFileSync(genJs, 'utf8').replace(/\/\/# sourceMappingURL=[^\n]*\n?/g, '');
fs.rmSync(genJs);
fs.writeFileSync(path.join(DIST, 'assets', pubAsset), pubBody);

// Ops bundle: same treatment; its map also internal-only.
await build({
  entryPoints: [opsEntry],
  outfile: path.join(DIST_OPS, 'assets', opsAsset),
  bundle: true,
  format: 'iife',
  target: ['es2019'],
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'silent',
});
await build({
  entryPoints: [opsEntry],
  outfile: path.join(DIST_OPS, 'assets', opsAsset + '.gen'),
  bundle: true,
  format: 'iife',
  target: ['es2019'],
  sourcemap: 'external',
  sourcesContent: true,
  minify: true,
  legalComments: 'none',
  logLevel: 'silent',
});
const opsGenMap = path.join(DIST_OPS, 'assets', opsAsset + '.gen.map');
fs.renameSync(opsGenMap, path.join(MAPS, opsAsset + '.map'));
const opsGenJs = path.join(DIST_OPS, 'assets', opsAsset + '.gen');
let opsBody = fs.readFileSync(opsGenJs, 'utf8').replace(/\/\/# sourceMappingURL=[^\n]*\n?/g, '');
fs.rmSync(opsGenJs);
fs.writeFileSync(path.join(DIST_OPS, 'assets', opsAsset), opsBody);

// CSS: copy passenger css; ops css stays in dist-ops.
fs.copyFileSync(path.join(ROOT, 'src', 'passenger', 'app.css'), path.join(DIST, 'assets', 'app.css'));
fs.copyFileSync(path.join(ROOT, 'src', 'ops', 'ops.css'), path.join(DIST_OPS, 'assets', 'ops.css'));

// index.html files: public uses a runtime-rewritable base; ops uses absolute /ops.
function publicIndex() {
  const html = fs.readFileSync(path.join(ROOT, 'src', 'passenger', 'index.html'), 'utf8')
    .replace('<head>', '<head>\n<base href="/" id="site-base" />')
    .replace('assets/app.js', 'assets/' + pubAsset);
  fs.writeFileSync(path.join(DIST, 'index.html'), html);
}
publicIndex();

function opsIndex() {
  const html = fs.readFileSync(path.join(ROOT, 'src', 'ops', 'index.html'), 'utf8')
    .replace('/ops/assets/ops.css', '/ops/assets/ops.css')
    .replace('/ops/assets/ops.js', '/ops/assets/' + opsAsset);
  fs.writeFileSync(path.join(DIST_OPS, 'index.html'), html);
}
opsIndex();

// build manifest (internal) so the server and resolver know identities.
const manifest = {
  public: { buildId: pubBuild, asset: pubAsset, html: 'dist/index.html' },
  ops: { buildId: opsBuild, asset: opsAsset, html: 'dist-ops/index.html' },
  generatedAt: new Date().toISOString(),
};
fs.writeFileSync(path.join(ROOT, 'internal', 'manifest.json'), JSON.stringify(manifest, null, 2));

const pubBytes = fs.statSync(path.join(DIST, 'assets', pubAsset)).size;
const opsBytes = fs.statSync(path.join(DIST_OPS, 'assets', opsAsset)).size;
console.log(JSON.stringify({ pubAsset, opsAsset, pubBytes, opsBytes, manifest }, null, 2));
