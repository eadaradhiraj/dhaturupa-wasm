// Portal wiring: DOM + fetch + WASM. All rendering lives in render.js.
// Search input: Devanagari or Harvard-Kyoto. Display: Devanagari.
// UI language: English. SLP1 never appears here (it stays inside WASM).
import init, {
  query_candidates, nanj_candidates, krt_subanta, prefixed_table_ctx, prefixed_krut_row, derive_prefixed_krut, engine_category, to_devanagari,
  derive_prefixed_ting,
  index_load_key, index_query_family, index_drop_family, index_shard,
  split_init, split_query, verify_split,
  search_prefixed_dhatu, search_subanta_dhatu,
  subanta_analyze, subanta_table,
  engine_stamp,
} from '../pkg/dhaturupa_wasm.js';
import {
  escapeHtml, renderTingTables, renderKrutTables, renderParadigm,
  renderHits, renderMeta, renderWordReadings, renderWordTables, siteTables,
  renderSearchReadings, tablePayload,
} from './render.js';

// Detail-page family order: shuddha first (the site's default view), not the
// blob's alphabetical JSON key order (which made `nich` the default).
const FAMILY_ORDER = ['shuddha', 'nich', 'san', 'yang', 'yangluk'];

// Portal artifacts: hash shards over all forms + the subanta (declined) set.
const SHARDS = 256;
// Shard LRU: keep the last 32 loaded shard sets resident in the WASM index
// cache (one query needs 2, a split verify needs its base shard).
const shardKeys = new Set();
const shardLoading = new Map();
let splitterReady = false;

function loadShard(key, path) {
  if (shardKeys.has(key)) {
    shardKeys.delete(key);
    shardKeys.add(key);
    return Promise.resolve();
  }
  if (shardLoading.has(key)) {
    return shardLoading.get(key);
  }
  const p = (async () => {
    try {
      const text = await fetchText(path);
      ok(index_load_key(key, text), 'shard');
      shardKeys.add(key);
      while (shardKeys.size > 32) {
        const oldest = shardKeys.values().next().value;
        index_drop_family(oldest);
        shardKeys.delete(oldest);
      }
    } finally {
      shardLoading.delete(key);
    }
  })();
  shardLoading.set(key, p);
  return p;
}

// Vendored शब्दपाठः oracle: the site's own grids for every word it lists
// (dist/data/shabda2.json, built by web/build-shabda.cjs). Loaded lazily on
// the first word-view run; a failure (file absent) leaves the derived engine
// tables in place. Cells stay the site's Devanagari strings — SLP1 never
// appears here.
let shabdaIndex = null;
let shabdaWait = null;
let shabdaFailed = false;
function ensureShabda() {
  if (shabdaIndex || shabdaFailed) return Promise.resolve();
  if (!shabdaWait) {
    shabdaWait = (async () => {
      try {
        const text = await fetchText('data/shabda2.json');
        const index = new Map();
        for (const [word, linga, urlid, forms] of JSON.parse(text).entries) {
          let list = index.get(word);
          if (!list) index.set(word, (list = []));
          list.push([linga, urlid, forms]);
        }
        shabdaIndex = index;
      } catch {
        shabdaFailed = true;
      } finally {
        shabdaWait = null;
      }
    })();
  }
  return shabdaWait;
}

let dhatuList = null;
let blob = null;
let baseindex = null;

// Compares the served artifacts' manifest stamps against the wasm engine's
// and records the outcome for diagnostics + the self-test: nothing on
// fresh dist, `window._dhatuStaleArtifacts` listing paths otherwise.
async function checkArtifactFreshness() {
  // plain string export, not a result envelope
  const current = engine_stamp();
  const staleList = [];
  for (const pathName of ['data/blobs/manifest.json', 'data/shards/manifest.json']) {
    try {
      const m = JSON.parse(await fetchText(pathName));
      if (m.stamp && m.stamp !== current) {
        staleList.push(`${pathName}: ${m.stamp}`);
        console.warn(`dhatu: stale ${pathName} (built with ${m.stamp}, engine is ${current}) — rebuild build-blobs/build-index`);
      }
    } catch {
      // absent manifest → unknown freshness
    }
  }
  // selftest asserts on this window flag; underscore keeps it console-only
  window._dhatuStaleArtifacts = staleList;
}

const el = (id) => document.getElementById(id);

function status(msg) {
  el('status').textContent = msg || '';
}

function show(view) {
  ['view-list', 'view-detail', 'view-search', 'view-word'].forEach((v) => {
    el(v).hidden = v !== view;
  });
}

function resolveDataUrl(path) {
  if (typeof window !== 'undefined' && window.DATA_BASE_URL && typeof path === 'string') {
    const base = window.DATA_BASE_URL.replace(/\/+$/, '');
    if (path.startsWith('data/')) {
      return `${base}/${path.slice(5)}`;
    }
  }
  return path;
}

async function ensureList() {
  if (!dhatuList) {
    // First-load trim: the lite list carries only the fields the list/search
    // views read (build-list); the full site dump keeps feeding the builders.
    dhatuList = await fetch(resolveDataUrl('data/dhatu_data_lite.json'))
      .then((r) => (r.ok ? r : null))
      .then((r) => (r ? r.json() : fetch(resolveDataUrl('data/dhatu_data.json')).then((rr) => rr.json())));
  }
  return dhatuList;
}

const CANONICAL_UPASARGAS = [
  'प्र', 'परा', 'अप', 'सम्', 'अनु', 'अव', 'निस्', 'निर्', 'दुस्', 'दुर्', 'वि', 'आ',
  'नि', 'अधि', 'अपि', 'अति', 'सु', 'उत्', 'उद्', 'अभि', 'प्रति', 'परि', 'उप',
];

async function ensureSplitter() {
  if (splitterReady) return;
  await ensureList().catch(() => {});
  if (!splitterReady && dhatuList) {
    const rawNames = dhatuList.upasarga_names
      || [...new Set(dhatuList.data.flatMap((e) =>
        (e.upasargas || []).map((u) => u.name)))];
    const gatis = ['प्रादुस्', 'आविस्', 'अन्तर्', 'तिरस्', 'अलम्', 'पुरस्', 'नमस्', 'साक्षात्'];
    const multiUpasargas = [
      'दुर् + वि', 'दुस् + वि', 'दुर् + आ', 'दुस् + आ', 'दुर् + नि', 'दुस् + नि', 'दुर् + अव',
      'सु + वि', 'सु + नि', 'सु + प्र', 'सु + सम्', 'सु + आ', 'सु + परि', 'सु + प्रति',
      'निर् + वि', 'निस् + वि', 'अति + वि',
      'सम् + उत्', 'सम् + उद्', 'सम् + अधि', 'अधि + आ', 'अनु + आ', 'सम् + आ', 'वि + अति', 'वि + नि',
      'प्रति + आ', 'सम् + प्र', 'सम् + उप', 'अनु + प्र', 'सम् + उप + आ',
    ];
    const names = [...new Set([...rawNames, ...CANONICAL_UPASARGAS, ...gatis, ...multiUpasargas])];
    ok(split_init(JSON.stringify(names)), 'splitter');
    splitterReady = true;
  }
}

async function getJson(path) {
  const url = resolveDataUrl(path);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}

