//! Rule-based upasarga prefix-split search (F3 search side, M2/M4 UI).
//!
//! Candidate generation is purely mechanical: [`build_surface_map`]
//! enumerates stack-surface realizations over a structural probe grid, and
//! [`split_candidates`] inverts exact surface-prefix matches back into
//! `(stack, base)` pairs. Soundness always comes from exact forward
//! regeneration with the true [`GenCtx`] (the caller verifies with
//! [`generate_prefixed`]); this module never consults oracle strings, only
//! the stack list and the engine.
//!
//! Documented coverage gaps (also logged in `DECISIONS.md`): stacks whose
//! surface depends on dhatu-lexical flags beyond `derived`/`z_initial`
//! (`nitya_adi` drops are found via the bare-base lookup instead;
//! `stambhi`/`sut_root` base transforms have no inverse here), and bases
//! whose third+ character changes a boundary verdict (probes cover 1–3
//! chars; measured recall in `tests/t7_upasarga_split.rs`).

use crate::engine::upasarga::{generate_prefixed, GenCtx};
use crate::slp1::split_prefix_stack;
use std::collections::{HashMap, HashSet};

/// SLP1 single-byte initials worth probing (ASCII letters).
fn initials() -> Vec<u8> {
    let mut v: Vec<u8> = (b'a'..=b'z').chain(b'A'..=b'Z').collect();
    v.sort_unstable();
    v.dedup();
    v
}

/// Second characters that can change a boundary verdict: vowels (guna/
/// vrddhi/yan/ayadi targets), `T` (`sT` → `zw`), `y`/`v` (ayadi +
/// natva-internal blocks), `n`/`r` (natva next-next blocks), `m`/`H`/`M`
/// (anusvara contexts), `s`/`d` (stutva/satva codas).
fn seconds() -> Vec<u8> {
    let mut v: Vec<u8> = b"aAiIuUeEoOTyvrnmHMsd".to_vec();
    v.sort_unstable();
    v.dedup();
    v
}

/// Realize every surface for `stack` + `probe` under `ctx`.
fn realize(stack: &str, probe: &str, ctx: GenCtx) -> Vec<String> {
    if stack.is_empty() || probe.is_empty() {
        return Vec::new();
    }
    generate_prefixed(stack, probe, ctx)
}

/// One surface-map value: which stack and probe spelled this head.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SurfaceEntry {
    pub stack: String,
    pub probe: String,
}

/// Build `surface_head -> [(stack, probe)]` over all stacks.
///
/// Probes: 1-char initials, 2-char (initial × seconds), and 3-char
/// `n`-initial + vowel + `{y, v}` (natva next-next blocks). Context grid:
/// `derived` × `z_initial` (the only flags that reshape prefix-region
/// surfaces for arbitrary bases).
#[must_use]
pub fn build_surface_map(stacks: &[String]) -> HashMap<String, Vec<SurfaceEntry>> {
    let inits = initials();
    let secs = seconds();
    let mut probes: Vec<String> = Vec::with_capacity(1600);
    for c in &inits {
        probes.push((*c as char).to_string());
    }
    for c in &inits {
        for d in &secs {
            probes.push(format!("{}{}", *c as char, *d as char));
        }
    }
    for v in b"aAiIuUeEoO" {
        for w in *b"yv" {
            probes.push(format!("n{}{}", *v as char, w as char));
        }
    }
    let mut map: HashMap<String, Vec<SurfaceEntry>> = HashMap::new();
    for stack in stacks {
        if split_prefix_stack(stack).is_empty() {
            continue;
        }
        for derived in [false, true] {
            for z_gate in [false, true] {
                let ctx = GenCtx {
                    derived,
                    z_initial: z_gate,
                    ..GenCtx::default()
                };
                for probe in &probes {
                    for surface in realize(stack, probe, ctx) {
                        map.entry(surface).or_default().push(SurfaceEntry {
                            stack: stack.clone(),
                            probe: probe.clone(),
                        });
                    }
                }
            }
        }
    }
    for entries in map.values_mut() {
        entries.sort_by(|a, b| a.stack.cmp(&b.stack).then(a.probe.cmp(&b.probe)));
        entries.dedup();
    }
    map
}

