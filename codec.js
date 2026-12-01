/*
 * DesmosFS codec
 * ---------------
 * Compresses file bytes with CompressionStream("deflate"), packs them into
 * 48-bit integers (6 bytes per value), and stores those integers in Desmos
 * list expressions. Each value is < 2^48, comfortably below 2^53 - 1, so it
 * survives IEEE-754 double handling inside Desmos without rounding.
 *
 * Large files are split across several graphs. The compressed byte stream is
 * divided into byte ranges; every range becomes one graph payload carrying the
 * same fileId plus chunkOffset/chunkBytes, so any set of graph states can be
 * joined back into the original file.
 *
 * This file is a classic content script (no ES modules) and exposes
 * globalThis.DesmosFS for content.js.
 */
(function (global) {
  'use strict';

  if (global.DesmosFS) return;

  var HEADER_PREFIX = 'DESMOSFS::';
  var FOLDER_TITLE = 'DesmosFS Payload (Do Not Edit)';
  var CODEC_VERSION = 2;
  var LEGACY_VERSION = 1;
  var BYTES_PER_WORD = 6;
  var BITS_PER_WORD = 48;
  var MAX_WORD = (1n << 48n) - 1n;
  var MAX_WORD_NUMBER = 281474976710655; // 2^48 - 1, exact as a double
  var LIST_CAPACITY = 10000;
  // Desmos reportedly rejects save request bodies above about 5 MB. The
  // complete serialized graph state is measured against this before setState.
  var MAX_GRAPH_BYTES = 5 * 1024 * 1024;
  // Planning estimate: a random 6-byte word becomes a 14-15 digit number plus
  // a comma in the list LaTeX, and JSON escapes every backslash.
  var LATEX_BYTES_PER_COMPRESSED_BYTE = 2.75;
  var PART_FIXED_OVERHEAD = 8192;
  // Packed payloads must leave room for the rest of the graph state.
  var PART_BUDGET_RATIO = 0.92;
  var ID_PREFIX = 'desmosfs_';
  var LIST_LATEX_RE = /^L_\{(\d+)\}=/;

  /* ------------------------------------------------------------------ *
   * Byte helpers
   * ------------------------------------------------------------------ */

  function bytesToHex(bytes) {
    var hex = '';
    for (var i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
  }

  /*
   * SHA-256 in plain JavaScript.
   *
   * crypto.subtle is deliberately not used: in a Firefox content script it
   * returns an ArrayBuffer owned by the page's compartment, and building a
   * typed array over it throws
   *   Permission denied to access property "constructor"
   * This implementation only touches ordinary numbers, so it cannot fail that
   * way in any browser.
   */
  var SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];

  function rotr(value, bits) {
    return (value >>> bits) | (value << (32 - bits));
  }

  function sha256Bytes(input) {
    var bytes = toLocalBytes(input);
    var length = bytes.length;
    var bitLength = length * 8;
    var paddedLength = Math.ceil((length + 9) / 64) * 64;
    var padded = new Uint8Array(paddedLength);
    padded.set(bytes);
    padded[length] = 0x80;

    var highBits = Math.floor(bitLength / 0x100000000);
    var lowBits = bitLength >>> 0;
    padded[paddedLength - 8] = (highBits >>> 24) & 0xff;
    padded[paddedLength - 7] = (highBits >>> 16) & 0xff;
    padded[paddedLength - 6] = (highBits >>> 8) & 0xff;
    padded[paddedLength - 5] = highBits & 0xff;
    padded[paddedLength - 4] = (lowBits >>> 24) & 0xff;
    padded[paddedLength - 3] = (lowBits >>> 16) & 0xff;
    padded[paddedLength - 2] = (lowBits >>> 8) & 0xff;
    padded[paddedLength - 1] = lowBits & 0xff;

    var h0 = 0x6a09e667;
    var h1 = 0xbb67ae85;
    var h2 = 0x3c6ef372;
    var h3 = 0xa54ff53a;
    var h4 = 0x510e527f;
    var h5 = 0x9b05688c;
    var h6 = 0x1f83d9ab;
    var h7 = 0x5be0cd19;
    var w = new Int32Array(64);

    for (var offset = 0; offset < paddedLength; offset += 64) {
      for (var i = 0; i < 16; i++) {
        var j = offset + i * 4;
        w[i] = ((padded[j] << 24) | (padded[j + 1] << 16) | (padded[j + 2] << 8) | padded[j + 3]) | 0;
      }
      for (var k = 16; k < 64; k++) {
        var s0 = rotr(w[k - 15], 7) ^ rotr(w[k - 15], 18) ^ (w[k - 15] >>> 3);
        var s1 = rotr(w[k - 2], 17) ^ rotr(w[k - 2], 19) ^ (w[k - 2] >>> 10);
        w[k] = (w[k - 16] + s0 + w[k - 7] + s1) | 0;
      }

      var a = h0;
      var b = h1;
      var c = h2;
      var d = h3;
      var e = h4;
      var f = h5;
      var g = h6;
      var h = h7;

      for (var r = 0; r < 64; r++) {
        var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        var ch = (e & f) ^ (~e & g);
        var temp1 = (h + S1 + ch + SHA256_K[r] + w[r]) | 0;
        var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var temp2 = (S0 + maj) | 0;

        h = g;
        g = f;
        f = e;
        e = (d + temp1) | 0;
        d = c;
        c = b;
        b = a;
        a = (temp1 + temp2) | 0;
      }

      h0 = (h0 + a) | 0;
      h1 = (h1 + b) | 0;
      h2 = (h2 + c) | 0;
      h3 = (h3 + d) | 0;
      h4 = (h4 + e) | 0;
      h5 = (h5 + f) | 0;
      h6 = (h6 + g) | 0;
      h7 = (h7 + h) | 0;
    }

    var digest = new Uint8Array(32);
    var words = [h0, h1, h2, h3, h4, h5, h6, h7];
    for (var n = 0; n < 8; n++) {
      digest[n * 4] = (words[n] >>> 24) & 0xff;
      digest[n * 4 + 1] = (words[n] >>> 16) & 0xff;
      digest[n * 4 + 2] = (words[n] >>> 8) & 0xff;
      digest[n * 4 + 3] = words[n] & 0xff;
    }
    return digest;
  }

  async function sha256Hex(bytes) {
    return bytesToHex(sha256Bytes(bytes));
  }

  function assertStreamSupport() {
    if (typeof global.CompressionStream !== 'function' || typeof global.DecompressionStream !== 'function') {
      throw new Error(
        'This browser does not support CompressionStream/DecompressionStream. ' +
        'Use Firefox 113+ or a current Chrome/Edge.'
      );
    }
  }

  /**
   * Read a stream into local bytes chunk by chunk. Response.arrayBuffer() is
   * avoided because in a Firefox content script its result belongs to the
   * page's compartment; each chunk is copied by index instead.
   */
  async function readStreamBytes(stream) {
    var reader = stream.getReader();
    var chunks = [];
    var total = 0;

    for (;;) {
      var step = await reader.read();
      if (step.done) break;
      var chunk = toLocalBytes(step.value);
      chunks.push(chunk);
      total += chunk.length;
    }

    var bytes = new Uint8Array(total);
    var at = 0;
    for (var i = 0; i < chunks.length; i++) {
      bytes.set(chunks[i], at);
      at += chunks[i].length;
    }
    return bytes;
  }

  async function transformStream(bytes, mode) {
    assertStreamSupport();
    var StreamCtor = mode === 'compress' ? global.CompressionStream : global.DecompressionStream;
    var input = new Blob([toLocalBytes(bytes)]);
    var stream = input.stream().pipeThrough(new StreamCtor('deflate'));
    return readStreamBytes(stream);
  }

  function deflate(bytes) {
    return transformStream(bytes, 'compress');
  }

  function inflate(bytes) {
    return transformStream(bytes, 'decompress');
  }

  /* ------------------------------------------------------------------ *
   * 48-bit packing
   * ------------------------------------------------------------------ */

  /**
   * Pack bytes into 6-byte words, big-endian, using BigInt shifts.
   * Missing trailing bytes in the final word are zero-padded on the right
   * (low bits), and lastChunkBytes records how many bytes are real.
   *
   * @param {Uint8Array} bytes
   * @returns {{words: number[], lastChunkBytes: number}}
   */
  function packBytes(bytes) {
    var total = bytes.length;
    var wordCount = Math.ceil(total / BYTES_PER_WORD);
    var words = new Array(wordCount);

    for (var w = 0; w < wordCount; w++) {
      var value = 0n;
      for (var b = 0; b < BYTES_PER_WORD; b++) {
        var index = w * BYTES_PER_WORD + b;
        var byte = index < total ? bytes[index] : 0;
        value = (value << 8n) | BigInt(byte);
      }
      if (value > MAX_WORD) {
        throw new Error('Internal packing error: word exceeded 48 bits.');
      }
      words[w] = Number(value);
    }

    return {
      words: words,
      lastChunkBytes: total === 0 ? 0 : total - (wordCount - 1) * BYTES_PER_WORD
    };
  }

  /**
   * Reverse packBytes(). The final word only contributes lastChunkBytes bytes.
   *
   * @param {number[]} words
   * @param {number} lastChunkBytes
   * @returns {Uint8Array}
   */
  function unpackValues(words, lastChunkBytes) {
    if (!Number.isInteger(lastChunkBytes) || lastChunkBytes < 1 || lastChunkBytes > BYTES_PER_WORD) {
      throw new Error('Payload metadata has an invalid final chunk length.');
    }
    if (!Array.isArray(words) || words.length === 0) return new Uint8Array(0);

    var total = (words.length - 1) * BYTES_PER_WORD + lastChunkBytes;
    var bytes = new Uint8Array(total);

    for (var w = 0; w < words.length; w++) {
      var numeric = words[w];
      if (!Number.isSafeInteger(numeric) || numeric < 0 || numeric > MAX_WORD_NUMBER) {
        throw new Error(
          'A stored value is outside the safe 48-bit range. The graph payload may be corrupted.'
        );
      }
      var value = BigInt(numeric);
      for (var b = BYTES_PER_WORD - 1; b >= 0; b--) {
        var position = w * BYTES_PER_WORD + b;
        if (position < total) {
          bytes[position] = Number(value & 0xffn);
        }
        value >>= 8n;
      }
    }

    return bytes;
  }

  function splitIntoLists(words) {
    var lists = [];
    for (var i = 0; i < words.length; i += LIST_CAPACITY) {
      lists.push(words.slice(i, i + LIST_CAPACITY));
    }
    return lists.length ? lists : [[]];
  }

  function listLatex(index, values) {
    return 'L_{' + index + '}=\\left[' + values.join(',') + '\\right]';
  }

  /**
   * Estimate the LaTeX/JSON footprint of the payload inside a Desmos graph.
   * Every 6-byte value becomes up to 15 digits plus a comma, and JSON escapes
   * the LaTeX backslashes. The 5% margin keeps the estimate conservative.
   */
  function estimateGraphBytes(header, lists) {
    var total = HEADER_PREFIX.length + JSON.stringify(header).length + 512;
    for (var i = 0; i < lists.length; i++) {
      total += listLatex(i + 1, lists[i]).length + 2;
    }
    return Math.ceil(total * 1.05);
  }

  /**
   * UTF-8 size of a complete graph state, as it is sent to Desmos on save.
   * Used to enforce the real limit: the whole graph must fit, not just the
   * DesmosFS payload.
   */
  function measureGraphStateBytes(state) {
    var json = JSON.stringify(state);
    if (typeof TextEncoder === 'function') {
      return new TextEncoder().encode(json).length;
    }
    return json.length;
  }

  /* ------------------------------------------------------------------ *
   * File preparation and part planning
   * ------------------------------------------------------------------ */

  function randomToken() {
    if (global.crypto && typeof global.crypto.getRandomValues === 'function') {
      var buffer = new Uint8Array(8);
      global.crypto.getRandomValues(buffer);
      return bytesToHex(buffer);
    }
    return Math.random().toString(16).slice(2, 18);
  }

  /**
   * Copy bytes into an array that belongs to this script's own compartment.
   *
   * Firefox content scripts get the page's File through an Xray wrapper. Any
   * typed array or ArrayBuffer derived from it keeps "elevated" privileges,
   * and using one throws
   *   Permission denied to access property "constructor"
   * from `new Uint8Array(buffer)`, `.subarray()`, `new Blob([bytes])`, crypto,
   * and so on. Indexed reads are allowed, so an explicit element copy always
   * produces a normal array that the rest of the pipeline can use.
   */
  function copyIntoLocalBytes(source) {
    var length = source && typeof source.length === 'number' ? source.length : 0;
    var bytes = new Uint8Array(length);
    for (var i = 0; i < length; i++) {
      bytes[i] = source[i] & 0xff;
    }
    return bytes;
  }

  /**
   * Turn any ArrayBuffer or typed array (including one a browser API returned
   * to a Firefox content script with elevated privileges) into a plain
   * script-owned Uint8Array. Indexed reads are allowed; methods such as
   * subarray() on the original are not, so the copy happens byte by byte.
   */
  function toLocalBytes(value) {
    if (!value) return new Uint8Array(0);
    if (typeof value.length === 'number') return copyIntoLocalBytes(value);
    try {
      return copyIntoLocalBytes(new Uint8Array(value));
    } catch (error) {
      throw new Error('This browser refused access to the buffer (' + (error && error.message ? error.message : String(error)) + ').');
    }
  }

  function readWithFileReader(file, mode) {
    return new Promise(function (resolve, reject) {
      var Reader = global.FileReader;
      if (typeof Reader !== 'function') {
        reject(new Error('FileReader is unavailable.'));
        return;
      }

      var reader = new Reader();
      reader.onload = function () {
        try {
          if (mode === 'text') {
            var text = String(reader.result);
            var bytes = new Uint8Array(text.length);
            for (var i = 0; i < text.length; i++) {
              bytes[i] = text.charCodeAt(i) & 0xff;
            }
            resolve(bytes);
            return;
          }
          resolve(copyIntoLocalBytes(new Uint8Array(reader.result)));
        } catch (error) {
          reject(error);
        }
      };
      reader.onerror = function () {
        reject(reader.error || new Error('The selected file could not be read.'));
      };

      if (mode === 'text') reader.readAsBinaryString(file);
      else reader.readAsArrayBuffer(file);
    });
  }

  /**
   * Read a File into plain bytes, trying the paths in order of speed and
   * falling back whenever the browser refuses a cross-compartment object.
   */
  async function readFileBytes(file) {
    if (!file || typeof file !== 'object' || typeof file.size !== 'number') {
      throw new Error('No file was provided.');
    }

    var problems = [];

    if (typeof file.arrayBuffer === 'function') {
      try {
        return copyIntoLocalBytes(new Uint8Array(await file.arrayBuffer()));
      } catch (error) {
        problems.push(error && error.message ? error.message : String(error));
      }
    }

    try {
      return await readWithFileReader(file, 'buffer');
    } catch (error) {
      problems.push(error && error.message ? error.message : String(error));
    }

    try {
      return await readWithFileReader(file, 'text');
    } catch (error) {
      problems.push(error && error.message ? error.message : String(error));
    }

    throw new Error(
      'The selected file could not be read (' + problems.join('; ') + ').'
    );
  }

  /**
   * Compress a file once and describe it. The returned object is the shared
   * metadata for every part; only the byte range changes per graph.
   */
  async function prepareFile(file) {
    var original;
    try {
      original = await readFileBytes(file);
    } catch (error) {
      throw new Error('Could not read the file: ' + (error && error.message ? error.message : String(error)));
    }

    var compressed;
    try {
      compressed = await deflate(original);
    } catch (error) {
      throw new Error('Compression failed: ' + (error && error.message ? error.message : String(error)));
    }

    var sha256;
    try {
      sha256 = await sha256Hex(original);
    } catch (error) {
      throw new Error('Checksum failed: ' + (error && error.message ? error.message : String(error)));
    }

    return {
      fileId: randomToken(),
      filename: typeof file.name === 'string' && file.name ? file.name : 'download.bin',
      mimeType: typeof file.type === 'string' && file.type ? file.type : 'application/octet-stream',
      originalSize: original.length,
      compressed: compressed,
      compressedSize: compressed.length,
      sha256: sha256,
      lastChunkBytes: compressed.length % BYTES_PER_WORD || BYTES_PER_WORD
    };
  }

  /**
   * Divide the compressed stream into byte ranges small enough that each one
   * should fit a single graph. The writer measures every real graph state and
   * trims a part if the estimate was optimistic, so this only has to be close.
   *
   * @param {number} compressedSize
   * @param {number} [limitBytes]
   * @returns {{partIndex: number, chunkOffset: number, chunkBytes: number}[]}
   */
  function planParts(compressedSize, limitBytes) {
    var size = Math.max(0, Math.floor(compressedSize) || 0);
    var limit = limitBytes || MAX_GRAPH_BYTES;
    var available = Math.floor(limit * PART_BUDGET_RATIO) - PART_FIXED_OVERHEAD;
    var capacity = Math.max(BYTES_PER_WORD, Math.floor(available / LATEX_BYTES_PER_COMPRESSED_BYTE));

    var parts = [];
    for (var offset = 0; offset < size; offset += capacity) {
      parts.push({
        partIndex: parts.length,
        chunkOffset: offset,
        chunkBytes: Math.min(capacity, size - offset)
      });
    }

    if (!parts.length) {
      parts.push({ partIndex: 0, chunkOffset: 0, chunkBytes: 0 });
    }
    return parts;
  }

  function buildPartHeader(source, part, partCount) {
    var chunkBytes = Math.max(0, Math.floor(part.chunkBytes) || 0);
    return {
      version: CODEC_VERSION,
      fileId: source.fileId,
      partIndex: part.partIndex,
      partCount: partCount || 0,
      chunkOffset: part.chunkOffset,
      chunkBytes: chunkBytes,
      filename: source.filename,
      mimeType: source.mimeType,
      originalSize: source.originalSize,
      compressedSize: source.compressedSize,
      sha256: source.sha256,
      listCount: 0, // filled in by payloadForPart
      lastChunkBytes: chunkBytes % BYTES_PER_WORD || BYTES_PER_WORD
    };
  }

  /**
   * Build the header + packed lists for one byte range of a prepared file.
   *
   * @param {{compressed: Uint8Array, compressedSize: number}} source
   * @param {{partIndex: number, chunkOffset: number, chunkBytes: number, partCount?: number}} part
   * @param {number} partCount
   */
  function payloadForPart(source, part, partCount) {
    var start = part.chunkOffset;
    var end = Math.min(source.compressedSize, start + part.chunkBytes);
    // Copy instead of subarray(): Firefox content scripts cannot call typed
    // array methods on buffers that came from another compartment.
    var slice = new Uint8Array(Math.max(0, end - start));
    for (var i = 0; i < slice.length; i++) {
      slice[i] = source.compressed[start + i] & 0xff;
    }
    var packed = packBytes(slice);
    var lists = splitIntoLists(packed.words);

    var header = buildPartHeader(source, {
      partIndex: part.partIndex,
      chunkOffset: start,
      chunkBytes: slice.length
    }, partCount || part.partCount || 0);
    header.listCount = lists.length;

    return { header: header, lists: lists };
  }

  /* ------------------------------------------------------------------ *
   * Desmos state helpers
   * ------------------------------------------------------------------ */

  function isPayloadItem(item) {
    if (!item || typeof item !== 'object') return false;
    if (typeof item.id === 'string' && item.id.indexOf(ID_PREFIX) === 0) return true;
    if (item.type === 'folder' && item.title === FOLDER_TITLE) return true;
    return item.type === 'text' && typeof item.text === 'string' && item.text.indexOf(HEADER_PREFIX) === 0;
  }

  /**
   * Return a copy of the graph state with any previous DesmosFS payload
   * removed and the new note + collapsed folder + list expressions appended.
   */
  function buildStateWithPayload(baseState, header, lists) {
    var base = baseState && typeof baseState === 'object' ? baseState : {};
    var expressions = base.expressions && typeof base.expressions === 'object' ? base.expressions : {};
    var existing = Array.isArray(expressions.list) ? expressions.list : [];
    var kept = existing.filter(function (item) {
      return !isPayloadItem(item);
    });

    var token = randomToken().slice(0, 8);
    var folderId = ID_PREFIX + 'folder_' + token;
    var items = [
      { type: 'folder', id: folderId, title: FOLDER_TITLE, collapsed: true },
      { type: 'text', id: ID_PREFIX + 'note_' + token, folderId: folderId, text: HEADER_PREFIX + JSON.stringify(header) }
    ];

    lists.forEach(function (values, index) {
      items.push({
        type: 'expression',
        id: ID_PREFIX + 'list_' + (index + 1) + '_' + token,
        folderId: folderId,
        latex: listLatex(index + 1, values)
      });
    });

    var nextState = Object.assign({}, base);
    nextState.expressions = Object.assign({}, expressions, { list: kept.concat(items) });
    return nextState;
  }

  function parseNumericToken(token) {
    if (typeof token !== 'string') return NaN;
    var value = token.trim();
    if (!value) return NaN;
    if (value.charAt(0) === '+') value = value.slice(1);
    if (value.length > 1 && value.charAt(0) === '{' && value.charAt(value.length - 1) === '}') {
      value = value.slice(1, -1);
    }

    if (/^-?\d+$/.test(value)) return Number(value);
    if (/^-?\d+\.\d+$/.test(value)) return Number(value);

    // Desmos can occasionally render large numbers as scientific notation.
    var dot = /^(-?\d+(?:\.\d+)?)\\cdot10\^\{?(-?\d+)\}?$/.exec(value);
    if (dot) return Number(dot[1]) * Math.pow(10, Number(dot[2]));

    var times = /^(-?\d+(?:\.\d+)?)\\times10\^\{?(-?\d+)\}?$/.exec(value);
    if (times) return Number(times[1]) * Math.pow(10, Number(times[2]));

    if (/^-?\d+(?:\.\d+)?e[+-]?\d+$/i.test(value)) return Number(value);
    return NaN;
  }

  function parseNumericList(latex) {
    // Drop Desmos's \left[...\right] sizing macros before looking for
    // brackets, otherwise "\right" would be mistaken for a list value.
    var compact = String(latex).replace(/\\left|\\right/g, '').replace(/\s+/g, '');
    var open = compact.indexOf('[');
    var close = compact.lastIndexOf(']');
    if (open === -1 || close === -1 || close <= open) return null;

    var body = compact.slice(open + 1, close);
    if (!body) return [];
    return body.split(',').map(parseNumericToken);
  }

  function isHex(value, length) {
    return typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value);
  }

  /**
   * Find the DesmosFS header note and rebuild the packed word array.
   * Returns null when the graph has no DesmosFS payload.
   */
  function readPayloadFromState(state) {
    var list = state && state.expressions && Array.isArray(state.expressions.list)
      ? state.expressions.list
      : [];

    var note = null;
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (item && item.type === 'text' && typeof item.text === 'string' &&
          item.text.indexOf(HEADER_PREFIX) === 0) {
        note = item;
      }
    }
    if (!note) return null;

    var header;
    try {
      header = JSON.parse(note.text.slice(HEADER_PREFIX.length));
    } catch (error) {
      throw new Error('The DesmosFS header note is not valid JSON.');
    }

    if (!header || (header.version !== CODEC_VERSION && header.version !== LEGACY_VERSION)) {
      throw new Error('Unsupported DesmosFS payload version: ' + (header && header.version));
    }
    if (!Number.isInteger(header.listCount) || header.listCount < 1 || header.listCount > 1000) {
      throw new Error('The DesmosFS header has an invalid list count.');
    }
    if (!Number.isInteger(header.lastChunkBytes) || header.lastChunkBytes < 1 ||
        header.lastChunkBytes > BYTES_PER_WORD) {
      throw new Error('The DesmosFS header has an invalid final chunk length.');
    }
    if (!Number.isInteger(header.compressedSize) || header.compressedSize < 0) {
      throw new Error('The DesmosFS header has an invalid compressed size.');
    }
    if (!Number.isInteger(header.originalSize) || header.originalSize < 0) {
      throw new Error('The DesmosFS header has an invalid original size.');
    }
    if (typeof header.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(header.sha256)) {
      throw new Error('The DesmosFS header has an invalid SHA-256 value.');
    }
    if (typeof header.filename !== 'string' || !header.filename) {
      throw new Error('The DesmosFS header has no filename.');
    }

    // Version 1 graphs stored the whole file in one state with no part fields.
    if (header.version === LEGACY_VERSION) {
      header.fileId = header.sha256.slice(0, 16);
      header.partIndex = 0;
      header.partCount = 1;
      header.chunkOffset = 0;
      header.chunkBytes = header.compressedSize;
    }

    if (!isHex(header.fileId, 16) && !isHex(header.fileId, 32)) {
      throw new Error('The DesmosFS header has an invalid file id.');
    }
    if (!Number.isInteger(header.partIndex) || header.partIndex < 0) {
      throw new Error('The DesmosFS header has an invalid part index.');
    }
    if (!Number.isInteger(header.partCount) || header.partCount < 0) {
      throw new Error('The DesmosFS header has an invalid part count.');
    }
    if (!Number.isInteger(header.chunkOffset) || header.chunkOffset < 0) {
      throw new Error('The DesmosFS header has an invalid chunk offset.');
    }
    if (!Number.isInteger(header.chunkBytes) || header.chunkBytes <= 0 ||
        header.chunkOffset + header.chunkBytes > header.compressedSize) {
      throw new Error('The DesmosFS header has an invalid chunk length.');
    }

    var folderId = note.folderId;
    var byIndex = {};

    for (var j = 0; j < list.length; j++) {
      var expression = list[j];
      if (!expression || expression.type !== 'expression' || typeof expression.latex !== 'string') continue;

      var isOurs = (folderId && expression.folderId === folderId) ||
        (typeof expression.id === 'string' && expression.id.indexOf(ID_PREFIX) === 0);
      if (!isOurs) continue;

      var compact = expression.latex.replace(/\s+/g, '');
      var match = LIST_LATEX_RE.exec(compact);
      if (!match) continue;

      var index = Number(match[1]);
      if (index >= 1 && index <= header.listCount) {
        byIndex[index] = expression.latex;
      }
    }

    var words = [];
    for (var n = 1; n <= header.listCount; n++) {
      if (typeof byIndex[n] !== 'string') {
        throw new Error('The payload list L_{' + n + '} is missing from the DesmosFS folder.');
      }
      var values = parseNumericList(byIndex[n]);
      if (!values) {
        throw new Error('Could not parse the payload list L_{' + n + '}.');
      }
      for (var v = 0; v < values.length; v++) {
        var value = values[v];
        if (!Number.isSafeInteger(value) || value < 0 || value > MAX_WORD_NUMBER) {
          throw new Error('Payload list L_{' + n + '} contains a corrupted value.');
        }
        words.push(value);
      }
    }

    var expectedWords = header.chunkBytes === 0
      ? 0
      : Math.ceil(header.chunkBytes / BYTES_PER_WORD);
    if (words.length !== expectedWords) {
      throw new Error(
        'The payload is incomplete: expected ' + expectedWords + ' values but found ' +
        words.length + '.'
      );
    }

    return { header: header, words: words };
  }

  /* ------------------------------------------------------------------ *
   * Public operations
   * ------------------------------------------------------------------ */

  /**
   * Assemble one or more graph payloads into the original file.
   * Parts are matched by byte offset, so their order in the argument does not
   * matter and duplicate links are harmless.
   */
  async function decodeParts(payloads) {
    if (!payloads || !payloads.length) {
      throw new Error('No DesmosFS payload was supplied.');
    }

    var parts = payloads.slice().sort(function (a, b) {
      return a.header.chunkOffset - b.header.chunkOffset;
    });
    var first = parts[0].header;
    var seen = {};

    for (var p = 0; p < parts.length; p++) {
      var candidate = parts[p].header;
      if (candidate.fileId !== first.fileId) {
        throw new Error('These graphs hold different files (' + candidate.filename + ' and ' + first.filename + ').');
      }
      if (candidate.compressedSize !== first.compressedSize || candidate.sha256 !== first.sha256) {
        throw new Error('These graphs disagree about the file they hold; they are not parts of the same upload.');
      }
      if (seen[candidate.chunkOffset]) {
        parts.splice(p, 1);
        p--;
        continue;
      }
      seen[candidate.chunkOffset] = true;
    }

    var chunks = [];
    var offset = 0;

    for (var i = 0; i < parts.length; i++) {
      var header = parts[i].header;
      if (header.chunkOffset > offset) {
        throw new Error(
          'Part ' + (parts[i].header.partIndex + 1) + ' begins at compressed byte ' +
          header.chunkOffset + ', but the previous part ended at byte ' + offset +
          '. Paste the missing graph link to decode this file.'
        );
      }
      if (header.chunkOffset < offset) {
        throw new Error('Two graph links overlap; they cannot be parts of the same upload.');
      }

      var expectedWords = Math.ceil(header.chunkBytes / BYTES_PER_WORD);
      if (parts[i].words.length !== expectedWords) {
        throw new Error(
          'Part ' + (header.partIndex + 1) + ' has ' + parts[i].words.length +
          ' values but its header describes ' + expectedWords + '.'
        );
      }

      // Unpack each part with its own padding length; parts need not be word
      // aligned, so the padding bytes must be dropped before joining.
      var chunk = unpackValues(parts[i].words, header.lastChunkBytes);
      if (chunk.length !== header.chunkBytes) {
        throw new Error(
          'Part ' + (header.partIndex + 1) + ' holds ' + chunk.length +
          ' bytes but its header describes ' + header.chunkBytes + '.'
        );
      }

      chunks.push(chunk);
      offset += header.chunkBytes;
    }

    if (offset !== first.compressedSize) {
      throw new Error(
        'Found ' + offset + ' of ' + first.compressedSize +
        ' compressed bytes. Paste the links for the remaining graphs to decode this file.'
      );
    }

    var compressed = new Uint8Array(offset);
    var writeAt = 0;
    for (var c = 0; c < chunks.length; c++) {
      compressed.set(chunks[c], writeAt);
      writeAt += chunks[c].length;
    }

    if (compressed.length !== first.compressedSize) {
      throw new Error('The payload byte count does not match its metadata.');
    }

    var bytes;
    try {
      bytes = await inflate(compressed);
    } catch (error) {
      throw new Error('The compressed payload could not be decompressed; the graph may be corrupted.');
    }

    var actualSha256 = await sha256Hex(bytes);
    var verified = actualSha256 === first.sha256 && bytes.length === first.originalSize;

    return {
      header: Object.assign({}, first, { partCount: parts.length }),
      bytes: bytes,
      actualSha256: actualSha256,
      verified: verified,
      partCount: parts.length
    };
  }

  /**
   * Decode the DesmosFS payload of a single graph state. Throws an error with
   * a `partial` header when the graph only holds one part of a split file.
   */
  async function decodeState(state) {
    var payload = readPayloadFromState(state);
    if (!payload) return null;

    if (payload.header.chunkBytes < payload.header.compressedSize) {
      var error = new Error(
        'This graph holds part ' + (payload.header.partIndex + 1) +
        (payload.header.partCount ? ' of ' + payload.header.partCount : '') +
        ' (compressed bytes ' + payload.header.chunkOffset + '–' +
        (payload.header.chunkOffset + payload.header.chunkBytes) + ' of ' +
        payload.header.compressedSize + '). Paste every graph link to decode it.'
      );
      error.partial = payload.header;
      throw error;
    }

    return decodeParts([payload]);
  }

  global.DesmosFS = {
    HEADER_PREFIX: HEADER_PREFIX,
    FOLDER_TITLE: FOLDER_TITLE,
    CODEC_VERSION: CODEC_VERSION,
    BYTES_PER_WORD: BYTES_PER_WORD,
    BITS_PER_WORD: BITS_PER_WORD,
    LIST_CAPACITY: LIST_CAPACITY,
    MAX_GRAPH_BYTES: MAX_GRAPH_BYTES,
    MAX_WORD_NUMBER: MAX_WORD_NUMBER,
    estimateGraphBytes: estimateGraphBytes,
    measureGraphStateBytes: measureGraphStateBytes,
    packBytes: packBytes,
    unpackValues: unpackValues,
    sha256Bytes: sha256Bytes,
    sha256Hex: sha256Hex,
    deflate: deflate,
    inflate: inflate,
    randomToken: randomToken,
    readFileBytes: readFileBytes,
    toLocalBytes: toLocalBytes,
    prepareFile: prepareFile,
    planParts: planParts,
    payloadForPart: payloadForPart,
    buildStateWithPayload: buildStateWithPayload,
    readPayloadFromState: readPayloadFromState,
    decodeParts: decodeParts,
    decodeState: decodeState
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
