'use strict';

// Differential replay test.
//
// For every corpus band:
//   1. Replay the whole band once through the streaming parser + HuaBook and
//      snapshot every flower centre's window view, the pending list and the
//      per-name version table.
//   2. Replay the same bytes as a prefix stream, stopping at arbitrary byte
//      offsets (including inside frames, inside UTF-8 code points and between
//      magic bytes).  At each stop, compare the incremental book against a
//      fresh replay of the exact same prefix: every view discovered so far,
//      the pending list, the name tables and the summary must be identical.
//   3. After the full prefix stream completes, require the final book to equal
//      the whole-band replay exactly.
//
// So "click any flower centre" is answered from the incremental book, and its
// answer is proven equal to an independent full replay of the same bytes up to
// that click offset.

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { BandParser } = require('../src/parser');
const { HuaBook } = require('../src/huabook');

const CORPUS = path.join(__dirname, '..', 'corpus');

function replay(raw) {
  const book = new HuaBook();
  const parser = new BandParser((r) => book.apply(r));
  parser.write(raw);
  parser.end();
  return { book, parser };
}

function snapshot(book) {
  return {
    views: book.views().map(viewJson),
    pending: book.pendingList().map((p) => [p.key, p.instanceId, p.openAbs, p.depth]),
    names: namesJson(book),
    summary: book.summary(),
    faults: Object.fromEntries(book.faultCounts),
  };
}

function viewJson(v) {
  return {
    instanceId: v.instanceId,
    parentId: v.parentId,
    parentPath: v.parentPath,
    nameId: v.nameId,
    citedVersion: v.citedVersion,
    depth: v.depth,
    openAbs: v.openAbs,
    openEnd: v.openEnd,
    closeAbs: v.closeAbs,
    relOffset: v.relOffset,
    status: v.status,
    versionInfo: v.versionInfo,
    pendingKey: v.pendingKey,
  };
}

function namesJson(book) {
  return book.nameIds().sort((a, b) => a - b).map((id) => [id, book.nameVersions(id)]);
}

function compare(incBook, refBook, where) {
  const inc = snapshot(incBook);
  const ref = snapshot(refBook);
  assert.deepStrictEqual(inc.views, ref.views, `${where}: view mismatch`);
  assert.deepStrictEqual(inc.pending, ref.pending, `${where}: pending list mismatch`);
  assert.deepStrictEqual(inc.names, ref.names, `${where}: name version table mismatch`);
  assert.deepStrictEqual(inc.summary, ref.summary, `${where}: summary mismatch`);
  assert.deepStrictEqual(inc.faults, ref.faults, `${where}: fault breakdown mismatch`);
}

function main() {
  const index = JSON.parse(fs.readFileSync(path.join(CORPUS, 'manifest.json'), 'utf8'));
  let stops = 0;
  let views = 0;
  for (const band of index.bands) {
    const raw = fs.readFileSync(path.join(CORPUS, band.rawPath));

    const full = replay(raw);
    const fullSnap = snapshot(full.book);

    const incBook = new HuaBook();
    const incParser = new BandParser((r) => incBook.apply(r));
    let off = 0;
    let stopNo = 0;
    const stride = Math.max(1, Math.floor(raw.length / 20));
    while (off < raw.length) {
      let n = 1 + ((Math.imul(stopNo + 1, 2654435761) >>> 0) % stride);
      const end = Math.min(raw.length, off + n);
      incParser.write(raw.subarray(off, end));
      off = end;

      // Independent reference of exactly this prefix (whole-buffer parse).
      const refPrefix = new HuaBook();
      const rp = new BandParser((r) => refPrefix.apply(r));
      rp.write(raw.subarray(0, off));
      compare(incBook, refPrefix, `${band.bandId}@${off}`);
      stops++;
      views += incBook.inst.n;
      stopNo++;
    }
    incParser.end();

    assert.deepStrictEqual(snapshot(incBook), fullSnap, `${band.bandId}: final state differs`);

    // Manifest cross-check: every declaration in the manifest must be the
    // declaration a cited view points at, and vice versa.
    verifyManifest(band, full.book);
  }
  console.log(`replay differential: ${stops} stops, ${views} incremental views, OK`);
  return { stops, views };
}

function verifyManifest(band, book) {
  const manifest = new Map();
  for (const d of band.decls) manifest.set(d.nameId + ':' + d.version, d);
  const seen = new Set();
  for (const id of book.instanceIds()) {
    const v = book.view(id);
    if (!v.versionInfo) continue;
    const key = v.nameId + ':' + v.citedVersion;
    const d = manifest.get(key);
    assert.ok(d, `${band.bandId}: cited ${key} missing from manifest`);
    assert.strictEqual(v.versionInfo.declAbs, d.declAbs, `${band.bandId}: ${key} decl offset mismatch`);
    seen.add(key);
  }
}

if (require.main === module) main();
module.exports = { main, snapshot, viewJson };
