//! The stock passwords are not plain text in the executable: build.rs writes
//! them through this, policy.rs reads them back through it. It keeps them
//! from `strings` and a search of the file, no more: whoever reads this
//! source can undo it, as anything the app can read by itself can be read.

/// XOR with a fixed keystream (the same for every build, so a build is
/// repeatable): applied twice it gives the bytes back.
pub fn scramble(bytes: &[u8]) -> Vec<u8> {
    let mut s: u32 = 0x9e37_79b9 ^ (bytes.len() as u32).wrapping_mul(0x85eb_ca6b);
    bytes
        .iter()
        .map(|b| {
            s ^= s << 13;
            s ^= s >> 17;
            s ^= s << 5;
            b ^ (s >> 11) as u8
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::scramble;
    #[test]
    fn twice_gives_the_bytes_back_and_once_shows_none_of_them() {
        let plain = b"first-stock-password,second-stock-password";
        let hidden = scramble(plain);
        assert_eq!(scramble(&hidden), plain);
        assert_eq!(hidden.len(), plain.len());
        // no run of four of the plain bytes is left in place
        for w in plain.windows(4) {
            assert!(!hidden.windows(4).any(|h| h == w), "{:?} is in the scrambled bytes", std::str::from_utf8(w));
        }
        assert!(scramble(b"").is_empty());
    }
}
