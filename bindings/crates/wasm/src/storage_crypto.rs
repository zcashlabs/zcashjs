//! Synchronous primitives for at-rest wallet encryption in browsers (#33).
//!
//! The encrypted-storage layer (`src/runtime/encrypted-storage.ts`) runs inside SQLite's
//! synchronous VFS callbacks, and WebCrypto is asynchronous, so browser wallets use these
//! instead: the same RustCrypto implementations the native `zakura-enc` VFS uses, so a
//! file written in a browser, in Node or natively is byte-for-byte the same format.
use aes_gcm::aead::{AeadInPlace, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce, Tag};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use wasm_bindgen::prelude::*;

const NONCE: usize = 12;
const TAG: usize = 16;

/// AES-256-GCM: `ciphertext || tag` for `plain` under `key` and a 12-byte `nonce`.
#[wasm_bindgen]
pub fn storage_seal(key: &[u8], nonce: &[u8], plain: &[u8], aad: &[u8]) -> Result<Vec<u8>, String> {
    if nonce.len() != NONCE {
        return Err("INVALID_ARGUMENT".into());
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| "INVALID_ARGUMENT")?;
    let mut out = Vec::with_capacity(plain.len() + TAG);
    out.extend_from_slice(plain);
    let tag = cipher
        .encrypt_in_place_detached(Nonce::from_slice(nonce), aad, &mut out)
        .map_err(|_| "INVALID_ARGUMENT")?;
    out.extend_from_slice(&tag);
    Ok(out)
}

/// AES-256-GCM open of `ciphertext || tag`; `None` when it does not authenticate.
#[wasm_bindgen]
pub fn storage_open(key: &[u8], nonce: &[u8], sealed: &[u8], aad: &[u8]) -> Option<Vec<u8>> {
    let length = sealed.len().checked_sub(TAG)?;
    if nonce.len() != NONCE {
        return None;
    }
    let cipher = Aes256Gcm::new_from_slice(key).ok()?;
    let mut plain = sealed[..length].to_vec();
    match cipher.decrypt_in_place_detached(
        Nonce::from_slice(nonce),
        aad,
        &mut plain,
        Tag::from_slice(&sealed[length..]),
    ) {
        Ok(()) => Some(plain),
        Err(_) => {
            plain.fill(0);
            None
        }
    }
}

/// HMAC-SHA256 of `data` under `key`.
#[wasm_bindgen]
pub fn storage_hmac(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

/// HKDF-SHA256 expanding `master` with `salt` and `info` to `length` bytes (at most 8160).
#[wasm_bindgen]
pub fn storage_hkdf(
    master: &[u8],
    salt: &[u8],
    info: &[u8],
    length: usize,
) -> Result<Vec<u8>, String> {
    let mut out = vec![0u8; length];
    hkdf::Hkdf::<Sha256>::new(Some(salt), master)
        .expand(info, &mut out)
        .map_err(|_| "INVALID_ARGUMENT")?;
    Ok(out)
}
