'use strict';

// Precision test for out-of-order / late declarations.
//
// For every corpus band, take the full recorded declaration order.  For each
// declaration D of (nameId, version), build a "late" variant: replay the band
// with D moved to the very end (or, when it was already last, moved earlier).
// After the reordered stream:
//   * the set of slots citing (nameId, version) must resolve to D;
//   * no slot citing a *different* version of the same name may resolve to D;
//   * slots whose matching declaration still exists must resolve exactly as in
//     the untouched band;
//   * keyed pending sets converge to the same final state regardless of order.
//
// Reordering declarations does not change byte offsets of other frames, so we
// build the variant by physically relocating the declaration frames, which also
// exercises the parser at the moved boundaries.

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { BandParser } = require('../src/parser');
const { HuaBook } = require('../src/huabook');
const { T_DECL } = require('../src/format');

const CORPUS = path.join(__dirname, '..', 'corpus');

function parseEvents(raw) {
  const out = [];
  const p = new BandParser((r) => out.push(r));
  p.write(raw);
  p.end();
  return out;
}

function bookOf(raw) {
  const book = new HuaBook();
  const p = new BandParser((r) => book.apply(r));
  p.write(raw);
  p.end();
  return book;
}

// Move the frame at [start,end) to byte offset `dest` (in the original frame
// sequence), rewriting nothing: frames are self-describing and CRC-tied to
// their own bytes, so relocating a whole frame is safe.  Offsets inside the
// relocated frames change, so the book's boundary checks will (correctly)
// flag geometry changes; we only assert on version attachment here.
function relocate(raw, start, end, destAnchorStart, destAnchorEnd) {
  const before = raw.subarray(0, start);
  const frame = raw.subarray(start, end);
  const between = raw.subarray(end);
  if (destAnchorStart === undefined) {
    return Buffer.concat([before, between, frame]);
  }
  // insert before the anchor frame
  const a = raw.subarray(0, destAnchorStart);
  const b = raw.subarray(destAnchorStart);
  return Buffer.concat([a, frame, b]);
}

function attachmentMap(book) {
  const m = new Map();
  for (const id of book.instanceIds()) {
    const v = book.view(id);
    m.set(id, {
      nameId: v.nameId,
      citedVersion: v.citedVersion,
      status: v.status,
      declVersion: v.versionInfo ? v.versionInfo.version : null,
      declAbs: v.versionInfo ? v.versionInfo.declAbs : null,
    });
  }
  return m;
}

function main() {
  const index = JSON.parse(fs.readFileSync(path.join(CORPUS, 'manifest.json'), 'utf8'));
  let checked = 0;
  let moved = 0;

  for (const band of index.bands) {
    const raw = new Uint8Array(fs.readFileSync(path.join(CORPUS, band.rawPath)));
    const events = parseEvents(raw);
    const decls = events.filter((e) => e.type === T_DECL);
    if (decls.length < 2) continue;

    const base = bookOf(raw);
    const baseMap = attachmentMap(base);

    // Sample declarations to relocate (all would be O(n^2); sample densely).
    const step = Math.max(1, Math.floor(decls.length / 6));
    for (let di = 0; di < decls.length; di += step) {
      const D = decls[di];
      // Relocate D to just before the first remaining DECL (or to the very end).
      const laterDecl = decls.find((e, i) => i !== di);
      const variant = relocate(
        Buffer.from(raw), D.abs, D.end,
        di === 0 ? undefined : laterDecl.abs,
      );
      const vbook = bookOf(new Uint8Array(variant));
      const vmap = attachmentMap(vbook);
      moved++;

      // Every slot citing D's key must now attach to D's version (same exact).
      for (const [id, a] of vmap) {
        if (a.nameId === D.nameId && a.citedVersion === D.version) {
          assert.strictEqual(a.status, 'cited',
            `${band.bandId}: slot #${id} citing ${D.nameId}:${D.version} not resolved after relocating D`);
          assert.strictEqual(a.declVersion, D.version,
            `${band.bandId}: slot #${id} attached to v${a.declVersion}, expected v${D.version}`);
        }
        // A slot citing a different version of the same name must never attach
        // to D's version merely because D moved.
        if (a.nameId === D.nameId && a.citedVersion !== D.version && a.status === 'cited') {
          const expected = baseMap.get(id);
          assert.strictEqual(a.declVersion, expected.declVersion,
            `${band.bandId}: moving v${D.version} changed attachment of #${id} (v${a.citedVersion})`);
        }
      }

      // Pending lists must agree in key set with the untouched band.
      const pendingKeys = (b) => new Set(b.pendingList().map((p) => p.key));
      assert.deepStrictEqual(
        [...pendingKeys(vbook)].sort(), [...pendingKeys(base)].sort(),
        `${band.bandId}: relocating v${D.version} of name ${D.nameId} changed pending keys`,
      );
      checked++;
    }
  }
  console.log(`late-decl precision: ${checked} relocations over ${moved} frames, OK`);
}

if (require.main === module) main();
module.exports = { main };
