//! RFC 9449 DPoP key generation and ES256 proof signing backed by `ring`.
//!
//! Google's token endpoint requires raw 64-byte `R || S` ECDSA P-256
//! signatures (`ECDSA_P256_SHA256_FIXED_SIGNING`); ASN.1 DER signatures are
//! rejected.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ring::rand::SystemRandom;
use ring::signature::EcdsaKeyPair;
use ring::signature::KeyPair;
use ring::signature::ECDSA_P256_SHA256_FIXED_SIGNING;
use serde_json::json;
use serde_json::Map;

use super::pkce::base64url;
use super::types::DpopJwk;
use crate::base::error::EvotError;
use crate::base::error::Result;

/// AlgorithmIdentifier for `id-ecPublicKey` (1.2.840.10045.2.1) with
/// `prime256v1` (1.2.840.10045.3.1.7).
const P256_ALG_ID_DER: &[u8] = &[
    0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48,
    0xce, 0x3d, 0x03, 0x01, 0x07,
];

/// Generate a fresh P-256 key pair and export it as an RFC 7517 private JWK.
pub fn generate_dpop_key() -> Result<DpopJwk> {
    let rng = SystemRandom::new();
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
        .map_err(|_| EvotError::Conf("failed to generate DPoP P-256 key pair".into()))?;
    let key_pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng)
        .map_err(|_| EvotError::Conf("failed to parse generated DPoP key pair".into()))?;

    let pub_bytes = key_pair.public_key().as_ref();
    if pub_bytes.len() != 65 || pub_bytes[0] != 0x04 {
        return Err(EvotError::Conf(
            "unexpected P-256 uncompressed public key length".into(),
        ));
    }
    let d_bytes = extract_p256_scalar_from_pkcs8(pkcs8.as_ref())?;

    Ok(DpopJwk {
        kty: "EC".into(),
        crv: "P-256".into(),
        x: base64url(&pub_bytes[1..33]),
        y: base64url(&pub_bytes[33..65]),
        d: base64url(&d_bytes),
    })
}

/// Sign a DPoP proof JWT (`typ: "dpop+jwt"`, `alg: "ES256"`) for `htm` + `htu`.
pub fn create_dpop_proof(
    key: &DpopJwk,
    htm: &str,
    htu: &str,
    jti: &str,
    nonce: Option<&str>,
    iat: i64,
) -> Result<String> {
    if key.kty != "EC" || key.crv != "P-256" {
        return Err(EvotError::Conf("unsupported DPoP JWK key type".into()));
    }
    let rng = SystemRandom::new();
    let pkcs8_der = pkcs8_der_from_jwk(key)?;
    let key_pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &pkcs8_der, &rng)
        .map_err(|_| EvotError::Conf("invalid stored DPoP P-256 key".into()))?;

    let header = json!({
        "typ": "dpop+jwt",
        "alg": "ES256",
        "jwk": {
            "kty": key.kty,
            "crv": key.crv,
            "x": key.x,
            "y": key.y,
        }
    });

    let mut payload = Map::new();
    payload.insert("jti".into(), json!(jti));
    payload.insert("htm".into(), json!(htm));
    payload.insert("htu".into(), json!(htu));
    payload.insert("iat".into(), json!(iat));
    if let Some(nonce) = nonce {
        payload.insert("nonce".into(), json!(nonce));
    }

    let header_b64 = base64url(serde_json::to_string(&header)?.as_bytes());
    let payload_b64 = base64url(serde_json::to_string(&payload)?.as_bytes());
    let signing_input = format!("{header_b64}.{payload_b64}");

    let sig = key_pair
        .sign(&rng, signing_input.as_bytes())
        .map_err(|_| EvotError::Conf("failed to sign DPoP proof".into()))?;
    if sig.as_ref().len() != 64 {
        return Err(EvotError::Conf(
            "unexpected ES256 fixed signature length".into(),
        ));
    }

    Ok(format!("{signing_input}.{}", base64url(sig.as_ref())))
}

/// Encode a P-256 JWK as PKCS#8 v1 DER accepted by `ring::signature::EcdsaKeyPair::from_pkcs8`.
fn pkcs8_der_from_jwk(key: &DpopJwk) -> Result<Vec<u8>> {
    let d = decode_fixed_32(&key.d, "d")?;
    let x = decode_fixed_32(&key.x, "x")?;
    let y = decode_fixed_32(&key.y, "y")?;

    // Uncompressed SEC1 public point prefixed with 0x00 unused-bits byte for BIT STRING.
    let mut pub_bit_content = Vec::with_capacity(66);
    pub_bit_content.push(0x00);
    pub_bit_content.push(0x04);
    pub_bit_content.extend_from_slice(&x);
    pub_bit_content.extend_from_slice(&y);

    let mut pub_bit_string = Vec::new();
    push_der_tlv(0x03, &pub_bit_content, &mut pub_bit_string);

    let mut ec_priv_body = Vec::new();
    // INTEGER 1 (ecPrivkeyVer1)
    ec_priv_body.extend_from_slice(&[0x02, 0x01, 0x01]);
    // OCTET STRING (32-byte private key scalar d)
    push_der_tlv(0x04, &d, &mut ec_priv_body);
    // [1] EXPLICIT BIT STRING (publicKey)
    push_der_tlv(0xa1, &pub_bit_string, &mut ec_priv_body);

    let mut ec_priv_seq = Vec::new();
    push_der_tlv(0x30, &ec_priv_body, &mut ec_priv_seq);

    let mut pkcs8_body = Vec::new();
    // INTEGER 0 (v1 PrivateKeyInfo)
    pkcs8_body.extend_from_slice(&[0x02, 0x01, 0x00]);
    pkcs8_body.extend_from_slice(P256_ALG_ID_DER);
    push_der_tlv(0x04, &ec_priv_seq, &mut pkcs8_body);

    let mut pkcs8 = Vec::new();
    push_der_tlv(0x30, &pkcs8_body, &mut pkcs8);
    Ok(pkcs8)
}