/// Split `form` into `(stack, base)` candidates via the surface map.
///
/// The query is tried as-is plus with each single `R` restored to dental
/// `n` (natva-inverse: surfaces like `nirBavARi` split via dental
/// `nirBavAni`; verification below re-voices exactly). For every split
/// point whose head is a known realization (from `probe`), proposes
/// `probe[0] + rest` (fusion consumed the initial) and `probe + rest`
/// (surface preserved it). `is_base` prunes to attested base forms. The
/// caller MUST verify each candidate by exact forward regeneration with
/// the true per-dhatu [`GenCtx`].
/// Maximum number of upasarga hops peeled compositionally when a multi-prefix
/// stack is not explicitly pre-registered in `map`.
const MAX_PEEL_DEPTH: usize = 3;

/// Extract candidate bases for one prefix boundary match `query[..k]`.
fn probe_bases(probe: &str, rest: &str) -> Vec<String> {
    let init = probe.chars().next().unwrap_or('\0');
    let mut bases = vec![format!("{init}{rest}"), format!("{probe}{rest}")];
    match init {
        'A' => bases.push(format!("a{rest}")),
        'I' => bases.push(format!("i{rest}")),
        'U' => bases.push(format!("u{rest}")),
        _ => {}
    }
    bases
}

/// Iteratively peel single-upasarga heads up to [`MAX_PEEL_DEPTH`] so unlisted
/// multi-prefix stacks (e.g. `sam;upa;A` on `samupAjagmuH`) resolve cleanly.
fn peel_compositional<S: ::std::hash::BuildHasher>(
    seed_prefix: String,
    seed_base: String,
    map: &HashMap<String, Vec<SurfaceEntry>, S>,
    is_base: &dyn Fn(&str) -> bool,
    seen: &mut HashSet<(String, String)>,
    out: &mut Vec<(String, String)>,
) {
    let mut seen_states: HashSet<(String, String)> = HashSet::new();
    let mut queue = vec![(seed_prefix, seed_base, 2usize)];
    while let Some((prefix, cur, depth)) = queue.pop() {
        for k in 1..=cur.len() {
            if !cur.is_char_boundary(k) {
                continue;
            }
            let Some(entries) = map.get(&cur[..k]) else {
                continue;
            };
            let rest = &cur[k..];
            if rest.is_empty() {
                continue;
            }
            for entry in entries {
                if entry.stack.contains(';') {
                    continue;
                }
                let next_stack = format!("{prefix};{}", entry.stack);
                for next_base in probe_bases(&entry.probe, rest) {
                    if next_base.is_empty() {
                        continue;
                    }
                    if is_base(&next_base) {
                        let key = (next_stack.clone(), next_base.clone());
                        if seen.insert(key.clone()) {
                            out.push(key);
                        }
                    }
                    if depth < MAX_PEEL_DEPTH
                        && entry.probe.len() == 1
                        && next_base.len() >= 3
                        && seen_states.insert((next_stack.clone(), next_base.clone()))
                    {
                        queue.push((next_stack.clone(), next_base, depth + 1));
                    }
                }
            }
        }
    }
}

