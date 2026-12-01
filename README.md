# DesmosFS

DesmosFS is a cross-browser Manifest V3 extension that stores files inside Desmos graphs. Drop one or more files into the floating panel on a Desmos calculator page and DesmosFS compresses each one, packs it into 48-bit integers, and writes those integers into collapsed Desmos list expressions. A file that does not fit one graph is split across as many graphs as it needs; the panel offers a saving tab that writes each part into a fresh graph and saves it to your Desmos account, then carries on with the next queued file. To get a file back, open the graph as before, import its manifest, or paste the list of graph links into the Decode tab: DesmosFS reads every graph, joins the parts, verifies the SHA-256 hash, and offers a download.

Because the data is encoded, not encrypted, anyone with the graph can read it.

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | Manifest V3 entry point for Chrome, Edge and Firefox |
| `content.js` | Floating panel, bridge messaging, multi-graph saving tab, encode/decode UI flows |
| `page_bridge.js` | Main-page script that calls `window.Calc.getState()` / `setState()` |
| `codec.js` | Compression, 48-bit packing, part planning and assembly, Desmos state construction/parsing |
| `ui.css` | Scoped styling for the floating panel |

There is no build step and no dependency installation. Load the folder as-is.

## Install

### Chrome / Edge

1. Open `chrome://extensions` (Edge: `edge://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select this folder (the one containing `manifest.json`).
4. Open or reload `https://www.desmos.com/calculator`. A small **Σ DesmosFS** pill appears in the bottom-right corner.

If you edit the source, click the extension's reload button on the extensions page and reload the Desmos tab.

### Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…**.
3. Select `manifest.json` from this folder.
4. Open or reload `https://www.desmos.com/calculator`.

A temporary add-on is removed when Firefox restarts. Installing permanently requires packaging and signing the extension (for example through AMO); a temporary add-on is enough for development and testing.

Firefox 127+ treats MV3 host permissions as user-controlled. If the panel does not appear, open `about:addons` → **DesmosFS** → **Permissions** and allow access to `https://www.desmos.com`.

Firefox 113 or newer is required. That is the first version with both MV3 support and `CompressionStream`.


### Compression and 48-bit packing

Encoding pipeline:

1. Read the selected file into bytes owned by the extension script. Firefox content scripts receive the page's `File` through an Xray wrapper, so every buffer is copied byte by byte before use; using a buffer straight from the page throws `Permission denied to access property "constructor"`.
2. Compress it with `new CompressionStream("deflate")` (standard Web Streams, zlib-wrapped DEFLATE). Decoding uses `DecompressionStream("deflate")`.
3. Compute SHA-256 over the **original** bytes with a small in-script implementation (`sha256Bytes`), not `crypto.subtle`, which has the same cross-compartment problem in Firefox content scripts.
4. Divide the compressed stream into byte ranges that should fit one graph each (`planParts`).
5. Pack each range into 48-bit integers and split those integers into lists of at most 10,000 values.
6. Store a JSON header note and the lists inside a collapsed Desmos folder.

#### Why 48 bits

Each integer stores **6 bytes (48 bits)**:

```js
let value = 0n;
for (let i = 0; i < 6; i++) {
  value = (value << 8n) | BigInt(byteOrZero);
}
words.push(Number(value));   // at most 2^48 - 1
```

- `2^48 - 1 = 281,474,976,710,655`
- `Number.MAX_SAFE_INTEGER = 2^53 - 1 = 9,007,199,254,740,991`

Every packed value is therefore far below the largest exactly representable integer, so it survives Desmos's IEEE-754 double handling, JSON state serialization, and `.getState()` / `.setState()` round trips without rounding. BigInt is used for the shifts; the graph itself only ever sees ordinary JS numbers.

The final word is zero-padded on the right when the compressed byte length is not a multiple of six. The header stores `lastChunkBytes` (1–6), so the decoder knows exactly how many bytes of that final word are real. Without it, the padding zeros would appear as extra trailing bytes and corrupt the DEFLATE stream.

Each 6-byte value becomes up to 15 digits plus a comma, so the graph text is roughly 2.6× the compressed size. DesmosFS plans about **1.75 MB of compressed bytes per graph** (roughly 292,000 values, 30 lists of 10,000) and checks the real serialized state before writing, so a part that comes out larger than planned is trimmed and the remainder becomes the next part.

There is no input cap and no fixed limit on the number of graphs: a 4 MB random (incompressible) file becomes three graphs, and a highly compressible file of any size can still fit one. The practical cost of many parts is Desmos work and the number of graphs to save.

### Splitting a file across graphs

Parts are byte ranges of one compressed stream, so joining them is a concatenation followed by a single inflate — no part is compressed separately and there is no recompression cost.

```
file → DEFLATE → 1,751,002 bytes | 1,751,002 bytes | 693,591 bytes
                       │                  │                 │
                       ▼                  ▼                 ▼
                 graph 1 (part 0)   graph 2 (part 1)  graph 3 (part 2)
```

Each part stores its own `chunkOffset`/`chunkBytes` and its own `lastChunkBytes`, because a part is packed independently and its final 6-byte word may be padded. Decoding unpacks every part with its own padding length and then concatenates, which keeps the stream byte-exact regardless of where the part boundaries fell.

The decoder rejects anything that does not tile the stream: a gap reports the missing byte range, an overlap is refused, duplicate links are dropped, and parts that disagree about `fileId`, `sha256` or `compressedSize` are refused as different uploads. The SHA-256 and length check on the joined bytes is the final authority, so a corrupted part cannot silently produce a plausible file.

### Desmos expression layout

Desmos graph state stores a flat expression list. A folder is an entry of `type: "folder"`, and its children are entries carrying a matching `folderId` (this was verified against the live calculator rather than guessed). DesmosFS appends:

```
{ type: "folder", title: "DesmosFS Payload (Do Not Edit)", collapsed: true }
{ type: "text", folderId: <folder>, text: "DESMOSFS::{...header JSON...}" }
{ type: "expression", folderId: <folder>, latex: "L_{1}=\left[123,456,...\right]" }
...
```

Header fields:

```json
{
  "version": 2,
  "fileId": "10201e5526a5ddad",
  "partIndex": 0,
  "partCount": 3,
  "chunkOffset": 0,
  "chunkBytes": 1751002,
  "filename": "notes.txt",
  "mimeType": "text/plain",
  "originalSize": 4194304,
  "compressedSize": 4195595,
  "sha256": "c54d302c35587026002dcc5fbc2206e716c2c2746bed5645f677b673bd3b5da5",
  "listCount": 30,
  "lastChunkBytes": 4
}
```

`chunkOffset` and `chunkBytes` describe the part of the compressed stream in this graph; `compressedSize` is the whole stream. `partCount` is the planned number of graphs and is informational — decoding only needs the byte ranges, so a trimmed or re-saved set of parts still joins correctly. Version 1 headers (one whole file per graph, no part fields) are still decoded.

All generated IDs start with `desmosfs_`, and the folder title and `DESMOSFS::` prefix double as cleanup markers. Before writing a new payload, the codec removes old DesmosFS notes, folders and prefixed lists while leaving the rest of the state untouched.

The graph uses `Calc.setState()` rather than `setExpression()` because folder membership and collapsed state are best controlled through a complete state object. Desmos treats state as opaque, so a future internal format change could break this; see the disclaimer.

### Link manifests

A manifest is an index, not storage: the graphs still hold the bytes, so a manifest is only useful together with access to its graphs.

```json
{
  "format": "desmosfs-manifest",
  "version": 1,
  "filename": "notes.txt",
  "mimeType": "text/plain",
  "originalSize": 4194304,
  "compressedSize": 4195595,
  "sha256": "c54d302c35587026002dcc5fbc2206e716c2c2746bed5645f677b673bd3b5da5",
  "fileId": "10201e5526a5ddad",
  "partCount": 3,
  "links": [
    "https://www.desmos.com/calculator/aaaaaa",
    "https://www.desmos.com/calculator/bbbbbb",
    "https://www.desmos.com/calculator/cccccc"
  ]
}
```

DesmosFS only reads `format` and `links`; the other fields are there so the file is readable and can be checked by hand. Links are recorded as each graph is saved, so a manifest always lists the parts that really exist.

### Auto-detection

`page_bridge.js` implements a lightweight `DETECT` action that returns only the parsed header plus a couple of flags, not the full state. `content.js` polls it on a timer and compares a signature built from the header. When the signature changes (a graph was opened, switched, re-saved, or a new payload was encoded), it fetches the full state once and verifies the file. This keeps idle polling cheaper than repeatedly decompressing every graph.

## Limits

| Limit | Value |
| --- | --- |
| Maximum file size | No fixed cap; the file is split across as many graphs as needed |
| Encoded graph budget | ~5 MB of serialized graph state per graph, checked before `setState` |
| Desmos save request limit | ~5 MB per request |
| Approx. compressed bytes per graph | ~1.75 MB planned, trimmed to fit after measuring |
| Graphs per file | Unlimited; one new tab handles all of them |
| Bytes per packed integer | 6 (48 bits) |
| Safe integer ceiling | 2^48 − 1, far below 2^53 − 1 |
| Values per list expression | 10,000 |
| Compression | DEFLATE via `CompressionStream` / `DecompressionStream` |
| Integrity check | SHA-256 of original bytes plus byte-length check |
| Network access | None for encoding; decoding graph links reads `desmos.com/calculator/<id>` JSON |
| Queued files per run | 50 |
| Storage | The graphs themselves; unfinished multi-graph jobs are kept in this browser's IndexedDB |
| Manifest | JSON with the file's metadata and every graph link |

Large payloads make Desmos work harder: a graph near the 5 MB limit is about 32 ten-thousand-element lists, which can take several seconds to parse and render and leaves little room for other graph content. The panel disables the encode button and reports "Encoding…" while this happens.

## Permissions and privacy

- `activeTab` and `host_permissions` for `https://www.desmos.com/calculator*` only. The extension does not run anywhere else.
- No `storage`, `downloads`, `scripting`, `tabs` or network permissions. Unfinished jobs use IndexedDB, which is part of the page origin rather than an extension permission.
- Selected files are read locally in your browser. Nothing is uploaded by DesmosFS beyond the graph data it writes into Desmos.
- Decoding a list of links fetches `https://www.desmos.com/calculator/<id>` from the Desmos page you already have open; it sends no file data.
- Saving uses Desmos's own Save button in the saving tab, so the graph is stored in your Desmos account exactly as a normally saved graph is.
- Desmos wires that button with `onTap`, which listens for a `dcg-tap` event rather than a `click`, so `TAP_SAVE` dispatches the tap from the page world (a plain `.click()` is silently ignored by Desmos). New graphs then get Desmos's title dialog, which `SUBMIT_SAVE_DIALOG` fills with the file name and submits.
- Desmos itself receives the graph data as usual; a saved graph is visible to anyone who can open it.
- No `chrome.*` / `browser.*` API is used beyond `runtime.getURL`, so the same source runs in all three browsers without a polyfill.

## Security and disclaimer

DesmosFS is a **proof of concept**, not a secure storage system. It is not affiliated with Desmos. The data is encoded and compressed but **not encrypted**; anyone who can view the graph can recover the file. Do not store passwords, keys, personal data or anything confidential in a graph.

The extension relies on the undocumented `window.Calc.getState()` / `setState()` API and on Desmos's current state format. Desmos can change internals at any time, and hosted graphs have their own size limits. Use small, non-critical files and keep your own copy of anything you care about. The software is provided as-is, without warranty.
