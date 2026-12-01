/*
 * DesmosFS content script
 * -----------------------
 * Builds the floating UI, injects page_bridge.js into the page world, and
 * talks to it over window.postMessage. No browser.* / chrome.* calls except
 * runtime.getURL for the bridge URL, so the same code runs in Chrome, Edge
 * and Firefox without a polyfill.
 *
 * Files that need more than one graph are split into parts. The panel stores
 * the job in IndexedDB and opens one worker tab, which writes a part, saves
 * that graph with Desmos's own Save button, records the graph link, and moves
 * on to the next part.
 */
(function () {
  'use strict';

  var codec = globalThis.DesmosFS;
  if (!codec) {
    console.error('[DesmosFS] codec.js did not load; the panel cannot start.');
    return;
  }
  if (document.getElementById('desmosfs-root')) return;

  var BRIDGE_FILE = 'page_bridge.js';
  var JOB_PARAM = 'desmosfs_job';
  var DB_NAME = 'desmosfs';
  var DB_VERSION = 1;
  var JOB_STORE = 'jobs';
  var MANIFEST_FORMAT = 'desmosfs-manifest';
  var MANIFEST_VERSION = 1;
  var MAX_QUEUE = 50;

  var jobToken = readJobToken();

  var pending = new Map();
  var requestCounter = 0;
  var bridgeInjected = false;
  var connected = null;
  var queue = [];
  var decoded = null;

  var detectBusy = false;
  var queuedForce = false;
  var detectTimer = 0;
  var pollDelay = 5000;
  var lastSignature = null;

  var jobPollTimer = 0;
  var saveWatcher = 0;
  var encodeInProgress = false;

  var root = null;
  var els = {};

  /* ------------------------------------------------------------------ *
   * Small helpers
   * ------------------------------------------------------------------ */

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function formatBytes(value) {
    if (typeof value !== 'number' || !isFinite(value) || value < 0) return '—';
    if (value < 1024) return value + ' B';
    if (value < 1024 * 1024) return (value / 1024).toFixed(value < 10240 ? 2 : 1) + ' KB';
    return (value / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function formatMegabytes(value) {
    return (Math.round((value / (1024 * 1024)) * 10) / 10) + ' MB';
  }

  function sanitizeFilename(name) {
    var fallback = 'desmosfs-download.bin';
    if (typeof name !== 'string' || !name.trim()) return fallback;
    var cleaned = name
      .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, '_')
      .replace(/^\.+/, '')
      .trim();
    return (cleaned || fallback).slice(0, 180);
  }

  function getExtensionUrl(path) {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime &&
          typeof chrome.runtime.getURL === 'function') {
        return chrome.runtime.getURL(path);
      }
      if (typeof browser !== 'undefined' && browser.runtime &&
          typeof browser.runtime.getURL === 'function') {
        return browser.runtime.getURL(path);
      }
    } catch (error) {
      /* The extension context can be invalidated by an extension reload. */
    }
    return null;
  }

  function readJobToken() {
    try {
      var params = new URLSearchParams(window.location.search);
      var token = params.get(JOB_PARAM);
      return token && /^[0-9a-f]{8,32}$/.test(token) ? token : null;
    } catch (error) {
      return null;
    }
  }

  function jobUrl(token) {
    return 'https://www.desmos.com/calculator?' + JOB_PARAM + '=' + encodeURIComponent(token);
  }

  function currentGraphId() {
    var match = /^\/calculator\/([0-9a-zA-Z]+)\/?$/.exec(window.location.pathname);
    return match ? match[1] : null;
  }

  function currentGraphLink() {
    var id = currentGraphId();
    return id ? 'https://www.desmos.com/calculator/' + id : null;
  }

  function downloadBytes(bytes, filename, mimeType) {
    var blob = new Blob([bytes], { type: mimeType || 'application/octet-stream' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');

    link.href = url;
    link.download = sanitizeFilename(filename);
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();

    setTimeout(function () { link.remove(); }, 1000);
    setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
  }

  /* ------------------------------------------------------------------ *
   * Job storage (IndexedDB, same origin as the page)
   * ------------------------------------------------------------------ */

  function openDb() {
    return new Promise(function (resolve, reject) {
      if (!window.indexedDB) {
        reject(new Error('IndexedDB is unavailable in this browser.'));
        return;
      }
      var request = window.indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = function () {
        var db = request.result;
        if (!db.objectStoreNames.contains(JOB_STORE)) {
          db.createObjectStore(JOB_STORE, { keyPath: 'token' });
        }
      };
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () {
        reject(request.error || new Error('Could not open local job storage.'));
      };
    });
  }

  async function withStore(mode, action) {
    var db = await openDb();
    try {
      return await new Promise(function (resolve, reject) {
        var tx = db.transaction(JOB_STORE, mode);
        var request = action(tx.objectStore(JOB_STORE));
        tx.oncomplete = function () { resolve(request ? request.result : undefined); };
        tx.onerror = function () { reject(tx.error || new Error('Local job storage failed.')); };
        tx.onabort = function () { reject(tx.error || new Error('Local job storage was aborted.')); };
      });
    } finally {
      db.close();
    }
  }

  function saveJob(job) {
    return withStore('readwrite', function (store) { return store.put(job); });
  }

  function loadJob(token) {
    return withStore('readonly', function (store) { return store.get(token); });
  }

  function listJobs() {
    return withStore('readonly', function (store) { return store.getAll(); });
  }

  /* ------------------------------------------------------------------ *
   * Page bridge messaging
   * ------------------------------------------------------------------ */

  function injectPageBridge() {
    if (bridgeInjected) return Promise.resolve();
    bridgeInjected = true;

    var url = getExtensionUrl(BRIDGE_FILE);
    if (!url) {
      return Promise.reject(new Error('The extension runtime is unavailable. Reload the extension.'));
    }

    return new Promise(function (resolve, reject) {
      var script = document.createElement('script');
      script.src = url;
      script.async = false;
      script.dataset.desmosfsBridge = 'true';
      script.addEventListener('load', function () { resolve(); });
      script.addEventListener('error', function () {
        reject(new Error('The Desmos page blocked the DesmosFS bridge script.'));
      });
      (document.head || document.documentElement).appendChild(script);
    });
  }

  function request(action, payload, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var id = 'desmosfs_' + Date.now().toString(36) + '_' + (++requestCounter);
      var timer = setTimeout(function () {
        pending.delete(id);
        reject(new Error('Timed out waiting for the Desmos page bridge. Reload the calculator and try again.'));
      }, timeoutMs || 20000);

      pending.set(id, { resolve: resolve, reject: reject, timer: timer, action: action });

      try {
        window.postMessage({
          type: 'DESMOSFS_REQUEST',
          id: id,
          action: action,
          payload: payload || null
        }, window.location.origin);
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    if (event.origin !== window.location.origin) return;

    var data = event.data;
    if (!data || typeof data !== 'object') return;
    if (typeof data.type !== 'string' || data.type.indexOf('DESMOSFS_') !== 0) return;
    if (data.type === 'DESMOSFS_BRIDGE_READY') return;
    if (data.type !== 'DESMOSFS_RESPONSE') return;
    if (typeof data.id !== 'string') return;

    var entry = pending.get(data.id);
    if (!entry || entry.action !== data.action) return;

    pending.delete(data.id);
    clearTimeout(entry.timer);
    if (data.ok) entry.resolve(data.result || {});
    else entry.reject(new Error(data.error || 'The Desmos page bridge returned an error.'));
  });

  /* ------------------------------------------------------------------ *
   * UI construction
   * ------------------------------------------------------------------ */

  function query(id) {
    return root.querySelector('#' + id);
  }

  function mountUI() {
    root = document.createElement('div');
    root.id = 'desmosfs-root';
    root.dataset.open = 'false';

    root.innerHTML = [
      '<section class="desmosfs-panel" id="desmosfs-panel" role="dialog" aria-labelledby="desmosfs-title" hidden>',
      '  <header class="desmosfs-header">',
      '    <div>',
      '      <h2 id="desmosfs-title">DesmosFS</h2>',
      '      <p class="desmosfs-status" id="desmosfs-status">Looking for the calculator…</p>',
      '    </div>',
      '    <button class="desmosfs-icon" id="desmosfs-close" type="button" aria-label="Collapse DesmosFS panel">−</button>',
      '  </header>',
      '  <div class="desmosfs-tabs" role="tablist" aria-label="DesmosFS modes">',
      '    <button type="button" id="desmosfs-tab-encode" role="tab" aria-selected="true" aria-controls="desmosfs-view-encode">Encode</button>',
      '    <button type="button" id="desmosfs-tab-decode" role="tab" aria-selected="false" aria-controls="desmosfs-view-decode">Decode</button>',
      '  </div>',
      '  <div class="desmosfs-view" id="desmosfs-view-encode" role="tabpanel" aria-labelledby="desmosfs-tab-encode">',
      '    <label class="desmosfs-drop" id="desmosfs-drop" for="desmosfs-file" tabindex="0">',
      '      <span class="desmosfs-drop-title">Drop files here</span>',
      '      <span class="desmosfs-drop-sub">or click to choose files</span>',
      '      <span class="desmosfs-drop-limit" id="desmosfs-drop-limit">~5 MB per graph</span>',
      '    </label>',
      '    <input class="desmosfs-file" id="desmosfs-file" type="file" multiple />',
      '    <div class="desmosfs-queue" id="desmosfs-queue" hidden></div>',
      '    <p class="desmosfs-message" id="desmosfs-encode-msg" hidden></p>',
      '    <dl class="desmosfs-stats" id="desmosfs-stats" hidden>',
      '      <div><dt>File</dt><dd id="desmosfs-stat-name">—</dd></div>',
      '      <div><dt>Original</dt><dd id="desmosfs-stat-original">—</dd></div>',
      '      <div><dt>Compressed</dt><dd id="desmosfs-stat-compressed">—</dd></div>',
      '      <div><dt>Lists</dt><dd id="desmosfs-stat-lists">—</dd></div>',
      '      <div><dt>Graphs</dt><dd id="desmosfs-stat-parts">—</dd></div>',
      '      <div><dt>Graph state</dt><dd id="desmosfs-stat-graph">—</dd></div>',
      '    </dl>',
      '    <button class="desmosfs-primary" id="desmosfs-encode-btn" type="button" disabled>Encode into graph</button>',
      '    <a class="desmosfs-primary desmosfs-open" id="desmosfs-job-open" target="_blank" rel="noopener" hidden>Open the saving tab</a>',
      '    <button class="desmosfs-secondary" id="desmosfs-resume" type="button" hidden>Resume saving graphs</button>',
      '    <div class="desmosfs-results" id="desmosfs-encode-links" hidden></div>',
      '    <p class="desmosfs-note">Written with <code>Calc.setState</code>; this replaces any existing DesmosFS payload. A file that does not fit one graph is split across several new graphs, which DesmosFS saves to your account for you. Desmos caps a graph at about 5 MB, so the complete state is checked before it is applied.</p>',
      '  </div>',
      '  <div class="desmosfs-view" id="desmosfs-view-decode" role="tabpanel" aria-labelledby="desmosfs-tab-decode" hidden>',
      '    <div class="desmosfs-empty" id="desmosfs-decode-empty">',
      '      <p>No DesmosFS payload in this graph.</p>',
      '      <p class="desmosfs-note">Open a graph containing a <code>DESMOSFS::</code> header note and it will appear here automatically. Files split across several graphs are decoded from their links below.</p>',
      '    </div>',
      '    <div id="desmosfs-decode-card" hidden>',
      '      <dl class="desmosfs-stats">',
      '        <div><dt>File</dt><dd id="desmosfs-dec-name">—</dd></div>',
      '        <div><dt>Size</dt><dd id="desmosfs-dec-size">—</dd></div>',
      '        <div><dt>Compressed</dt><dd id="desmosfs-dec-compressed">—</dd></div>',
      '        <div><dt>Lists</dt><dd id="desmosfs-dec-lists">—</dd></div>',
      '        <div><dt>SHA-256</dt><dd id="desmosfs-dec-hash">—</dd></div>',
      '      </dl>',
      '      <p class="desmosfs-verify" id="desmosfs-dec-verify"></p>',
      '      <button class="desmosfs-primary" id="desmosfs-download" type="button" disabled>Download file</button>',
      '      <button class="desmosfs-secondary" id="desmosfs-dec-manifest" type="button" disabled>Download manifest</button>',
      '    </div>',
      '    <p class="desmosfs-message" id="desmosfs-decode-msg" hidden></p>',
      '    <div class="desmosfs-links">',
      '      <p class="desmosfs-links-title">Decode from graph links</p>',
      '      <p class="desmosfs-note">Paste the calculator links that hold the file — one per line, in any order. DesmosFS reads each graph, joins the parts and checks the SHA-256.</p>',
      '      <textarea class="desmosfs-textarea" id="desmosfs-link-input" rows="3" spellcheck="false" placeholder="https://www.desmos.com/calculator/… or a DesmosFS manifest"></textarea>',
      '      <div class="desmosfs-actions">',
      '        <button class="desmosfs-secondary" id="desmosfs-link-btn" type="button">Decode links</button>',
      '        <label class="desmosfs-secondary desmosfs-import" id="desmosfs-import" for="desmosfs-manifest-file" tabindex="0">Import manifest…</label>',
      '        <input class="desmosfs-file" id="desmosfs-manifest-file" type="file" accept=".json,.txt,application/json" />',
      '      </div>',
      '      <div class="desmosfs-results" id="desmosfs-link-results"></div>',
      '    </div>',
      '    <button class="desmosfs-secondary" id="desmosfs-rescan" type="button">Re-scan this graph</button>',
      '  </div>',
      '</section>',
      '<button class="desmosfs-launcher" id="desmosfs-launcher" type="button" aria-expanded="false" aria-controls="desmosfs-panel">',
      '  <span class="desmosfs-mark" aria-hidden="true">Σ</span>',
      '  <span>DesmosFS</span>',
      '  <span class="desmosfs-dot" id="desmosfs-dot" title="DesmosFS payload detected" hidden></span>',
      '</button>'
    ].join('\n');

    (document.body || document.documentElement).appendChild(root);

    els.panel = query('desmosfs-panel');
    els.launcher = query('desmosfs-launcher');
    els.dot = query('desmosfs-dot');
    els.close = query('desmosfs-close');
    els.status = query('desmosfs-status');
    els.tabEncode = query('desmosfs-tab-encode');
    els.tabDecode = query('desmosfs-tab-decode');
    els.viewEncode = query('desmosfs-view-encode');
    els.viewDecode = query('desmosfs-view-decode');
    els.drop = query('desmosfs-drop');
    els.file = query('desmosfs-file');
    els.encodeMsg = query('desmosfs-encode-msg');
    els.stats = query('desmosfs-stats');
    els.statName = query('desmosfs-stat-name');
    els.statOriginal = query('desmosfs-stat-original');
    els.statCompressed = query('desmosfs-stat-compressed');
    els.statLists = query('desmosfs-stat-lists');
    els.statParts = query('desmosfs-stat-parts');
    els.statGraph = query('desmosfs-stat-graph');
    els.dropLimit = query('desmosfs-drop-limit');
    els.queue = query('desmosfs-queue');
    els.encodeBtn = query('desmosfs-encode-btn');
    els.jobOpen = query('desmosfs-job-open');
    els.encodeLinks = query('desmosfs-encode-links');
    els.resume = query('desmosfs-resume');
    els.decodeEmpty = query('desmosfs-decode-empty');
    els.decodeCard = query('desmosfs-decode-card');
    els.decName = query('desmosfs-dec-name');
    els.decSize = query('desmosfs-dec-size');
    els.decCompressed = query('desmosfs-dec-compressed');
    els.decLists = query('desmosfs-dec-lists');
    els.decHash = query('desmosfs-dec-hash');
    els.verify = query('desmosfs-dec-verify');
    els.download = query('desmosfs-download');
    els.decManifest = query('desmosfs-dec-manifest');
    els.decodeMsg = query('desmosfs-decode-msg');
    els.rescan = query('desmosfs-rescan');
    els.linkInput = query('desmosfs-link-input');
    els.linkBtn = query('desmosfs-link-btn');
    els.manifestFile = query('desmosfs-manifest-file');
    els.importLabel = query('desmosfs-import');
    els.linkResults = query('desmosfs-link-results');

    els.dropLimit.textContent = '~' + formatMegabytes(codec.MAX_GRAPH_BYTES) + ' per graph';
    bindUI();
  }

  function mountJobUI() {
    root = document.createElement('div');
    root.id = 'desmosfs-root';
    root.dataset.open = 'true';

    root.innerHTML = [
      '<section class="desmosfs-panel desmosfs-job-panel" id="desmosfs-job-panel" role="dialog" aria-labelledby="desmosfs-job-title">',
      '  <header class="desmosfs-header">',
      '    <div>',
      '      <h2 id="desmosfs-job-title">DesmosFS</h2>',
      '      <p class="desmosfs-status" id="desmosfs-job-status">Starting…</p>',
      '    </div>',
      '  </header>',
      '  <dl class="desmosfs-stats">',
      '    <div><dt>File</dt><dd id="desmosfs-job-file">—</dd></div>',
      '    <div><dt>Graph</dt><dd id="desmosfs-job-part">—</dd></div>',
      '    <div><dt>Saved</dt><dd id="desmosfs-job-saved">—</dd></div>',
      '  </dl>',
      '  <p class="desmosfs-message" id="desmosfs-job-msg" hidden></p>',
      '  <button class="desmosfs-primary" id="desmosfs-job-retry" type="button" hidden>Retry save</button>',
      '  <div class="desmosfs-results" id="desmosfs-job-links"></div>',
      '  <p class="desmosfs-note" id="desmosfs-job-note">Keep this tab open until every graph is saved. DesmosFS records each graph link here.</p>',
      '</section>'
    ].join('\n');

    (document.body || document.documentElement).appendChild(root);

    els.jobStatus = query('desmosfs-job-status');
    els.jobFile = query('desmosfs-job-file');
    els.jobPart = query('desmosfs-job-part');
    els.jobSaved = query('desmosfs-job-saved');
    els.jobMsg = query('desmosfs-job-msg');
    els.jobRetry = query('desmosfs-job-retry');
    els.jobLinks = query('desmosfs-job-links');

    els.jobRetry.addEventListener('click', retryJobSave);
  }

  function bindUI() {
    els.launcher.addEventListener('click', function () {
      setPanelOpen(els.panel.hidden);
    });

    els.close.addEventListener('click', function () {
      setPanelOpen(false);
      els.launcher.focus();
    });

    els.tabEncode.addEventListener('click', function () { setTab('encode'); });
    els.tabDecode.addEventListener('click', function () { setTab('decode'); });

    els.file.addEventListener('change', function () {
      handleFiles(els.file.files);
      els.file.value = '';
    });

    els.drop.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        els.file.click();
      }
    });

    var dragDepth = 0;
    els.drop.addEventListener('dragenter', function (event) {
      event.preventDefault();
      event.stopPropagation();
      dragDepth += 1;
      els.drop.classList.add('is-over');
    });
    els.drop.addEventListener('dragover', function (event) {
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    });
    els.drop.addEventListener('dragleave', function (event) {
      event.preventDefault();
      event.stopPropagation();
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) els.drop.classList.remove('is-over');
    });
    els.drop.addEventListener('drop', function (event) {
      event.preventDefault();
      event.stopPropagation();
      dragDepth = 0;
      els.drop.classList.remove('is-over');
      if (event.dataTransfer) handleFiles(event.dataTransfer.files);
    });

    root.addEventListener('dragover', function (event) {
      event.preventDefault();
      event.stopPropagation();
    });
    root.addEventListener('drop', function (event) {
      event.preventDefault();
      event.stopPropagation();
      // Drops on the panel but outside the dashed zone still queue the files.
      if (els.viewEncode.hidden) return;
      if (event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files.length) {
        handleFiles(event.dataTransfer.files);
      }
    });
    root.addEventListener('click', function (event) {
      event.stopPropagation();
    });

    els.encodeBtn.addEventListener('click', encodeSelectedFile);
    els.download.addEventListener('click', downloadDecoded);
    els.rescan.addEventListener('click', function () {
      lastSignature = null;
      refreshDetection({ full: true });
    });
    els.linkBtn.addEventListener('click', decodeLinkList);
    els.resume.addEventListener('click', resumeJob);
    els.decManifest.addEventListener('click', downloadDecodeManifest);

    els.manifestFile.addEventListener('change', function () {
      var file = els.manifestFile.files && els.manifestFile.files[0];
      els.manifestFile.value = '';
      if (file) importManifest(file);
    });

    els.importLabel.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        els.manifestFile.click();
      }
    });

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && !els.panel.hidden) {
        setPanelOpen(false);
        els.launcher.focus();
      }
    }, true);

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) scheduleDetection(400);
    });

    window.addEventListener('popstate', function () {
      scheduleDetection(1200);
    });
  }

  /* ------------------------------------------------------------------ *
   * UI state
   * ------------------------------------------------------------------ */

  function setStatus(text, tone) {
    if (!els.status) return;
    els.status.textContent = text;
    els.status.dataset.tone = tone || '';
  }

  function setJobStatus(text, tone) {
    if (!els.jobStatus) return;
    els.jobStatus.textContent = text;
    els.jobStatus.dataset.tone = tone || '';
  }

  function setConnected(ok, message) {
    if (connected === ok && !message) return;
    connected = ok;
    if (ok) setStatus(message || 'Connected to Desmos', 'ok');
    else setStatus(message || 'Waiting for the calculator…', 'warn');
  }

  function showMessage(element, text, tone) {
    if (!text) {
      element.hidden = true;
      element.textContent = '';
      element.dataset.tone = '';
      return;
    }
    element.hidden = false;
    element.textContent = text;
    element.dataset.tone = tone || 'info';
  }

  function setPanelOpen(open) {
    els.panel.hidden = !open;
    els.launcher.setAttribute('aria-expanded', String(open));
    root.dataset.open = open ? 'true' : 'false';
    if (open) refreshDetection({ full: true });
  }

  function setTab(tab) {
    var isDecode = tab === 'decode';
    els.tabEncode.setAttribute('aria-selected', String(!isDecode));
    els.tabDecode.setAttribute('aria-selected', String(isDecode));
    els.viewEncode.hidden = isDecode;
    els.viewDecode.hidden = !isDecode;
    if (isDecode) refreshDetection({ full: true });
  }

  /* ------------------------------------------------------------------ *
   * Encode flow
   * ------------------------------------------------------------------ */

  function queueStatusLabel(entry) {
    if (entry.status === 'encoding') return 'encoding…';
    if (entry.status === 'saving') return 'saving to your account…';
    if (entry.status === 'encoded') return 'written to this graph';
    if (entry.status === 'saved') return 'saved';
    if (entry.status === 'error') return entry.error || 'failed';
    return 'ready';
  }

  /**
   * Add dropped or picked files to the queue. Files are encoded one at a time;
   * in a batch every file gets its own graph (or graphs) so nothing overwrites
   * the graph that is already open.
   */
  function handleFiles(fileList) {
    if (!fileList || !fileList.length) return;

    var wasEmpty = queue.length === 0;
    var added = 0;
    var skipped = 0;

    for (var i = 0; i < fileList.length; i++) {
      var file = fileList[i];
      if (!file || typeof file.size !== 'number') continue;
      if (queue.length >= MAX_QUEUE) {
        skipped += 1;
        continue;
      }
      queue.push({ file: file, status: 'ready', error: null, jobToken: null });
      added += 1;
    }

    if (!added) {
      if (skipped) {
        showMessage(els.encodeMsg, 'The queue holds at most ' + MAX_QUEUE + ' files. Encode or remove some first.', 'warn');
      }
      return;
    }

    if (wasEmpty) {
      els.encodeLinks.hidden = true;
      els.encodeLinks.textContent = '';
      els.jobOpen.hidden = true;
      els.jobOpen.removeAttribute('href');
      els.statCompressed.textContent = 'not encoded yet';
      els.statLists.textContent = 'not encoded yet';
      els.statParts.textContent = 'not encoded yet';
      els.statGraph.textContent = 'not encoded yet';
      showMessage(els.encodeMsg, '');
    }

    var large = queue.some(function (entry) { return entry.file.size > 64 * 1024 * 1024; });

    if (skipped) {
      showMessage(els.encodeMsg, 'Only the first ' + MAX_QUEUE + ' files in the queue will be encoded.', 'warn');
    } else if (large) {
      showMessage(
        els.encodeMsg,
        'Large file selected. There is no fixed input cap: the file is compressed once and split across as many graphs as it needs, ' +
        'each under Desmos\'s ~' + formatMegabytes(codec.MAX_GRAPH_BYTES) + ' limit.',
        'warn'
      );
    } else if (queue.length > 1) {
      showMessage(
        els.encodeMsg,
        queue.length + ' files queued. They are encoded one at a time, each in its own graph. Keep the saving tab open until the queue finishes.',
        'info'
      );
    }

    renderQueue();
  }

  function renderQueue() {
    if (!queue.length) {
      els.queue.hidden = true;
      els.queue.textContent = '';
      els.stats.hidden = true;
      els.encodeBtn.disabled = true;
      els.encodeBtn.textContent = 'Encode into graph';
      return;
    }

    els.queue.hidden = false;
    els.queue.textContent = '';

    var total = 0;
    queue.forEach(function (entry) { total += entry.file.size || 0; });

    var summary = document.createElement('p');
    summary.className = 'desmosfs-queue-summary';
    summary.textContent = queue.length === 1
      ? formatBytes(total) + ' selected'
      : queue.length + ' files · ' + formatBytes(total) + ' total';
    els.queue.appendChild(summary);

    queue.forEach(function (entry) {
      var row = document.createElement('div');
      row.className = 'desmosfs-queue-row';
      row.dataset.state = entry.status;

      var info = document.createElement('div');
      info.className = 'desmosfs-queue-info';

      var name = document.createElement('p');
      name.className = 'desmosfs-queue-name';
      name.textContent = entry.file.name || 'unnamed file';
      name.title = entry.file.name || '';

      var meta = document.createElement('p');
      meta.className = 'desmosfs-queue-meta';
      meta.textContent = formatBytes(entry.file.size) + ' · ' + queueStatusLabel(entry);

      info.appendChild(name);
      info.appendChild(meta);

      var remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'desmosfs-queue-remove';
      remove.disabled = encodeInProgress;
      remove.textContent = '×';
      remove.title = 'Remove from the queue';
      remove.setAttribute('aria-label', 'Remove ' + (entry.file.name || 'file') + ' from the queue');
      remove.addEventListener('click', function () {
        if (encodeInProgress) return;
        var position = queue.indexOf(entry);
        if (position !== -1) queue.splice(position, 1);
        renderQueue();
      });

      row.appendChild(info);
      row.appendChild(remove);
      els.queue.appendChild(row);
    });

    // Show the file being worked on, not always the first one in the queue.
    var current = queue.filter(function (entry) {
      return entry.status === 'encoding' || entry.status === 'saving';
    })[0] || queue[0];
    var currentFile = current.file;
    els.stats.hidden = false;
    els.statName.textContent = currentFile.name || 'unnamed file';
    els.statName.title = currentFile.name || '';
    els.statOriginal.textContent = formatBytes(currentFile.size);

    var allSaved = queue.every(function (entry) { return entry.status === 'saved'; });
    els.encodeBtn.disabled = encodeInProgress || allSaved;
    els.encodeBtn.textContent = encodeInProgress
      ? 'Encoding…'
      : allSaved ? 'All files saved'
        : queue.length === 1 ? 'Encode into graph' : 'Encode ' + queue.length + ' files';
  }

  async function encodeSelectedFile() {
    if (encodeInProgress || !queue.length) return;
    if (queue.length > 1) {
      await encodeQueue();
      return;
    }

    var entry = queue[0];
    var file = entry.file;

    encodeInProgress = true;
    entry.status = 'encoding';
    entry.error = null;
    renderQueue();
    showMessage(els.encodeMsg, '');

    try {
      var prepared = await codec.prepareFile(file);
      var parts = codec.planParts(prepared.compressedSize);
      var firstPart = codec.payloadForPart(prepared, parts[0], parts.length);

      els.statCompressed.textContent = formatBytes(prepared.compressedSize);
      els.statLists.textContent = String(firstPart.header.listCount) +
        (parts.length > 1 ? ' per graph' : '');
      els.statParts.textContent = String(parts.length);
      els.statGraph.textContent = '~' + formatBytes(codec.estimateGraphBytes(firstPart.header, firstPart.lists));

      if (parts.length > 1) {
        await startJob(prepared, parts, entry);
        return;
      }

      var stateResult = await request('GET_STATE', null, 30000);
      var nextState = codec.buildStateWithPayload(
        stateResult && stateResult.state,
        firstPart.header,
        firstPart.lists
      );

      var stateBytes = codec.measureGraphStateBytes(nextState);
      els.statGraph.textContent = formatBytes(stateBytes);
      if (stateBytes > codec.MAX_GRAPH_BYTES) {
        // The payload fits an empty graph but not this one: put it in a fresh
        // graph instead of failing.
        await startJob(prepared, parts, entry);
        return;
      }

      await request('SET_STATE', { state: nextState }, 90000);
      await markUnsavedChanges();

      entry.status = 'encoded';
      renderQueue();

      showMessage(
        els.encodeMsg,
        'Encoded “' + prepared.filename + '” into ' + firstPart.header.listCount +
        ' list' + (firstPart.header.listCount === 1 ? '' : 's') +
        '. Click Desmos\'s native Save button to persist it to your account.',
        'ok'
      );
      setStatus('Encoded — click Desmos Save to keep it', 'ok');

      await sleep(800);
      refreshDetection({ full: true });
    } catch (error) {
      showMessage(els.encodeMsg, 'Encoding failed: ' + error.message, 'error');
      setStatus('Encode failed', 'error');
      entry.status = 'error';
      entry.error = error.message;
    } finally {
      encodeInProgress = false;
      renderQueue();
    }
  }

  /**
   * Encode a batch: compress and split one file at a time and create one job
   * per file. The saving tab finishes a file's graphs and then moves on to the
   * next job by itself.
   */
  async function encodeQueue() {
    var pending = queue.filter(function (entry) { return entry.status !== 'saved'; });
    if (!pending.length) {
      showMessage(els.encodeMsg, 'Every file in the queue is already saved. Drop another file, or remove a saved row, to encode again.', 'warn');
      return;
    }

    encodeInProgress = true;
    els.encodeLinks.hidden = true;
    els.encodeLinks.textContent = '';
    showMessage(els.encodeMsg, '');
    renderQueue();

    var batchId = codec.randomToken().slice(0, 16);
    var batchCount = pending.length;
    var jobs = [];

    for (var i = 0; i < pending.length; i++) {
      var entry = pending[i];
      // One index per queued file, even when a file fails before its job is
      // created: the saving tab chains by index, so gaps must stay unique.
      var jobIndex = i;
      entry.status = 'encoding';
      entry.error = null;
      renderQueue();
      setStatus('Encoding file ' + (i + 1) + ' of ' + batchCount, 'warn');
      showMessage(
        els.encodeMsg,
        'Encoding “' + (entry.file.name || 'file') + '” (' + (i + 1) + ' of ' + batchCount + ')…',
        'info'
      );

      try {
        var prepared = await codec.prepareFile(entry.file);
        var parts = codec.planParts(prepared.compressedSize);
        var preview = codec.payloadForPart(prepared, parts[0], parts.length);

        els.statCompressed.textContent = formatBytes(prepared.compressedSize);
        els.statLists.textContent = String(preview.header.listCount) +
          (parts.length > 1 ? ' per graph' : '');
        els.statParts.textContent = String(parts.length);
        els.statGraph.textContent = '~' + formatBytes(codec.estimateGraphBytes(preview.header, preview.lists));

        var job = await createJob(prepared, parts, {
          batchId: batchId,
          batchIndex: jobIndex,
          batchCount: batchCount
        });
        entry.jobToken = job.token;
        jobs.push(job);

        // Point the link at the newest job, so reopening it after the tab was
        // closed carries on with the batch instead of ending at a done job.
        els.jobOpen.href = jobUrl(job.token);
        els.jobOpen.hidden = false;
        els.jobOpen.textContent = 'Open the saving tab (' + batchCount + ' file' + (batchCount === 1 ? '' : 's') + ')';

        showMessage(
          els.encodeMsg,
          'Click “Open the saving tab”: it saves each file in its own graph and then moves on to the next queued file by itself. Keep it open until the queue finishes.',
          'warn'
        );

        var finished = await waitForJob(job, 30 * 60 * 1000);
        if (!finished) throw new Error('the saving tab did not finish this file');
        entry.status = 'saved';
      } catch (error) {
        entry.status = 'error';
        entry.error = error.message;
      }

      renderQueue();
    }

    encodeInProgress = false;
    renderQueue();

    var savedJobs = [];
    for (var j = 0; j < jobs.length; j++) {
      var fresh = null;
      try {
        fresh = await loadJob(jobs[j].token);
      } catch (error) {
        fresh = null;
      }
      if (fresh) savedJobs.push(fresh);
    }
    renderEncodeResults(savedJobs);

    var failed = queue.filter(function (entry) { return entry.status === 'error'; });
    if (!failed.length) {
      els.jobOpen.hidden = true;
    }
    if (failed.length) {
      showMessage(
        els.encodeMsg,
        failed.length + ' of ' + queue.length + ' file' + (queue.length === 1 ? '' : 's') +
        ' did not finish: ' + (failed[0].error || 'unknown error') +
        '. Use “Resume saving graphs” to continue.',
        'error'
      );
    }
  }

  async function waitForJob(job, timeoutMs) {
    var deadline = Date.now() + (timeoutMs || 15 * 60 * 1000);
    var lastSaved = -1;

    while (Date.now() < deadline) {
      var current;
      try {
        current = await loadJob(job.token);
      } catch (error) {
        current = null;
      }
      if (!current) return null;

      var saved = current.parts.filter(function (part) { return part.link; }).length;
      if (saved !== lastSaved) {
        lastSaved = saved;
        setStatus(
          'Saved ' + saved + ' of ' + current.parts.length + ' graph' +
          (current.parts.length === 1 ? '' : 's') + ' for “' + current.filename + '”',
          'warn'
        );
      }
      if (current.status === 'done' || saved === current.parts.length) return current;

      await sleep(1500);
    }

    return null;
  }

  async function createJob(prepared, parts, batch) {
    var token = codec.randomToken().slice(0, 16);
    var job = {
      token: token,
      createdAt: Date.now(),
      status: 'running',
      fileId: prepared.fileId,
      filename: prepared.filename,
      mimeType: prepared.mimeType,
      originalSize: prepared.originalSize,
      compressedSize: prepared.compressedSize,
      sha256: prepared.sha256,
      lastChunkBytes: prepared.lastChunkBytes,
      compressed: prepared.compressed,
      batchId: batch && batch.batchId ? batch.batchId : null,
      batchIndex: batch && typeof batch.batchIndex === 'number' ? batch.batchIndex : 0,
      batchCount: batch && typeof batch.batchCount === 'number' ? batch.batchCount : 1,
      parts: parts.map(function (part) {
        return {
          partIndex: part.partIndex,
          chunkOffset: part.chunkOffset,
          chunkBytes: part.chunkBytes,
          link: null,
          written: false
        };
      })
    };

    await saveJob(job);
    return job;
  }

  async function startJob(prepared, parts, entry) {
    var job = await createJob(prepared, parts, null);

    els.statParts.textContent = String(parts.length);
    els.jobOpen.href = jobUrl(job.token);
    els.jobOpen.textContent = 'Open the saving tab (' + parts.length + ' graph' + (parts.length === 1 ? '' : 's') + ')';
    els.jobOpen.hidden = false;
    showMessage(
      els.encodeMsg,
      'This file needs ' + parts.length + ' graphs. Click “Open the saving tab”: it writes each part into a new graph and saves it to your account, ' +
      'one graph at a time. Keep that tab open — the graph links appear here as they are saved.',
      'ok'
    );
    setStatus('Ready to save ' + parts.length + ' graphs', 'warn');
    if (entry) {
      entry.status = 'saving';
      renderQueue();
    }
    watchJob(job.token, entry);
  }

  function watchJob(token, entry) {
    clearInterval(jobPollTimer);
    jobPollTimer = setInterval(async function () {
      var job;
      try {
        job = await loadJob(token);
      } catch (error) {
        return;
      }
      if (!job) return;

      var saved = job.parts.filter(function (part) { return part.link; }).length;
      if (job.status === 'done' || saved === job.parts.length) {
        clearInterval(jobPollTimer);
        if (entry) {
          entry.status = 'saved';
          renderQueue();
        }
        renderEncodeLinks(job);
        return;
      }

      // Progress only updates the status line; the message belongs to whatever
      // the user is doing in this panel right now.
      setStatus('Multi-graph encode: ' + saved + ' of ' + job.parts.length + ' saved', 'warn');
    }, 1500);
  }

  function renderLinkRow(container, url) {
    var row = document.createElement('div');
    row.className = 'desmosfs-result';
    var link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = url.replace('https://www.desmos.com/calculator/', '…/calculator/');
    link.title = url;
    row.appendChild(link);
    container.appendChild(row);
    return row;
  }

  function renderEncodeLinks(job) {
    renderEncodeResults([job]);
  }

  /* ------------------------------------------------------------------ *
   * Link manifests
   * ------------------------------------------------------------------ */

  function manifestFromJob(job) {
    return {
      format: MANIFEST_FORMAT,
      version: MANIFEST_VERSION,
      filename: job.filename,
      mimeType: job.mimeType,
      originalSize: job.originalSize,
      compressedSize: job.compressedSize,
      sha256: job.sha256,
      fileId: job.fileId,
      partCount: job.parts.length,
      links: job.parts.map(function (part) { return part.link; }).filter(Boolean)
    };
  }

  function manifestFromHeader(header, links) {
    return {
      format: MANIFEST_FORMAT,
      version: MANIFEST_VERSION,
      filename: header.filename,
      mimeType: header.mimeType,
      originalSize: header.originalSize,
      compressedSize: header.compressedSize,
      sha256: header.sha256,
      fileId: header.fileId,
      partCount: header.partCount || links.length,
      links: links
    };
  }

  function manifestName(filename) {
    var base = sanitizeFilename(filename || 'desmosfs');
    base = base.replace(/\.[^.\/]{1,16}$/, '');
    return base + '.desmosfs.json';
  }

  function downloadManifest(manifest) {
    var text = JSON.stringify(manifest, null, 2) + '\n';
    downloadBytes(new TextEncoder().encode(text), manifestName(manifest.filename), 'application/json');
  }

  /**
   * A manifest is a small JSON file holding every graph link for a saved file
   * plus its hash, so decoding needs one paste instead of a scavenger hunt.
   */
  function parseManifest(text) {
    var value = String(text || '').trim();
    if (!value || value.charAt(0) !== '{') return null;

    var data;
    try {
      data = JSON.parse(value);
    } catch (error) {
      return null;
    }
    if (!data || typeof data !== 'object' || data.format !== MANIFEST_FORMAT) return null;

    var links = Array.isArray(data.links) ? data.links.filter(function (link) {
      return typeof link === 'string' && link.trim();
    }) : [];

    return {
      filename: typeof data.filename === 'string' ? data.filename : '',
      sha256: typeof data.sha256 === 'string' ? data.sha256 : '',
      links: links
    };
  }

  // Firefox refuses clipboard.writeText in some content-script contexts; the
  // old selection-based copy still works there.
  function legacyCopy(text) {
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    var copied = false;
    try {
      copied = document.execCommand('copy');
    } catch (error) {
      copied = false;
    }
    area.remove();
    return copied;
  }

  function copyText(text, button) {
    function done(ok) {
      if (button) button.textContent = ok ? 'Copied' : 'Copy failed';
    }

    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
      done(legacyCopy(text));
      return;
    }
    navigator.clipboard.writeText(text).then(function () {
      done(true);
    }, function () {
      done(legacyCopy(text));
    });
  }

  function actionButton(label, onClick) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'desmosfs-secondary';
    button.textContent = label;
    button.addEventListener('click', onClick);
    return button;
  }

  function renderEncodeResults(jobs) {
    var savedJobs = (jobs || []).filter(function (job) {
      return job && job.parts.some(function (part) { return Boolean(part.link); });
    });
    if (!savedJobs.length) return;

    els.encodeLinks.hidden = false;
    els.encodeLinks.textContent = '';

    var totalParts = 0;
    savedJobs.forEach(function (job) {
      totalParts += job.parts.filter(function (part) { return part.link; }).length;
    });

    var title = document.createElement('p');
    title.className = 'desmosfs-links-title';
    title.textContent = savedJobs.length === 1
      ? 'Saved in ' + totalParts + ' graph' + (totalParts === 1 ? '' : 's')
      : 'Saved ' + savedJobs.length + ' files in ' + totalParts + ' graphs';
    els.encodeLinks.appendChild(title);

    savedJobs.forEach(function (job) {
      if (savedJobs.length > 1) {
        var name = document.createElement('p');
        name.className = 'desmosfs-result-title';
        name.textContent = job.filename;
        els.encodeLinks.appendChild(name);
      }

      job.parts.forEach(function (part) {
        if (part.link) renderLinkRow(els.encodeLinks, part.link);
      });

      var actions = document.createElement('div');
      actions.className = 'desmosfs-actions';

      var copy = actionButton('Copy links', function () {
        copyText(job.parts.map(function (part) { return part.link || ''; }).filter(Boolean).join('\n'), copy);
      });

      actions.appendChild(copy);

      // A manifest must list every graph, or it decodes to a missing part.
      var complete = job.parts.every(function (part) { return Boolean(part.link); });
      if (complete) {
        actions.appendChild(actionButton('Download manifest', function () {
          downloadManifest(manifestFromJob(job));
        }));
      }
      els.encodeLinks.appendChild(actions);
    });

    if (!encodeInProgress) {
      showMessage(
        els.encodeMsg,
        savedJobs.length === 1
          ? 'Saved “' + savedJobs[0].filename + '” across ' + totalParts + ' graph' +
            (totalParts === 1 ? '' : 's') +
            '. Paste the links or the manifest into the Decode tab (any order) to get the file back.'
          : 'Saved ' + savedJobs.length + ' files, ' + totalParts + ' graphs in all. ' +
            'Each file has its own manifest for decoding later.',
        'ok'
      );
    }
    setStatus('Saved ' + totalParts + ' graph' + (totalParts === 1 ? '' : 's'), 'ok');

    if (els.resume && !els.resume.hidden) {
      els.resume.hidden = true;
    }
  }

  async function resumeJob() {
    var jobs;
    try {
      jobs = await listJobs();
    } catch (error) {
      showMessage(els.encodeMsg, 'Could not read local jobs: ' + error.message, 'error');
      return;
    }
    var pendingJob = jobs
      .filter(function (job) { return job.status !== 'done'; })
      .sort(function (a, b) { return b.createdAt - a.createdAt; })[0];

    if (!pendingJob) {
      els.resume.hidden = true;
      return;
    }

    els.jobOpen.href = jobUrl(pendingJob.token);
    els.jobOpen.textContent = 'Open the saving tab (' + pendingJob.parts.length + ' graphs)';
    els.jobOpen.hidden = false;
    showMessage(
      els.encodeMsg,
      'Click “Open the saving tab” to continue saving “' + pendingJob.filename + '”.',
      'warn'
    );
    watchJob(pendingJob.token);
  }

  async function checkUnfinishedJobs() {
    var jobs;
    try {
      jobs = await listJobs();
    } catch (error) {
      return;
    }
    var pendingJob = jobs
      .filter(function (job) { return job.status !== 'done'; })
      .sort(function (a, b) { return b.createdAt - a.createdAt; })[0];

    if (!pendingJob) {
      els.resume.hidden = true;
      return;
    }

    var saved = pendingJob.parts.filter(function (part) { return part.link; }).length;
    els.resume.hidden = false;
    els.resume.textContent = 'Resume saving “' + pendingJob.filename + '” (' + saved + '/' + pendingJob.parts.length + ')';
    watchJob(pendingJob.token);
  }

  /* ------------------------------------------------------------------ *
   * Multi-graph worker tab
   * ------------------------------------------------------------------ */

  async function waitForCalculator() {
    for (var attempt = 0; attempt < 40; attempt++) {
      try {
        var result = await request('IS_READY', null, 2000);
        if (result && result.ready) return true;
      } catch (error) {
        /* Bridge or calculator not ready yet; keep polling. */
      }
      await sleep(500);
    }
    return false;
  }

  function buildJobState(job, part, baseState, partCount) {
    var payload = codec.payloadForPart(job, part, partCount || job.parts.length);
    return {
      payload: payload,
      state: codec.buildStateWithPayload(baseState, payload.header, payload.lists)
    };
  }

  async function initJobMode() {
    mountJobUI();

    var job;
    try {
      job = await loadJob(jobToken);
    } catch (error) {
      setJobStatus('Could not read the job: ' + error.message, 'error');
      return;
    }

    if (!job) {
      setJobStatus('This multi-graph job is no longer stored in this browser.', 'error');
      return;
    }

    els.jobFile.textContent = job.filename;
    els.jobFile.title = job.filename;
    updateJobCounters(job);

    if (job.status === 'done') {
      // A finished job reopened from the panel may still have batch files
      // left; continueBatch shows the summary when there are none.
      await continueBatch(job);
      return;
    }

    setJobStatus('Waiting for the calculator…');
    try {
      await injectPageBridge();
    } catch (error) {
      setJobStatus(error.message, 'error');
      return;
    }

    if (!(await waitForCalculator())) {
      setJobStatus('The calculator did not load. Reload this tab to continue.', 'error');
      return;
    }

    try {
      await runJobPart();
    } catch (error) {
      setJobStatus('Could not write this graph: ' + error.message, 'error');
      showMessage(els.jobMsg, 'Reload this tab to try again. No graph was saved for this part.', 'error');
    }
  }

  function updateJobCounters(job) {
    var saved = job.parts.filter(function (part) { return part.link; }).length;
    els.jobPart.textContent = Math.min(saved + 1, job.parts.length) + ' of ' + job.parts.length;
    els.jobSaved.textContent = saved + ' of ' + job.parts.length;
  }

  async function runJobPart() {
    var job = await loadJob(jobToken);
    if (!job) return;

    var index = job.parts.findIndex(function (part) { return !part.link; });
    if (index === -1) {
      // The whole job is already saved; keep the batch going in this tab.
      job.status = 'done';
      await saveJob(job);
      await continueBatch(job);
      return;
    }

    var part = job.parts[index];
    updateJobCounters(job);
    setJobStatus('Writing graph ' + (index + 1) + ' of ' + job.parts.length + '…');
    showMessage(els.jobMsg, '');

    var stateResult = await request('GET_STATE', null, 30000);
    var built = buildJobState(job, part, stateResult.state);
    var stateBytes = codec.measureGraphStateBytes(built.state);
    var trims = 0;

    // The planner is conservative, but a graph with real data can still be
    // over the limit; shrink the part and hand the rest to a new part.
    while (stateBytes > codec.MAX_GRAPH_BYTES && trims < 12 && part.chunkBytes > codec.BYTES_PER_WORD) {
      var shrunk = Math.max(codec.BYTES_PER_WORD, Math.floor(part.chunkBytes * 0.85));
      var remainder = part.chunkBytes - shrunk;
      if (remainder < codec.BYTES_PER_WORD) break;

      part.chunkBytes = shrunk;
      job.parts.splice(index + 1, 0, {
        partIndex: index + 1,
        chunkOffset: part.chunkOffset + shrunk,
        chunkBytes: remainder,
        link: null,
        written: false
      });
      job.parts.forEach(function (entry, position) { entry.partIndex = position; });
      await saveJob(job);

      built = buildJobState(job, part, stateResult.state);
      stateBytes = codec.measureGraphStateBytes(built.state);
      trims += 1;
    }

    if (stateBytes > codec.MAX_GRAPH_BYTES) {
      throw new Error('This part is still above the graph limit after shrinking.');
    }

    els.jobPart.textContent = (index + 1) + ' of ' + job.parts.length;
    await request('SET_STATE', { state: built.state }, 120000);
    await markUnsavedChanges();

    part.written = true;
    await saveJob(job);

    setJobStatus('Graph ' + (index + 1) + ' written. Saving to your account…');
    await attemptSave(job, index);
  }

  function saveButton() {
    return document.querySelector('button.dcg-action-save');
  }

  function saveButtonReady(button) {
    return Boolean(button) && !button.disabled && !button.classList.contains('dcg-disabled');
  }

  /**
   * Desmos clears its unsaved-changes flag when a graph is written with
   * Calc.setState, and it keeps the native Save button disabled until that
   * flag is set again. The bridge sets it with a throwaway hidden expression,
   * so Save becomes clickable for a signed-in account.
   */
  async function markUnsavedChanges() {
    try {
      await request('MARK_DIRTY', null, 10000);
    } catch (error) {
      /* An older injected bridge; Save may stay disabled until you edit. */
    }
  }

  function saveDialog() {
    return document.querySelector('.dcg-save-dialog, #save-dialog');
  }

  /**
   * Desmos binds its toolbar Save button with onTap (a "dcg-tap" handler), so
   * element.click() never reaches it. The page-world bridge dispatches the tap.
   */
  async function tapSave(useMouse) {
    try {
      return await request('TAP_SAVE', { mouse: Boolean(useMouse) }, 8000);
    } catch (error) {
      return null;
    }
  }

  /**
   * A graph that was never saved before opens a dialog asking for a title.
   * The bridge fills the title and submits the form, so saving needs no input.
   */
  async function submitSaveDialog(title) {
    try {
      var result = await request('SUBMIT_SAVE_DIALOG', { title: title }, 8000);
      return Boolean(result && result.submitted);
    } catch (error) {
      return false;
    }
  }

  function graphTitle(job, index) {
    var title = job && job.filename ? job.filename : 'DesmosFS graph';
    if (job && job.parts && job.parts.length > 1) {
      title += ' (part ' + (index + 1) + ' of ' + job.parts.length + ')';
    }
    return title;
  }

  async function attemptSave(job, index) {
    // Retry save can run without a fresh write, so make sure Desmos still
    // knows the graph has unsaved changes and enables its Save button.
    await markUnsavedChanges();

    var startPath = window.location.pathname;
    var title = graphTitle(job, index);
    var deadline = Date.now() + 40000;
    var lastTap = 0;
    var lastDialogSubmit = 0;
    var dialogSubmits = 0;
    var taps = 0;
    var link = null;

    while (Date.now() < deadline) {
      if (window.location.pathname !== startPath) {
        link = currentGraphLink();
        if (link) break;
      }

      if (dialogSubmits < 4 && Date.now() - lastDialogSubmit > 1500 && await submitSaveDialog(title)) {
        dialogSubmits += 1;
        lastDialogSubmit = Date.now();
        setJobStatus('Saving graph ' + (index + 1) + '…');
        await sleep(900);
        continue;
      }

      if (!saveDialog() && Date.now() - lastTap > 2500 && saveButtonReady(saveButton())) {
        var tapped = await tapSave(taps >= 2);
        if (tapped && tapped.tapped) {
          taps += 1;
          lastTap = Date.now();
          setJobStatus('Saving graph ' + (index + 1) + '…');
        }
      }

      await sleep(300);
    }

    if (!link) link = currentGraphLink();
    if (link && window.location.pathname !== startPath) {
      await finishPart(job, index, link);
      return;
    }

    setJobStatus('Graph ' + (index + 1) + ' is in this tab but not saved yet', 'warn');
    showMessage(
      els.jobMsg,
      'Desmos has not enabled its Save button, so there is nothing to press yet. Sign in to Desmos (top right) if you are not — the graph is already marked as unsaved, so DesmosFS saves it as soon as Save becomes available. The link is recorded automatically.',
      'warn'
    );
    els.jobRetry.hidden = false;
    watchForSave(job, index);
  }

  function watchForSave(job, index) {
    clearInterval(saveWatcher);
    var lastClick = Date.now();
    var lastDialogSubmit = 0;

    saveWatcher = setInterval(async function () {
      var link = currentGraphLink();
      if (link) {
        clearInterval(saveWatcher);
        var current = await loadJob(job.token);
        if (!current) return;
        var part = current.parts[index];
        if (!part) return;
        if (part.link) return;
        await finishPart(current, index, link);
        return;
      }

      if (Date.now() - lastDialogSubmit > 6000 && await submitSaveDialog(graphTitle(job, index))) {
        lastDialogSubmit = Date.now();
        setJobStatus('Saving graph ' + (index + 1) + '…');
        return;
      }

      if (!saveButtonReady(saveButton())) return;
      if (Date.now() - lastClick < 6000) return;

      lastClick = Date.now();
      await tapSave(false);
      setJobStatus('Saving graph ' + (index + 1) + '…');
    }, 3000);
  }

  async function finishPart(job, index, link) {
    job.parts[index].link = link;
    job.parts[index].written = true;
    await saveJob(job);
    updateJobCounters(job);
    renderLinkRow(els.jobLinks, link);

    var remaining = job.parts.some(function (part) { return !part.link; });
    if (remaining) {
      setJobStatus('Saved graph ' + (index + 1) + '. Opening the next graph…', 'ok');
      await sleep(900);
      window.location.assign(jobUrl(job.token));
      return;
    }

    job.status = 'done';
    await saveJob(job);
    await continueBatch(job);
  }

  /**
   * The panel queues the next batch file only after the previous one is saved,
   * so this tab waits a while for that job to appear instead of stopping.
   */
  async function nextBatchJob(job) {
    if (!job.batchId || !job.batchCount || job.batchIndex + 1 >= job.batchCount) return null;

    var jobs;
    try {
      jobs = await listJobs();
    } catch (error) {
      return null;
    }

    // Files whose encode failed leave a gap in the indices, so take the next
    // unfinished job in this batch rather than insisting on index + 1.
    var next = null;
    for (var i = 0; i < jobs.length; i++) {
      var candidate = jobs[i];
      if (!candidate || candidate.token === job.token) continue;
      if (candidate.batchId !== job.batchId) continue;
      if (typeof candidate.batchIndex !== 'number' || candidate.batchIndex <= job.batchIndex) continue;
      if (candidate.status === 'done') continue;
      if (!Array.isArray(candidate.parts)) continue;
      if (!candidate.parts.some(function (part) { return !part.link; })) continue;
      if (!next || candidate.batchIndex < next.batchIndex) next = candidate;
    }
    return next;
  }

  async function continueBatch(job) {
    if (!job.batchId || !job.batchCount || job.batchIndex + 1 >= job.batchCount) {
      renderJobSummary(job);
      return;
    }

    var next = await nextBatchJob(job);
    if (!next) {
      setJobStatus('Saved “' + job.filename + '”. Waiting for the next queued file…', 'ok');
      for (var attempt = 0; attempt < 120 && !next; attempt++) {
        await sleep(1000);
        next = await nextBatchJob(job);
      }
    }

    if (next) {
      setJobStatus('Saved “' + job.filename + '”. Opening the next queued file…', 'ok');
      await sleep(600);
      window.location.assign(jobUrl(next.token));
      return;
    }

    renderJobSummary(job);
  }

  function renderJobSummary(job) {
    setJobStatus('All ' + job.parts.length + ' graph' + (job.parts.length === 1 ? '' : 's') + ' saved', 'ok');
    els.jobRetry.hidden = true;
    els.jobLinks.textContent = '';

    var saved = job.parts.filter(function (part) { return part.link; });
    saved.forEach(function (part) { renderLinkRow(els.jobLinks, part.link); });

    if (!saved.length) {
      showMessage(els.jobMsg, 'This job finished without recording a graph link. Encode the file again from the panel.', 'warn');
      return;
    }

    showMessage(
      els.jobMsg,
      'Saved “' + job.filename + '” in ' + saved.length + ' graph' + (saved.length === 1 ? '' : 's') +
      '. Copy these links and paste them into the Decode tab to restore the file.',
      'ok'
    );

    var copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'desmosfs-secondary';
    copy.textContent = 'Copy links';
    copy.addEventListener('click', function () {
      copyText(saved.map(function (part) { return part.link; }).join('\n'), copy);
    });

    var manifest = document.createElement('button');
    manifest.type = 'button';
    manifest.className = 'desmosfs-secondary';
    manifest.textContent = 'Download manifest';
    manifest.addEventListener('click', function () {
      downloadManifest(manifestFromJob(job));
    });

    els.jobLinks.appendChild(copy);
    els.jobLinks.appendChild(manifest);
  }

  async function retryJobSave() {
    var job = await loadJob(jobToken);
    if (!job) return;
    var index = job.parts.findIndex(function (part) { return !part.link; });
    if (index === -1) {
      await continueBatch(job);
      return;
    }

    clearInterval(saveWatcher);
    showMessage(els.jobMsg, '');
    setJobStatus('Saving graph ' + (index + 1) + '…');
    await attemptSave(job, index);
  }

  /* ------------------------------------------------------------------ *
   * Decode flow (this graph)
   * ------------------------------------------------------------------ */

  async function loadDecoded() {
    decoded = null;
    els.download.disabled = true;
    els.decManifest.disabled = true;

    try {
      var stateResult = await request('GET_STATE', null, 30000);
      var result = await codec.decodeState(stateResult && stateResult.state);

      if (!result) {
        els.decodeCard.hidden = true;
        els.decodeEmpty.hidden = false;
        showMessage(els.decodeMsg, 'The DesmosFS payload disappeared while reading the graph.', 'warn');
        return;
      }

      decoded = result;
      renderDecoded(result);
    } catch (error) {
      els.decodeCard.hidden = true;
      els.decodeEmpty.hidden = false;

      if (error.partial) {
        var header = error.partial;
        showMessage(
          els.decodeMsg,
          'This graph holds part ' + (header.partIndex + 1) +
          (header.partCount ? ' of ' + header.partCount : '') +
          '. Paste every graph link below and press “Decode links” to rebuild the file.',
          'warn'
        );
        if (!els.linkInput.value.trim()) {
          var link = currentGraphLink();
          if (link) els.linkInput.value = link;
        }
        return;
      }

      showMessage(els.decodeMsg, 'Could not read the payload: ' + error.message, 'error');
    }
  }

  function renderDecoded(result) {
    var header = result.header;

    els.decodeEmpty.hidden = true;
    els.decodeCard.hidden = false;

    els.decName.textContent = header.filename;
    els.decName.title = header.filename;
    els.decSize.textContent = formatBytes(header.originalSize);
    els.decCompressed.textContent = formatBytes(header.compressedSize);
    els.decLists.textContent = String(header.listCount);
    els.decHash.textContent = header.sha256.slice(0, 16) + '…';
    els.decHash.title = header.sha256;

    els.verify.dataset.state = result.verified ? 'verified' : 'corrupted';
    els.verify.textContent = result.verified
      ? 'Verified — SHA-256 and byte length match'
      : 'Corrupted — SHA-256 or byte length mismatch';

    els.download.disabled = false;
    els.decManifest.disabled = !currentGraphLink();
    showMessage(els.decodeMsg, '');
  }

  /**
   * Export a manifest for a single-graph file that was saved normally: the
   * open calculator URL is the only link needed to decode it again.
   */
  function downloadDecodeManifest() {
    if (!decoded || !decoded.header) return;
    var link = currentGraphLink();
    if (!link) {
      showMessage(els.decodeMsg, 'Save this graph to your Desmos account first, then a manifest can record its link.', 'warn');
      return;
    }
    downloadManifest(manifestFromHeader(decoded.header, [link]));
  }

  async function importManifest(file) {
    var text;
    try {
      text = new TextDecoder().decode(await codec.readFileBytes(file));
    } catch (error) {
      showMessage(els.decodeMsg, 'Could not read that manifest: ' + error.message, 'error');
      return;
    }

    var manifest = parseManifest(text);
    if (!manifest) {
      showMessage(els.decodeMsg, 'That file is not a DesmosFS manifest.', 'error');
      return;
    }
    if (!manifest.links.length) {
      showMessage(els.decodeMsg, 'This manifest lists no graph links. Save the file again to record them.', 'warn');
      return;
    }

    els.linkInput.value = manifest.links.join('\n');
    showMessage(
      els.decodeMsg,
      'Imported the manifest for “' + (manifest.filename || 'this file') + '” (' +
      manifest.links.length + ' graph' + (manifest.links.length === 1 ? '' : 's') + '). Decoding…',
      'info'
    );
    await decodeLinkList();
  }

  function downloadDecoded() {
    if (!decoded) return;

    try {
      downloadBytes(decoded.bytes, decoded.header.filename, decoded.header.mimeType);
      showMessage(
        els.decodeMsg,
        decoded.verified
          ? 'Download started.'
          : 'Download started, but the hash check failed — the file may be damaged.',
        decoded.verified ? 'ok' : 'warn'
      );
    } catch (error) {
      showMessage(els.decodeMsg, 'Download failed: ' + error.message, 'error');
    }
  }

  /* ------------------------------------------------------------------ *
   * Decode flow (list of graph links)
   * ------------------------------------------------------------------ */

  function parseGraphId(text) {
    var value = String(text || '').trim();
    if (!value) return null;
    var match = /\/calculator\/([0-9a-zA-Z]{4,})(?:[?#/]|$)/.exec(value);
    if (match) return match[1];
    if (/^[0-9a-zA-Z]{6,}$/.test(value)) return value;
    return null;
  }

  async function fetchGraphState(id) {
    var response = await fetch('https://www.desmos.com/calculator/' + encodeURIComponent(id), {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin'
    });

    if (response.status === 401 || response.status === 403) {
      throw new Error('this graph is private or not shared with you');
    }
    if (response.status === 404) {
      throw new Error('this graph does not exist');
    }
    if (!response.ok) {
      throw new Error('Desmos returned HTTP ' + response.status);
    }

    var data;
    try {
      data = await response.json();
    } catch (error) {
      throw new Error('Desmos did not return graph JSON');
    }
    if (!data || !data.state) {
      throw new Error('this graph has no stored state');
    }
    return data.state;
  }

  function clearLinkResults() {
    els.linkResults.textContent = '';
  }

  function renderLinkProblem(text) {
    var row = document.createElement('p');
    row.className = 'desmosfs-result-problem';
    row.textContent = text;
    els.linkResults.appendChild(row);
  }

  function renderLinkResult(result) {
    var row = document.createElement('div');
    row.className = 'desmosfs-result';

    var title = document.createElement('p');
    title.className = 'desmosfs-result-title';
    title.textContent = result.header.filename;

    var meta = document.createElement('p');
    meta.className = 'desmosfs-result-meta';
    meta.dataset.state = result.verified ? 'verified' : 'corrupted';
    meta.textContent = formatBytes(result.header.originalSize) + ' · ' +
      result.partCount + ' graph' + (result.partCount === 1 ? '' : 's') + ' · ' +
      (result.verified ? 'Verified' : 'Hash mismatch');

    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'desmosfs-secondary';
    button.textContent = 'Download';
    button.addEventListener('click', function () {
      downloadBytes(result.bytes, result.header.filename, result.header.mimeType);
      showMessage(
        els.decodeMsg,
        result.verified ? 'Download started.' : 'Download started, but the hash check failed.',
        result.verified ? 'ok' : 'warn'
      );
    });

    var hash = document.createElement('p');
    hash.className = 'desmosfs-result-hash';
    hash.textContent = result.header.sha256.slice(0, 16) + '…';
    hash.title = result.header.sha256;

    row.appendChild(title);
    row.appendChild(meta);
    row.appendChild(hash);
    row.appendChild(button);
    els.linkResults.appendChild(row);
  }

  async function decodeLinkList() {
    if (els.linkBtn.disabled) return;

    // A pasted or imported manifest already lists the links; use those and
    // skip the free-text parser so the JSON keys are not reported as links.
    var manifest = parseManifest(els.linkInput.value);
    if (manifest) {
      if (!manifest.links.length) {
        showMessage(els.decodeMsg, 'That manifest lists no graph links. Save the file again to record them.', 'warn');
        return;
      }
      els.linkInput.value = manifest.links.join('\n');
    }

    var lines = els.linkInput.value.replace(/,/g, '\n').split(/\n+/);
    var ids = [];
    var problems = [];
    var seen = {};

    function addId(raw) {
      var id = parseGraphId(raw);
      if (!id) return false;
      if (seen[id]) return true;
      seen[id] = true;
      ids.push(id);
      return true;
    }

    lines.forEach(function (line) {
      var text = line.trim();
      if (!text) return;

      var matches = text.match(/\/calculator\/[0-9a-zA-Z]{4,}/g);
      if (matches && matches.length) {
        matches.forEach(addId);
        return;
      }
      if (!addId(text)) {
        problems.push('Not a calculator link: ' + text.slice(0, 60));
      }
    });

    clearLinkResults();

    if (!ids.length) {
      showMessage(els.decodeMsg, problems[0] || 'Paste at least one calculator link.', 'warn');
      return;
    }

    els.linkBtn.disabled = true;
    var idleLabel = els.linkBtn.textContent;
    els.linkBtn.textContent = 'Reading graphs…';
    showMessage(els.decodeMsg, '');

    try {
      var payloads = [];

      for (var i = 0; i < ids.length; i++) {
        els.linkBtn.textContent = 'Reading ' + (i + 1) + ' of ' + ids.length + '…';
        try {
          var state = await fetchGraphState(ids[i]);
          var payload = codec.readPayloadFromState(state);
          if (!payload) {
            problems.push(ids[i] + ': no DesmosFS payload');
            continue;
          }
          payloads.push(payload);
        } catch (error) {
          problems.push(ids[i] + ': ' + error.message);
        }
      }

      if (!payloads.length) {
        problems.forEach(renderLinkProblem);
        showMessage(els.decodeMsg, 'None of those links held a DesmosFS payload.', 'error');
        return;
      }

      var groups = {};
      var order = [];
      payloads.forEach(function (payload) {
        var key = payload.header.fileId;
        if (!groups[key]) {
          groups[key] = [];
          order.push(key);
        }
        groups[key].push(payload);
      });

      var completed = 0;
      for (var g = 0; g < order.length; g++) {
        try {
          var result = await codec.decodeParts(groups[order[g]]);
          renderLinkResult(result);
          completed += 1;
        } catch (error) {
          renderLinkProblem(groups[order[g]][0].header.filename + ': ' + error.message);
        }
      }

      problems.forEach(renderLinkProblem);

      if (completed) {
        showMessage(
          els.decodeMsg,
          completed === 1
            ? 'Rebuilt 1 file. Check the hash, then download it.'
            : 'Rebuilt ' + completed + ' files. Check each hash, then download them.',
          'ok'
        );
      } else {
        showMessage(els.decodeMsg, 'The supplied links do not yet form a complete file.', 'warn');
      }
    } catch (error) {
      showMessage(els.decodeMsg, 'Could not decode those links: ' + error.message, 'error');
    } finally {
      els.linkBtn.disabled = false;
      els.linkBtn.textContent = idleLabel;
    }
  }

  /* ------------------------------------------------------------------ *
   * Detection polling
   * ------------------------------------------------------------------ */

  async function refreshDetection(options) {
    var force = Boolean(options && options.full);
    if (detectBusy) {
      if (force) queuedForce = true;
      return;
    }

    detectBusy = true;
    try {
      var wasConnected = connected === true;
      var result;

      try {
        result = await request('DETECT', null, 15000);
      } catch (error) {
        setConnected(false, 'Could not read the graph state');
        if (force && wasConnected) showMessage(els.decodeMsg, error.message, 'error');
        return;
      }

      setConnected(true);

      if (!result || !result.present) {
        lastSignature = null;
        decoded = null;
        els.dot.hidden = true;
        els.download.disabled = true;
        els.decManifest.disabled = true;
        els.decodeCard.hidden = true;
        els.decodeEmpty.hidden = false;
        els.verify.dataset.state = '';
        els.verify.textContent = '';
        // Keep the link-decoder result visible; the poll must not wipe it.
        if (!els.linkResults.children.length) showMessage(els.decodeMsg, '');
        return;
      }

      els.dot.hidden = false;

      var header = result.header || {};
      var signature = result.error
        ? 'bad|' + String(header.filename || '')
        : [
          header.filename,
          header.originalSize,
          header.compressedSize,
          header.sha256,
          header.listCount,
          header.partIndex,
          header.chunkOffset
        ].join('|');

      if (!force && signature === lastSignature) return;
      lastSignature = signature;

      if (result.error) {
        decoded = null;
        els.download.disabled = true;
        els.decManifest.disabled = true;
        els.decodeCard.hidden = true;
        els.decodeEmpty.hidden = false;
        showMessage(els.decodeMsg, result.error + ' The payload header may be damaged.', 'error');
        return;
      }

      await loadDecoded();
    } finally {
      detectBusy = false;
      if (queuedForce) {
        queuedForce = false;
        setTimeout(function () {
          refreshDetection({ full: true });
        }, 0);
      }
    }
  }

  function scheduleDetection(delay) {
    clearTimeout(detectTimer);
    detectTimer = setTimeout(async function () {
      if (document.hidden) {
        scheduleDetection(5000);
        return;
      }

      var started = typeof performance !== 'undefined' ? performance.now() : Date.now();
      await refreshDetection();
      var elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - started;

      // Back off when getState() is expensive on large graphs.
      pollDelay = elapsed > 900 ? 20000 : 5000;
      scheduleDetection(pollDelay);
    }, typeof delay === 'number' ? delay : pollDelay);
  }

  /* ------------------------------------------------------------------ *
   * Startup
   * ------------------------------------------------------------------ */

  async function waitForBridge() {
    for (var attempt = 0; attempt < 12; attempt++) {
      try {
        var result = await request('IS_READY', null, 2000);
        if (result && result.ready) {
          setConnected(true);
          refreshDetection({ full: true });
          scheduleDetection(1500);
          return;
        }
      } catch (error) {
        /* Bridge or calculator not ready yet; keep polling. */
      }
      await sleep(500);
    }

    setStatus('Calculator not detected — open a Desmos graph', 'warn');
    setTimeout(function () {
      if (!connected) waitForBridge();
    }, 10000);
  }

  async function init() {
    if (jobToken) {
      await initJobMode();
      return;
    }

    mountUI();
    setTab('encode');

    try {
      await injectPageBridge();
    } catch (error) {
      setStatus('Bridge injection failed', 'error');
      showMessage(els.encodeMsg, error.message + ' Reload the page and try again.', 'error');
      showMessage(els.decodeMsg, error.message + ' Reload the page and try again.', 'error');
    }

    await waitForBridge();
    checkUnfinishedJobs();
  }

  if (document.body) {
    init();
  } else {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  }
})();
