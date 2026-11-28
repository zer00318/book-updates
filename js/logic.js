/* Book Updates - shared identify/compare logic. Runs in the browser and in Node. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BookLogic = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var OL = 'https://openlibrary.org';
  var GB = 'https://www.googleapis.com/books/v1/volumes';
  var CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
  var CURRENT_YEAR = new Date().getFullYear();

  /* ---------- small text helpers ---------- */

  function decodeXml(s) {
    return String(s == null ? '' : s)
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/&#x([0-9a-f]+);/gi, function (_, h) { return String.fromCodePoint(parseInt(h, 16)); })
      .replace(/&#(\d+);/g, function (_, d) { return String.fromCodePoint(parseInt(d, 10)); })
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
      .replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  }

  function attr(tag, name) {
    var m = new RegExp('(?:^|[\\s])' + name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\')', 'i').exec(tag);
    return m ? decodeXml(m[2] != null ? m[2] : m[3]) : null;
  }

  // All elements <prefix:name ...>text</prefix:name> (prefix optional), returns [{attrs, text}]
  function elements(xml, name) {
    var re = new RegExp('<(?:[\\w.-]+:)?' + name + '(\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?' + name + '\\s*>', 'gi');
    var out = [], m;
    while ((m = re.exec(xml))) out.push({ attrs: m[1] || '', text: decodeXml(m[2]) });
    return out;
  }

  function startTags(xml, name) {
    var re = new RegExp('<(?:[\\w.-]+:)?' + name + '(\\s[^>]*?)?/?>', 'gi');
    var out = [], m;
    while ((m = re.exec(xml))) out.push(m[1] || '');
    return out;
  }

  /* ---------- ISBN ---------- */

  function isbn10Valid(s) {
    if (!/^\d{9}[\dX]$/i.test(s)) return false;
    var sum = 0;
    for (var i = 0; i < 10; i++) {
      var c = s[i].toUpperCase();
      sum += (c === 'X' ? 10 : +c) * (10 - i);
    }
    return sum % 11 === 0;
  }

  function isbn13Valid(s) {
    if (!/^\d{13}$/.test(s)) return false;
    var sum = 0;
    for (var i = 0; i < 12; i++) sum += (+s[i]) * (i % 2 ? 3 : 1);
    return (10 - (sum % 10)) % 10 === +s[12];
  }

  function isbn10to13(s) {
    var core = '978' + s.slice(0, 9);
    var sum = 0;
    for (var i = 0; i < 12; i++) sum += (+core[i]) * (i % 2 ? 3 : 1);
    return core + ((10 - (sum % 10)) % 10);
  }

  // Returns a valid ISBN-13 found in free text, or null.
  function extractIsbn(text) {
    if (!text) return null;
    var cleaned = String(text).replace(/(\d)[\s-](?=[\dX])/gi, '$1');
    var re = /(?:97[89]\d{10}|\d{9}[\dX])/gi, m;
    while ((m = re.exec(cleaned))) {
      var s = m[0].toUpperCase();
      if (s.length === 13 && isbn13Valid(s)) return s;
      if (s.length === 10 && isbn10Valid(s)) return isbn10to13(s);
    }
    return null;
  }

  /* ---------- dates ---------- */

  function yearFromDate(s) {
    if (!s) return null;
    s = String(s);
    var pdf = /^D:(\d{4})/.exec(s);
    var y = pdf ? +pdf[1] : null;
    if (y == null) {
      var m = /(?:^|[^\d])(1[5-9]\d{2}|20\d{2})(?!\d)/.exec(s);
      y = m ? +m[1] : null;
    }
    return y && y <= CURRENT_YEAR + 1 ? y : null;
  }

  function ordinalFromText(s) {
    if (!s) return null;
    var m = /(\d+)(?:st|nd|rd|th)\b/i.exec(s);
    if (m) return +m[1];
    var words = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10 };
    m = /\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\b/i.exec(s);
    return m ? words[m[1].toLowerCase()] : null;
  }

  /* ---------- EPUB ---------- */

  function parseContainer(xml) {
    var tags = startTags(xml, 'rootfile');
    for (var i = 0; i < tags.length; i++) {
      var p = attr(tags[i], 'full-path');
      if (p) return p;
    }
    return null;
  }

  function parseOpf(xml) {
    var md = /<(?:[\w.-]+:)?metadata[\s>][\s\S]*?<\/(?:[\w.-]+:)?metadata\s*>/i.exec(xml);
    var meta = md ? md[0] : xml;
    var titles = elements(meta, 'title').map(function (e) { return e.text; }).filter(Boolean);
    var creators = elements(meta, 'creator').map(function (e) { return e.text; }).filter(Boolean);
    var identifiers = elements(meta, 'identifier').map(function (e) { return e.text; }).filter(Boolean);
    var dates = elements(meta, 'date').map(function (e) { return e.text; }).filter(Boolean);
    var publishers = elements(meta, 'publisher').map(function (e) { return e.text; }).filter(Boolean);
    var langs = elements(meta, 'language').map(function (e) { return e.text; }).filter(Boolean);

    var isbn = null;
    for (var i = 0; i < identifiers.length && !isbn; i++) isbn = extractIsbn(identifiers[i]);

    // cover: EPUB3 properties="cover-image", else EPUB2 <meta name="cover" content="id">
    var manifest = startTags(xml, 'item');
    var coverHref = null, coverMime = null, k;
    for (k = 0; k < manifest.length; k++) {
      if (/(^|\s)cover-image(\s|$)/.test(attr(manifest[k], 'properties') || '')) {
        coverHref = attr(manifest[k], 'href'); coverMime = attr(manifest[k], 'media-type'); break;
      }
    }
    if (!coverHref) {
      var coverId = null, metas = startTags(meta, 'meta');
      for (k = 0; k < metas.length; k++) if (attr(metas[k], 'name') === 'cover') coverId = attr(metas[k], 'content');
      if (coverId) {
        for (k = 0; k < manifest.length; k++) {
          if (attr(manifest[k], 'id') === coverId) { coverHref = attr(manifest[k], 'href'); coverMime = attr(manifest[k], 'media-type'); break; }
        }
      }
    }
    if (coverMime && !/^image\//i.test(coverMime)) { coverHref = null; coverMime = null; }

    return {
      title: titles[0] || null,
      authors: creators,
      isbn: isbn,
      identifiers: identifiers,
      date: dates[0] || null,
      year: yearFromDate(dates[0]),
      publisher: publishers[0] || null,
      language: langs[0] || null,
      coverHref: coverHref,
      coverMime: coverMime
    };
  }

  function resolvePath(opfPath, href) {
    var base = opfPath.indexOf('/') >= 0 ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
    var parts = (base + decodeURIComponent(href)).split('/'), out = [];
    parts.forEach(function (p) { if (p === '..') out.pop(); else if (p && p !== '.') out.push(p); });
    return out.join('/');
  }

  /* ---------- PDF ---------- */

  // info = pdf.js getMetadata().info ; xmpText = optional raw XMP string
  function fromPdfInfo(info, xmpText) {
    info = info || {};
    var title = (info.Title || '').trim();
    var author = (info.Author || '').trim();
    // Many PDFs carry junk titles like "Microsoft Word - foo.docx" or "untitled".
    if (/^(untitled|microsoft word|document\d*|slide \d)/i.test(title) || /\.(docx?|pptx?|indd|tex)$/i.test(title)) title = '';
    var isbn = extractIsbn([info.Subject, info.Keywords, info.Title].join(' ')) ||
      (xmpText ? extractIsbn((/isbn[^<]*<[^>]*>([^<]+)/i.exec(xmpText) || [])[1] || '') : null);
    return {
      title: title || null,
      authors: author ? author.split(/\s*(?:;|&|\band\b)\s*/i).filter(Boolean) : [],
      isbn: isbn,
      year: yearFromDate(info.CreationDate),
      yearIsWeak: true, // PDF CreationDate is when the PDF was produced, not necessarily the edition year
      publisher: (info.Producer && !/pdf|word|acrobat|distiller|library|quartz|cairo|ghostscript/i.test(info.Producer)) ? info.Producer : null
    };
  }

  /* ---------- filename ---------- */

  function parseFilename(fileName) {
    var s = String(fileName).replace(/\.[a-z0-9]{2,5}$/i, '');
    try { s = decodeURIComponent(s); } catch (e) { /* keep as is */ }
    var isbn = extractIsbn(s);
    s = s.replace(/[_]+/g, ' ')
      .replace(/\((?:z-?lib(?:rary)?[^)]*|libgen[^)]*|[^)]*\.org|[^)]*\.com|retail|ebook|epub|pdf|true pdf|converted)\)/gi, ' ')
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/\((?:19|20)\d{2}\)/g, ' ')
      .replace(/\b(?:19|20)\d{2}\b$/, ' ')
      .replace(/\b97[89][\d-]{10,14}\b/g, ' ')
      .replace(/\s{2,}/g, ' ').trim();
    var title = s, author = null, swapped = false;
    var parts = s.split(/\s+[-–—]\s+/).map(function (p) { return p.trim(); }).filter(Boolean);
    if (parts.length >= 2) {
      // "Title - Author" is the common export style; "Author - Title" is also common.
      // Guess by shape: a short two-word capitalised part with no digits looks like a name.
      var looksName = function (p) { return /^[A-Z][\w.'’-]+(?:\s+[A-Z][\w.'’-]+){1,3}$/.test(p) && !/\d/.test(p); };
      if (looksName(parts[0]) && !looksName(parts[1])) { author = parts[0]; title = parts.slice(1).join(' - '); }
      else { title = parts[0]; author = parts.slice(1).join(' - '); }
      swapped = looksName(parts[0]) && looksName(parts[1]);
    } else {
      var by = /^(.*?)\s+by\s+(.+)$/i.exec(s);
      if (by) { title = by[1]; author = by[2]; }
    }
    return { title: title || null, authors: author ? [author] : [], isbn: isbn, ambiguousOrder: swapped };
  }

  /* ---------- similarity ---------- */

  var STOP = /^(a|an|the|of|and|or|in|on|to|for|with|by|edition|ed|revised|updated|new|second|third|fourth|fifth|1st|2nd|3rd|4th|5th|th|anniversary|vol|volume|book)$/;

  function tokens(s) {
    return String(s || '').toLowerCase()
      .normalize('NFKD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, ' ').trim().split(' ')
      .filter(function (t) { return t && !STOP.test(t); });
  }

  // 0..1; containment-weighted so "The Pragmatic Programmer: from journeyman..." matches "Pragmatic Programmer".
  function titleSimilarity(a, b) {
    var ta = tokens(a), tb = tokens(b);
    if (!ta.length || !tb.length) return 0;
    var sb = {}; tb.forEach(function (t) { sb[t] = 1; });
    var inter = 0; ta.forEach(function (t) { if (sb[t]) inter++; });
    var containment = inter / Math.min(ta.length, tb.length);
    var jaccard = inter / (ta.length + tb.length - inter);
    return 0.6 * containment + 0.4 * jaccard;
  }

  function authorMatches(localAuthors, candAuthors) {
    if (!localAuthors || !localAuthors.length || !candAuthors || !candAuthors.length) return null;
    var lt = tokens(localAuthors.join(' ')), ct = {};
    tokens(candAuthors.join(' ')).forEach(function (t) { ct[t] = 1; });
    var surnameHit = lt.some(function (t) { return t.length > 2 && ct[t]; });
    return surnameHit;
  }

  /* ---------- cache + throttle ---------- */

  function memoryStorage() {
    var m = {};
    return {
      getItem: function (k) { return Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null; },
      setItem: function (k, v) { m[k] = String(v); },
      removeItem: function (k) { delete m[k]; },
      keys: function () { return Object.keys(m); }
    };
  }

  function makeCache(storage, prefix) {
    prefix = prefix || 'bu.cache.';
    function safe(fn, dflt) { try { return fn(); } catch (e) { return dflt; } }
    return {
      get: function (key) {
        return safe(function () {
          var raw = storage.getItem(prefix + key);
          if (!raw) return undefined;
          var o = JSON.parse(raw);
          if (Date.now() - o.t > CACHE_TTL_MS) { storage.removeItem(prefix + key); return undefined; }
          return o.v;
        }, undefined);
      },
      set: function (key, v) {
        var self = this, payload = JSON.stringify({ t: Date.now(), v: v });
        try { storage.setItem(prefix + key, payload); }
        catch (e) { // quota: drop the whole cache and retry once
          self.clear();
          try { storage.setItem(prefix + key, payload); } catch (e2) { /* give up silently */ }
        }
      },
      clear: function () {
        safe(function () {
          var keys = [];
          if (storage.keys) keys = storage.keys();
          else for (var i = 0; i < storage.length; i++) keys.push(storage.key(i));
          keys.filter(function (k) { return k.indexOf(prefix) === 0; }).forEach(function (k) { storage.removeItem(k); });
        });
      }
    };
  }

  /* ---------- provenance: results store a KEY; the label text is looked up at display time ---------- */

  var SOURCE = {
    isbn: 'matched by the ISBN in the file',
    meta: 'from the book’s own metadata',
    weak: 'from the file’s date, a weak guess'
  };
  function fileYearSource(book) {
    return book.year ? (book.yearIsWeak ? 'weak' : 'meta') : null;
  }
  function sourceLabel(key) {
    return Object.prototype.hasOwnProperty.call(SOURCE, key) ? SOURCE[key] : null;
  }

  // Every label text ever saved by an older version, mapped to its key (v1.0 and review round 1).
  var LEGACY_SOURCE = {
    'ISBN match': 'isbn', 'file metadata': 'meta', 'file date (weak)': 'weak',
    'matched by the ISBN in the file': 'isbn', 'from the book’s own metadata': 'meta',
    'from the file’s date, a weak guess': 'weak'
  };
  var SCHEMA = 2;

  // Migrate one saved library entry in place. Returns true if it changed. Unknown text -> key inferred
  // from the book's own fields (weak PDF date vs metadata), never kept as display text.
  function migrateEntry(b) {
    if (!b || !b.result) return false;
    var src = b.result.localYearSource;
    if (src == null || Object.prototype.hasOwnProperty.call(SOURCE, src)) return false;
    var key = LEGACY_SOURCE[src];
    if (!key) key = b.result.localYear ? (b.yearIsWeak ? 'weak' : 'meta') : null;
    b.result.localYearSource = key;
    return true;
  }

  /* ---------- checker ---------- */

  function createChecker(opts) {
    opts = opts || {};
    var doFetch = opts.fetch || (typeof fetch === 'function' ? fetch.bind(typeof self !== 'undefined' ? self : globalThis) : null);
    var delayMs = opts.delayMs != null ? opts.delayMs : 800;
    var sleep = opts.sleep || function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
    var cache = opts.cache || makeCache(memoryStorage());
    var log = opts.log || function () {};
    var lastRequestAt = 0, gbBlockedUntil = 0;
    var chain = Promise.resolve();
    var stats = { requests: 0, cacheHits: 0 };

    // Serialises every network request with a minimum gap; one retry on 429/5xx.
    function throttledJson(url) {
      var run = function () {
        return (async function () {
          for (var attempt = 0; attempt < 2; attempt++) {
            var wait = lastRequestAt + delayMs - Date.now();
            if (wait > 0) await sleep(wait);
            lastRequestAt = Date.now();
            stats.requests++;
            log('GET ' + url);
            var res;
            try { res = await doFetch(url, { headers: { Accept: 'application/json' } }); }
            catch (e) { if (attempt === 1) throw new Error('network: ' + (e && e.message || e)); await sleep(delayMs * 3); continue; }
            if (res.ok) return res.json();
            if ((res.status === 429 || res.status >= 500) && attempt === 0) { await sleep(delayMs * 4); continue; }
            var err = new Error('HTTP ' + res.status); err.status = res.status; throw err;
          }
        })();
      };
      var p = chain.then(run, run);
      chain = p.catch(function () {});
      return p;
    }

    async function cached(key, producer, force) {
      if (!force) {
        var hit = cache.get(key);
        if (hit !== undefined) { stats.cacheHits++; return hit; }
      }
      var v = await producer();
      cache.set(key, v);
      return v;
    }

    function qs(o) {
      return Object.keys(o).filter(function (k) { return o[k] != null && o[k] !== ''; })
        .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(o[k]); }).join('&');
    }

    var SEARCH_FIELDS = 'key,title,author_name,first_publish_year,edition_count,isbn';

    function olSearch(params, force) {
      var q = qs(Object.assign({}, params, { fields: SEARCH_FIELDS, limit: 5 }));
      return cached('ol:s:' + q, async function () {
        var j = await throttledJson(OL + '/search.json?' + q);
        return (j.docs || []).map(function (d) {
          return { key: d.key, title: d.title, authors: d.author_name || [], firstYear: d.first_publish_year || null,
                   editionCount: d.edition_count || 0, hasIsbn: (d.isbn || []).indexOf(params.isbn) >= 0 };
        });
      }, force);
    }

    function olEditions(workKey, force) {
      return cached('ol:e:' + workKey, async function () {
        var j;
        try { j = await throttledJson(OL + workKey + '/editions.json?limit=100'); }
        catch (e) { if (e.status === 404) return []; throw e; }
        return (j.entries || []).map(function (e) {
          return {
            key: e.key, title: e.title || '', year: yearFromDate(e.publish_date),
            publisher: (e.publishers || [])[0] || null,
            audio: /audio/i.test((e.publishers || []).join(' ') + ' ' + (e.physical_format || '')),
            editionName: e.edition_name || null,
            lang: (e.languages || []).map(function (l) { return String(l.key || '').replace('/languages/', ''); }),
            isbns: (e.isbn_13 || []).concat(e.isbn_10 || [])
          };
        });
      }, force);
    }

    function gbSearch(query, force) {
      var q = qs({ q: query, maxResults: 20, printType: 'books' });
      return cached('gb:' + q, async function () {
        if (Date.now() < gbBlockedUntil) throw new Error('rate-limited earlier, skipped');
        var j;
        try { j = await throttledJson(GB + '?' + q); }
        catch (e) { if (e.status === 429) gbBlockedUntil = Date.now() + 10 * 60 * 1000; throw e; }
        return (j.items || []).map(function (it) {
          var v = it.volumeInfo || {};
          return { id: it.id, title: [v.title, v.subtitle].filter(Boolean).join(': '), authors: v.authors || [],
                   year: yearFromDate(v.publishedDate), publisher: v.publisher || null, link: v.infoLink || null,
                   isbns: (v.industryIdentifiers || []).map(function (x) { return x.identifier; }) };
        });
      }, force);
    }

    function pickWork(docs, book) {
      var best = null;
      docs.forEach(function (d) {
        if (!/^\/works\/OL\d+W$/.test(d.key || '')) return;
        var sim = book.title ? titleSimilarity(book.title, d.title) : 0;
        var am = authorMatches(book.authors, d.authors);
        var score = sim + (am === true ? 0.25 : 0) - (am === false ? 0.3 : 0) + (d.hasIsbn ? 0.1 : 0);
        d._sim = sim; d._score = score;
        if (!best || score > best._score) best = d;
      });
      if (!best) return null;
      var needSim = book.title ? 0.5 : 0; // ISBN-only: trust the ISBN search's top hit
      return best._sim >= needSim ? best : null;
    }

    function localEdition(book, editions) {
      var year = book.year || null, source = fileYearSource(book);
      var name = null;
      if (book.isbn) {
        var hit = editions.filter(function (e) { return e.isbns.indexOf(book.isbn) >= 0 && e.year; })[0];
        if (hit) { year = hit.year; source = 'isbn'; name = hit.editionName; }
      }
      var ord = ordinalFromText(name) || ordinalFromText(book.title);
      return { year: year, source: source, ordinal: ord };
    }

    function editionUpdate(book, editions) {
      var titleRef = book.title;
      var cands = editions.filter(function (e) {
        if (!e.year) return false;
        if (e.audio) return false;
        if (titleRef && titleSimilarity(titleRef, e.title) < 0.5) return false;
        if (book.language) {
          var want = book.language.slice(0, 2).toLowerCase();
          if (e.lang.length && !e.lang.some(function (l) { return l.slice(0, 2) === want || (want === 'en' && l === 'eng'); })) return false;
        } else if (e.lang.length && e.lang.indexOf('eng') < 0 && !/[^\x00-\x7f]/.test(titleRef || '')) {
          return false;
        }
        return true;
      });
      var local = localEdition(book, editions);
      if (!cands.length) return { noCandidates: true, local: local };
      var info = function (e) { return (e.editionName ? 1 : 0) + (e.publisher ? 1 : 0); };
      cands.sort(function (a, b) { return b.year - a.year || info(b) - info(a); });
      var newest = cands[0];
      var newerByYear = local.year != null && newest.year > local.year;
      // For display, prefer a named edition ("20th Anniversary Edition") within 2 years of the newest,
      // as long as it is still newer than the local one.
      if (newerByYear) {
        var named = cands.filter(function (e) {
          return e.year >= newest.year - 2 && e.year > local.year && (e.editionName || /edition/i.test(e.title)) && e.publisher;
        });
        if (named.length) newest = named[0];
      }
      var newerByOrdinal = false;
      if (local.ordinal) {
        var maxOrd = Math.max.apply(null, cands.map(function (e) { return ordinalFromText(e.editionName) || ordinalFromText(e.title) || 0; }));
        newerByOrdinal = maxOrd > local.ordinal;
      }
      return { local: local, newest: newest, update: newerByYear || newerByOrdinal, yearKnown: local.year != null, newestOrdinalBased: !newerByYear && newerByOrdinal };
    }

    function formatResult(book, work, upd, via) {
      var base = { via: via, matched: { title: work.title, authors: work.authors, link: work.link || null }, localYear: upd.local.year, localYearSource: upd.local.source };
      var n = upd.newest;
      var link = n && n.key ? OL + n.key : (work.link || null);
      if (upd.update) {
        return Object.assign(base, {
          status: 'update',
          newer: { year: n.year, publisher: n.publisher, edition: n.editionName, title: n.title, link: link }
        });
      }
      return Object.assign(base, {
        status: 'uptodate',
        lowConfidence: !upd.yearKnown,
        newest: n ? { year: n.year, publisher: n.publisher, edition: n.editionName, link: link } : null
      });
    }

    async function viaOpenLibrary(book, force) {
      var docs = [];
      if (book.isbn) docs = await olSearch({ isbn: book.isbn }, force);
      var work = docs.length ? pickWork(docs, book) : null;
      if (!work && book.title) {
        docs = await olSearch({ title: book.title, author: (book.authors || [])[0] }, force);
        if (!docs.length && (book.authors || []).length) docs = await olSearch({ title: book.title }, force);
        work = pickWork(docs, book);
      }
      if (!work) return null;
      var editions = await olEditions(work.key, force);
      var upd = editionUpdate(Object.assign({}, book, { title: book.title || work.title }), editions);
      if (upd.noCandidates) {
        // Work exists but no dated editions: fall back to the work's first-publish year only for context.
        return Object.assign(formatResult(book, work, { local: upd.local, newest: null, update: false, yearKnown: upd.local.year != null }, 'openlibrary'),
          { lowConfidence: true });
      }
      var r = formatResult(book, work, upd, 'openlibrary');
      r.matched.link = OL + work.key;
      return r;
    }

    async function viaGoogleBooks(book, force) {
      var q = book.isbn ? 'isbn:' + book.isbn
        : 'intitle:"' + book.title + '"' + ((book.authors || [])[0] ? ' inauthor:"' + book.authors[0] + '"' : '');
      var items = await gbSearch(q, force);
      if (book.isbn && !items.length && book.title) items = await gbSearch('intitle:"' + book.title + '"', force);
      var good = items.filter(function (it) {
        var sim = book.title ? titleSimilarity(book.title, it.title) : 1;
        var am = authorMatches(book.authors, it.authors);
        return sim >= 0.5 && am !== false;
      });
      if (!good.length) return null;
      var withYear = good.filter(function (i) { return i.year; }).sort(function (a, b) { return b.year - a.year; });
      var local = { year: book.year || null, source: fileYearSource(book) };
      if (book.isbn) {
        var same = good.filter(function (i) { return i.isbns.indexOf(book.isbn) >= 0 && i.year; })[0];
        if (same) local = { year: same.year, source: 'isbn' };
      }
      var newest = withYear[0] || null;
      var upd = { local: local, newest: newest ? { year: newest.year, publisher: newest.publisher, editionName: null, key: null, title: newest.title } : null,
                  update: !!(newest && local.year && newest.year > local.year), yearKnown: local.year != null };
      var r = formatResult(book, { title: good[0].title, authors: good[0].authors, link: good[0].link }, upd, 'googlebooks');
      if (r.newer && newest.link) r.newer.link = newest.link;
      return r;
    }

    // book: {title, authors[], isbn, year, yearIsWeak, language}. Never throws.
    async function check(book, force) {
      var errors = [], primaryFailed = false;
      var attempts = [book];
      if (book.alt) attempts.push(book.alt);
      for (var i = 0; i < attempts.length; i++) {
        var b = attempts[i];
        if (!b.isbn && !b.title) continue;
        var r = null;
        try { r = await viaOpenLibrary(b, force); } catch (e) { primaryFailed = true; errors.push('Open Library: ' + e.message); }
        if (r) return r;
        try { r = await viaGoogleBooks(b, force); } catch (e) { errors.push('Google Books: ' + e.message); }
        if (r) return r;
      }
      // An Open Library outage must not be reported as "can't identify this book".
      return { status: primaryFailed ? 'error' : 'unknown', errors: errors };
    }

    return { check: check, stats: stats, cache: cache };
  }

  /* Normalise anything the extractors give us into the shape check() wants. */
  function bookFromMeta(meta, fileName) {
    var fn = parseFilename(fileName);
    var title = meta.title || fn.title;
    var authors = (meta.authors && meta.authors.length) ? meta.authors : fn.authors;
    var book = {
      title: title, authors: authors, isbn: meta.isbn || fn.isbn || null,
      year: meta.year || null, yearIsWeak: !!meta.yearIsWeak, publisher: meta.publisher || null,
      language: meta.language || null,
      identifiedFrom: meta.title ? 'metadata' : 'filename'
    };
    // Placeholder titles ("Untitled", "Unknown") are worthless; use the filename instead.
    if (meta.title && /^(untitled|unknown|no title|book\d*|document\d*)$/i.test(meta.title.trim()) && fn.title) {
      book.title = fn.title; book.authors = fn.authors.length ? fn.authors : book.authors; book.identifiedFrom = 'filename';
    }
    // "Author - Title" vs "Title - Author" can't be told apart when both halves look like names: try the swap second.
    if (book.identifiedFrom === 'filename' && fn.ambiguousOrder && fn.authors[0]) {
      book.alt = { title: fn.authors[0], authors: [fn.title], isbn: null, year: book.year, yearIsWeak: book.yearIsWeak, language: book.language };
    }
    return book;
  }

  return {
    decodeXml: decodeXml, extractIsbn: extractIsbn, isbn13Valid: isbn13Valid, yearFromDate: yearFromDate,
    ordinalFromText: ordinalFromText, parseContainer: parseContainer, parseOpf: parseOpf, resolvePath: resolvePath,
    fromPdfInfo: fromPdfInfo, parseFilename: parseFilename, titleSimilarity: titleSimilarity,
    authorMatches: authorMatches, makeCache: makeCache, memoryStorage: memoryStorage,
    createChecker: createChecker, bookFromMeta: bookFromMeta,
    SOURCE: SOURCE, sourceLabel: sourceLabel, migrateEntry: migrateEntry, SCHEMA: SCHEMA
  };
});