// Fetches that can never hang the UI: a stalled shard fetch rejects loudly
// with its URL instead of wedging the search forever.
async function fetchText(path, timeoutMs = 20000) {
  const url = resolveDataUrl(path);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    return await res.text();
  } catch (e) {
    throw new Error(`fetch ${url}: ${e.name === 'AbortError' ? 'timed out' : e}`);
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  await init();

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  // Artifact freshness (src/stamp.rs): served artifacts stamp the engine
  // build they came from; a mismatch says the heavy rebuild step was
  // skipped after an engine change. A missing manifest is unknown
  // freshness (first deployment) — never reported as staleness. Runs
  // unfenced: a console warning, not a UI gate.
  checkArtifactFreshness().catch(() => {});

  await ensureList().catch((err) => status(String(err)));
  runListFilter();
  route();

  // Pre-warm splitter on browser idle so first search has zero delay
  const idle = typeof requestIdleCallback === 'function' ? requestIdleCallback : (fn) => setTimeout(fn, 200);
  idle(() => {
    ensureSplitter().catch(() => {});
  });
}

function route() {
  // Tolerate a leading slash (`#/dhatu/…` links) and an optional upasarga
  // suffix (`#dhatu/03.0010/प्र`) so a prefixed-form hit opens the detail
  // page with that prefix already selected. ADDITIONS.md 1.4 layers a
  // query part on top (`#search?q=…`, `#word?q=…`,
  // `#dhatu/<id>?fam=…&stack=…`) so a view can be book-marked with its
  // state; `+` is never space here (stack names contain literal ` + `).
  const raw = location.hash.slice(1).replace(/^\/+/, '');
  const [path, query] = raw.split('?');
  const params = new Map((query || '').split('&').filter(Boolean).map((kv) => {
    const i = kv.indexOf('=');
    return i < 0 ? [decodeURIComponent(kv), ''] : [
      decodeURIComponent(kv.slice(0, i)),
      decodeURIComponent(kv.slice(i + 1)),
    ];
  }));
  const hash = decodeURIComponent(path || '');
  if (hash.startsWith('dhatu/')) {
    const [id, stack] = hash.slice(6).split('/');
    openDhatu(
      id,
      params.get('stack') || stack || '',
      params.get('fam') || '',
      params.get('prayoga') || '',
      params.get('sub') || '',
      params.get('field') || '',
      params.get('find') || params.get('q') || '',
      params.get('krt') || '',
    );
  } else if (hash === 'search') {
    show('view-search');
    const q = params.get('q') || '';
    if (q) {
      el('search-q').value = q;
      runFormSearch();
    }
  } else if (hash === 'word') {
    show('view-word');
    const q = params.get('q') || '';
    if (q) {
      el('word-q').value = q;
      runWordForm();
    }
  } else {
    show('view-list');
  }
}

window.addEventListener('hashchange', route);

function runListFilter() {
  const raw = el('list-q').value.trim();
  let rows = dhatuList.data;
  if (raw) {
    // 1. Try numeric baseindex search: "1.1", "01.0001", "1137"
    if (/^\d+(\.\d+)?$/.test(raw)) {
      const numMatch = rows.filter((r) => r.baseindex.includes(raw) || r.baseindex.replace(/^0+/, '').includes(raw));
      if (numMatch.length > 0) {
        rows = numMatch;
        el('list-count').textContent = `${rows.length} / ${dhatuList.data.length}`;
        el('list-links').innerHTML = '';
        showMoreLinks(rows, raw);
        return;
      }
    }

    // 2. Generate candidate Devanagari needles from HK / Devanagari input
    let deva = raw;
    const needles = new Set();
    const addDeva = (d) => {
      if (!d) return;
      needles.add(d);
      if (d.endsWith('्')) needles.add(d.slice(0, -1));
    };
    try {
      const qc = ok(query_candidates(raw), 'candidates');
      if (qc && Array.isArray(qc.deva) && qc.deva.length > 0) {
        deva = qc.deva[0];
        qc.deva.forEach(addDeva);
      }
    } catch {}
    addDeva(deva);
    // Vowel-length variants for HK typing:
    // e.g. bhu -> bhU (भू), stha -> sthA (स्था), ji -> jI (जी)
    if (/^[a-zA-Z]+$/.test(raw)) {
      const variants = [
        raw,
        raw.replace(/u/g, 'U'),
        raw.replace(/i/g, 'I'),
        raw.replace(/a$/g, 'A'),
        raw.replace(/r$/g, 'R'),
        raw.replace(/R$/g, 'r'),
      ];
      for (const v of variants) {
        try {
          const res = ok(to_devanagari(v), 'translit');
          if (res && res.deva) {
            needles.add(res.deva);
            if (res.deva.endsWith('्')) needles.add(res.deva.slice(0, -1));
          }
        } catch {}
      }
    }

    // Try exact matches first
    let matched = rows.filter((r) => needles.has(r.dhatu));
    // If no exact match, try prefix / contains match on dhātu
    if (matched.length === 0) {
      matched = rows.filter((r) => [...needles].some((n) => n && (r.dhatu.startsWith(n) || r.dhatu.includes(n))));
    }
    // Fall back to English gloss if Latin text and no dhātu matches
    if (matched.length > 0) {
      rows = matched;
    } else if (/[a-zA-Z]/.test(raw)) {
      const latin = raw.toLowerCase();
      rows = rows.filter((r) => (r.artha_english || '').toLowerCase().includes(latin));
    } else {
      rows = [];
    }
  }

  el('list-count').textContent = `${rows.length} / ${dhatuList.data.length}`;
  el('list-links').innerHTML = '';
  showMoreLinks(rows, raw);
}

function showMoreLinks(rows, raw) {
  const container = el('list-links');
  const existing = container.querySelectorAll('a').length;
  const chunk = rows.slice(existing, existing + 50);
  chunk.forEach((r) => {
    const a = document.createElement('a');
    a.href = `#dhatu/${r.baseindex}`;
    a.textContent = `${r.dhatu} — ${r.artha} (${r.baseindex})`;
    a.className = 'deva';
    container.appendChild(a);
    container.appendChild(document.createElement('br'));
  });
  if (existing + chunk.length < rows.length) {
    el('list-more').style.display = 'inline';
  } else {
    el('list-more').style.display = 'none';
  }
}

el('list-more').onclick = () => runListFilter();
el('list-go').onclick = runListFilter;
el('list-q').addEventListener('input', runListFilter);
el('list-q').addEventListener('keypress', (e) => { if (e.key === 'Enter') runListFilter(); });