#[must_use]
pub fn split_candidates<S: ::std::hash::BuildHasher>(
    form: &str,
    map: &HashMap<String, Vec<SurfaceEntry>, S>,
    is_base: &dyn Fn(&str) -> bool,
) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut seen_states: HashSet<(String, String)> = HashSet::new();
    let mut variants: Vec<String> = vec![form.to_string()];
    for (i, b) in form.bytes().enumerate() {
        if b == b'R' || b == b'z' {
            let mut v = form.as_bytes().to_vec();
            v[i] = if b == b'R' { b'n' } else { b's' };
            if let Ok(s) = String::from_utf8(v) {
                if !variants.contains(&s) {
                    variants.push(s);
                }
            }
        }
    }
    // Reverse consonant/nasal assimilation after ud (e.g. unnIya -> udnIya, ullasati -> udlasati)
    // and retroflex ṣatva shifts (e.g. aBizwuvantaH -> aBistuvantaH, aBizWAsIzwa -> aBisTAsIzwa,
    // vizkaBnoti -> viskaBnoti) as well as kṛ-suṭ insertion (saMskurute -> saMkurute, parizkaroti -> parikaroti).
    for (from, to) in [
        ("nn", "dn"),
        ("ll", "dl"),
        ("cc", "dc"),
        ("jj", "dj"),
        ("zw", "st"),
        ("zW", "sT"),
        ("zk", "sk"),
        ("sk", "k"),
        ("zk", "k"),
    ] {
        for (pos, _) in form.match_indices(from) {
            let mut s = String::with_capacity(form.len());
            s.push_str(&form[..pos]);
            s.push_str(to);
            s.push_str(&form[pos + from.len()..]);
            if !variants.contains(&s) {
                variants.push(s);
            }
        }
    }
    for query in &variants {
        for k in 1..=query.len() {
            if !query.is_char_boundary(k) {
                continue;
            }
            let Some(entries) = map.get(&query[..k]) else {
                continue;
            };
            let rest = &query[k..];
            for entry in entries {
                for base in probe_bases(&entry.probe, rest) {
                    if base.is_empty() {
                        continue;
                    }
                    if is_base(&base) {
                        let key = (entry.stack.clone(), base.clone());
                        if seen.insert(key.clone()) {
                            out.push(key);
                        }
                    }
                    if !entry.stack.contains(';')
                        && entry.probe.len() == 1
                        && base.len() >= 3
                        && seen_states.insert((entry.stack.clone(), base.clone()))
                    {
                        peel_compositional(
                            entry.stack.clone(),
                            base.clone(),
                            map,
                            is_base,
                            &mut seen,
                            &mut out,
                        );
                    }
                }
            }
        }
    }
    out.sort_by(|(s_a, b_a), (s_b, b_b)| {
        let is_direct_a = format!("{s_a}{b_a}") == form;
        let is_direct_b = format!("{s_b}{b_b}") == form;
        let rank_a = match (is_direct_a, form.starts_with(s_a.as_str())) {
            (true, _) => 0,
            (false, true) => 1,
            _ => 2,
        };
        let rank_b = match (is_direct_b, form.starts_with(s_b.as_str())) {
            (true, _) => 0,
            (false, true) => 1,
            _ => 2,
        };
        let depth_a = s_a.split(';').count();
        let depth_b = s_b.split(';').count();
        rank_a
            .cmp(&rank_b)
            .then_with(|| depth_a.cmp(&depth_b))
            .then_with(|| s_a.cmp(s_b))
            .then_with(|| b_a.cmp(b_b))
    });
    out
}

