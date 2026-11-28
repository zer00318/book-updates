(function () {
  'use strict';
  var L = window.BookLogic;
  var LIB_KEY = 'bu.library.v1', META_KEY = 'bu.meta.v1';
  var PDF_WORKER = 'vendor/pdf.worker.min.js'; // relative: works under a GitHub Pages sub-path
  var REFRESH_AFTER_MS = 6 * 3600 * 1000; // results older than this are re-fetched (on open, or by the button)
  var IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent || '') ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); // iPadOS reports as a Mac

  function isStandalone() {
    try {
      return navigator.standalone === true ||
        (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches);
    } catch (e) { return false; }
  }

  /* ---------- storage (every access guarded) ---------- */
  var persistent = true;
  var storage = (function () {
    try { var s = window.localStorage; s.setItem('bu.t', '1'); s.removeItem('bu.t'); return s; }
    catch (e) { persistent = false; return L.memoryStorage(); }
  })();

  function loadJson(key, dflt) {
    try { var raw = storage.getItem(key); return raw ? JSON.parse(raw) : dflt; } catch (e) { return dflt; }
  }
  function saveJson(key, v) {
    try { storage.setItem(key, JSON.stringify(v)); return true; } catch (e) { return false; }
  }

  var library = loadJson(LIB_KEY, []);
  if (!Array.isArray(library)) library = [];
  var meta = loadJson(META_KEY, { lastChecked: null, notifiedKey: '' });
  if (!meta || typeof meta !== 'object') meta = { lastChecked: null, notifiedKey: '' };
  // Older versions saved provenance label TEXT; convert it to keys so wording changes reach saved books too.
  // Runs on every load (cheap, idempotent), so text saved by any older version is always converted.
  var migrated = false;
  library.forEach(function (b) { try { if (L.migrateEntry(b)) migrated = true; } catch (e) { /* leave entry as is */ } });
  if (meta.schema !== L.SCHEMA) { meta.schema = L.SCHEMA; migrated = true; }
  var checking = false, reading = false;

  function saveLibrary() {
    if (saveJson(LIB_KEY, library)) return;
    // quota: retry without cover thumbnails
    var slim = library.map(function (b) { return Object.assign({}, b, { cover: null }); });
    if (!saveJson(LIB_KEY, slim)) showNote('Couldn’t save your library in this browser (storage full or blocked). It will be lost when you close the page.');
  }
  function saveMeta() { saveJson(META_KEY, meta); }

  var checker = L.createChecker({ cache: L.makeCache(storage), delayMs: 900 });

  /* ---------- DOM ---------- */
  function $(id) { return document.getElementById(id); }
  var el = {
    badge: $('badge'), summaryTitle: $('summaryTitle'), lastChecked: $('lastChecked'), checkBtn: $('checkBtn'),
    progress: $('progress'), progressBar: $('progressBar'), notifRow: $('notifRow'), notifText: $('notifText'), notifBtn: $('notifBtn'),
    fileInput: $('fileInput'), folderInput: $('folderInput'), dropZone: $('dropZone'), dropOverlay: $('dropOverlay'),
    addNote: $('addNote'), emptyState: $('emptyState'), clearBtn: $('clearBtn'),
    installCard: $('installCard'), installIos: $('installIos'), installPrompt: $('installPrompt'), installBtn: $('installBtn'),
    secUpdates: $('secUpdates'), secPending: $('secPending'), secUnknown: $('secUnknown'), secUptodate: $('secUptodate'),
    listUpdates: $('listUpdates'), listPending: $('listPending'), listUnknown: $('listUnknown'), listUptodate: $('listUptodate')
  };

  function showNote(msg) {
    el.addNote.textContent = msg; el.addNote.hidden = !msg;
  }

  function h(tag, props, children) {
    var n = document.createElement(tag);
    if (props) Object.keys(props).forEach(function (k) {
      if (k === 'text') n.textContent = props[k];
      else if (k === 'class') n.className = props[k];
      else if (k.slice(0, 2) === 'on') n.addEventListener(k.slice(2), props[k]);
      else n.setAttribute(k, props[k]);
    });
    (children || []).forEach(function (c) { if (c) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }

  function safeLink(url) {
    return typeof url === 'string' && /^https:\/\/(openlibrary\.org|books\.google\.[a-z.]+|www\.google\.[a-z.]+)\//.test(url) ? url : null;
  }

  /* ---------- extraction ---------- */
  function withTimeout(p, ms, what) {
    return new Promise(function (resolve, reject) {
      var t = setTimeout(function () { reject(new Error(what + ' timed out')); }, ms);
      p.then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
    });
  }

  function makeThumb(blob) {
    return new Promise(function (resolve) {
      var url = URL.createObjectURL(blob), img = new Image();
      img.onload = function () {
        try {
          var w = 96, hgt = Math.min(160, Math.round(w * img.naturalHeight / Math.max(1, img.naturalWidth)));
          var c = document.createElement('canvas'); c.width = w; c.height = hgt;
          c.getContext('2d').drawImage(img, 0, 0, w, hgt);
          resolve(c.toDataURL('image/jpeg', 0.7));
        } catch (e) { resolve(null); }
        URL.revokeObjectURL(url);
      };
      img.onerror = function () { URL.revokeObjectURL(url); resolve(null); };
      img.src = url;
    });
  }

  async function readEpub(file) {
    if (!window.JSZip) throw new Error('JSZip not loaded');
    var zip = await window.JSZip.loadAsync(file);
    var cont = zip.file('META-INF/container.xml');
    if (!cont) throw new Error('no container.xml');
    var opfPath = L.parseContainer(await cont.async('string'));
    if (!opfPath || !zip.file(opfPath)) throw new Error('no OPF');
    var info = L.parseOpf(await zip.file(opfPath).async('string'));
    if (info.coverHref) {
      try {
        var cf = zip.file(L.resolvePath(opfPath, info.coverHref));
        if (cf) info.cover = await makeThumb(await cf.async('blob'));
      } catch (e) { /* cover is optional */ }
    }
    return info;
  }

  async function readPdf(file) {
    if (!window.pdfjsLib) throw new Error('pdf.js not loaded');
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDF_WORKER;
    var data = new Uint8Array(await file.arrayBuffer());
    var doc = await window.pdfjsLib.getDocument({ data: data }).promise;
    try {
      var md = await doc.getMetadata();
      var xmp = null;
      try { xmp = md.metadata && md.metadata.getRaw ? md.metadata.getRaw() : null; } catch (e) { /* optional */ }
      var info = L.fromPdfInfo(md.info, xmp);
      if (!info.title && md.metadata && md.metadata.get) {
        try { info.title = md.metadata.get('dc:title') || null; } catch (e) { /* optional */ }
      }
      return info;
    } finally {
      try { doc.destroy(); } catch (e) { /* ignore */ }
    }
  }

  async function identifyFile(file) {
    var isPdf = /\.pdf$/i.test(file.name);
    var info = {};
    try { info = await withTimeout(isPdf ? readPdf(file) : readEpub(file), 30000, 'reading ' + file.name); }
    catch (e) { info = {}; if (window.console) console.warn('metadata read failed for', file.name, e); }
    var book = L.bookFromMeta(info, file.name);
    return {
      id: file.name + '|' + file.size,
      fileName: file.name, size: file.size, format: isPdf ? 'PDF' : 'EPUB',
      title: book.title, authors: book.authors || [], isbn: book.isbn, year: book.year, yearIsWeak: book.yearIsWeak,
      publisher: book.publisher, language: book.language, identifiedFrom: book.identifiedFrom, alt: book.alt || null,
      cover: info.cover || null, manual: null, result: null, checkedAt: null, addedAt: Date.now()
    };
  }

  /* ---------- adding files ---------- */
  var adding = Promise.resolve();
  function addFiles(files) {
    var list = Array.prototype.filter.call(files, function (f) { return /\.(epub|pdf)$/i.test(f.name); });
    var skipped = files.length - list.length;
    if (!list.length) { showNote(files.length ? 'Only .epub and .pdf files can be added.' : ''); return adding; }
    showNote(skipped ? skipped + ' file(s) skipped (not EPUB or PDF).' : '');
    adding = adding.then(async function () {
      var added = 0;
      reading = true;
      try {
        for (var i = 0; i < list.length; i++) {
          var id = list[i].name + '|' + list[i].size;
          if (library.some(function (b) { return b.id === id; })) continue;
          render();
          el.summaryTitle.textContent = 'Reading ' + (i + 1) + ' of ' + list.length + '…';
          library.push(await identifyFile(list[i]));
          added++;
        }
      } finally { reading = false; }
      saveLibrary();
      render();
      if (added) await runChecks('new');
    });
    return adding;
  }

  function entryFiles(entry, out) {
    return new Promise(function (resolve) {
      if (entry.isFile) { entry.file(function (f) { out.push(f); resolve(); }, function () { resolve(); }); }
      else if (entry.isDirectory) {
        var reader = entry.createReader(), all = [];
        (function readBatch() {
          reader.readEntries(function (batch) {
            if (!batch.length) { Promise.all(all.map(function (e) { return entryFiles(e, out); })).then(resolve); }
            else { all = all.concat(Array.prototype.slice.call(batch)); readBatch(); }
          }, function () { resolve(); });
        })();
      } else resolve();
    });
  }

  async function filesFromDrop(dt) {
    var out = [];
    if (dt.items && dt.items.length && dt.items[0].webkitGetAsEntry) {
      var entries = Array.prototype.map.call(dt.items, function (i) { return i.kind === 'file' ? i.webkitGetAsEntry() : null; }).filter(Boolean);
      await Promise.all(entries.map(function (e) { return entryFiles(e, out); }));
    } else out = Array.prototype.slice.call(dt.files || []);
    return out;
  }

  /* ---------- checking ---------- */
  function bookForCheck(b) {
    if (b.manual) {
      return { title: b.manual.title, authors: b.manual.authors, isbn: null, year: b.year, yearIsWeak: b.yearIsWeak, language: b.language };
    }
    return { title: b.title, authors: b.authors, isbn: b.isbn, year: b.year, yearIsWeak: b.yearIsWeak, language: b.language, alt: b.alt };
  }

  // Returns false if the catalogues couldn't be reached. A failed RE-check keeps the last good result
  // (offline on open must not wipe her updates); only a never-checked book shows the error state.
  async function checkOne(b, force) {
    var r;
    try { r = await checker.check(bookForCheck(b), force); }
    catch (e) { r = { status: 'error', errors: [String(e && e.message || e)] }; }
    if (r.status === 'error' && b.result && b.result.status !== 'error') { b.lastErrorAt = Date.now(); return false; }
    b.result = r; b.checkedAt = Date.now();
    return r.status !== 'error';
  }

  function updateIds() {
    return library.filter(function (b) { return b.result && b.result.status === 'update'; }).map(function (b) { return b.id; }).sort();
  }

  var OFFLINE_NOTE = 'Couldn’t reach the book catalogues (offline?). Showing your last results.';
  function isStale(b) { return !b.checkedAt || Date.now() - b.checkedAt > REFRESH_AFTER_MS; }

  // mode 'new'    : only books never checked (or whose last check hit an API error)
  //      'auto'   : on app open: those, plus results older than 6 hours (re-fetched, not from cache)
  //      'manual' : the button: every book; anything older than 6 hours is re-fetched
  async function runChecks(mode) {
    if (checking) return;
    var todo = library.filter(function (b) {
      if (mode === 'manual') return true;
      if (!b.result || b.result.status === 'error') return true;
      return mode === 'auto' && isStale(b);
    });
    if (!todo.length) { render(); return; }
    checking = true; render();
    var reached = 0;
    for (var i = 0; i < todo.length; i++) {
      var b = todo[i];
      el.progress.hidden = false;
      el.progressBar.style.width = Math.round((i / todo.length) * 100) + '%';
      el.summaryTitle.textContent = 'Checking ' + (i + 1) + ' of ' + todo.length + '…';
      if (await checkOne(b, mode !== 'new' && isStale(b))) reached++;
      saveLibrary(); render();
    }
    checking = false;
    el.progress.hidden = true;
    // "Last checked" only moves when the catalogues answered; otherwise say so and keep the old results.
    if (reached) { meta.lastChecked = Date.now(); saveMeta(); if (el.addNote.textContent === OFFLINE_NOTE) showNote(''); }
    else showNote(OFFLINE_NOTE);
    saveLibrary(); render();
    maybeNotify();
  }

  async function recheckWithManual(b, title, author) {
    b.manual = { title: title.trim(), authors: author.trim() ? [author.trim()] : [] };
    b.result = null; render();
    if (checking) return;
    checking = true; render();
    el.summaryTitle.textContent = 'Checking “' + b.manual.title + '”…';
    var ok = await checkOne(b, true);
    checking = false;
    if (ok) { meta.lastChecked = Date.now(); saveMeta(); }
    saveLibrary(); render();
    maybeNotify();
  }

  /* ---------- notifications ---------- */
  function notifSupported() { return typeof window.Notification === 'function'; }

  // iOS has no `new Notification()`: it only shows notifications from an installed app's service worker.
  // So: registration.showNotification() wherever a service worker exists; the constructor is a desktop fallback.
  function showNotification(title, body) {
    var opts = { body: body, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', tag: 'book-updates' };
    var fallback = function () { try { new window.Notification(title, opts); } catch (e) { /* not allowed here */ } };
    var sw = navigator.serviceWorker;
    if (!sw || typeof sw.getRegistration !== 'function') { fallback(); return Promise.resolve('constructor'); }
    return sw.getRegistration().then(function (reg) {
      if (reg && typeof reg.showNotification === 'function') return reg.showNotification(title, opts).then(function () { return 'service-worker'; });
      fallback(); return 'constructor';
    }).catch(function () { fallback(); return 'constructor'; });
  }

  function maybeNotify() {
    var ids = updateIds();
    if (!ids.length || !notifSupported() || window.Notification.permission !== 'granted') return;
    var key = ids.join(',');
    if (key === meta.notifiedKey) return; // already told her about exactly this set
    meta.notifiedKey = key; saveMeta();
    var n = ids.length;
    // The OS already shows the app's name with the notification, so the title must not repeat it.
    showNotification('New editions', n === 1 ? '1 of your books has a new edition' : n + ' of your books have new editions');
  }

  function renderNotifRow() {
    var standalone = isStandalone();
    el.notifBtn.hidden = true;
    if (!notifSupported()) {
      el.notifRow.hidden = false;
      el.notifText.textContent = IS_IOS && !standalone
        ? 'Notifications work once Book Updates is on your Home Screen.'
        : 'Notifications aren’t available in this browser.';
      return;
    }
    var p = window.Notification.permission;
    el.notifRow.hidden = false;
    if (p === 'granted') { el.notifText.textContent = 'Notifications on'; return; }
    if (p === 'denied') { el.notifText.textContent = 'Notifications are turned off for this app in your settings.'; return; }
    // Permission is only ever asked from a tap on this button, and only in the installed app.
    if (standalone) { el.notifBtn.hidden = false; el.notifText.textContent = 'Get a notification when new editions turn up.'; }
    else el.notifText.textContent = 'Install the app to turn on notifications.';
  }

  /* ---------- install card ---------- */
  var deferredPrompt = null;
  function renderInstallCard() {
    if (!el.installCard) return;
    if (isStandalone()) { el.installCard.hidden = true; return; }
    el.installCard.hidden = false;
    // Chrome/Android/Edge offer a real install prompt; everywhere else show the iPhone Share steps.
    el.installPrompt.hidden = !deferredPrompt;
    el.installIos.hidden = !!deferredPrompt;
  }

  /* ---------- rendering ---------- */
  function relTime(ts) {
    if (!ts) return 'Never checked';
    var d = new Date(ts), now = new Date();
    var time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === now.toDateString()) return 'Last checked today, ' + time;
    return 'Last checked ' + d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) + ', ' + time;
  }

  function hueFor(s) { var n = 0; for (var i = 0; i < s.length; i++) n = (n * 31 + s.charCodeAt(i)) % 360; return n; }

  function coverEl(b) {
    if (b.cover) return h('img', { class: 'cover', src: b.cover, alt: '', width: '56', height: '84' });
    var t = (b.title || b.fileName || '?').trim();
    var ph = h('div', { class: 'cover ph', text: t.charAt(0).toUpperCase(), 'aria-hidden': 'true' });
    ph.style.background = 'hsl(' + hueFor(t) + ', 35%, 42%)';
    return ph;
  }

  function fixForm(b, open) {
    var t = h('input', { type: 'text', value: (b.manual ? b.manual.title : b.title) || '', placeholder: 'Title', autocomplete: 'off', 'aria-label': 'Title' });
    var a = h('input', { type: 'text', value: (b.manual ? (b.manual.authors || []).join(', ') : (b.authors || []).join(', ')), placeholder: 'Author', autocomplete: 'off', 'aria-label': 'Author' });
    var go = h('button', { class: 'btn small primary', type: 'button', text: 'Re-check' });
    function submit() { if (t.value.trim() && !checking) recheckWithManual(b, t.value, a.value); }
    go.addEventListener('click', submit);
    [t, a].forEach(function (i) { i.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); }); });
    var form = h('div', { class: 'fix' }, [h('div', { class: 'fix-label', text: 'Fix title / author' }), t, a, go]);
    if (open) return form;
    var d = h('details', null, [h('summary', { text: 'Not the right book? Fix title/author' }), form]);
    return d;
  }

  function cardEl(b) {
    var r = b.result;
    var body = h('div', null, []);
    body.appendChild(h('div', { class: 'title', text: b.manual ? b.manual.title : (b.title || b.fileName) }));
    var by = b.manual ? (b.manual.authors || []).join(', ') : (b.authors || []).join(', ');
    if (by) body.appendChild(h('div', { class: 'byline', text: by }));
    var bits = [b.format];
    if (b.year && !b.yearIsWeak) bits.push('edition ' + b.year);
    if (b.isbn) bits.push('ISBN ' + b.isbn);
    body.appendChild(h('div', { class: 'meta', text: bits.join(' · ') }));

    var pillText, pillClass;
    if (!r) { pillText = 'Checking…'; pillClass = 'pending'; }
    else if (r.status === 'update') { pillText = 'Update available'; pillClass = 'update'; }
    else if (r.status === 'uptodate') { pillText = 'Up to date'; pillClass = 'ok'; }
    else if (r.status === 'error') { pillText = 'Couldn’t reach the catalogues'; pillClass = 'error'; }
    else { pillText = 'Couldn’t identify'; pillClass = 'unknown'; }
    body.appendChild(h('span', { class: 'pill ' + pillClass, text: pillText }));

    if (r && r.status === 'update' && r.newer) {
      var n = r.newer, parts = [String(n.year)];
      if (n.publisher) parts.push(n.publisher);
      if (n.edition) parts.push(n.edition);
      var det = h('div', { class: 'detail' }, [h('div', { text: 'Newer edition: ' + parts.join(' · ') })]);
      if (r.localYear) det.appendChild(h('div', { class: 'muted', text: 'Yours: ' + r.localYear + (L.sourceLabel(r.localYearSource) ? ' · ' + L.sourceLabel(r.localYearSource) : '') }));
      var link = safeLink(n.link);
      if (link) det.appendChild(h('a', { href: link, target: '_blank', rel: 'noopener noreferrer', text: 'View on Open Library →' }));
      body.appendChild(det);
    }
    if (r && r.status === 'uptodate') {
      if (r.lowConfidence) body.appendChild(h('div', { class: 'caveat', text: 'We couldn’t tell which edition your file is, so this is a best guess.' }));
      else if (r.localYear && r.newest) body.appendChild(h('div', { class: 'caveat', text: 'Newest edition found: ' + r.newest.year + '.' }));
    }
    if (r && r.status === 'error') body.appendChild(h('div', { class: 'caveat', text: 'Try again in a moment with “Check for updates”.' }));
    if (r && r.matched && r.status !== 'unknown' && b.manual) body.appendChild(h('div', { class: 'caveat', text: 'Matched to “' + r.matched.title + '”.' }));

    if (r && r.status === 'unknown') {
      body.appendChild(h('div', { class: 'caveat', text: b.identifiedFrom === 'filename' ? 'Guessed from the file name: ' + b.fileName : 'No match found for this title.' }));
      body.appendChild(fixForm(b, true));
    } else if (r) {
      body.appendChild(fixForm(b, false));
    }

    var actions = h('div', { class: 'actions' }, [
      h('button', { class: 'btn small', type: 'button', text: 'Remove', onclick: function () {
        library = library.filter(function (x) { return x.id !== b.id; }); saveLibrary(); render();
      } })
    ]);
    body.appendChild(actions);
    return h('li', { class: 'card' }, [coverEl(b), body]);
  }

  function fillList(section, list, books) {
    list.textContent = '';
    books.forEach(function (b) { list.appendChild(cardEl(b)); });
    section.hidden = !books.length;
  }

  function render() {
    var upd = [], pend = [], unk = [], ok = [];
    library.forEach(function (b) {
      var s = b.result && b.result.status;
      if (!b.result) pend.push(b);
      else if (s === 'update') upd.push(b);
      else if (s === 'uptodate') ok.push(b);
      else unk.push(b); // 'unknown' and 'error'
    });
    fillList(el.secUpdates, el.listUpdates, upd);
    fillList(el.secPending, el.listPending, pend);
    fillList(el.secUnknown, el.listUnknown, unk);
    fillList(el.secUptodate, el.listUptodate, ok);

    el.badge.textContent = String(upd.length); el.badge.hidden = !upd.length;
    document.title = (upd.length ? '(' + upd.length + ') ' : '') + 'Book Updates';
    setIconBadge(upd.length);

    el.emptyState.hidden = library.length > 0;
    el.checkBtn.disabled = checking || !library.length;
    el.checkBtn.textContent = checking ? 'Checking…' : 'Check for updates';
    el.lastChecked.textContent = relTime(meta.lastChecked) + (persistent ? '' : ' · not saved (storage unavailable)');
    if (!checking && !reading) {
      el.summaryTitle.textContent = !library.length ? 'No books yet'
        : upd.length === 1 ? '1 update available'
        : upd.length ? upd.length + ' updates available'
        : pend.length ? 'Ready to check ' + pend.length + ' book' + (pend.length === 1 ? '' : 's')
        : 'All your books are up to date';
    }
    renderNotifRow();
    renderInstallCard();
  }

  // Home Screen icon badge (installed app on iOS 16.4+, Chrome/Edge desktop apps). Unsupported -> no-op.
  var lastBadge = null;
  function setIconBadge(n) {
    if (n === lastBadge) return;
    lastBadge = n;
    try {
      var p = n ? (navigator.setAppBadge && navigator.setAppBadge(n)) : (navigator.clearAppBadge && navigator.clearAppBadge());
      if (p && p.catch) p.catch(function () { /* e.g. permission not granted yet */ });
    } catch (e) { /* optional */ }
  }

  /* ---------- wiring ---------- */
  el.fileInput.addEventListener('change', function () { var f = Array.prototype.slice.call(el.fileInput.files); el.fileInput.value = ''; addFiles(f); });
  el.folderInput.addEventListener('change', function () { var f = Array.prototype.slice.call(el.folderInput.files); el.folderInput.value = ''; addFiles(f); });
  el.checkBtn.addEventListener('click', function () { runChecks('manual'); });
  // The ONLY place permission is requested: a tap, and only inside the installed app.
  el.notifBtn.addEventListener('click', function () {
    if (!notifSupported() || !isStandalone()) return;
    var called = false;
    var done = function () {
      if (called) return; called = true;
      meta.notifiedKey = ''; // let the current updates be announced once permission is granted
      renderNotifRow(); maybeNotify();
    };
    try {
      var p = window.Notification.requestPermission(done);
      if (p && p.then) p.then(done, done);
    } catch (e) { done(); }
  });
  if (el.installBtn) el.installBtn.addEventListener('click', function () {
    if (!deferredPrompt) return;
    var ev = deferredPrompt; deferredPrompt = null;
    try { ev.prompt(); } catch (e) { /* already used */ }
    var choice = ev.userChoice;
    if (choice && choice.then) choice.then(renderInstallCard, renderInstallCard); else renderInstallCard();
  });
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); deferredPrompt = e; renderInstallCard(); });
    window.addEventListener('appinstalled', function () { deferredPrompt = null; renderInstallCard(); });
  }
  try {
    if (typeof window.matchMedia === 'function') {
      var mq = window.matchMedia('(display-mode: standalone)');
      if (mq && mq.addEventListener) mq.addEventListener('change', function () { renderInstallCard(); renderNotifRow(); });
    }
  } catch (e) { /* optional */ }
  el.clearBtn.addEventListener('click', function () {
    if (!window.confirm('Remove all saved books and cached results from this browser? Your files are not touched.')) return;
    library = []; meta = { lastChecked: null, notifiedKey: '' };
    checker.cache.clear();
    try { storage.removeItem(LIB_KEY); storage.removeItem(META_KEY); } catch (e) { /* ignore */ }
    render();
  });

  var dragDepth = 0;
  function hasFiles(e) { return e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0; }
  document.addEventListener('dragenter', function (e) { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; el.dropOverlay.hidden = false; });
  document.addEventListener('dragover', function (e) { if (hasFiles(e)) e.preventDefault(); });
  document.addEventListener('dragleave', function (e) { if (!hasFiles(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) el.dropOverlay.hidden = true; });
  document.addEventListener('drop', function (e) {
    if (!hasFiles(e)) return;
    e.preventDefault(); dragDepth = 0; el.dropOverlay.hidden = true;
    filesFromDrop(e.dataTransfer).then(addFiles);
  });

  if (!window.JSZip || !window.pdfjsLib) {
    var missingReaders = [!window.JSZip && 'EPUB', !window.pdfjsLib && 'PDF'].filter(Boolean).join(' and ');
    showNote('Couldn’t load the ' + missingReaders + ' reader. Those books will be identified from their file names only.');
  }

  // iOS: extensions only, no MIME types, so nothing in the list looks image/video-like. Expected (not yet
  // verified on a device) to make iOS open Files directly instead of offering Photo Library / Take Photo.
  // With NO accept attribute (round 2) iOS showed the photo options. addFiles() still filters in JS.
  if (IS_IOS && el.fileInput.setAttribute) el.fileInput.setAttribute('accept', '.epub,.pdf');

  // Ask the browser not to evict the saved library under storage pressure. A refusal changes nothing visible.
  try {
    if (navigator.storage && typeof navigator.storage.persist === 'function') {
      var pp = navigator.storage.persist();
      if (pp && pp.catch) pp.catch(function () {});
    }
  } catch (e) { /* quietly ignore */ }

  // Offline app shell. Relative URL so it works under a GitHub Pages sub-path.
  try {
    if (navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
      navigator.serviceWorker.register('sw.js', { scope: './' }).catch(function () { /* e.g. http on a LAN IP */ });
    }
  } catch (e) { /* optional */ }

  // Check on open: there are no background checks, so the app checks when it is opened (or brought back
  // to the front) and the last check is more than 6 hours old. Otherwise only never-checked books run.
  function checkOnOpen() {
    if (checking || reading || !library.length) return;
    var due = !meta.lastChecked || Date.now() - meta.lastChecked > REFRESH_AFTER_MS;
    if (due) runChecks('auto');
    else if (library.some(function (b) { return !b.result || b.result.status === 'error'; })) runChecks('new');
  }
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') checkOnOpen(); });
  }

  if (migrated) { saveLibrary(); saveMeta(); }
  render();
  checkOnOpen();
})();
