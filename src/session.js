'use strict';

// Read-pattern window session: the engine the UI talks to.
//
// A session owns one band (or a concatenated stream), a streaming parser and a
// HuaBook.  Feeding it is incremental: `push(bytes)` may be called with any
// chunking, and `click(instanceId)` returns the version info, expansion
// position and pending status for that flower centre at the current prefix.
// The answer depends only on the bytes fed so far, never on chunk boundaries.

const { BandParser } = require('./parser');
const { HuaBook } = require('./huabook');

class ReadSession {
  constructor(options = {}) {
    this.book = new HuaBook();
    this.parser = new BandParser((rec) => {
      this.book.apply(rec);
      this._onRecord(rec);
    });
    this.listeners = new Set();
    this.byteCount = 0;
    this.lastEventIndex = 0;
    if (options.onRecord) this.listeners.add(options.onRecord);
  }

  _onRecord(rec) {
    for (const fn of this.listeners) fn(rec, this);
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  push(chunk) {
    this.byteCount += chunk.length;
    this.parser.write(chunk);
    return this;
  }

  end() {
    this.parser.end();
    return this;
  }

  // The read-pattern window payload for one flower centre.
  click(instanceId) {
    const v = this.book.view(instanceId);
    if (!v) return null;
    return {
      ...v,
      citedName: v.versionInfo ? v.versionInfo.name : null,
      isNameDeclared: this.book.hasName(v.nameId),
      pending: v.status === 'pending',
      pendingList: v.status === 'pending' ? this.book.pendingList() : [],
      band: this.book.summary(),
    };
  }

  // All flower centres currently known, cheaply (for rendering an index).
  instances() {
    const ids = this.book.instanceIds();
    const out = new Array(ids.length);
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const v = this.book.view(id);
      out[i] = {
        instanceId: id,
        nameId: v.nameId,
        citedVersion: v.citedVersion,
        status: v.status,
        depth: v.depth,
        openAbs: v.openAbs,
        openEnd: v.openEnd,
        closeAbs: v.closeAbs,
      };
    }
    return out;
  }

  pending() {
    return this.book.pendingList();
  }

  summary() {
    return this.book.summary();
  }

  faultBreakdown() {
    return this.book.faultBreakdown();
  }

  versions(nameId) {
    return this.book.nameVersions(nameId);
  }
}

module.exports = { ReadSession };
