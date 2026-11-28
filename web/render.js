// Pure portal rendering (no DOM, no imports): Devanagari forms in,
// English labels out. Tested under node; wired to the DOM in app.js.

export function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Slot positions 0-8: prathama/madhyama/uttama x eka/dvi/bahu.
// Only sound for 9-slot (or multiples-of-9) arrays; otherwise plain numbers.
export function slotLabel(pos, len) {
  const purusha = ['prathama', 'madhyama', 'uttama'];
  const vacana = ['ekavacana', 'dvivacana', 'bahuvacana'];
  if (len % 9 === 0 && pos < len) {
    const slot = pos % 9;
    return `${purusha[Math.floor(slot / 3)]} · ${vacana[slot % 3]}`;
  }
  return `form ${pos + 1}`;
}

// {lakara: [[variants], ...]} -> HTML tables, lakaras A-Z.
const LAKARAS = {
  lat: 'लट्', lit: 'लिट्', lut: 'लुट्', lrut: 'लृट्', lot: 'लोट्',
  lang: 'लङ्', vidhiling: 'विधिलिङ्', ashirling: 'आशीर्लिङ्', lung: 'लुङ्', lrung: 'लृङ्',
};

// Lakāra codes carry the पद as a prefix letter: `plat` = laṭ in
// परस्मैपदम्, `alat` = laṭ in आत्मनेपदम् (the `a*` tables of every
// prayoga are its ātmanepada forms — e.g. `alat` on कर्मणी = दीयते).
const lakaraLabel = (code) => {
  const pada = code.startsWith('p') ? 'परस्मैपदम्' : 'आत्मनेपदम्';
  const name = LAKARAS[code.slice(1)] || LAKARAS[code] || code;
  return `${name} · ${pada}`;
};

// परस्मैपदम् sections first, then आत्मनेपदम्, each in traditional order.
const LAKARA_ORDER = ['lat', 'lit', 'lut', 'lrut', 'lot', 'lang', 'vidhiling', 'ashirling', 'lung', 'lrung'];
const lakaraSort = (a, b) => {
  if (a[0] !== b[0]) return a[0] === 'p' ? -1 : 1;
  return LAKARA_ORDER.indexOf(a.slice(1)) - LAKARA_ORDER.indexOf(b.slice(1));
};

// Traditional matrix chrome (ADDITIONS.md 1.1): वचनम् column headers and
// पुरुषः row headers, as ashtadhyayi.com prints its tiṅanta pages.
const PURUSHA_HDR = ['प्रथमपुरुषः', 'मध्यमपुरुषः', 'उत्तमपुरुषः'];
const VACANA_HDR = ['एकवचनम्', 'द्विवचनम्', 'बहुवचनम्'];

export function renderTingTables(tables) {
  const lakaras = Object.keys(tables).sort(lakaraSort);
  return lakaras
    .map((lakara) => {
      const slots = tables[lakara];
      // 9 slots = the purusha-major 3x3 matrix (slot r*3+c); anything
      // else keeps the numbered fallback.
      const head = slots.length === 9
        ? `<thead><tr><th>पुरुषः</th>${VACANA_HDR
          .map((v) => `<th>${v}</th>`)
          .join('')}</tr></thead>`
        : '';
      const body = slots.length === 9
        ? PURUSHA_HDR.map((puru, r) =>
          `<tr><th>${puru}</th>${[0, 1, 2]
            .map((c) => {
              const variants = slots[r * 3 + c];
              return `<td>${variants.map(escapeHtml).join(' , ')}</td>`;
            })
            .join('')}</tr>`)
          .join('')
        : slots
          .map(
            (variants, pos) =>
              `<tr><th>${escapeHtml(slotLabel(pos, slots.length))}</th>` +
              `<td>${variants.map(escapeHtml).join(' , ')}</td></tr>`,
          )
          .join('');
      return `<section class="lakara"><h3>${escapeHtml(lakaraLabel(lakara))}</h3>` +
        `<table>${head}<tbody>${body}</tbody></table></section>`;
    })
    .join('');
}

