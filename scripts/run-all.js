'use strict';

// One-shot test runner: every invariant the brief asks for, in order from
// cheapest to most expensive.  Exits non-zero on the first failure.

const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const NODE_ARGS = ['--expose-gc'];

function run(name, args) {
  process.stdout.write(`\n=== ${name} ===\n`);
  const res = spawnSync(process.execPath, NODE_ARGS.concat(args), { cwd: ROOT, stdio: 'inherit' });
  if (res.status !== 0) {
    console.error(`FAILED: ${name}`);
    process.exit(1);
  }
}

// Keep the corpus and browser bundle current so the checks test what ships.
if (!fs.existsSync(path.join(ROOT, 'corpus', 'manifest.json'))) {
  run('generate corpus', ['tools/gen-corpus.js', 'corpus']);
}
run('build bundle', ['scripts/build-browser.js']);

run('semantics', ['test/semantics.js']);
run('parser differential', ['test/parser-diff.js']);
run('replay differential', ['test/replay-diff.js']);
run('byte-level resync', ['test/resync.js']);
run('late-declaration precision', ['test/late-decl.js']);
run('bandcheck', ['tools/bandcheck.js']);
run('ui', ['test/ui.js']);
run('stream budget (60 bands, 1 core)', ['bench/stream-bench.js', 'corpus', '65536', '3']);
run('scale budget (300k flowers, 1 core)', [
  '-e',
  "const {gen}=require('./tools/gen-scale.js');" +
  "const r=gen('/tmp/scale-runall.band',300000,64);" +
  "console.log('generated',r.flowers,'flowers',(r.bytes/1048576).toFixed(1),'MiB');",
]);
run('scale budget run', ['bench/scale-bench.js', '/tmp/scale-runall.band', '65536']);

console.log('\nall invariants hold');
