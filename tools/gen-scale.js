'use strict';

// Generate a large synthetic band for the scale bench.
//
//   node tools/gen-scale.js <outPath> <flowers> <targetMiB>
//
// Produces `flowers` nested OPEN/CLOSE units with out-of-order declarations,
// then pads the stream with bulky DECL frames (unique duplicated text) until
// it reaches `targetMiB`.  So the same structural volume can be tested at
// several byte volumes: if growth is flat as targetMiB rises, memory is bounded
// by live structure and not by stream length.

const fs = require('fs');
const { BandWriter } = require('./band-writer');

function gen(outPath, flowers, targetMiB) {
  const target = (targetMiB || 32) * 1024 * 1024;
  const w = new BandWriter();
  const rng = mulberry(0x5ca1e);
  const nameIds = [];
  for (let i = 0; i < 40000; i++) nameIds.push(1_000_000 + i);
  const declared = new Set();
  let id = 1;
  const stack = [];
  const pendingDecls = [];
  let opened = 0;
  while (opened < flowers) {
    if (rng() < 0.12) {
      const nid = nameIds[(rng() * nameIds.length) | 0];
      const ver = 1 + ((rng() * 3) | 0);
      const key = nid + ':' + ver;
      if (!declared.has(key)) {
        declared.add(key);
        w.decl(nid, ver, '花' + (nid % 997), 'gen;行:' + ver);
      } else {
        pendingDecls.push([nid, ver]);
      }
    }
    const canOpen = stack.length < 6;
    const wantNested = stack.length > 0 && rng() < 0.5;
    const shouldClose = stack.length > 0 && (!canOpen || (!wantNested && rng() < 0.45));
    if (shouldClose) {
      w.close(stack.pop());
      continue;
    }
    if (canOpen) {
      const nid = nameIds[(rng() * nameIds.length) | 0];
      const ver = 1 + ((rng() * 3) | 0);
      const pid = stack.length ? stack[stack.length - 1] : 0xffffffff;
      w.open(id, pid, nid, ver);
      stack.push(id);
      id++;
      opened++;
    }
  }
  while (stack.length) w.close(stack.pop());
  // Late declarations that arrive after their citations.
  for (let i = 0; i < pendingDecls.length; i++) {
    const [nid, ver] = pendingDecls[i];
    w.decl(nid, ver, '花' + (nid % 997), 'gen;行:' + ver);
  }
  // Byte ballast: a repeating bulky declaration under fresh name ids.  Every
  // one is a distinct name, so this also stresses the declaration table at a
  // controlled rate; set target only a little above structural size for a
  // pure length test.
  const pad = '绩'.repeat(1500) + ';行:补遗';
  let k = 0;
  while (w.offset < target) {
    w.decl(5_000_000 + k, 1, '补遗花' + (k % 500), pad);
    k++;
  }
  const bytes = w.bytes();
  fs.writeFileSync(outPath, bytes);
  return { bytes: bytes.length, flowers: opened, ballastDecls: k };
}

function mulberry(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

if (require.main === module) {
  const out = process.argv[2];
  const flowers = Number(process.argv[3] || 40000);
  const mib = Number(process.argv[4] || 32);
  const r = gen(out, flowers, mib);
  console.log(`wrote ${out}: ${(r.bytes / 1048576).toFixed(2)} MiB, ${r.flowers} flowers, ${r.ballastDecls} ballast decls`);
}

module.exports = { gen };
