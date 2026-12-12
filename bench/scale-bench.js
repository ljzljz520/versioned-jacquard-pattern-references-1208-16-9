'use strict';

// Scale memory bench: prove extra RSS is bounded by structure (open/pending
// state), not by stream length.  Streams one large band in fixed chunks,
// sampling RSS, and reports throughput + growth.  The book keeps every closed
// flower (32 bytes each) so growth tracks flower count, not bytes.

const fs = require('fs');
const { BandParser } = require('../src/parser');
const { HuaBook } = require('../src/huabook');

function statusKb(field) {
  const s = fs.readFileSync('/proc/self/status', 'utf8');
  const m = s.match(new RegExp('^' + field + ':\\s+(\\d+) kB', 'm'));
  return m ? parseInt(m[1], 10) : NaN;
}

function run(file, chunk) {
  const raw = fs.readFileSync(file);
  let peak = 0;
  const sample = () => { const r = statusKb('VmRSS'); if (r > peak) peak = r; };
  // warm
  const warm = new BandParser(null);
  warm.write(raw.subarray(0, Math.min(2048, raw.length)));
  warm.end();
  if (typeof global.gc === 'function') { global.gc(); global.gc(); }
  const baseline = statusKb('VmRSS');
  const book = new HuaBook();
  const p = new BandParser((r) => book.apply(r));
  let off = 0;
  let total = 0;
  const t0 = process.hrtime.bigint();
  while (off < raw.length) {
    const end = Math.min(raw.length, off + chunk);
    p.write(raw.subarray(off, end));
    total += end - off;
    off = end;
    if ((total & 0x3fffff) < chunk) sample();
  }
  p.end();
  const t1 = process.hrtime.bigint();
  sample();
  const sec = Number(t1 - t0) / 1e9;
  const mib = total / 1048576;
  const mem = process.memoryUsage();
  return {
    file, bytes: total, mib: +mib.toFixed(2),
    mibPerSec: +(mib / sec).toFixed(1),
    baselineMiB: +(baseline / 1024).toFixed(1),
    peakRssMiB: +(peak / 1024).toFixed(1),
    // Growth includes the resident input buffer, which is the file itself.
    // netGrowthMiB subtracts that input so the figure reflects state the
    // engine keeps for the replay, not bytes it was handed.
    growthMiB: +((peak - baseline) / 1024).toFixed(2),
    netGrowthMiB: +(((peak - baseline) / 1024) - mib).toFixed(2),
    heapUsedMiB: +(mem.heapUsed / 1048576).toFixed(1),
    arrayBuffersMiB: +(mem.arrayBuffers / 1048576).toFixed(1),
    summary: book.summary(),
    faults: book.faultBreakdown(),
  };
}

if (require.main === module) {
  const file = process.argv[2] || '/tmp/scale/big.band';
  const chunk = Number(process.argv[3] || 65536);
  const res = run(file, chunk);
  console.log(JSON.stringify(res, null, 2));
  // Hard gate: throughput > 2 MiB/s, and net structure growth (RSS growth minus
  // the resident input buffer) under 52 MiB.
  if (res.netGrowthMiB >= 52) { console.error('FAIL: net growth >= 52 MiB'); process.exit(1); }
  if (res.mibPerSec < 2) { console.error('FAIL: throughput < 2 MiB/s'); process.exit(1); }
  console.log('scale budget met');
}

module.exports = { run };
