'use strict';

// Shared UTF-8 codecs. The decoder is fatal: a record that passed CRC but
// contains an invalid byte sequence is a structural fault, not text.

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf8Encoder = new TextEncoder();

function decodeUtf8(bytes) {
  return utf8Decoder.decode(bytes);
}

function tryDecodeUtf8(bytes) {
  try {
    return utf8Decoder.decode(bytes);
  } catch (e) {
    return null;
  }
}

module.exports = { utf8Decoder, utf8Encoder, decodeUtf8, tryDecodeUtf8 };
