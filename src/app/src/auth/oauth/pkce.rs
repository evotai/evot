use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngCore;
use sha2::Digest;
use sha2::Sha256;

#[derive(Debug, Clone)]
pub struct PkcePair {
    pub verifier: String,
    pub challenge: String,
}

pub fn base64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn random_token(byte_len: usize) -> String {
    let mut bytes = vec![0u8; byte_len];
    rand::thread_rng().fill_bytes(&mut bytes);
    base64url(&bytes)
}

pub fn sha256_base64url(input: &[u8]) -> String {
    let digest = Sha256::digest(input);
    base64url(&digest)
}

/// Generate a PKCE S256 verifier/challenge pair (RFC 7636).
pub fn generate_pkce() -> PkcePair {
    let verifier = random_token(32);
    let challenge = sha256_base64url(verifier.as_bytes());
    PkcePair {
        verifier,
        challenge,
    }
}