// ADDITIONS.md 1.3: DOM-table rows ({label: row-head text or null for the
// header row, cells: body texts}) -> "Copy Table" payloads. Cell text is
// copied verbatim (variants keep the ` , ` join); markdown gets the
// GitHub/Obsidian pipe+separator shape, TSV one tab per column.
export function tablePayload(rows, kind) {
  const text = (row) => (row.label === null ? row.cells : [row.label, ...row.cells])
    .map((c) => (c == null ? '' : String(c)));
  if (kind === 'tsv') {
    return rows.map((row) => text(row).join('\t')).join('\n');
  }
  const lines = rows.map((row) => `| ${text(row).join(' | ')} |`);
  const width = rows.length ? text(rows[0]).length : 0;
  const bar = `| ${Array.from({ length: Math.max(width, 1) }, () => '---').join(' | ')} |`;
  // Header row first (label===null), then the separator directly after it.
  const out = [];
  for (const [i, line] of lines.entries()) {
    out.push(line);
    if (rows[i].label === null) out.push(bar);
  }
  return out.join('\n');
}

// Kṛt link target per ashtadhyayi.com's `createSubantaForms`: m/n links
// decline the row's base, not the clicked cell; f links pass the f form
// itself only when its last letter (`WordUtils.getLettersOfWord` — matras
// count as their independent vowels, so an आ/ई ending means a trailing
// ा/ी matra) is आ or ई, otherwise the base.
export function krtLinkTarget(gender, form, base) {
  if (gender === 'f' && /[ाआीी]$/.test(form)) return form;
  return base && base !== '—' ? base : form;
}

// {krt: [{base,m,f,n}]} -> HTML; every form cell carries click metadata
// (app.js delegates clicks to krt_subanta, which resolves the site's
// reference paradigm from the dhātu row id).
export function renderKrutTables(tables, family) {
  const krts = Object.keys(tables).sort();
  return krts
    .map((krt) => {
      const rows = tables[krt]
        .map((cell, row) => {
          const base = typeof cell.base === 'string' ? cell.base : '';
          const link = (form, gender) =>
            `<a href="#" data-krt="${escapeHtml(krt)}" ` +
            `data-row="${row}" data-field="${gender}" data-gender="${gender}" ` +
            `data-value="${escapeHtml(krtLinkTarget(gender, form, base))}" ` +
            `data-family="${escapeHtml(family)}">${escapeHtml(form)}</a>`;
          const field = (value, gender) =>
            value
              .split('/')
              .filter((part) => part !== '')
              .map((part) => link(part, gender))
              .join(' ');
          return `<tr><td>${cell.base ? escapeHtml(cell.base) : '—'}</td>` +
            `<td>${cell.m ? field(cell.m, 'm') : '—'}</td>` +
            `<td>${cell.f ? field(cell.f, 'f') : '—'}</td>` +
            `<td>${cell.n ? field(cell.n, 'n') : '—'}</td></tr>`;
        })
        .join('');
      return `<section class="krt"><h3>${escapeHtml(krt)}</h3>` +
        `<table><thead><tr><th>base</th><th>m</th><th>f</th>` +
        `<th>n</th></tr></thead><tbody>${rows}</tbody></table></section>`;
    })
    .join('');
}

// WASM paradigm JSON -> HTML. The site's sidebar (`krit-subanta-table-template`)
// is a bare 8x3 grid — one row per vibhakti, one column per vacana — and
// सम्बोधन cells get the `हे ` prefix (`getFinalForm`). ADDITIONS.md 1.2 adds
// the legibility chrome: विभक्तिः row labels + वचनम् column headers
// (Sanskrit, matching the tiṅanta matrix).
const VIB_DEVA = {
  prathamA: 'प्रथमा', dvitIyA: 'द्वितीया', tftIyA: 'तृतीया',
  caturTI: 'चतुर्थी', paJcamI: 'पञ्चमी', zazWI: 'षष्ठी',
  saptamI: 'सप्तमी', sambodhana: 'सम्बोधनम्',
};
export function renderParadigm(table) {
  const cells = table.cells || [];
  const rows = [];
  for (let i = 0; i < cells.length; i += 3) {
    const vib = cells[i] && VIB_DEVA[cells[i].vibhakti];
    rows.push(`<tr><th>${vib ? vib : escapeHtml((cells[i] && cells[i].vibhakti) || '')}</th>${cells
      .slice(i, i + 3)
      .map((cell) => {
        const he = cell.vibhakti === 'sambodhana' ? 'हे ' : '';
        const forms = (cell.forms || []).map((form) => escapeHtml(he + form));
        return `<td>${forms.length ? forms.join(' , ') : '—'}</td>`;
      })
      .join('')}</tr>`);
  }
  return `<table><thead><tr><th>विभक्तिः</th><th>एकवचनम्</th>` +
    `<th>द्विवचनम्</th><th>बहुवचनम्</th></tr></thead>` +
    `<tbody>${rows.join('')}</tbody></table>`;
}