async function openDhatu(id, stackWanted, famWanted, prayogaWanted, subWanted, fieldWanted, findWanted, krtWanted) {
  baseindex = id;
  show('view-detail');
  status(`loading ${id}…`);
  blob = await getJson(`data/blobs/${id}.json`);
  status('');
  el('detail-title').textContent = `${blob.meta.dhatu} — ${blob.meta.artha} (${id})`;
  el('detail-meta').innerHTML = renderMeta(blob.meta);

  const family = el('detail-family');
  family.innerHTML = '';
  fillSelect(family, FAMILY_ORDER.filter((f) => blob.ting[f]));
  // Deep-linked family (`?fam=`): only when this dhātu carries it.
  if (famWanted && [...family.options].some((o) => o.value === famWanted)) {
    family.value = famWanted;
  } else if ([...family.options].some((o) => o.value === 'shuddha')) {
    family.value = 'shuddha';
  } else if (family.options.length > 0) {
    family.value = family.options[0].value;
  }

  const prayoga = el('detail-prayoga');
  if (prayogaWanted && [...prayoga.options].some((o) => o.value === prayogaWanted)) {
    prayoga.value = prayogaWanted;
  } else {
    prayoga.value = 'kartari';
  }

  // One unified upasarga list: this dhātu's listed stacks (some are combos
  // like `वि + आ`) plus every single upasagra used across the corpus.
  const stack = el('detail-stack');
  await ensureList().catch(() => {});
  const names = new Set(blob.stacks);
  const singles = dhatuList.upasarga_singles
    // full-dump fallback (transition state): sweep the entries instead
    || [...new Set(dhatuList.data.flatMap((e) =>
      (e.upasargas || []).map((u) => u.name)))].filter((n) => !n.includes(' + '));
  for (const name of CANONICAL_UPASARGAS) names.add(name);
  for (const name of singles) names.add(name);
  if (stackWanted) names.add(stackWanted);
  stack.innerHTML = '<option value="">—</option>' +
    [...names].sort((a, b) => a.localeCompare(b, 'sa'))
      .map((name) => `<option>${escapeHtml(name)}</option>`).join('');

  // A prefixed-form hit carries its stack in the hash
  // (`#dhatu/03.0010/प्र` or `?stack=`): open straight into that view.
  if (stackWanted && [...stack.options].some((o) => o.value === stackWanted)) {
    stack.value = stackWanted;
  }
  if (el('detail-custom-stack')) {
    el('detail-custom-stack').value = stack.value || '';
  }

  renderDetailTables();

  // If subanta kṛt was requested via deep link (e.g. from a form search hit),
  // automatically find and click that kṛt link to render the declension table in #detail-subanta!
  if (subWanted) {
    const selector = `a[data-krt="${subWanted}"]` + (fieldWanted ? `[data-field="${fieldWanted}"]` : '');
    const link = el('detail-krut').querySelector(selector) || el('detail-krut').querySelector(`a[data-krt="${subWanted}"]`);
    if (link) {
      link.click();
    }
  } else if (krtWanted) {
    const selector = `a[data-krt="${krtWanted}"]` + (fieldWanted ? `[data-field="${fieldWanted}"]` : '');
    const link = el('detail-krut').querySelector(selector) || el('detail-krut').querySelector(`a[data-krt="${krtWanted}"]`);
    if (link) {
      link.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  // If a specific form was targeted from search (e.g. ?find=व्यतीयुः or ?find=आपद्यमानेन),
  // open the in-page Find Bar to highlight and scroll directly to it!
  if (findWanted) {
    el('find-q').value = findWanted;
    openFindBar();
  }
}

function fillSelect(select, options) {
  options.forEach((opt) => {
    const o = document.createElement('option');
    o.value = opt;
    o.textContent = opt;
    select.appendChild(o);
  });
}

function blobTing(family, prayoga) {
  return (blob.ting[family] && blob.ting[family][prayoga]) || {};
}

function blobKrut(family) {
  return blob.krut[family] || {};
}

function renderDetailTables() {
  const family = el('detail-family').value;
  const prayoga = el('detail-prayoga').value;
  const stack = el('detail-stack').value;

  const tingTables = blobTingTables(family, prayoga);
  const krutTables = blobKrutTables(family);

  if (stack) {
    renderPrefixedTables(stack, tingTables, krutTables, family);
  } else {
    el('detail-ting').innerHTML =
      Object.keys(tingTables).length === 0
        ? '<p class="muted">No ting forms for this family/prayoga.</p>'
        : renderTingTables(tingTables);
    el('detail-krut').innerHTML =
      Object.keys(krutTables).length === 0
        ? '<p class="muted">No krt forms for this family.</p>'
        : renderKrutTables(krutTables, family);
    addCopyButtons(el('detail-ting'));
    addCopyButtons(el('detail-krut'));
  }

  el('detail-hits').innerHTML = '';
  el('detail-subanta').innerHTML = '';
  if (isFindBarOpen()) runFind();
}

// ting blob shape: {lakara: 'row;row;…'} — each `;` row is a puruṣa slot,
// each ',' part an alternant of that slot. (Array blobs also accepted.)
function blobTingTables(family, prayoga) {
  const ting = blobTing(family, prayoga);
  const tables = {};
  Object.entries(ting || {}).forEach(([lakara, rows]) => {
    const slots = Array.isArray(rows)
      ? rows
      : typeof rows === 'string'
        ? rows.split(';').map((row) =>
            row.split(',').map((s) => s.trim()).filter((s) => s !== ''))
        : null;
    if (slots && slots.some((slot) => slot.length > 0)) tables[lakara] = slots;
  });
  return tables;
}

// krut blob shape: {krt: 'base,m,f,n;base,m,f,n;…'}.
function blobKrutTables(family) {
  const krut = blobKrut(family);
  const tables = {};
  Object.entries(krut || {}).forEach(([krt, v]) => {
    const rows = String(v).split(';')
      .map((r) => r.split(','))
      .filter((p) => p.length === 4)
      .map((p) => ({ base: p[0], m: p[1], f: p[2], n: p[3] }));
    if (rows.length === 0) return;
    tables[krt] = rows;
  });
  return tables;
}

// Prefixed view: three tiers, in order of fidelity.
//   1. Backfilled tables (`blob.ting_prefixed[stack][family][prayoga]`):
//      corpus values in engine slot grouping — byte-exact site parity.
//   2. Live engine derivation (`derive_prefixed_ting`) for unlisted stacks:
//      same engine the site drives, modulo engine-version deltas.
//   3. Cell-prefixing the upstream base tables (kṛdanta path always uses
//      this — verified against the corpus; tiṅanta fallback when the
//      engine cannot derive).
function renderPrefixedTables(stack, tingTables, krutTables, family) {
  const prayoga = el('detail-prayoga').value;
  const pre = blob.ting_prefixed && blob.ting_prefixed[stack] &&
    blob.ting_prefixed[stack][family] && blob.ting_prefixed[stack][family][prayoga];
  let pTing = null;
  if (pre) {
    pTing = parseTingCells(pre);
  } else {
    try {
      const res = ok(derive_prefixed_ting(stack, baseindex, family, prayoga), 'derive');
      pTing = parseTingCells(res.tables);
    } catch (e) {
      status(String(e));
    }
  }
  if (pTing) {
    el('detail-ting').innerHTML =
      Object.keys(pTing).length === 0
        ? '<p class="muted">No ting forms for this stack/family/prayoga.</p>'
        : renderTingTables(pTing);
  } else {
    renderCellPrefixedTing(stack, tingTables, family);
  }
  renderCellPrefixedKrut(stack, krutTables, family);
  addCopyButtons(el('detail-ting'));
}

// Blob/upstream `{lakara: 'row;row;…'}` strings → renderer shape.
function parseTingCells(ting) {
  const tables = {};
  Object.entries(ting || {}).forEach(([lakara, rows]) => {
    const slots = Array.isArray(rows)
      ? rows
      : typeof rows === 'string'
        ? rows.split(';').map((row) =>
            row.split(',').map((s) => s.trim()).filter((s) => s !== ''))
        : null;
    if (slots && slots.some((slot) => slot.length > 0)) tables[lakara] = slots;
  });
  return tables;
}

function renderCellPrefixedTing(stack, tingTables, family) {
  const prefTing = prefixedSurfaces(stack, Object.values(tingTables).flat(2), family, 'ting');
  const cell = (map, value) => value
    ? value.split('/').filter(Boolean).map((v) => map.get(v) || '—').join('/')
    : '—';

  const pTing = {};
  Object.entries(tingTables).forEach(([lakara, slots]) => {
    pTing[lakara] = slots.map((slot) => slot.map((c) => cell(prefTing, c)));
  });
  el('detail-ting').innerHTML =
    Object.keys(pTing).length === 0
      ? '<p class="muted">No ting forms for this stack/family/prayoga.</p>'
      : renderTingTables(pTing);
  addCopyButtons(el('detail-ting'));
}

function augmentCell(val) {
  if (!val || val === '—') return '—';
  const parts = val.split('/').filter(Boolean);
  const extra = [];
  for (const p of parts) {
    if (p.includes('य्य')) {
      extra.push(p.replace(/य्य/g, 'य'));
    } else if (p.includes('युषी')) {
      extra.push(p.replace(/युषी/g, 'य्युषी'));
    }
  }
  return [...new Set([...parts, ...extra])].join('/');
}

function renderCellPrefixedKrut(stack, krutTables, family) {
  // The site derives its prefixed kṛdanta view live
  // (`generateKridantaFormsWithUpasarga` → the same vidyuṭ engine, the
  // same six special tags) over ITS OWN row set — the base table's rows.
  // The corpus-pinned rows are a post-hoc prefixed approximation: they
  // miss the स्य-*/भावकर्म-* rows entirely and their स्य-* forms lack the
  // लृङ् lakāra override, so they are the fallback, never the source.
  const pre = blob.krut_prefixed && blob.krut_prefixed[stack] && blob.krut_prefixed[stack][family];
  const category = ok(engine_category(family, 'krut'), 'category').category;
  // स्य-*/भावकर्म-* rows derive engine-only (live-site behaviour: the
  // deriver's own stems, no lakāra/prayoga, no corpus cells; a row the
  // engine cannot derive is simply absent there). Their corpus pieces
  // carry the stale लृङ् dump build — never shown prefixed.
  const SYA_KRTS = new Set(['स्य-शतृ', 'स्य-शानच्', 'भावकर्म-शानच्', 'स्य-भावकर्म-शानच्']);
  const pKrut = {};
  // The site's prefixed view can show कृत्स that have no base cell at all
  // (01.0001 अप् exists only under upasargas). Iterate the union of the
  // base rows and the pinned prefixed set; row-less कृत्स derive with an
  // empty upstream and mask by the कृत्'s own linga slots.
  const krtNames = new Set(Object.keys(krutTables || {}));
  Object.keys(pre || {}).forEach((k) => krtNames.add(k));
  [...krtNames].forEach((krt) => {
    const rows = (krutTables && krutTables[krt]) || [];
    // The site drops क्त्वा once an upasarga is selected
    // (`0<n.length&&"क्त्वा"==e`).
    if (krt === 'क्त्वा' && stack) return;
    let derived = null;
    const pinnedCell = (pre && pre[krt]) || '';
    try {
      const res = ok(derive_prefixed_krut(
        stack, baseindex, family, krt,
        JSON.stringify(rows.map((r) => ({ base: r.base, m: r.m, f: r.f, n: r.n }))),
        blob.slp1, category, blob.note || '', pinnedCell), 'derive-krut');
      if (res.rows && res.rows.length > 0) derived = res.rows;
    } catch (e) {
      status(String(e));
    }
    if (derived) {
      // Mask avyaya cells: a field empty in every upstream row stays
      // empty (upstream emptiness marks indeclinables).
      const filled = { m: rows.length === 0, f: rows.length === 0, n: rows.length === 0 };
      for (const r of rows) {
        for (const field of ['m', 'f', 'n']) {
          if (r[field] && r[field].trim() !== '') filled[field] = true;
        }
      }
      pKrut[krt] = derived.map((r) => ({
        base: r.base || '—',
        m: filled.m ? augmentCell(r.m) : '—',
        f: filled.f ? augmentCell(r.f) : '—',
        n: filled.n ? augmentCell(r.n) : '—',
      }));
      return;
    }
    if (SYA_KRTS.has(krt)) return;
    // The corpus's own row for this kṛt, when the engine cannot derive
    // it (unādi gaps) and the corpus carries it.
    const pinned = pre && pre[krt];
    if (pinned) {
      const rowsPinned = String(pinned).split(';')
        .map((r) => r.split(','))
        .filter((p) => p.length === 4)
        .map((p) => ({ base: p[0], m: p[1], f: p[2], n: p[3] }));
      if (rowsPinned.length > 0) {
        pKrut[krt] = rowsPinned.map((r) => ({
          base: r.base || '—',
          m: r.m ? augmentCell(r.m) : '—',
          f: r.f ? augmentCell(r.f) : '—',
          n: r.n ? augmentCell(r.n) : '—',
        }));
        return;
      }
    }
    const rowsJson = JSON.stringify(rows.map((r) => ({ base: r.base, m: r.m, f: r.f, n: r.n })));
    const renderRow = (krt, r, i) => {
      const res = ok(prefixed_krut_row(
        stack, krt, rowsJson, i,
        blob.slp1, category, blob.note || '', ''), 'prefixed-krut');
      const cell = (v) => (v && v.length ? v.join('/') : '—');
      return {
        base: cell(res.row.base),
        m: cell(res.row.m),
        f: cell(res.row.f),
        n: cell(res.row.n),
      };
    };
    pKrut[krt] = rows.map((r, i) => renderRow(krt, r, i));
  });
  el('detail-krut').innerHTML =
    Object.keys(pKrut).length === 0
      ? '<p class="muted">No krt forms for this stack/family.</p>'
      : renderKrutTables(pKrut, family);
  addCopyButtons(el('detail-krut'));
}

// base form → prefixed-surface string via `prefixed_table_ctx` (GenCtx:
// vidyut SLP1 dhatu + engine category + nitya-adi note from the blob).
function prefixedSurfaces(stack, forms, family, table) {
  const map = new Map();
  const uniq = [...new Set(forms.filter(Boolean))];
  if (uniq.length === 0) return map;
  try {
    const category = ok(engine_category(family, table), 'category').category;
    const res = ok(prefixed_table_ctx(
      stack, JSON.stringify(uniq), blob.slp1, category, blob.note || ''), 'prefixed');
    res.tables.forEach((surfaces, i) => {
      // '/' alternant separator — same convention as the base cells, so
      // renderKrutTables makes one link per form and clicks pass a single
      // stem to the declension engine.
      map.set(uniq[i], surfaces.length ? surfaces.join('/') : '—');
    });
  } catch (e) {
    status(String(e));
  }
  return map;
}

function onKrtClick(event) {
  const link = event.target.closest('a[data-krt]');
  if (!link) return;
  event.preventDefault();
  // render.js already applied the site click convention: `value` is the row
  // base (m/n) or the f form itself (आ/ई endings). `baseindex` is the dhātu
  // row id that selects the site's reference paradigm inside krt_subanta.
  const { family, krt, field, value } = link.dataset;
  const kind = link.dataset.gender || 'm';
  let tables = [];
  try {
    tables = ok(krt_subanta(family, krt, kind, value, baseindex), 'declension').tables;
  } catch {
    // fall through to the error panel
  }
  if (tables.length === 0) {
    el('detail-subanta').innerHTML =
      `<p class="deva">${escapeHtml(value)} [${escapeHtml(field)}]</p>` +
      `<p class="muted">${escapeHtml(value)} does not decline (${escapeHtml(kind)}).</p>`;
  } else {
    el('detail-subanta').innerHTML =
      `<h4 class="deva">${escapeHtml(value)} [${escapeHtml(field)}]</h4>` +
      tables.map(renderParadigm).join('');
    addCopyButtons(el('detail-subanta'));
  }
}

function ok(result, context) {
  // wasm-bindgen hands back JSON strings; parsed objects pass through.
  const parsed = typeof result === 'string' ? JSON.parse(result) : result;
  if (!parsed.ok) throw new Error(`${context}: ${parsed.error}`);
  return parsed;
}

// ADDITIONS.md 1.3: one-click "Copy Table" (Markdown / TSV). Each rendered
// table gets a small button bar; cell text is read from the DOM verbatim
// (so copied output always equals what is displayed), serialization is the
// pure tablePayload in render.js.
function tableRows(tableEl) {
  const rows = [];
  const head = tableEl.querySelector('thead tr');
  if (head) {
    rows.push({ label: null, cells: [...head.querySelectorAll('th,td')].map((x) => x.textContent.trim()) });
  }
  for (const tr of tableEl.querySelectorAll('tbody tr')) {
    const th = tr.querySelector('th');
    rows.push({
      label: th ? th.textContent.trim() : null,
      cells: [...tr.querySelectorAll('td')].map((x) => x.textContent.trim()),
    });
  }
  return rows;
}

function addCopyButtons(container) {
  if (!container) return;
  for (const table of [...container.querySelectorAll('table')]) {
    if (table.parentElement.classList.contains('table-wrap')) continue;
    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    table.replaceWith(wrap);
    const bar = document.createElement('div');
    bar.className = 'copy-bar';
    bar.innerHTML =
      '<button type="button" class="copy-btn" data-kind="md">Copy Markdown</button>' +
      '<button type="button" class="copy-btn" data-kind="tsv">Copy TSV</button>';
    wrap.append(bar, table);
  }
}

function flash(btn, msg) {
  btn.dataset.label = btn.textContent;
  btn.textContent = msg;
  setTimeout(() => { btn.textContent = btn.dataset.label; }, 1200);
}

async function copyTable(btn) {
  const table = btn.closest('.table-wrap').querySelector('table');
  const text = tablePayload(tableRows(table), btn.dataset.kind);
  // Assertable signal for the headless suite; harmless in normal use.
  window.__lastCopy = { kind: btn.dataset.kind, text };
  try {
    await navigator.clipboard.writeText(text);
    flash(btn, 'Copied!');
  } catch {
    // Clipboard API denied (headless or insecure context): execCommand path.
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    flash(btn, document.execCommand('copy') ? 'Copied!' : 'Copy failed');
    ta.remove();
  }
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('.copy-btn');
  if (btn) copyTable(btn);
});

function normalizeCustomStack(raw) {
  const tokens = raw.split(/[+;\s,]+/).map((s) => s.trim()).filter(Boolean);
  if (tokens.length === 0) return '';
  return tokens.map((tok) => {
    try {
      const res = ok(to_devanagari(tok), 'translit');
      return (res && res.deva) || tok;
    } catch {
      return tok;
    }
  }).join(' + ');
}

function applyCustomStack() {
  if (!blob) return;
  const input = el('detail-custom-stack');
  const select = el('detail-stack');
  if (!input || !select) return;
  const stack = normalizeCustomStack(input.value.trim());
  if (!stack) {
    select.value = '';
    renderDetailTables();
    return;
  }
  if (![...select.options].some((o) => o.value === stack)) {
    const opt = document.createElement('option');
    opt.value = stack;
    opt.textContent = stack;
    select.appendChild(opt);
  }
  select.value = stack;
  input.value = stack;
  renderDetailTables();
}

el('detail-krut').onclick = onKrtClick;
el('detail-family').onchange = renderDetailTables;
el('detail-prayoga').onchange = renderDetailTables;
el('detail-stack').onchange = () => {
  if (el('detail-custom-stack')) {
    el('detail-custom-stack').value = el('detail-stack').value;
  }
  renderDetailTables();
};
if (el('detail-custom-go')) {
  el('detail-custom-go').onclick = applyCustomStack;
}
if (el('detail-custom-stack')) {
  el('detail-custom-stack').addEventListener('keypress', (e) => {
    if (e.key === 'Enter') applyCustomStack();
  });
}

async function runDetailSearch() {
  if (!blob) return;
  const raw = el('detail-q').value.trim();
  if (!raw) return;
  let q = raw;
  try {
    const res = ok(to_devanagari(raw), 'translit');
    if (res && res.deva) q = res.deva;
  } catch {}
  const searchQuery = /^[a-zA-Z_]+$/.test(raw) ? raw : q;
  const availableStacks = new Set(blob.stacks || []);
  if (el('detail-stack')) {
    for (const opt of el('detail-stack').options) {
      if (opt.value) availableStacks.add(opt.value);
    }
  }
  const stacks = JSON.stringify([...availableStacks]);
  const dhatu = JSON.stringify({
    family: el('detail-family').value,
    baseindex: baseindex,
    slp1: blob.slp1,
    note: ''
  });
  const kartari = JSON.stringify(blob.ting[el('detail-family').value].kartari || {});
  const karmani = JSON.stringify(blob.ting[el('detail-family').value].karmani || {});
  const krut = JSON.stringify(blob.krut[el('detail-family').value] || {});
  try {
    const result = ok(await search_prefixed_dhatu(kartari, karmani, krut, dhatu, stacks, searchQuery), 'prefixed');
    let hits = result.hits || [];
    if (hits.length === 0) {
      try {
        const subRes = ok(search_subanta_dhatu(krut, el('detail-family').value, baseindex, searchQuery), 'subanta');
        if (subRes.hits && subRes.hits.length > 0) {
          hits = subRes.hits;
        }
      } catch {}
    }
    el('detail-hits').innerHTML = renderHits(hits, dhatuCards(), q);
    if (hits.length > 0) {
      const hit = hits[0];
      const sub = hit.kind === 'subanta' ? hit : (hit.base && hit.base.kind === 'subanta' ? hit.base : null);
      if (sub && sub.krt) {
        const selector = `a[data-krt="${sub.krt}"]` + (sub.field ? `[data-field="${sub.field}"]` : '');
        const link = el('detail-krut').querySelector(selector) || el('detail-krut').querySelector(`a[data-krt="${sub.krt}"]`);
        if (link) link.click();
      }
      const currentStack = el('detail-stack').value;
      const hitStack = hit.kind === 'prefixed' ? hit.stack : '';
      if (hitStack === currentStack) {
        el('find-q').value = q;
        openFindBar();
      }
    }
  } catch (e) {
    status(String(e));
  }
}

el('detail-go').onclick = runDetailSearch;
el('detail-q').addEventListener('keypress', (e) => { if (e.key === 'Enter') runDetailSearch(); });

const SPLIT_WAVE = 8;

async function verifySplitWaves(
  splits,
  { shardPrefix, shardFile, query, devaQuery = '', stopOnDirect = false, stopOnFirstHit = false, alive, onHit },
) {
  const tried = new Set();
  let hadDirectHits = false;
  for (let i = 0; i < splits.length; i += SPLIT_WAVE) {
    if (!alive()) return;
    const wave = splits.slice(i, i + SPLIT_WAVE).filter((s) => {
      const isDirect = stopOnDirect && `${s.stack}${s.base}` === devaQuery;
      return !(hadDirectHits && !isDirect);
    });
    if (wave.length === 0) break;
    const uniqueShards = [...new Set(wave.map((s) => s.shard))];
    await Promise.all(
      uniqueShards.map((sh) => loadShard(shardPrefix + sh, shardFile(sh)).catch(() => {})),
    );
    for (const s of wave) {
      if (!alive()) return;
      const isDirect = stopOnDirect && `${s.stack}${s.base}` === devaQuery;
      if (hadDirectHits && !isDirect) return;
      const id = `${s.stack} ${s.base}`;
      if (tried.has(id)) continue;
      tried.add(id);
      const v = ok(verify_split(query, s.stack, s.base), 'verify');
      let accepted = 0;
      for (const hit of v.hits) {
        if (onHit(hit)) accepted += 1;
      }
      if (accepted > 0) {
        if (stopOnFirstHit) return;
        if (isDirect) hadDirectHits = true;
      }
    }
  }
}

async function runFormSearch() {
  show('view-search');
  let q = el('search-q').value.trim();
  if (!q) return;
  if (/[+\-\s]/.test(q)) {
    const parts = q.split(/[+\-\s]+/).filter(Boolean);
    const devaParts = parts.map((part) => {
      try {
        const res = ok(to_devanagari(part), 'translit');
        return (res && res.deva) || part;
      } catch {
        return part;
      }
    });
    if (devaParts.length > 0) q = devaParts.join('');
  }
  // Clear synchronously, before the first await: test waiters (and fast
  // typists) must never observe the previous search's verdict as this
  // run's. (A stale "N hits" note once made the suite assert on one query
  // and click on another's cleared DOM.)
  status('searching…');
  el('search-hits').innerHTML = '';
  el('search-note').textContent = '';
  await ensureList().catch(() => {});
  // Serialize rapid searches: only the latest run may render (an older
  // run's late shard fetch must not overwrite newer results).
  runFormSearch.id = (runFormSearch.id || 0) + 1;
  const mine = runFormSearch.id;
  const alive = () => mine === runFormSearch.id;
  const t0 = performance.now();
  try {
    const reads = ok(query_candidates(q), 'candidates').readings;
    if (reads.length === 0) throw new Error('query is not Devanagari or Harvard-Kyoto');
    const hits = [];
    const seen = new Set();
    const addHit = (hit) => {
      const id = JSON.stringify(hit);
      if (seen.has(id)) return false;
      seen.add(id);
      hits.push(hit);
      return true;
    };
    const readShards = reads.slice(0, 8).map((r) => ({
      text: r.text,
      n: ok(index_shard(r.text, SHARDS), 'shard').shard,
    }));
    await Promise.all([
      ensureSplitter(),
      ...[...new Set(readShards.map((r) => r.n))].flatMap((n) => {
        const pad = String(n).padStart(2, '0');
        // Two sharded sets answer any query: base (ting/krt/prefixed) and
        // global subanta (declined) forms, under distinct cache keys.
        return [
          loadShard('b' + n, `data/shards/shard-${pad}.index.json`),
          loadShard('u' + n, `data/shards/sub-${pad}.index.json`),
        ];
      }),
    ]);
    for (const { text: rText, n } of readShards) {
      for (const prefix of ['b', 'u']) {
        const res = ok(index_query_family(prefix + n, rText), 'query');
        for (const hit of res.hits) addHit(hit);
      }
    }
    // Prefixed forms ship in neither shard set: split the query into
    // (upasarga, base) candidates and soundness-verify each by exact
    // regeneration — this also covers unlisted stacks.
    const splitCandidates = ok(split_query(q, SHARDS), 'splits').splits;
    const devaQuery = (reads[0] && reads[0].text) || q;
    await verifySplitWaves(splitCandidates.slice(0, 48), {
      shardPrefix: 'b',
      shardFile: (sh) => `data/shards/shard-${String(sh).padStart(2, '0')}.index.json`,
      query: q,
      devaQuery,
      stopOnDirect: true,
      alive,
      onHit: addHit,
    });
    // Only if base shards yield 0 hits, check whether the form is a declined
    // subanta participle (e.g. प्रददद्भिः ← प्र + ददद्भिः, अभिष्टुवन्तः ← अभि + स्तुवन्तः).
    if (hits.length === 0) {
      await verifySplitWaves(splitCandidates.slice(0, 48), {
        shardPrefix: 'u',
        shardFile: (sh) => `data/shards/sub-${String(sh).padStart(2, '0')}.index.json`,
        query: q,
        stopOnFirstHit: true,
        alive,
        onHit: addHit,
      });
    }
    // Pāṇinian नञ् negation (2.2.6 / 6.3.73–74: अ- before consonant, अन्- before vowel):
    // when direct and upasarga-split lookups find nothing (e.g. अप्रतिजिघृक्षुः,
    // अकृतम्, अनिच्छन्), peel नञ् and probe positive kṛdanta/subanta bases.
    let matchedNanj = null;
    if (hits.length === 0) {
      const isNominalHit = (h) =>
        h.kind === 'krt' || h.kind === 'subanta' ||
        (h.kind === 'prefixed' && h.base && h.base.kind !== 'ting');
      const nanjList = ok(nanj_candidates(q), 'nanj').candidates || [];
      for (const nc of nanjList) {
        if (!alive()) return;
        const n = ok(index_shard(nc.base, SHARDS), 'shard').shard;
        await Promise.all([
          loadShard('b' + n, `data/shards/shard-${String(n).padStart(2, '0')}.index.json`).catch(() => {}),
          loadShard('u' + n, `data/shards/sub-${String(n).padStart(2, '0')}.index.json`).catch(() => {}),
        ]);
        for (const prefix of ['b', 'u']) {
          const res = ok(index_query_family(prefix + n, nc.base), 'query');
          for (const hit of res.hits) {
            if (!isNominalHit(hit) || !addHit(hit)) continue;
            if (!matchedNanj) matchedNanj = nc;
          }
        }
        if (hits.length === 0) {
          const nSplits = ok(split_query(nc.base, SHARDS), 'splits').splits;
          await verifySplitWaves(nSplits.slice(0, 24), {
            shardPrefix: 'b',
            shardFile: (sh) => `data/shards/shard-${String(sh).padStart(2, '0')}.index.json`,
            query: nc.base,
            stopOnFirstHit: true,
            alive,
            onHit: (hit) => {
              if (!isNominalHit(hit) || !addHit(hit)) return false;
              if (!matchedNanj) matchedNanj = nc;
              return true;
            },
          });
        }
        if (hits.length > 0) break;
      }
    }
    // No index hit: the shards carry the kṛt families only, so a noun
    // paradigm (सरिद्भ्याम् → सरित्) finds nothing. The word analyzer
    // knows it, so fall back to the base-word readings — the site's
    // शब्द search resolves a form to its base word the same way.
    let readings = [];
    if (hits.length === 0) {
      try {
        const res = ok(subanta_analyze(q), 'word');
        readings = res.analyses || [];
        // The analyzer offers every plausible candidate; the corpus knows
        // which base words really exist, so keep the readings the शब्दपाठः
        // lists (सरित् for सरिद्भ्याम्) and fall back to the first few
        // when the corpus has none (an unlisted word).
        await ensureShabda().catch(() => {});
        if (alive() && shabdaIndex) {
          const listed = readings.filter((a) => siteTables(shabdaIndex, a.stem).length > 0);
          if (listed.length > 0) readings = listed;
          else readings = readings.slice(0, 6);
        } else if (readings.length > 6) {
          readings = readings.slice(0, 6);
        }
      } catch {
        readings = [];
      }
    }
    if (hits.length > 0) {
      hits.sort((a, b) => {
        const idA = a.baseindex || '';
        const idB = b.baseindex || '';
        if (idA !== idB) return idA.localeCompare(idB);
        const pOrder = { kartari: 0, karmani: 1 };
        const prA = pOrder[a.prayoga] ?? 2;
        const prB = pOrder[b.prayoga] ?? 2;
        if (prA !== prB) return prA - prB;
        if (typeof a.pos === 'number' && typeof b.pos === 'number') {
          return a.pos - b.pos;
        }
        return 0;
      });
    }
    const targetQuery = matchedNanj ? matchedNanj.base : ((reads[0] && reads[0].text) || q);
    const html = hits.length > 0
      ? renderHits(hits.slice(0, 200), dhatuCards(), targetQuery)
      : renderSearchReadings(readings, (reads[0] && reads[0].text) || q);
    const ms = Math.round(performance.now() - t0);
    if (!alive()) return;
    el('search-hits').innerHTML = html;
    el('search-note').textContent =
      `${hits.length} hit${hits.length === 1 ? '' : 's'}` +
      (hits.length > 200 ? ' (showing first 200)' : '') +
      (matchedNanj ? ` — via नञ् (${matchedNanj.prefix} + ${matchedNanj.base})` : '') +
      (readings.length
        ? ` — ${readings.length} base-word reading${readings.length === 1 ? '' : 's'}`
        : '') +
      ` — ${ms}ms`;
    status('done');
  } catch (e) {
    if (alive()) status(String(e));
  }
}

// baseindex → {dhatu, artha} for hit cards (Devanagari display only).
function dhatuCards() {
  const map = {};
  for (const r of dhatuList ? dhatuList.data : []) {
    map[r.baseindex] = { dhatu: r.dhatu, artha: r.artha };
  }
  return map;
}

// Word view: analyze any word (readings = base word + case) and decline it
// as a fresh stem (all three genders), so foreign names get paradigms too.
async function runWordForm() {
  show('view-word');
  let q = el('word-q').value.trim();
  if (!q) return;
  try {
    const d = ok(to_devanagari(q), 'translit');
    if (d && d.deva) q = d.deva;
  } catch {}
  // Clear synchronously, before the first await (same stale-DOM discipline
  // as the form search): a previous verdict must never be read as this
  // run's.
  status('analyzing…');
  el('word-note').textContent = '';
  el('word-readings').innerHTML = '';
  el('word-tables').innerHTML = '';
  // Serialize runs: a late shard fetch from an older run must not rewrite
  // the newer run's readings.
  runWordForm.id = (runWordForm.id || 0) + 1;
  const mine = runWordForm.id;
  const alive = () => mine === runWordForm.id;
  try {
    const res = ok(subanta_analyze(q), 'word');
    const n = res.analyses.length;
    const setNote = (count) => {
      el('word-note').textContent =
        `${res.word} — ${n} reading${n === 1 ? '' : 's'}, ` +
        `${count} declension table${count === 1 ? '' : 's'}`;
    };
    setNote(res.tables.length);
    el('word-readings').innerHTML = renderWordReadings(res.analyses);
    // The vendored शब्दपाठः is the oracle for every word it lists: once it
    // has loaded (lazily, first run), swap the site's own grids in place.
    // The derived tables stand for words the corpus does not list (foreign
    // names, fresh stems) — so they are rendered only when the oracle has
    // no grid, which also keeps a junk derived table (an inflected input
    // shaped like a participle) from flashing before the swap.
    ensureShabda().then(() => {
      if (!alive()) return;
      let site = shabdaIndex ? siteTables(shabdaIndex, res.word) : [];
      if (site.length === 0 && shabdaIndex) {
        // An inflected form resolves to its base word: the site's शब्द
        // search shows that word's grid, so try the reading stems (the
        // oracle is keyed by citation — सरिद्भ्याम् → सरित्).
        for (const a of res.analyses) {
          site = siteTables(shabdaIndex, a.stem);
          if (site.length > 0) break;
        }
      }
      if (site.length === 0) {
        // The corpus does not list this word: the derived tables stand in
        // (foreign names, fresh stems).
        delete el('word-tables').dataset.source;
        setNote(res.tables.length);
        el('word-tables').innerHTML = renderWordTables(res.tables);
        addCopyButtons(el('word-tables'));
        return;
      }
      el('word-tables').dataset.source = 'shabda';
      setNote(site.length);
      el('word-tables').innerHTML = renderWordTables(site);
      addCopyButtons(el('word-tables'));
    });
    // Reading → dhātu links: probe the subanta shard for the input form
    // itself; kṛt postings whose slot matches a reading name that reading's
    // dhātu (गच्छन् → शतृ of गम्). Best-effort: a fetch failure leaves the
    // plain reading list in place, and a reading table the user already
    // opened is never torn down by the enrichment render.
    if (n > 0) {
      try {
        const shard = ok(index_shard(res.word, SHARDS), 'shard').shard;
        await loadShard('u' + shard,
          `data/shards/sub-${String(shard).padStart(2, '0')}.index.json`);
        if (alive() && !el('word-readings').querySelector('div.reading-table')) {
          const hits = ok(index_query_family('u' + shard, res.word), 'query').hits;
          const refs = hits.filter((h) => h.kind === 'subanta');
          if (refs.length > 0) {
            el('word-readings').innerHTML =
              renderWordReadings(res.analyses, refs, dhatuCards());
          }
        }
      } catch { /* corpus refs are best-effort */ }
    }
    status('done');
  } catch (e) {
    el('word-readings').innerHTML = '<p class="muted">—</p>';
    status(String(e));
  }
}

// Reading rows load that base word's own declension on demand.
async function onReadingTableClick(event) {
  const btn = event.target.closest('button.reading-table-btn');
  if (!btn) return;
  const li = btn.closest('li');
  const open = li.nextElementSibling;
  if (open && open.classList.contains('reading-table')) {
    open.remove();
    btn.textContent = 'table';
    return;
  }
  try {
    // The reading's base word renders from the site oracle when it lists the
    // word (same rule as the tables above); otherwise the engine's own table
    // for this stem + gender.
    await ensureShabda();
    const site = shabdaIndex ? siteTables(shabdaIndex, btn.dataset.stem) : [];
    const tables = site.length
      ? site
      : ok(subanta_table(btn.dataset.stem, btn.dataset.linga), 'table').tables;
    const div = document.createElement('div');
    div.className = 'reading-table';
    div.innerHTML = tables.map(renderParadigm).join('');
    li.after(div);
    addCopyButtons(div);
    btn.textContent = 'hide';
  } catch (e) {
    status(String(e));
  }
}

el('word-go').onclick = runWordForm;
el('word-q').addEventListener('keypress', (e) => { if (e.key === 'Enter') runWordForm(); });
el('word-readings').onclick = onReadingTableClick;

el('search-go').onclick = runFormSearch;
el('search-q').addEventListener('keypress', (e) => { if (e.key === 'Enter') runFormSearch(); });

el('nav-list').onclick = () => { location.hash = ''; };
el('nav-search').onclick = () => { location.hash = 'search'; };
el('nav-word').onclick = () => { location.hash = 'word'; };

// --- In-page Find Bar (Ctrl+F) with Harvard-Kyoto support ---
let findMatches = [];
let findActiveIndex = -1;

function isFindBarOpen() {
  const bar = el('find-bar');
  return Boolean(bar && !bar.hidden);
}

function clearFindHighlights() {
  const marks = document.querySelectorAll('mark.find-match');
  const parents = new Set();
  marks.forEach((m) => {
    const parent = m.parentNode;
    if (parent) {
      parents.add(parent);
      m.replaceWith(document.createTextNode(m.textContent));
    }
  });
  parents.forEach((p) => p.normalize());
  findMatches = [];
  findActiveIndex = -1;
}

function openFindBar() {
  const bar = el('find-bar');
  if (!bar) return;
  bar.hidden = false;
  const input = el('find-q');
  input.focus();
  input.select();
  if (input.value.trim()) {
    runFind();
  }
}

function closeFindBar() {
  const bar = el('find-bar');
  if (!bar) return;
  bar.hidden = true;
  clearFindHighlights();
  el('find-count').textContent = '';
  el('find-deva').textContent = '';
}

function getFindNeedles(query) {
  const raw = query.trim();
  if (!raw) return { deva: '', needles: [] };
  let deva = raw;
  const needles = [];
  const pushNeedles = (cand) => {
    if (!cand) return;
    if (!needles.includes(cand)) needles.push(cand);
    if (cand.endsWith('्') && cand.length > 1) {
      const stripped = cand.slice(0, -1);
      if (!needles.includes(stripped)) needles.push(stripped);
    }
    if (cand.includes('य्य')) {
      const alt = cand.replace(/य्य/g, 'य');
      if (!needles.includes(alt)) needles.push(alt);
    } else if (cand.includes('युषी')) {
      const alt = cand.replace(/युषी/g, 'य्युषी');
      if (!needles.includes(alt)) needles.push(alt);
    }
    const namulMatch = cand.match(/^(.+)[ंम्]\s*(.+म्)$/);
    if (namulMatch && namulMatch[1].endsWith(namulMatch[2].slice(0, -1))) {
      if (!needles.includes(namulMatch[2])) needles.push(namulMatch[2]);
    }
  };
  try {
    const res = ok(query_candidates(raw), 'candidates');
    if (res && Array.isArray(res.deva) && res.deva.length > 0) {
      deva = res.deva[0];
      res.deva.forEach(pushNeedles);
    }
  } catch {
    // not valid HK or already Devanagari
  }
  pushNeedles(deva);
  if (!needles.includes(raw)) {
    needles.push(raw);
  }
  return { deva, needles };
}

function updateFindActive() {
  findMatches.forEach((m, idx) => {
    if (idx === findActiveIndex) {
      m.classList.add('find-active');
      m.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else {
      m.classList.remove('find-active');
    }
  });
  if (findMatches.length > 0 && findActiveIndex >= 0) {
    el('find-count').textContent = `${findActiveIndex + 1} of ${findMatches.length}`;
  } else if (el('find-q').value.trim()) {
    el('find-count').textContent = '0 of 0';
  } else {
    el('find-count').textContent = '';
  }
}

function findStep(delta) {
  if (findMatches.length === 0) return;
  findActiveIndex = (findActiveIndex + delta + findMatches.length) % findMatches.length;
  updateFindActive();
}

function runFind() {
  clearFindHighlights();
  const q = el('find-q').value.trim();
  if (!q) {
    el('find-count').textContent = '';
    el('find-deva').textContent = '';
    return;
  }
  const { deva, needles } = getFindNeedles(q);
  el('find-deva').textContent = deva !== q ? `→ ${deva}` : '';

  // Active view container (exclude hidden sections, nav, find-bar)
  const activeSections = [...document.querySelectorAll('section:not([hidden])')];
  if (activeSections.length === 0) activeSections.push(document.body);

  const textNodes = [];
  activeSections.forEach((root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        const tag = parent.tagName.toLowerCase();
        if (tag === 'script' || tag === 'style' || tag === 'input' || tag === 'button' || tag === 'select' || tag === 'textarea') {
          return NodeFilter.FILTER_REJECT;
        }
        if (parent.closest('#find-bar') || parent.closest('nav')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    let curr;
    while ((curr = walker.nextNode())) {
      textNodes.push(curr);
    }
  });

  const matchedMarks = [];
  const activeNeedle = needles.find((n) => {
    if (!n) return false;
    const isAscii = /^[\x00-\x7F]*$/.test(n);
    const sn = isAscii ? n.toLowerCase() : n;
    return textNodes.some((node) => {
      const sv = isAscii ? node.nodeValue.toLowerCase() : node.nodeValue;
      return sv.includes(sn);
    });
  }) || needles[0];
  if (activeNeedle && activeNeedle !== q) {
    el('find-deva').textContent = `→ ${activeNeedle}`;
  }

  if (activeNeedle) {
    const isAscii = /^[\x00-\x7F]*$/.test(activeNeedle);
    const searchNeedle = isAscii ? activeNeedle.toLowerCase() : activeNeedle;

    textNodes.forEach((node) => {
      const val = node.nodeValue;
      const searchVal = isAscii ? val.toLowerCase() : val;
      let i = searchVal.indexOf(searchNeedle);
      if (i < 0) return;

      const frag = document.createDocumentFragment();
      let lastIndex = 0;
      while (i >= 0) {
        if (i > lastIndex) {
          frag.appendChild(document.createTextNode(val.slice(lastIndex, i)));
        }
        const mark = document.createElement('mark');
        mark.className = 'find-match';
        mark.textContent = val.slice(i, i + activeNeedle.length);
        frag.appendChild(mark);
        matchedMarks.push(mark);
        lastIndex = i + activeNeedle.length;
        i = searchVal.indexOf(searchNeedle, lastIndex);
      }
      if (lastIndex < val.length) {
        frag.appendChild(document.createTextNode(val.slice(lastIndex)));
      }
      node.replaceWith(frag);
    });
  }

  findMatches = matchedMarks;
  if (findMatches.length > 0) {
    findActiveIndex = 0;
    updateFindActive();
  } else {
    findActiveIndex = -1;
    el('find-count').textContent = '0 of 0';
  }
}

window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
    e.preventDefault();
    openFindBar();
  } else if (e.key === 'Escape' && isFindBarOpen()) {
    e.preventDefault();
    closeFindBar();
  }
});

