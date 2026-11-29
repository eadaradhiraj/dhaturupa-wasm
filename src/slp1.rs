//! SLP1 helpers — byte-exact, case-sensitive.
//!
//! Engine invariant (SPEC §3 C1): the morphology core only sees SLP1.
//! `e != E`, `n != N`. No normalization, no case folding.
//! Devanagari / Harvard-Kyoto input is translated at the UI boundary;
//! see `vidyut` for the `baseindex -> SLP1 dhatu` join.

/// True for ASCII letters, the only bytes observed in oracle forms.
///
/// Tinanta forms use `A-Za-z` only; krdanta cells add `/` for alternants
/// (`Bavat/Bavad`); upasarga stacks join with `;` (`vi;ati`).
/// `/` and `;` are separators, not SLP1. The site's compound joint in a
/// word itself (`अतिथीनां_सपर्या`, db id `@atithInAM_saparyA1`) does
/// pass through SLP1 as `_` — it is part of the citation form, and the
/// joint word's grid is keyed with it (see `SITE_GRIDS`).
#[must_use]
pub const fn is_slp1_letter_byte(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_'
}

/// Byte-exact equality. No normalization.
#[must_use]
pub fn eq_exact(a: &str, b: &str) -> bool {
    a.as_bytes() == b.as_bytes()
}

/// Non-empty string of SLP1 letters only.
#[must_use]
pub fn is_slp1_form(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(is_slp1_letter_byte)
}

/// Split a krdanta cell on `/` into alternants.
///
/// `Bavat/Bavad` -> `["Bavat", "Bavad"]`; `""` -> `[]`.
#[must_use]
pub fn split_alternants(cell: &str) -> Vec<&str> {
    if cell.is_empty() {
        return Vec::new();
    }
    cell.split('/').filter(|p| !p.is_empty()).collect()
}

/// Split a stacked upasarga key on `;`: `vi;ati` -> `["vi", "ati"]`.
#[must_use]
pub fn split_prefix_stack(stack: &str) -> Vec<&str> {
    if stack.is_empty() {
        return Vec::new();
    }
    stack.split(';').filter(|p| !p.is_empty()).collect()
}

/// Unroll a reduplicated Ṇamul (3.4.22 ābhīkṣṇye ṇamul, 8.1.12 nityavīpsayoḥ)
/// form into its single base word in SLP1.
///
/// Handles:
/// - Anusvāra junction: `vAhaMvAham` -> `vAham`, `smAraMsmAram` -> `smAram`
/// - Space / hyphen separators: `vAhaM vAham` -> `vAham`, `smAraM smAram` -> `smAram`
/// - Unassimilated / labial nasal junction: `pAyampAyam` -> `pAyam`, `boJamboJam` -> `boJam`
/// - Parasaverṇa nasals: `N`, `Y`, `R`, `n`, `m`
/// - Optional upasarga prefix: `anusmAraMsmAram` -> `anusmAram`
#[must_use]
pub fn unroll_namul(slp: &str) -> Option<String> {
    let text = slp.trim();
    if !text.ends_with('m') {
        return None;
    }
    let bytes = text.as_bytes();
    for j in (2..bytes.len().saturating_sub(2)).rev() {
        let p2 = text[j..].trim_matches(|c| c == ' ' || c == '-');
        if !p2.ends_with('m') || p2.len() < 3 {
            continue;
        }
        let stem = &p2[..p2.len() - 1];
        let p1 = text[..j].trim_matches(|c| c == ' ' || c == '-');
        for nasal in ['M', 'm', 'N', 'Y', 'R', 'n'] {
            let mut target = String::with_capacity(stem.len() + 1);
            target.push_str(stem);
            target.push(nasal);
            if let Some(prefix) = p1.strip_suffix(&target) {
                return Some(format!("{prefix}{p2}"));
            }
        }
    }
    None
}

/// Unroll a Pāṇinian `नञ्` (2.2.6 / 6.3.73–74) negative compound head in SLP1
/// into `(nanj_prefix_deva, positive_base_slp)`:
/// - Before a vowel: `an-` (`tasmān nuḍ aci` 6.3.74), e.g. `anicCan` -> `("अन्", "icCan")`.
/// - Before a consonant: `a-` (`nalopo nañaḥ` 6.3.73), e.g. `apratijigRkzuH` -> `("अ", "pratijigRkzuH")`.
#[must_use]
pub fn unroll_nanj(slp: &str) -> Vec<(&'static str, String)> {
    let bytes = slp.as_bytes();
    let mut out = Vec::new();
    if bytes.len() >= 4 && slp.starts_with("an") && crate::engine::sandhi::is_vowel_byte(bytes[2]) {
        out.push(("अन्", slp[2..].to_string()));
    }
    if bytes.len() >= 4 && slp.starts_with('a') && !crate::engine::sandhi::is_vowel_byte(bytes[1]) {
        out.push(("अ", slp[1..].to_string()));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_is_byte_sensitive() {
        assert!(eq_exact("BavataH", "BavataH"));
        assert!(!eq_exact("BavataH", "bavataH"));
        assert!(!eq_exact("WrampeRa", "WrampeNa"));
    }

    #[test]
    fn forms_and_splits() {
        assert!(is_slp1_form("BavataH"));
        assert!(!is_slp1_form("BavatiH "));
        assert_eq!(split_alternants("Bavat/Bavad"), vec!["Bavat", "Bavad"]);
        assert_eq!(split_prefix_stack("vi;ati"), vec!["vi", "ati"]);
    }

    #[test]
    fn test_unroll_namul() {
        assert_eq!(unroll_namul("vAhaMvAham"), Some("vAham".to_string()));
        assert_eq!(unroll_namul("vAhaM vAham"), Some("vAham".to_string()));
        assert_eq!(unroll_namul("smAraMsmAram"), Some("smAram".to_string()));
        assert_eq!(unroll_namul("smAraM smAram"), Some("smAram".to_string()));
        assert_eq!(unroll_namul("pAyampAyam"), Some("pAyam".to_string()));
        assert_eq!(unroll_namul("boJamboJam"), Some("boJam".to_string()));
        assert_eq!(
            unroll_namul("anusmAraMsmAram"),
            Some("anusmAram".to_string())
        );
        assert_eq!(unroll_namul("Bavati"), None);
    }
}