fn decode_fixed_32(b64: &str, field: &str) -> Result<[u8; 32]> {
    let raw = URL_SAFE_NO_PAD
        .decode(b64)
        .map_err(|e| EvotError::Conf(format!("invalid base64url in DPoP JWK `{field}`: {e}")))?;
    if raw.len() != 32 {
        return Err(EvotError::Conf(format!(
            "invalid length for DPoP JWK `{field}`: expected 32 bytes, got {}",
            raw.len()
        )));
    }
    let mut out = [0u8; 32];
    out.copy_from_slice(&raw);
    Ok(out)
}

fn push_der_tlv(tag: u8, value: &[u8], out: &mut Vec<u8>) {
    out.push(tag);
    if value.len() < 128 {
        out.push(value.len() as u8);
    } else if value.len() <= 0xff {
        out.push(0x81);
        out.push(value.len() as u8);
    } else {
        out.push(0x82);
        out.push((value.len() >> 8) as u8);
        out.push((value.len() & 0xff) as u8);
    }
    out.extend_from_slice(value);
}

/// Extract the 32-byte P-256 private scalar `d` from a ring-generated PKCS#8 DER document.
fn extract_p256_scalar_from_pkcs8(der: &[u8]) -> Result<[u8; 32]> {
    let (tag, outer, _) = read_der_tlv(der)?;
    if tag != 0x30 {
        return Err(EvotError::Conf("PKCS#8 outer tag is not SEQUENCE".into()));
    }
    // 1. version INTEGER
    let (v_tag, _, rest) = read_der_tlv(outer)?;
    if v_tag != 0x02 {
        return Err(EvotError::Conf("PKCS#8 missing version INTEGER".into()));
    }
    // 2. algorithmIdentifier SEQUENCE
    let (alg_tag, _, rest) = read_der_tlv(rest)?;
    if alg_tag != 0x30 {
        return Err(EvotError::Conf("PKCS#8 missing AlgorithmIdentifier".into()));
    }
    // 3. privateKey OCTET STRING -> ECPrivateKey SEQUENCE
    let (pk_tag, ec_der, _) = read_der_tlv(rest)?;
    if pk_tag != 0x04 {
        return Err(EvotError::Conf(
            "PKCS#8 missing privateKey OCTET STRING".into(),
        ));
    }
    let (ec_tag, ec_body, _) = read_der_tlv(ec_der)?;
    if ec_tag != 0x30 {
        return Err(EvotError::Conf("ECPrivateKey is not SEQUENCE".into()));
    }
    // ECPrivateKey: INTEGER 1, OCTET STRING d
    let (ec_v_tag, _, rest) = read_der_tlv(ec_body)?;
    if ec_v_tag != 0x02 {
        return Err(EvotError::Conf("ECPrivateKey missing version".into()));
    }
    let (d_tag, d_slice, _) = read_der_tlv(rest)?;
    if d_tag != 0x04 || d_slice.is_empty() || d_slice.len() > 32 {
        return Err(EvotError::Conf(format!(
            "unexpected ECPrivateKey scalar length: {}",
            d_slice.len()
        )));
    }
    let mut d = [0u8; 32];
    let offset = 32 - d_slice.len();
    d[offset..].copy_from_slice(d_slice);
    Ok(d)
}

fn read_der_tlv(input: &[u8]) -> Result<(u8, &[u8], &[u8])> {
    if input.len() < 2 {
        return Err(EvotError::Conf("truncated DER input".into()));
    }
    let tag = input[0];
    let len_byte = input[1];
    let (len, header_len) = if len_byte < 128 {
        (len_byte as usize, 2)
    } else {
        let count = (len_byte & 0x7f) as usize;
        if count == 0 || count > 2 || input.len() < 2 + count {
            return Err(EvotError::Conf("unsupported DER length encoding".into()));
        }
        let mut len = 0usize;
        for &b in &input[2..2 + count] {
            len = (len << 8) | (b as usize);
        }
        (len, 2 + count)
    };
    if input.len() < header_len + len {
        return Err(EvotError::Conf("truncated DER value".into()));
    }
    Ok((
        tag,
        &input[header_len..header_len + len],
        &input[header_len + len..],
    ))
}
