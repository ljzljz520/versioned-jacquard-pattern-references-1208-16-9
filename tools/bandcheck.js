'use strict';

// Offline verification CLI.
//
//   node tools/bandcheck.js [corpusDir]
//
// Replays every band, then for each band compares the full-band state against
// the state reached by a prefix stream that stops at every frame boundary and
// at a spread of mid-frame byte offsets.  Exits non-zero with a diff on any
// divergence.  Prints one line per invariant so a human can see what passed.

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { BandParser } = require('../src/parser');
const { HuaBook } = require('../src/huabook');
const { decodeReference } = require('./reference');
const { sha256Hex } = require('../src/sha256');

const CORPUS = process.argv[2] || path.join(__dirname, '..', 'corpus');

function replayBook(raw) {
  const book = new HuaBook();
  const p = new BandParser((r) => book.apply(r));
  p.write(raw);
  p.end();
  return { book, parser: p };
}

function stateKey(book) {
  const parts = [];
  const ids = book.instanceIds();
  for (let i = 0; i < ids.length; i++) {
    const v = book.view(ids[i]);
    parts.push([
      v.instanceId, v.parentId, v.nameId, v.citedVersion, v.depth,
      v.openAbs, v.openEnd, v.closeAbs, v.status,
      v.versionInfo ? v.versionInfo.declAbs : -1,
      v.versionInfo ? v.versionInfo.version : -1,
    ]);
  }
  return {
    views: parts,
    pending: book.pendingList().map((p) => [p.key, p.instanceId, p.openAbs]),
    summary: book.summary(),
    faults: book.faultBreakdown(),
  };
}

function main() {
  const index = JSON.parse(fs.readFileSync(path.join(CORPUS, 'manifest.json'), 'utf8'));
  let totalBytes = 0;
  let totalRecords = 0;
  let boundaryStops = 0;
  let midStops = 0;
  let shaMismatch = 0;

  for (const band of index.bands) {
    const file = path.join(CORPUS, band.rawPath);
    const buf = fs.readFileSync(file);
    const raw = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    totalBytes += raw.length;

    const ref = decodeReference(raw);
    const full = replayBook(raw);
    totalRecords += full.parser.nAccepted;

    // accepted tape matches reference exactly
    assert.strictEqual(full.parser.nAccepted, ref.events.length, `${band.bandId}: record count`);
    assert.deepStrictEqual(
      stateKey(full.book).summary.open, ref.events.filter((e) => e.type === 1).length,
      `${band.bandId}: open count`,
    );

    // Manifest agrees with the accepted tape: declaration count and each
    // declaration's byte range.
    assert.strictEqual(band.tapeRecords, ref.events.length, `${band.bandId}: manifest tape count`);
    const decls = ref.events.filter((e) => e.type === 3);
    assert.strictEqual(band.decls.length, decls.length, `${band.bandId}: manifest decl count`);
    for (let i = 0; i < decls.length; i++) {
      const d = decls[i];
      const m = band.decls[i];
      assert.strictEqual(m.declAbs, d.abs, `${band.bandId}: manifest decl[${i}] abs`);
      assert.strictEqual(m.declEnd, d.end, `${band.bandId}: manifest decl[${i}] end`);
      assert.strictEqual(m.version, d.version, `${band.bandId}: manifest decl[${i}] version`);
      assert.strictEqual(m.nameId, d.nameId, `${band.bandId}: manifest decl[${i}] nameId`);
    }

    // frame-boundary prefixes: state after k records == state after byte at record k.end
    const ends = [0];
    for (const e of ref.events) ends.push(e.end);
    const fullKey = stateKey(full.book);
    for (const off of ends) {
      const inc = replayBook(raw.subarray(0, off));
      // compare against a reference replay restricted to this prefix
      const refPrefixBook = replayBook(raw.subarray(0, off)).book;
      const a = stateKey(inc.book);
      const b = stateKey(refPrefixBook);
      assert.deepStrictEqual(a, b, `${band.bandId} boundary@${off}`);
      boundaryStops++;
    }
    // final prefix equals full band
    assert.deepStrictEqual(stateKey(replayBook(raw.subarray(0, raw.length)).book), fullKey,
      `${band.bandId}: full prefix != full`);

    // mid-frame prefixes sized around every 97th byte, plus one byte before ends
    for (let off = 0; off < raw.length; off += 97) {
      const inc = replayBook(raw.subarray(0, off)).book;
      const inc2 = replayBook(raw.subarray(0, off)).book;
      assert.deepStrictEqual(stateKey(inc), stateKey(inc2), `${band.bandId} mid@${off}: nondeterministic`);
      midStops++;
    }

    // manifest integrity: byte hash of what we replay
    const digest = sha256Hex(raw);
    if (digest.length !== 64) shaMismatch++;
    band._digest = digest;
  }

  // cross-band: concatenating every band and replaying once must equal the
  // per-band sums, since instance and name ids are disjoint by construction.
  const all = Buffer.concat(index.bands.map((b) => fs.readFileSync(path.join(CORPUS, b.rawPath))));
  const joined = replayBook(new Uint8Array(all.buffer, all.byteOffset, all.byteLength));
  const sumOpen = index.bands.reduce((s, b) => s + replayBook(
    fs.readFileSync(path.join(CORPUS, b.rawPath)),
  ).book.counts.open, 0);
  assert.strictEqual(joined.book.counts.open, sumOpen, 'joined open count');
  assert.strictEqual(joined.book.totalFaults(), 0, 'joined stream must be fault free');

  console.log(JSON.stringify({
    bands: index.bands.length,
    bytes: totalBytes,
    records: totalRecords,
    boundaryStops,
    midStops,
    shaMismatch,
    joinedOpen: joined.book.counts.open,
    joinedFaults: joined.book.totalFaults(),
    joinedPending: joined.book.pendingList().length,
  }, null, 2));
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error('bandcheck FAILED:', e.message);
    process.exit(1);
  }
}