// Word-view (subanta reading) labels: engine slot codes -> English.
// सम्बोधन keeps its Sanskrit name: the vocative is the reading users ask
// about ("Wrampena as sambodhana is the base word").
const VIBHAKTIS = {
  prathamA: 'nominative', dvitIyA: 'accusative', tftIyA: 'instrumental',
  caturTI: 'dative', paJcamI: 'ablative', zazWI: 'genitive',
  saptamI: 'locative', sambodhana: 'vocative (sambodhana)',
  citation: 'citation form',
};
const VACANAS = { ekavacanam: 'singular', dvivacanam: 'dual', bahuvacanam: 'plural' };
// `A` is the site's लिङ्ग slot for the सर्वनाम entries (अस्मद्/युष्मद्).
const LINGAS = { m: 'masculine', f: 'feminine', n: 'neuter', A: 'any gender' };

// [{stem, linga, class, vibhakti, vacana}] -> reading list HTML. Each row
// states the relation ("instrumental singular of ठ्रम्प") and carries a
// toggle that loads that stem's own declension (app.js: reading-table-btn).
// `krtRefs` are corpus subanta postings ({baseindex, krt, field, vibhakti,
// vacana}) whose slot matches a reading: that reading then links to the
// dhātu whose kṛt paradigm produces this form. `meta` maps baseindex ->
// {dhatu, artha} for the link labels (app.js: dhatuCards).
export function renderWordReadings(analyses, krtRefs = [], meta = {}) {
  if (!analyses || analyses.length === 0) {
    return '<p class="muted">No readings — check the spelling. Foreign ' +
      'names work in their Sanskritized spelling, usually ending in a vowel ' +
      '(e.g. जॉन for John).</p>';
  }
  // Gender + slot must match exactly: the input form is the same string, so
  // a posting is evidence for this reading iff field/vibhakti/vacana agree
  // (corpus duplicates across families collapse to one link per dhātu).
  const refsFor = (a) => {
    const seen = new Set();
    const out = [];
    for (const p of krtRefs || []) {
      if (p.field !== a.linga || p.vibhakti !== a.vibhakti || p.vacana !== a.vacana) continue;
      const key = `${p.baseindex}|${p.krt}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(p);
    }
    return out;
  };
  const refLink = (p) => {
    const entry = (meta || {})[p.baseindex];
    const name = entry ? entry.dhatu : p.baseindex;
    return `<a class="reading-ref" href="#dhatu/${encodeURIComponent(p.baseindex)}" ` +
      `title="occurs in the corpus as ${escapeHtml(p.krt)} of ${escapeHtml(name)}">` +
      `${escapeHtml(p.krt)} of <span class="deva">${escapeHtml(name)}</span></a>`;
  };
  const rows = analyses.map((a) => {
    const slot = [VIBHAKTIS[a.vibhakti] || a.vibhakti, VACANAS[a.vacana] || a.vacana]
      .filter(Boolean)
      .join(' ');
    const linga = LINGAS[a.linga] || a.linga;
    const refs = refsFor(a);
    const refsHtml = refs.length
      ? ` <span class="reading-refs">— ${refs.map(refLink).join(', ')}</span>`
      : '';
    return `<li><span class="reading-slot">${escapeHtml(slot)}</span> of ` +
      `<span class="deva">${escapeHtml(a.stem)}</span> ` +
      `<span class="muted">(${escapeHtml(linga)} · ${escapeHtml(a.class)})</span> ` +
      `<button class="reading-table-btn" data-stem="${escapeHtml(a.stem)}" ` +
      `data-linga="${escapeHtml(a.linga)}">table</button>${refsHtml}</li>`;
  });
  return `<ul class="word-readings">${rows.join('')}</ul>`;
}

// The search fallback: the corpus shards carry the kṛt families only, so a
// noun paradigm (सरिद्भ्याम् → सरित्) finds no index hit. The word
// analyzer does, so the search offers the base-word readings and links
// each to the word view, where the paradigm lives.
export function renderSearchReadings(analyses, query) {
  if (!analyses || analyses.length === 0) return '';
  const rows = analyses.slice(0, 24).map((a) => {
    const slot = [VIBHAKTIS[a.vibhakti] || a.vibhakti, VACANAS[a.vacana] || a.vacana]
      .filter(Boolean).join(' ');
    const linga = LINGAS[a.linga] || a.linga;
    return `<li><span class="reading-slot">${escapeHtml(slot)}</span> of ` +
      `<a class="deva" href="#word?q=${encodeURIComponent(a.stem)}">` +
      `${escapeHtml(a.stem)}</a> ` +
      `<span class="muted">(${escapeHtml(linga)} · ${escapeHtml(a.class)})</span></li>`;
  });
  return `<p class="muted">No corpus hit — base-word readings for ` +
    `<span class="deva">${escapeHtml(query)}</span>. ` +
    `<a href="#word?q=${encodeURIComponent(query)}">Open the word view</a> ` +
    `for the full paradigm.</p>` +
    `<ul class="word-readings">${rows.join('')}</ul>`;
}

// [{stem, linga, lingaLabel?, class, cells}] -> headed declension sections
// (bare 8x3). `lingaLabel` overrides the single-gender label when one site
// entry stands for several लिङ्गs (e.g. ग्रामणी masc/fem).
export function renderWordTables(tables) {
  if (!tables || tables.length === 0) {
    return '<p class="muted">No declension: this shape matches no Sanskrit ' +
      'paradigm (consonant-final spellings are refused). Try the ' +
      'Sanskritized spelling ending in a vowel (e.g. जॉन for John).</p>';
  }
  return tables.map((t) =>
    `<section class="word-table"><h4><span class="deva">${escapeHtml(t.stem)}</span>` +
    ` — ${escapeHtml(t.lingaLabel || LINGAS[t.linga] || t.linga)}` +
    (t.class ? ` (${escapeHtml(t.class)})` : '') + `</h4>` +
    renderParadigm(t) + '</section>').join('');
}

function isSarvanama(word, forms) {
  const cells = forms.split(';');
  const cat = cells[9] || '';
  const pan = cells[12] || '';
  const sap = cells[18] || '';
  const zazPl = cells[17] || '';
  const prPl = cells[2] || '';

  if (cat.includes('स्मै') || cat.includes('स्यै')) return true;
  if (pan.includes('स्मात्') || pan.includes('स्माद्') || pan.includes('स्याः')) return true;
  if (sap.includes('स्मिन्') || sap.includes('स्याम्')) return true;
  if (zazPl && (zazPl.includes('षाम्') || zazPl.includes('साम्')) && !word.endsWith('स्') && !word.endsWith('न्')) return true;
  if (word.endsWith('अ') && (prPl.includes('सर्वे') || prPl.includes('पूर्वे'))) return true;
  if (['अस्मद्', 'युष्मद्', 'तद्', 'त्यद्', 'एतद्', 'इदम्', 'अदस्', 'एक', 'द्वि', 'त्रि', 'चतुर्', 'किम्'].includes(word)) return true;
  return false;
}

// Vendored शब्दपाठः oracle (dist/data/shabda2.json, built by
// web/build-shabda.cjs) -> declension sections. `byWord` maps a Devanagari
// word to site entries `[linga, urlid, forms]`; `forms` is the site's raw
// 24-cell string — vibhakti-major (pr, dvi, tft, cat, pan, zaz, sap, samb),
// variants `-`-joined, empty cells `''`.
// Entries whose grids are cell-identical collapse into one section:
// e.g. ग्रामणी masc + fem collapses into a single section with labeled genders.
const SITE_VIB = [
  'prathamA', 'dvitIyA', 'tftIyA', 'caturTI', 'paJcamI', 'zazWI', 'saptamI',
  'sambodhana',
];
const SITE_VAC = ['ekavacanam', 'dvivacanam', 'bahuvacanam'];
const NOMINAL_SARVANAMA = new Set([
  'पूर्व', 'पूर्वा',
  'उत्तर', 'उत्तरा',
  'दक्षिण', 'दक्षिणा',
  'पर', 'परा',
  'अपर', 'अपरा',
  'अवर', 'अवरा',
  'अधर', 'अधरा',
  'स्व', 'स्वा',
  'अन्तर', 'अन्तरा',
  'सर्व', 'सर्वा',
  'विश्व', 'विश्वा',
  'सम', 'समा',
  'सिम', 'सिमा',
  'अन्य', 'अन्या',
  'इतर', 'इतरा',
]);

const NATVA_STEMS = new Set([
  'पूर्व', 'पूर्वा', 'सर्व', 'सर्वा', 'उत्तर', 'उत्तरा',
  'पर', 'परा', 'अपर', 'अपरा', 'अवर', 'अवरा', 'अधर', 'अधरा',
  'अन्तर', 'अन्तरा', 'इतर', 'इतरा',
]);

function applyNatva(word, suffix) {
  return NATVA_STEMS.has(word) ? suffix.replace(/न/g, 'ण') : suffix;
}

function makeSamjnaForms(word, linga) {
  if (linga === 'f' && word.endsWith('ा')) {
    const base = word.slice(0, -1);
    const nam = applyNatva(word, 'नाम्');
    return [
      base + 'ा', base + 'े', base + 'ाः',
      base + 'ाम्', base + 'े', base + 'ाः',
      base + 'या', base + 'ाभ्याम्', base + 'ाभिः',
      base + 'ायै', base + 'ाभ्याम्', base + 'ाभ्यः',
      base + 'ायाः', base + 'ाभ्याम्', base + 'ाभ्यः',
      base + 'ायाः', base + 'योः', base + 'ा' + nam,
      base + 'ायाम्', base + 'योः', base + 'ासु',
      'हे ' + base + 'े', 'हे ' + base + 'े', 'हे ' + base + 'ाः',
    ].join(';');
  } else if (linga === 'm') {
    const base = word;
    const ena = applyNatva(word, 'ेन');
    const nam = applyNatva(word, 'नाम्');
    return [
      base + 'ः', base + 'ौ', base + 'ाः',
      base + 'म्', base + 'ौ', base + 'ान्',
      base + ena, base + 'ाभ्याम्', base + 'ैः',
      base + 'ाय', base + 'ाभ्याम्', base + 'ेभ्यः',
      base + 'ाद्-' + base + 'ात्', base + 'ाभ्याम्', base + 'ेभ्यः',
      base + 'स्य', base + 'योः', base + 'ा' + nam,
      base + 'े', base + 'योः', base + 'ेषु',
      'हे ' + base, 'हे ' + base + 'ौ', 'हे ' + base + 'ाः',
    ].join(';');
  } else if (linga === 'n') {
    const base = word;
    const ani = applyNatva(word, 'ानि');
    const ena = applyNatva(word, 'ेन');
    const nam = applyNatva(word, 'नाम्');
    return [
      base + 'म्', base + 'े', base + ani,
      base + 'म्', base + 'े', base + ani,
      base + ena, base + 'ाभ्याम्', base + 'ैः',
      base + 'ाय', base + 'ाभ्याम्', base + 'ेभ्यः',
      base + 'ाद्-' + base + 'ात्', base + 'ाभ्याम्', base + 'ेभ्यः',
      base + 'स्य', base + 'योः', base + 'ा' + nam,
      base + 'े', base + 'योः', base + 'ेषु',
      'हे ' + base, 'हे ' + base + 'े', 'हे ' + base + ani,
    ].join(';');
  }
  return null;
}

// The dump's लिङ्ग codes (P/S/N/A) vs. the engine's table codes (m/f/n/A).
const SITE_LINGA_CODES = { P: 'm', S: 'f', N: 'n', A: 'A' };
export function siteTables(byWord, word) {
  const entries = byWord && (byWord.get ? byWord.get(word) : byWord[word]);
  if (!entries || entries.length === 0) return [];
  const groups = new Map(); // raw forms string -> {lingas, urlids, forms}
  for (const [linga, urlid, forms] of entries) {
    let group = groups.get(forms);
    if (!group) groups.set(forms, (group = { lingas: [], urlids: [], forms }));
    if (!group.lingas.includes(linga)) group.lingas.push(linga);
    group.urlids.push(urlid);
  }
  if (NOMINAL_SARVANAMA.has(word)) {
    const lingaCodes = { P: 'm', S: 'f', N: 'n' };
    const presentLingas = new Set();
    for (const g of groups.values()) {
      for (const l of g.lingas) presentLingas.add(l);
    }
    for (const code of presentLingas) {
      const lingaKey = lingaCodes[code];
      const hasNonSarv = [...groups.values()].some(
        (g) => g.lingas.includes(code) && !isSarvanama(word, g.forms)
      );
      if (!hasNonSarv && lingaKey) {
        const forms = makeSamjnaForms(word, lingaKey);
        if (forms) groups.set(forms, { lingas: [code], urlids: [], forms });
      }
    }
  }
  const groupList = [...groups.values()];
  return groupList.map((group, idx) => {
    let cls = '';
    const sarv = isSarvanama(word, group.forms);
    if (sarv) {
      cls = 'सर्वनाम';
    } else {
      const hasSarvSibling = groupList.some(
        (other) => other !== group && isSarvanama(word, other.forms) &&
          other.lingas.some((l) => group.lingas.includes(l))
      );
      if (hasSarvSibling) {
        cls = 'संज्ञा / noun';
      } else {
        const nonSarvSiblings = groupList.filter(
          (other) => other !== group && !isSarvanama(word, other.forms) &&
            other.lingas.some((l) => group.lingas.includes(l))
        );
        if (nonSarvSiblings.length > 0) {
          cls = `variant ${idx + 1}`;
        }
      }
    }
    return {
      stem: word,
      linga: SITE_LINGA_CODES[group.lingas[0]] || group.lingas[0],
      lingaLabel: group.lingas
        .map((l) => LINGAS[SITE_LINGA_CODES[l]] || l)
        .join(', '),
      class: cls,
      cells: group.forms.split(';').map((raw, i) => {
        const vibhakti = SITE_VIB[Math.floor(i / 3)];
        const kept = raw === '' || raw === '-' ? [] : raw.split('-');
        return {
          vibhakti,
          vacana: SITE_VAC[i % 3],
          forms: kept.map((form) => {
            const trimmed = form.trim();
            return vibhakti === 'sambodhana' ? trimmed.replace(/^हे /, '') : trimmed;
          }),
        };
      }),
    };
  });
}

// Chandrika entries -> HTML; `<hl>` spans become highlights, quotes kept.
export function renderChandrika(entries) {
  if (!entries || entries.length === 0) {
    return '<p class="muted">No Chandrika entry for this dhātu.</p>';
  }
  const highlight = (text) => escapeHtml(text)
    .replace(/&lt;hl&gt;/g, '<mark>')
    .replace(/&lt;\/hl&gt;/g, '</mark>')
    .replace(/‘/g, '‘').replace(/’/g, '’');
  return entries.map((entry) => {
    const head = `<h4 class="deva">${escapeHtml(entry.upasarga)}</h4>` +
      `<p class="deva">${escapeHtml(entry.artha)}</p>`;
    const list = (entry.examples || []).map((ex) =>
      `<li>${highlight(ex)}</li>`).join('');
    return '<section class="chandra-entry">' + head +
      (list ? `<ol>${list}</ol>` : '') + '</section>';
  }).join('');
}

// Reverse-search hits -> HTML list linking to dhatu detail pages.
// `meta` maps baseindex -> {dhatu, artha} (Devanagari card line);
// `form` is the matched display form; `field` renders as gender words.
export function renderHits(hits, meta, form) {
  if (hits.length === 0) return '<p>No matches.</p>';
  const card = (id) => {
    const entry = (meta || {})[id];
    return entry ? ` <span class="deva">${escapeHtml(entry.dhatu)} — ${escapeHtml(entry.artha)}</span>` : '';
  };
  const match = form ? ` <span class="deva">“${escapeHtml(form)}”</span>` : '';
  const gender = { m: 'masculine', f: 'feminine', n: 'neuter' };
  const detail = (hit) => {
    const fam = hit.family && hit.family !== 'shuddha' ? ` · ${escapeHtml(hit.family)}` : '';
    if (hit.kind === 'ting') {
      const prayoga = hit.prayoga ? ` · ${escapeHtml(hit.prayoga)}` : '';
      const posLabel = typeof hit.pos === 'number' && hit.pos >= 0 && hit.pos < 9
        ? ` (${escapeHtml(slotLabel(hit.pos, 9))})`
        : '';
      return `ting · ${escapeHtml(hit.lakara)}[${hit.pos}]${posLabel}${prayoga}${fam}`;
    }
    if (hit.kind === 'krt') {
      const gend = gender[hit.field] ? ` (${hit.field}, ${gender[hit.field]})` : '';
      return `krdanta · ${escapeHtml(hit.krt)}[${hit.row}]${escapeHtml(hit.field)}${gend}${fam}`;
    }
    if (hit.kind === 'prefixed') {
      return `prefixed via <span class="deva">${escapeHtml(hit.stack)}</span> ← ${detail(hit.base)}`;
    }
    const gend = gender[hit.field] ? ` (${hit.field}, ${gender[hit.field]})` : '';
    return `subanta · ${escapeHtml(hit.krt)}${gend}${fam} · ` +
      `${escapeHtml(hit.vibhakti)}.${escapeHtml(hit.vacana)}`;
  };
  // Canonical hash: `#dhatu/NN.NNNN[/प्र][?fam=…&prayoga=…]` — the stack,
  // family, and prayoga deep-link into the detail page so clicking a hit opens
  // directly with the matching tables selected.
  const hitFamily = (h) => {
    if (!h) return '';
    if (h.family && h.family !== 'shuddha') return h.family;
    if (h.base) return hitFamily(h.base);
    return '';
  };
  const hitPrayoga = (h) => {
    if (!h) return '';
    if (h.prayoga && h.prayoga !== 'kartari') return h.prayoga;
    if (h.base) return hitPrayoga(h.base);
    return '';
  };
  const hitHref = (hit) => {
    const base = `#dhatu/${encodeURIComponent(hit.baseindex)}`;
    const path = hit.kind === 'prefixed' && hit.stack
      ? `${base}/${encodeURIComponent(hit.stack)}`
      : base;
    const fam = hitFamily(hit);
    const prayoga = hitPrayoga(hit);
    const sub = hit.kind === 'subanta' ? hit : (hit.base && hit.base.kind === 'subanta' ? hit.base : null);
    const krtHit = hit.kind === 'krt' ? hit : (hit.base && hit.base.kind === 'krt' ? hit.base : null);
    const q = [];
    if (fam) q.push(`fam=${encodeURIComponent(fam)}`);
    if (prayoga) q.push(`prayoga=${encodeURIComponent(prayoga)}`);
    if (sub && sub.krt) {
      q.push(`sub=${encodeURIComponent(sub.krt)}`);
      if (sub.field) q.push(`field=${encodeURIComponent(sub.field)}`);
    } else if (krtHit && krtHit.krt) {
      q.push(`krt=${encodeURIComponent(krtHit.krt)}`);
      if (krtHit.field) q.push(`field=${encodeURIComponent(krtHit.field)}`);
    }
    if (form) q.push(`find=${encodeURIComponent(form)}`);
    return q.length > 0 ? `${path}?${q.join('&')}` : path;
  };
  return '<ol>' + hits.map((hit) =>
    `<li><a href="${hitHref(hit)}">` +
    `${escapeHtml(hit.baseindex)}</a>${card(hit.baseindex)}` +
    ` <span>${detail(hit)}</span>${match}</li>`,
  ).join('') + '</ol>';
}

const GANAS = {
  1: 'bhvādi', 2: 'adādi', 3: 'juhotyādi', 4: 'divādi', 5: 'svādi',
  6: 'tudādi', 7: 'rudhādi', 8: 'tanādi', 9: 'kryādi', 10: 'curādi',
};
const PADAS = { P: 'parasmaipadī', A: 'ātmanepadī', U: 'ubhayapadī' };
const SETTVAS = { S: 'seṭ', A: 'aniṭ', V: 'veṭ' };
const KARMAS = { S: 'sakarmaka', A: 'akarmaka', D: 'dvikarmaka' };

// Blob meta -> English-labelled definition list.
export function renderMeta(meta) {
  const rows = [
    ['Dhātu', meta.dhatu || ''],
    ['Meaning (Sanskrit)', meta.artha || ''],
    ['Meaning (English)', meta.artha_english || ''],
    ['Meaning (Hindi)', meta.artha_hindi || ''],
    ['Gaṇa', GANAS[meta.gana] ? `${meta.gana} (${GANAS[meta.gana]})` : (meta.gana || '')],
    ['Pada', PADAS[meta.pada] || meta.pada || ''],
    ['Seṭtva', SETTVAS[meta.settva] || meta.settva || ''],
    ['Transitivity', KARMAS[meta.karma] || meta.karma || ''],
  ].filter(([, value]) => value !== '');
  return '<dl>' + rows.map(([label, value]) =>
    `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`).join('') + '</dl>';
}
