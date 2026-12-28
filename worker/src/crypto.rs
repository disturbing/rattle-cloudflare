//! Web Crypto in the host. Pass a Worker secret's binding name, never its contents.
use crate::{Error, wire};

fn bytes(op: u8, fields: &[&[u8]]) -> Result<Vec<u8>, Error> {
    let reply = wire::call(op, fields)?.unwrap_or(Vec::new());
    match reply.into_iter().next() {
        Some(value) => Ok(value),
        None => Err(Error(String::from("missing crypto result"))),
    }
}

/// Raw SHA-256 digest.
pub fn sha256(data: &[u8]) -> Result<Vec<u8>, Error> {
    bytes(59, &[data])
}

/// Sign the exact bytes with the UTF-8 value of a named secret.
pub fn hmac_sha256(secret: &str, data: &[u8]) -> Result<Vec<u8>, Error> {
    bytes(60, &[secret.as_bytes(), data])
}

/// Verify a raw 32-byte MAC using Web Crypto. A mismatch is Ok(false).
pub fn verify_hmac_sha256(secret: &str, data: &[u8], signature: &[u8]) -> Result<bool, Error> {
    Ok(wire::call(61, &[secret.as_bytes(), data, signature])?.is_some())
}

/// RSASSA-PKCS1-v1_5 with SHA-256. The binding must contain unencrypted PKCS#8 PEM.
pub fn sign_rs256(secret: &str, data: &[u8]) -> Result<Vec<u8>, Error> {
    bytes(62, &[secret.as_bytes(), data])
}

/// Encrypt with AES-256-GCM. The secret holds 32 random bytes in standard Base64, as `openssl rand -base64 32` prints them.
/// `bound` isn't encrypted and isn't in the result, but `open` needs the same bytes. Name in it what the data belongs to, so
/// that nobody can put it in another place. The result is a fresh random nonce (12 bytes), the ciphertext and the tag (16 bytes).
pub fn seal(secret: &str, data: &[u8], bound: &[u8]) -> Result<Vec<u8>, Error> {
    bytes(67, &[secret.as_bytes(), data, bound])
}

/// Decrypt what `seal` gave. Another key, other `bound` bytes and any change all give the same error.
pub fn open(secret: &str, sealed: &[u8], bound: &[u8]) -> Result<Vec<u8>, Error> {
    bytes(68, &[secret.as_bytes(), sealed, bound])
}

/// Unpadded Base64 URL encoding for JWT components.
pub fn base64url(data: &[u8]) -> Result<String, Error> {
    Ok(crate::text(Some(bytes(63, &[data])?)))
}