el('find-q').addEventListener('input', runFind);
el('find-q').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    findStep(e.shiftKey ? -1 : 1);
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    findStep(1);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    findStep(-1);
  }
});

el('nav-find').onclick = () => {
  if (isFindBarOpen()) closeFindBar();
  else openFindBar();
};
el('find-prev').onclick = () => findStep(-1);
el('find-next').onclick = () => findStep(1);
el('find-close').onclick = closeFindBar;

const THEME_KEY = 'dhatu.theme';
const applyTheme = (dark, persist = false) => {
  document.documentElement.classList.toggle('dark', dark);
  const btn = el('nav-theme');
  if (btn) {
    btn.textContent = dark ? '☀ Light' : '🌙 Dark';
    btn.setAttribute('aria-pressed', dark ? 'true' : 'false');
    btn.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
  }
  if (persist) {
    try { localStorage.setItem(THEME_KEY, dark ? 'dark' : 'light'); } catch {}
  }
};
{
  let stored = null;
  try { stored = localStorage.getItem(THEME_KEY); } catch {}
  const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  applyTheme(stored ? stored === 'dark' : Boolean(media && media.matches), false);
  el('nav-theme')?.addEventListener('click', () => {
    applyTheme(!document.documentElement.classList.contains('dark'), true);
  });
  media?.addEventListener?.('change', (e) => {
    let cur = null;
    try { cur = localStorage.getItem(THEME_KEY); } catch {}
    if (!cur) applyTheme(e.matches, false);
  });
}

window.__findBar = {
  open: openFindBar,
  close: closeFindBar,
  run: runFind,
  step: findStep,
  isOpen: isFindBarOpen,
  getMatches: () => findMatches,
};

// Exposed for the browser self-test (web/selftest.js) to await boot.
window.__appReady = main();
