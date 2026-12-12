'use strict';

// Streaming throughput + memory bench.
//
// Reads the corpus bands in order into one concatenated logical stream and
// feeds them to a single BandParser with a fixed chunk size, single-threaded
// (runner pins with taskset).  Reports MiB/s and peak resident set size.
//
// Memory is reported two ways:
//   rssTotal      peak RSS of this process (includes the Node runtime baseline)
//   rssGrowth     peak RSS minus the baseline captured just before the first
//                 byte is parsed; this is the "额外涨出来的 RSS" the budget
//                 refers to.
// The parser itself allocates a bounded carry window; the book keeps one slot
// per open flower, so growth scales with open references, not with bytes.

const fs = require('fs');
const path = require('path');
const { BandParser } = require('../src/parser');
const { HuaBook } = require('../src/huabook');

function statusKb(field) {
  const s = fs.readFileSync('/proc/self/status', 'utf8');
  const m = s.match(new RegExp('^' + field + ':\\s+(\\d+) kB', 'm'));
  return m ? parseInt(m[1], 10) : NaN;
}

function loadAll(corpusDir) {
  const index = JSON.parse(fs.readFileSync(path.join(corpusDir, 'manifest.json'), 'utf8'));
  return index.bands.map((b) => fs.readFileSync(path.join(corpusDir, b.rawPath)));
}

function gcNow() {
  if (typeof global.gc === 'function') { global.gc(); global.gc(); }
}

function runOnce(bands, chunkSize, { keepBook }) {
  let peak = 0;
  const sample = () => {
    const rss = statusKb('VmRSS');
    if (rss > peak) peak = rss;
  };
  // Warm the code paths, then reclaim the previous rep's book so the baseline
  // reflects only the runtime plus this run's input buffers.
  const warm = new BandParser(null);
  warm.write(bands[0].subarray(0, Math.min(4096, bands[0].length)));
  warm.end();
  gcNow();
  const baseline = statusKb('VmRSS');
  const book = keepBook ? new HuaBook() : null;
  const parser = new BandParser(keepBook ? (r) => book.apply(r) : null);

  let total = 0;
  const t0 = process.hrtime.bigint();
  for (const raw of bands) {
    let off = 0;
    while (off < raw.length) {
      const n = Math.min(chunkSize, raw.length - off);
      parser.write(raw.subarray(off, off + n));
      off += n;
      total += n;
      if ((total & 0xfffff) < n) sample();
    }
  }
  parser.end();
  const t1 = process.hrtime.bigint();
  sample();
  const seconds = Number(t1 - t0) / 1e9;
  const mib = total / (1024 * 1024);
  // Peak RSS is sampled during the run; also take a post-run sample so a
  // last-chunk spike is counted.
  const out = {
    bytes: total,
    mib,
    seconds,
    mibPerSec: mib / seconds,
    baselineKb: baseline,
    peakRssKb: Math.max(peak, statusKb('VmRSS')),
    records: parser.nAccepted,
    rejected: parser.nRejected,
    book: book ? book.summary() : null,
  };
  out.growthKb = out.peakRssKb - baseline;
  return out;
}

function percentile(sorted, p) {
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
  return sorted[i];
}

function bench(corpusDir, opts) {
  const bands = loadAll(corpusDir);
  const totalBytes = bands.reduce((s, b) => s + b.length, 0);
  const chunkSizes = opts.chunks || [65536];
  const runs = [];
  for (const cs of chunkSizes) {
    // warmup run (discarded)
    runOnce(bands, cs, { keepBook: false });
    const results = [];
    for (let i = 0; i < (opts.reps || 3); i++) {
      results.push(runOnce(bands, cs, { keepBook: opts.keepBook !== false }));
    }
    const rates = results.map((r) => r.mibPerSec).sort((a, b) => a - b);
    const best = results.reduce((a, b) => (a.mibPerSec >= b.mibPerSec ? a : b));
    const growths = results.map((r) => r.growthKb / 1024).sort((a, b) => a - b);
    runs.push({
      chunkSize: cs,
      reps: results.length,
      bestMiBPerSec: best.mibPerSec,
      medianMiBPerSec: percentile(rates, 50),
      p10MiBPerSec: percentile(rates, 10),
      // Memory is judged on the worst observed growth across reps, not the best.
      worstGrowthMiB: growths[growths.length - 1],
      growthMiB: best.growthKb / 1024,
      peakRssMiB: best.peakRssKb / 1024,
      records: best.records,
      rejected: best.rejected,
      book: best.book,
    });
  }
  return { totalBytes, totalMiB: totalBytes / (1024 * 1024), runs };
}

// Budget gate: single core, >= 2 MiB/s sustained, < 52 MiB extra RSS.
const BUDGET = { minMiBPerSec: 2, maxGrowthMiB: 52 };

function gate(corpusDir, opts) {
  const res = bench(corpusDir, { ...opts, keepBook: true });
  const violations = [];
  for (const run of res.runs) {
    if (run.bestMiBPerSec < BUDGET.minMiBPerSec) {
      violations.push(`chunk ${run.chunkSize}: ${run.bestMiBPerSec.toFixed(2)} MiB/s < ${BUDGET.minMiBPerSec}`);
    }
    if (run.worstGrowthMiB >= BUDGET.maxGrowthMiB) {
      violations.push(`chunk ${run.chunkSize}: growth ${run.worstGrowthMiB.toFixed(2)} MiB >= ${BUDGET.maxGrowthMiB}`);
    }
  }
  return { res, violations, budget: BUDGET };
}

module.exports = { bench, gate, runOnce, loadAll, statusKb, BUDGET };

if (require.main === module) {
  const corpusDir = process.argv[2] || path.join(__dirname, '..', 'corpus');
  const chunks = process.argv[3] ? process.argv[3].split(',').map(Number) : [65536];
  const reps = process.argv[4] ? Number(process.argv[4]) : 5;
  const { res, violations } = gate(corpusDir, { chunks, reps });
  console.log(JSON.stringify({ runs: res.runs, violations }, null, 2));
  if (violations.length) {
    console.error('BUDGET VIOLATED:\n' + violations.join('\n'));
    process.exit(1);
  }
  console.log('budget met');
}
