'use strict';

// End-to-end UI test with jsdom driving public/index.html.
//
// Verifies the read-pattern window from a user's point of view:
//   * load a band, click any flower centre -> version / expansion / pending
//     shown must equal the engine's answer;
//   * switch feed mode to streaming at 1 B chunks, stop mid-band, click a
//     centre that has already arrived -> the shown version must equal a fresh
//     full replay of the same prefix;
//   * a pending centre must show its pending key and appear in 待补清单.
//
// jsdom is optional; if it is not installed this test exits 0 with a skip note.

const fs = require('fs');
const path = require('path');
const assert = require('assert');

let JSDOM;
try {
  ({ JSDOM } = require('jsdom'));
} catch (e) {
  // Local dev convenience: jsdom is optional and may live in a scratch dir.
  const scratch = process.env.JSDOM_PATH || '/tmp/domtest/node_modules/jsdom';
  try {
    ({ JSDOM } = require(scratch));
  } catch (e2) {
    console.log('ui: SKIP (jsdom not installed)');
    process.exit(0);
  }
}

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const CORPUS = path.join(ROOT, 'corpus');

function makeDom(bandId) {
  const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;

  // fetch shim over local files
  window.fetch = async (url) => {
    let p;
    if (url === '/corpus/manifest.json') p = path.join(CORPUS, 'manifest.json');
    else if (url.startsWith('/corpus/')) p = path.join(CORPUS, url.slice('/corpus/'.length));
    else p = path.join(PUBLIC, url.replace(/^\//, ''));
    const buf = fs.readFileSync(p);
    return {
      ok: true,
      async json() { return JSON.parse(buf.toString('utf8')); },
      async arrayBuffer() {
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      },
    };
  };
  window.eval(fs.readFileSync(path.join(PUBLIC, 'bundle.js'), 'utf8'));
  window.eval(fs.readFileSync(path.join(PUBLIC, 'app.js'), 'utf8'));
  return dom;
}

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(dom, pred, label, timeoutMs = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred(dom)) return;
    await tick(10);
  }
  throw new Error('timeout waiting for ' + label);
}

function findCentre(window, instanceId) {
  return window.document.querySelector(`.centre[data-id="${instanceId}"]`);
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(CORPUS, 'manifest.json'), 'utf8'));

  // ---- 1. whole-band replay + click ----
  {
    const dom = makeDom();
    const { window } = dom;
    await waitFor(dom, () => window.document.querySelectorAll('#band-select option').length > 0, 'manifest');
    window.document.getElementById('btn-replay').click();
    await waitFor(dom, () => window.document.querySelectorAll('.centre').length > 0, 'tree');

    const centres = [...window.document.querySelectorAll('.centre')];
    assert.ok(centres.length > 0, 'expected rendered flower centres');
    // click a handful, including a deeply nested one
    const picks = [centres[0], centres[Math.floor(centres.length / 2)], centres[centres.length - 1]];
    for (const c of picks) {
      c.click();
      const id = Number(c.dataset.id);
      const engine = window.__engineSession;
      assert.ok(engine, 'engine session exposed for assertion');
      const expected = engine.click(id);
      const text = window.document.getElementById('detail').textContent;
      assert.ok(text.includes('#' + id), 'detail names the clicked centre');
      assert.ok(text.includes('引自花片'), 'detail shows citation');
      if (expected.status === 'cited') {
        assert.ok(/已补/.test(text), 'cited centre shows 已补');
        assert.ok(text.includes('v' + expected.versionInfo.version), 'shows attached version');
        assert.ok(text.includes(String(expected.openAbs)), 'shows expansion offset');
      } else {
        assert.ok(/待补/.test(text), 'pending centre shows 待补');
        assert.ok(text.includes(expected.pendingKey), 'shows pending key');
      }
    }

    // pending list must mirror the engine
    const engine = window.__engineSession;
    const pendingCount = engine.pending().length;
    assert.strictEqual(
      window.document.getElementById('pending-count').textContent,
      String(pendingCount),
      'pending count header',
    );
    const renderedPending = window.document.querySelectorAll('#pending .item').length;
    assert.strictEqual(renderedPending, pendingCount, 'pending items rendered');
    console.log(`ui: whole-band replay, ${centres.length} centres, ${pendingCount} pending — OK`);
  }

  // ---- 2. streaming feed, stop mid-band, click an arrived centre ----
  {
    const dom = makeDom();
    const { window } = dom;
    await waitFor(dom, () => window.document.querySelectorAll('#band-select option').length > 0, 'manifest');
    // small chunks so we can halt mid-band
    window.document.getElementById('chunk-select').value = '64';
    window.document.getElementById('btn-stream').click();

    await waitFor(dom, () => {
      const s = window.__engineSession;
      return s && s.book.counts.open >= 3 && s.byteCount < s.rawLen;
    }, 'streaming started');

    // pause, then inspect the prefix
    window.document.getElementById('btn-stream').click();
    await tick(30);
    const engine = window.__engineSession;
    const midBook = engine.book;
    const ids = midBook.instanceIds();
    assert.ok(ids.length > 0, 'some flowers arrived mid-stream');

    // Independently replay exactly the fed prefix and compare every view.
    const Engine = window.HuaEngine;
    const prefix = new Engine.ReadSession();
    // ws raw prefix is not directly exposed; reconstruct from byteCount using the
    // same file the page fetched.
    const meta = manifest.bands.find((b) => b.bandId === window.document.getElementById('band-select').value);
    const raw = fs.readFileSync(path.join(CORPUS, meta.rawPath));
    prefix.push(new Uint8Array(raw.subarray(0, engine.byteCount)));
    prefix.end();
    for (const id of ids) {
      assert.deepStrictEqual(
        JSON.parse(JSON.stringify(midBook.view(id))),
        JSON.parse(JSON.stringify(prefix.book.view(id))),
        `mid-stream view #${id}`,
      );
    }

    // click an arrived centre and confirm the rendered version matches
    const target = ids[Math.min(3, ids.length - 1)];
    const centre = findCentre(window, target);
    assert.ok(centre, 'arrived centre is rendered');
    centre.click();
    const expected = midBook.view(target);
    const text = window.document.getElementById('detail').textContent;
    if (expected.status === 'cited') {
      assert.ok(text.includes('v' + expected.versionInfo.version), 'mid-stream version shown');
    } else {
      assert.ok(text.includes(expected.pendingKey) || /待补/.test(text), 'mid-stream pending shown');
    }
    // resume to completion
    window.document.getElementById('btn-stream').click();
    await waitFor(dom, () => window.__engineSession.byteCount >= window.__engineSession.rawLen,
      'stream complete', 20000);
    await tick(50);

    // final rendering must match a fresh whole-band replay
    const whole = new Engine.ReadSession();
    whole.push(new Uint8Array(raw));
    whole.end();
    const finalBook = window.__engineSession.book;
    assert.deepStrictEqual(
      finalBook.summary(), whole.summary(),
      'final streamed summary equals whole-band replay',
    );
    assert.deepStrictEqual(
      finalBook.pendingList().map((p) => p.key).sort(),
      whole.book.pendingList().map((p) => p.key).sort(),
      'final pending list equals whole-band replay',
    );
    console.log(`ui: streaming mid-band click + completion — OK (clicked #${target})`);
  }

  console.log('ui: OK');
}

main().catch((e) => {
  console.error('ui: FAILED', e.stack || e.message);
  process.exit(1);
});