/// Propose plausible opposite-pada counterparts for a verbal surface base in SLP1.
///
/// Under certain upasargas, verbal roots switch pada (e.g. 1.3.83 vyāṅparibhyo ramaḥ:
/// ram becomes parasmaipadī with vi/ā/pari, 1.3.17 ner viśaḥ: viś becomes ātmanepadī with ni).
/// The shard only stores the un-prefixed citation forms of the root; proposing
/// these counterparts allows the search splitter to locate the root's shard bucket.
#[must_use]
pub fn pada_counterparts(slp: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut add = |stem: &str, endings: &[&str]| {
        if !stem.is_empty() {
            for end in endings {
                out.push(format!("{stem}{end}"));
            }
        }
    };

    // 1. lat / lrut (present / future)
    if let Some(stem) = slp.strip_suffix("anti") {
        add(stem, &["ante", "ate"]);
    } else if let Some(stem) = slp.strip_suffix("ati") {
        add(stem, &["ate", "ante"]);
    } else if let Some(stem) = slp.strip_suffix("ataH") {
        add(stem, &["ete", "Ate"]);
    } else if let Some(stem) = slp.strip_suffix("asi") {
        add(stem, &["ase", "se"]);
    } else if let Some(stem) = slp.strip_suffix("aTaH") {
        add(stem, &["eTe", "ATe"]);
    } else if let Some(stem) = slp.strip_suffix("aTa") {
        add(stem, &["aDve", "Dve"]);
    } else if let Some(stem) = slp.strip_suffix("Ami") {
        add(stem, &["e"]);
    } else if let Some(stem) = slp.strip_suffix("AvaH") {
        add(stem, &["Avahe"]);
    } else if let Some(stem) = slp.strip_suffix("AmaH") {
        add(stem, &["Amahe"]);
    } else if let Some(stem) = slp.strip_suffix("ti") {
        add(stem, &["te"]);
    } else if let Some(stem) = slp.strip_suffix("si") {
        add(stem, &["se"]);
    } else if let Some(stem) = slp.strip_suffix("mi") {
        add(stem, &["e"]);
    } else if let Some(stem) = slp.strip_suffix("ante") {
        add(stem, &["anti"]);
    } else if let Some(stem) = slp.strip_suffix("ate") {
        add(stem, &["ati", "anti"]);
    } else if let Some(stem) = slp.strip_suffix("ete") {
        add(stem, &["ataH"]);
    } else if let Some(stem) = slp.strip_suffix("Ate") {
        add(stem, &["ataH"]);
    } else if let Some(stem) = slp.strip_suffix("ase") {
        add(stem, &["asi"]);
    } else if let Some(stem) = slp.strip_suffix("se") {
        add(stem, &["si", "asi"]);
    } else if let Some(stem) = slp.strip_suffix("eTe") {
        add(stem, &["aTaH"]);
    } else if let Some(stem) = slp.strip_suffix("ATe") {
        add(stem, &["aTaH"]);
    } else if let Some(stem) = slp.strip_suffix("aDve") {
        add(stem, &["aTa"]);
    } else if let Some(stem) = slp.strip_suffix("Dve") {
        add(stem, &["aTa"]);
    } else if let Some(stem) = slp.strip_suffix("Avahe") {
        add(stem, &["AvaH"]);
    } else if let Some(stem) = slp.strip_suffix("Amahe") {
        add(stem, &["AmaH"]);
    } else if let Some(stem) = slp.strip_suffix("te") {
        add(stem, &["ti"]);
    } else if let Some(stem) = slp.strip_suffix("e") {
        add(stem, &["Ami", "mi"]);
    }

    // 2. lot (imperative)
    if let Some(stem) = slp.strip_suffix("tu") {
        add(stem, &["tAm"]);
    } else if let Some(stem) = slp.strip_suffix("ntu") {
        add(stem, &["ntAm", "atAm"]);
    } else if let Some(stem) = slp.strip_suffix("Ani") {
        add(stem, &["E"]);
    } else if let Some(stem) = slp.strip_suffix("E") {
        add(stem, &["Ani"]);
    } else if let Some(stem) = slp.strip_suffix("ntAm") {
        add(stem, &["ntu"]);
    } else if let Some(stem) = slp.strip_suffix("atAm") {
        add(stem, &["ntu"]);
    } else if let Some(stem) = slp.strip_suffix("sva") {
        add(stem, &["hi", "a"]);
    } else if let Some(stem) = slp.strip_suffix("tAm") {
        add(stem, &["tu", "etAm", "AtAm"]);
    } else if let Some(stem) = slp.strip_suffix("etAm") {
        add(stem, &["tAm"]);
    } else if let Some(stem) = slp.strip_suffix("AtAm") {
        add(stem, &["tAm"]);
    } else if let Some(stem) = slp.strip_suffix("tam") {
        add(stem, &["eTAm", "ATAm"]);
    } else if let Some(stem) = slp.strip_suffix("eTAm") {
        add(stem, &["tam"]);
    } else if let Some(stem) = slp.strip_suffix("ATAm") {
        add(stem, &["tam"]);
    } else if let Some(stem) = slp.strip_suffix("tAt") {
        add(stem, &["tAm", "tu", "hi", "a"]);
    }

    // 3. lang (imperfect)
    if let Some(stem) = slp.strip_suffix("at") {
        add(stem, &["ata", "ta"]);
    } else if let Some(stem) = slp.strip_suffix("ata") {
        add(stem, &["at", "t"]);
    } else if let Some(stem) = slp.strip_suffix("t") {
        add(stem, &["ta", "ata"]);
    } else if let Some(stem) = slp.strip_suffix("ta") {
        add(stem, &["t", "at"]);
    } else if let Some(stem) = slp.strip_suffix("an") {
        add(stem, &["anta", "ata"]);
    } else if let Some(stem) = slp.strip_suffix("anta") {
        add(stem, &["an"]);
    } else if let Some(stem) = slp.strip_suffix("aTAH") {
        add(stem, &["aH"]);
    } else if let Some(stem) = slp.strip_suffix("TAH") {
        add(stem, &["aH", "H"]);
    } else if let Some(stem) = slp.strip_suffix("aH") {
        add(stem, &["aTAH", "TAH"]);
    } else if let Some(stem) = slp.strip_suffix("am") {
        add(stem, &["e", "i"]);
    } else if let Some(stem) = slp.strip_suffix("vahi") {
        add(stem, &["va"]);
    } else if let Some(stem) = slp.strip_suffix("Avahi") {
        add(stem, &["Ava"]);
    } else if let Some(stem) = slp.strip_suffix("mahi") {
        add(stem, &["ma"]);
    } else if let Some(stem) = slp.strip_suffix("Amahi") {
        add(stem, &["Ama"]);
    }

    // 4. vidhiling (potential)
    if let Some(stem) = slp.strip_suffix("et") {
        add(stem, &["eta"]);
    } else if let Some(stem) = slp.strip_suffix("eyuH") {
        add(stem, &["eran"]);
    } else if let Some(stem) = slp.strip_suffix("eta") {
        add(stem, &["et"]);
    } else if let Some(stem) = slp.strip_suffix("eran") {
        add(stem, &["eyuH"]);
    } else if let Some(stem) = slp.strip_suffix("etAm") {
        add(stem, &["eyAtAm"]);
    } else if let Some(stem) = slp.strip_suffix("eyAtAm") {
        add(stem, &["etAm"]);
    } else if let Some(stem) = slp.strip_suffix("eTAH") {
        add(stem, &["eH"]);
    } else if let Some(stem) = slp.strip_suffix("eH") {
        add(stem, &["eTAH"]);
    } else if let Some(stem) = slp.strip_suffix("eyam") {
        add(stem, &["eya"]);
    } else if let Some(stem) = slp.strip_suffix("eya") {
        add(stem, &["eyam"]);
    }

    // 5. lung (aorist) and ārṣa/chandasi alternations
    if let Some(stem) = slp.strip_suffix("sIt") {
        add(stem, &["sta", "ata", "ta", "izwa"]);
    } else if let Some(stem) = slp.strip_suffix("sta") {
        add(stem, &["sIt", "at"]);
    } else if let Some(stem) = slp.strip_suffix("izwa") {
        add(stem, &["sIt", "It"]);
    } else if let Some(stem) = slp.strip_suffix("suH") {
        add(stem, &["sata", "izata", "ata"]);
    } else if let Some(stem) = slp.strip_suffix("sata") {
        add(stem, &["suH"]);
    } else if let Some(stem) = slp.strip_suffix("izata") {
        add(stem, &["suH"]);
    } else if let Some(stem) = slp.strip_suffix("si") {
        add(stem, &["sam"]);
    } else if let Some(stem) = slp.strip_suffix("sam") {
        add(stem, &["si", "izi"]);
    } else if let Some(stem) = slp.strip_suffix("uham") {
        add(stem, &["ukzam", "oham"]);
    } else if let Some(stem) = slp.strip_suffix("uhat") {
        add(stem, &["ukzat", "ohat"]);
    }

    out
}
