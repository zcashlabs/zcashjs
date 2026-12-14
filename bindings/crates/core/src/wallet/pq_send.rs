//! Bonsai (ZIP 333 PQ transparent) payments and external-signer PCZT handoffs (#453).
//!
//! Every protocol step is upstream's, pinned at wallet-libraries d654dc9:
//! - `pq_transparent::payment::{Destination, propose}` quotes the payment and builds the v7
//!   transaction as a ZIP 374 PCZT v3 (header `PCZT\x03\x00\x00\x00`);
//! - `pczt::v3::Pczt::parse` rejects any other envelope version (v2, v4, ...) and any
//!   request for another network (`coin_type`), and refuses before NU8;
//! - `Pczt::sign_bonsai_by_origin` recomputes the network-bound sighash and refuses
//!   scope != 0 origins; `finalize` + `extract` verify every PQ input script.
//!
//! The seed only lives for one call: [`SeedPqSigner`] derives each signing key per request
//! and zeroizes it. Nothing here touches storage.
use pczt::v3::{BonsaiSigningError, Error as PcztError, Pczt};
use secrecy::{ExposeSecret, SecretVec};
use zakura_pq_keys::{
    PqKeyIndex, PqKeyPolicy, PqSignRequest, PqSigner, PqSignerError, SeedPqSigner,
};
use zcash_client_backend::pq_transparent::payment::{
    self, Destination, PaymentAmount, PaymentError, QuotedPayment, SelectedCoin,
};
use zcash_primitives::transaction::{Transaction, fees::zip317::FeeRule, pq::pczt::KeyTree};
use zcash_protocol::consensus::{BlockHeight, NetworkConstants, Parameters};

use super::accounts::{Failure, Result};

/// What a signer advertises for the PQ pool: only v7 transactions in PCZT v3, only after
/// NU8. The legacy v5/v6 + PCZT v2 capability in `signer.rs` is unchanged.
pub const PQ_TX_VERSION: u32 = 7;
pub const PQ_PCZT_VERSION: u32 = 3;

pub(crate) fn payment_failure(e: PaymentError) -> Failure {
    match e {
        PaymentError::Inactive => "UNSUPPORTED_POOL",
        PaymentError::InsufficientFunds => "INSUFFICIENT_FUNDS",
        PaymentError::InvalidOutput | PaymentError::UnsupportedAddressExpiry => "INVALID_ADDRESS",
        PaymentError::ChangeUnavailable
        | PaymentError::PqTransparentChangeRequired
        | PaymentError::IronwoodChangeRequired => "CHANGE_UNAVAILABLE",
        PaymentError::DuplicateInput
        | PaymentError::MixedInputs
        | PaymentError::InvalidInput
        | PaymentError::InvalidAmount => "INVALID_ARGUMENT",
        PaymentError::Build | PaymentError::Envelope(_) => "INVALID_PCZT",
    }
    .into()
}

pub(crate) fn pczt_failure(e: PcztError) -> Failure {
    match e {
        PcztError::InvalidVersion => "UNSUPPORTED_VERSION",
        PcztError::WrongNetwork => "NETWORK_MISMATCH",
        PcztError::Inactive => "UNSUPPORTED_POOL",
        PcztError::InvalidSignature => "SIGNATURE_INVALID",
        PcztError::Unfinalized => "NOT_FINALIZED",
        PcztError::UnsupportedKeyScope => "SIGNER_CAPABILITY_MISMATCH",
        _ => "INVALID_PCZT",
    }
    .into()
}

/// Resolves `encoded` to a destination this pool can pay. `None` means the address has a
/// payable shielded receiver, so the ordinary (Ironwood/Orchard) proposal path owns it.
pub fn destination<P: Parameters>(
    params: &P,
    target: BlockHeight,
    encoded: &str,
) -> Result<Option<Destination>> {
    Destination::from_payment_address(params, target, encoded).map_err(payment_failure)
}

/// Quotes a payment from already-selected coins (Bonsai, legacy, or Ironwood notes) to
/// `recipient`. This covers both paying TO a Bonsai receiver and spending FROM Bonsai coins.
pub fn quote<P: Parameters + Clone>(
    params: &P,
    target: BlockHeight,
    inputs: &[SelectedCoin],
    recipient: &Destination,
    amount: PaymentAmount,
    change: Option<&payment::Change>,
) -> Result<QuotedPayment> {
    payment::propose(
        params,
        target,
        inputs,
        recipient,
        amount,
        change,
        &FeeRule::standard(),
    )
    .map_err(payment_failure)
}

/// Decodes an external signer's (or our own) PCZT for this chain and target height.
/// Rejects any non-v3 envelope, any other network and any request before NU8.
pub fn import<P: Parameters>(bytes: &[u8], params: &P, target: BlockHeight) -> Result<Pczt> {
    Pczt::parse(bytes, params, target).map_err(pczt_failure)
}

/// Signs every PQ input whose origin belongs to `seed`, with a signer that exists only for
/// this call. Inputs of other seeds are left for their signers. Returns the signature count.
pub fn sign_with_seed<P: Parameters>(
    pczt: &mut Pczt,
    seed: &SecretVec<u8>,
    params: &P,
    target: BlockHeight,
) -> Result<usize> {
    let fingerprint = zip32::fingerprint::SeedFingerprint::from_seed(seed.expose_secret())
        .ok_or(Failure::from("INVALID_ARGUMENT"))?
        .to_bytes();
    let mut signer =
        SeedPqSigner::new(seed, params, target).map_err(|_| Failure::from("UNSUPPORTED_POOL"))?;
    let policy = PqKeyPolicy::first_slice();
    let before = signature_count(pczt);
    pczt.sign_bonsai_by_origin(&fingerprint, |request, origin| {
        // Only the first-slice single-key policy is derivable from the seed.
        if origin.scheme() != policy.scheme.code()
            || origin.mode() != policy.profile.code()
            || !matches!(origin.tree(), KeyTree::SingleKey { scope: 0 })
        {
            return Ok(None);
        }
        let account =
            zip32::AccountId::try_from(origin.account()).map_err(|_| PqSignerError::KeyMismatch)?;
        let index = PqKeyIndex::new(origin.index()).ok_or(PqSignerError::KeyMismatch)?;
        let key = signer.keygen_public(account, policy, index..index.saturating_add(1))?[0];
        // The origin must derive the very key the request is for.
        if request.public_key() != key.public_key.as_slice() {
            return Err(PqSignerError::KeyMismatch);
        }
        let mut signatures = signer.sign(&[PqSignRequest {
            origin: key.origin,
            message: request.digest().to_vec(),
            ctx: request.signing_context().into(),
        }])?;
        Ok(signatures.pop().map(|s| s.0))
    })
    .map_err(|e| match e {
        BonsaiSigningError::Proposal(e) => pczt_failure(e),
        BonsaiSigningError::Signing(_) => Failure::from("SIGNER_MISMATCH"),
    })?;
    Ok(signature_count(pczt) - before)
}

fn signature_count(pczt: &Pczt) -> usize {
    pczt.pq_transparent()
        .inputs()
        .iter()
        .map(|i| i.partial_signatures().len())
        .sum()
}

/// Combines the reviewed proposal with a signer's reply, then finalizes and extracts the
/// v7 transaction, verifying every PQ input script against the recomputed sighash. A reply
/// that changes any effect of the proposal fails to combine.
pub fn verify_and_extract<P: Parameters>(
    proposal: &[u8],
    signed: &[u8],
    params: &P,
    target: BlockHeight,
) -> Result<(Transaction, Vec<u8>)> {
    let proposal = import(proposal, params, target)?;
    let signed = import(signed, params, target)?;
    let tx = proposal
        .combine(signed)
        .and_then(Pczt::finalize)
        .and_then(|p| p.extract())
        .map_err(pczt_failure)?;
    let mut raw = Vec::new();
    tx.write(&mut raw)
        .map_err(|_| Failure::from("INVALID_PCZT"))?;
    Ok((tx, raw))
}

/// A Bonsai payment into Ironwood (#453) carries an Ironwood bundle that needs the ZIP 374
/// IO Finalizer (`bsk`, dummy-spend signatures) and the Prover before it can be extracted:
/// PQ signers (`SeedPqSigner`, `bonsai.sign`) only sign the PQ inputs, as upstream's own
/// shielding flow expects of the wallet. Proving after signing does not change any PQ
/// sighash. A reply that already extracts with a verifying proof is returned unchanged.
pub fn complete_ironwood<P: Parameters>(
    signed: &[u8],
    params: &P,
    target: BlockHeight,
) -> Result<Vec<u8>> {
    use orchard::circuit::VerifyingKey;
    let mut pczt = import(signed, params, target)?;
    if pczt.ironwood_outputs().map_err(pczt_failure)?.is_empty() {
        return Ok(signed.to_vec());
    }
    let ready = import(signed, params, target)?
        .finalize()
        .and_then(|p| p.extract())
        .ok()
        .and_then(|tx| {
            tx.ironwood_bundle().map(|b| {
                let vk = VerifyingKey::build(b.bundle_version().circuit_version());
                b.verify_proof(&vk).is_ok()
            })
        })
        .unwrap_or(false);
    if ready {
        return Ok(signed.to_vec());
    }
    pczt.finalize_io().map_err(pczt_failure)?;
    pczt.prove(ironwood_proving_key()?).map_err(pczt_failure)?;
    Ok(pczt.serialize())
}

/// The Ironwood (Orchard-protocol, post-NU6.3 circuit) proving key, built once per process.
///
/// It is the transaction builder's own process-wide key (#459): a second resident copy
/// (about 60 MiB) beside the one ordinary Ironwood sends build exhausted the 256 MiB
/// WebAssembly heap of a wallet runtime that had made a PQ payment, so its next ordinary
/// Ironwood proof trapped (out of memory in the proving multiexp).
pub(crate) fn ironwood_proving_key() -> Result<&'static orchard::circuit::ProvingKey> {
    zcash_primitives::transaction::builder::cached_orchard_proving_key(
        orchard::circuit::OrchardCircuitVersion::PostNu6_3,
    )
    .map_err(|_| Failure::from("ROLE_PRECONDITION"))
}

/// The capability a PQ signer advertises: v7/PCZT v3, for this network, only once NU8 is
/// active at `target`.
pub fn capability<P: Parameters>(params: &P, target: BlockHeight) -> serde_json::Value {
    let active = params.is_nu_active(zcash_protocol::consensus::NetworkUpgrade::Nu8, target);
    serde_json::json!({
        "pool": "bonsai",
        "coinType": params.network_type().coin_type(),
        "txVersions": if active { vec![PQ_TX_VERSION] } else { vec![] },
        "pcztVersions": if active { vec![PQ_PCZT_VERSION] } else { vec![] },
    })
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    /// PQ proving and ordinary Ironwood sends share one resident proving key: the
    /// builder's process-wide cache, which ordinary sends at NU8 (post-NU6.3 circuit) use.
    /// A second ~60 MiB copy exhausted the WebAssembly heap of a runtime that made a PQ
    /// payment before an ordinary Ironwood send (#459).
    #[test]
    fn pq_proving_reuses_the_builders_proving_key() {
        let ordinary = zcash_primitives::transaction::builder::cached_orchard_proving_key(
            orchard::circuit::OrchardCircuitVersion::PostNu6_3,
        )
        .unwrap();
        assert!(std::ptr::eq(ironwood_proving_key().unwrap(), ordinary));
    }
    use zcash_client_backend::pq_transparent::PqTransparentReceiver;
    use zcash_primitives::transaction::{pq::pczt::KeyOrigin, v7::PqTxOut};
    use zcash_protocol::{
        consensus::{NetworkType, NetworkUpgrade},
        value::Zatoshis,
    };
    use zcash_transparent::{bundle::OutPoint, pq::ParameterSet};

    const PHRASE: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

    pub(crate) fn regtest() -> crate::Document {
        crate::Document::parse(br#"{"encoding":"regtest","Overwinter":1,"Sapling":1,"Blossom":1,"Heartwood":1,"Canopy":1,"Nu5":1,"Nu6":1,"Nu6_1":1,"Nu6_2":1,"Nu6_3":1,"Nu7":1,"Nu8":5}"#).unwrap()
    }

    fn code<T>(r: Result<T>) -> String {
        match r {
            Ok(_) => "OK".into(),
            Err(e) => e.0,
        }
    }

    pub(crate) fn seed() -> SecretVec<u8> {
        super::super::pq_address::seed_from_mnemonic(
            SecretVec::new(PHRASE.into()),
            SecretVec::new(vec![]),
        )
        .unwrap()
    }

    pub(crate) const TARGET: u32 = 10;

    /// A synthetic funded Bonsai coin at key `index` of `seed`'s account 0, as the wallet's
    /// selector would hand it to `payment::propose` (same origin shape as upstream's
    /// `selection::key_origin`).
    pub(crate) fn bonsai_coin(
        seed: &SecretVec<u8>,
        index: u32,
        value: u64,
    ) -> (SelectedCoin, PqTransparentReceiver) {
        let net = regtest();
        let policy = PqKeyPolicy::first_slice();
        let mut signer = SeedPqSigner::new(seed, &net, TARGET.into()).unwrap();
        let i = PqKeyIndex::new(index).unwrap();
        let record = signer
            .keygen_public(zip32::AccountId::ZERO, policy, i..i.saturating_add(1))
            .unwrap()[0];
        let receiver =
            PqTransparentReceiver::from_provisioned_key(&net, &record, TARGET.into()).unwrap();
        let fingerprint = zip32::fingerprint::SeedFingerprint::from_seed(seed.expose_secret())
            .unwrap()
            .to_bytes();
        let coin = SelectedCoin::PqTransparent {
            outpoint: OutPoint::new([index as u8 + 1; 32], 0),
            coin: PqTxOut::new(
                Zatoshis::const_from_u64(value),
                ParameterSet::Bonsai,
                *receiver.commitment(),
            ),
            public_key: record.public_key,
            origin: KeyOrigin::new(
                fingerprint,
                net.coin_type(),
                0,
                KeyTree::SingleKey { scope: 0 },
                index,
                policy.scheme.code(),
                policy.profile.code(),
            ),
        };
        (coin, receiver)
    }

    pub(crate) fn legacy_recipient() -> Destination {
        Destination::Legacy {
            network: NetworkType::Regtest,
            address: zcash_transparent::address::TransparentAddress::PublicKeyHash([7; 20]),
        }
    }

    #[test]
    fn spends_bonsai_coins_end_to_end_with_a_transient_seed_signer() {
        let net = regtest();
        let seed = seed();
        let (coin, own) = bonsai_coin(&seed, 0, 5_000_000);
        let quote = quote(
            &net,
            TARGET.into(),
            &[coin],
            &legacy_recipient(),
            PaymentAmount::Exact(Zatoshis::const_from_u64(1_000_000)),
            None,
        )
        .unwrap();
        assert!(quote.change_value.is_positive());
        let proposal = quote.pczt.serialize();
        assert_eq!(&proposal[..8], b"PCZT\x03\x00\x00\x00");
        // Change returns to the spent Bonsai key (upstream policy).
        let parsed = import(&proposal, &net, TARGET.into()).unwrap();
        assert_eq!(parsed.global().tx_version(), PQ_TX_VERSION);
        assert_eq!(
            parsed
                .pq_transparent()
                .outputs()
                .last()
                .unwrap()
                .txout()
                .commitment(),
            own.commitment()
        );

        let mut signing = parsed;
        assert_eq!(
            sign_with_seed(&mut signing, &seed, &net, TARGET.into()).unwrap(),
            1
        );
        let (tx, raw) =
            verify_and_extract(&proposal, &signing.serialize(), &net, TARGET.into()).unwrap();
        assert!(!raw.is_empty());
        assert_eq!(tx.pq_parts().unwrap().outputs().len(), 1);

        // An unsigned reply never extracts.
        assert_eq!(
            verify_and_extract(&proposal, &proposal, &net, TARGET.into())
                .unwrap_err()
                .0,
            "NOT_FINALIZED"
        );
    }

    #[test]
    fn a_different_seed_signs_nothing() {
        let net = regtest();
        let (coin, _) = bonsai_coin(&seed(), 0, 5_000_000);
        let quote = quote(
            &net,
            TARGET.into(),
            &[coin],
            &legacy_recipient(),
            PaymentAmount::Max,
            None,
        )
        .unwrap();
        let other = SecretVec::new(vec![9u8; 32]);
        let mut pczt = quote.pczt;
        assert_eq!(
            sign_with_seed(&mut pczt, &other, &net, TARGET.into()).unwrap(),
            0
        );
    }

    #[test]
    fn pays_to_a_bonsai_receiver() {
        let net = regtest();
        let seed = seed();
        let (coin, _) = bonsai_coin(&seed, 0, 5_000_000);
        let (_, to) = bonsai_coin(&SecretVec::new(vec![3u8; 32]), 0, 1);
        let to = destination(&net, TARGET.into(), &to.address())
            .unwrap()
            .unwrap();
        assert!(matches!(to, Destination::PqTransparent(_)));
        let q = quote(&net, TARGET.into(), &[coin], &to, PaymentAmount::Max, None).unwrap();
        assert_eq!(q.change_value, Zatoshis::ZERO);
        let mut pczt = q.pczt;
        assert_eq!(
            sign_with_seed(&mut pczt, &seed, &net, TARGET.into()).unwrap(),
            1
        );
    }

    #[test]
    fn handoff_rejects_other_versions_networks_and_pre_nu8() {
        let net = regtest();
        let (coin, _) = bonsai_coin(&seed(), 0, 5_000_000);
        let bytes = quote(
            &net,
            TARGET.into(),
            &[coin],
            &legacy_recipient(),
            PaymentAmount::Max,
            None,
        )
        .unwrap()
        .pczt
        .serialize();
        for v in [2u8, 4] {
            let mut other = bytes.clone();
            other[4] = v;
            assert_eq!(
                code(import(&other, &net, TARGET.into())),
                "UNSUPPORTED_VERSION"
            );
        }
        // Wrong network: a mainnet request (coin_type 133) is refused. Testnet and Regtest
        // share coin_type 1 and PCZT v3 carries no genesis hash, so upstream cannot tell
        // those two apart; the testnet case is pinned so a fix upstream is noticed.
        assert_eq!(
            code(import(&bytes, &crate::Document::parse(br#"{"encoding":"main","Overwinter":1,"Sapling":1,"Blossom":1,"Heartwood":1,"Canopy":1,"Nu5":1,"Nu6":1,"Nu6_1":1,"Nu6_2":1,"Nu6_3":1,"Nu7":1,"Nu8":5}"#).unwrap(), TARGET.into())),
            "NETWORK_MISMATCH"
        );
        assert_eq!(
            code(import(&bytes, &crate::Document::parse(br#"{"encoding":"test","Overwinter":1,"Sapling":1,"Blossom":1,"Heartwood":1,"Canopy":1,"Nu5":1,"Nu6":1,"Nu6_1":1,"Nu6_2":1,"Nu6_3":1,"Nu7":1,"Nu8":5}"#).unwrap(), TARGET.into())),
            "OK"
        );
        assert_eq!(code(import(&bytes, &net, 4.into())), "UNSUPPORTED_POOL");
        assert!(matches!(
            Pczt::parse_on_device(&bytes, NetworkType::Main),
            Err(PcztError::WrongNetwork)
        ));
    }

    #[test]
    fn capability_is_v7_pczt_v3_only_under_nu8() {
        let net = regtest();
        assert!(!net.is_nu_active(NetworkUpgrade::Nu8, 4.into()));
        let before = capability(&net, 4.into());
        assert_eq!(before["txVersions"], serde_json::json!([]));
        let after = capability(&net, TARGET.into());
        assert_eq!(after["txVersions"], serde_json::json!([7]));
        assert_eq!(after["pcztVersions"], serde_json::json!([3]));
    }

    /// The whole send runs beside an open wallet database without writing a spending
    /// secret to it. Reservation through upstream's `reserve_pq_transparent_payment` needs
    /// completed PQ discovery, which only `sync_pq_transparent_account` (an indexer client)
    /// records: there is no public store helper to inject a funded Bonsai receipt.
    #[test]
    fn no_spending_secret_reaches_the_database() {
        use zakura_pq_keys::{PqKeyOrigin, PqKeyScope};
        use zcash_client_backend::data_api::{AccountBirthday, WalletWrite, chain::ChainState};
        use zcash_client_sqlite::{
            WalletDb,
            error::{PqTransparentWalletError, SqliteClientError},
            wallet::init::WalletMigrator,
        };
        use zcash_primitives::block::BlockHash;
        let doc = crate::Document::parse(br#"{"encoding":"regtest","Overwinter":1,"Sapling":1,"Blossom":1,"Heartwood":1,"Canopy":1,"Nu5":1,"Nu6":1,"Nu6_1":1,"Nu6_2":1,"Nu6_3":1,"Nu7":1,"Nu8":5}"#).unwrap();
        let path = std::env::temp_dir().join(format!("pq-send-{}.sqlite", uuid::Uuid::new_v4()));
        let seed = seed();
        let mut db = WalletDb::for_path(
            &path,
            doc.clone(),
            super::super::HostClock,
            rand_core::UnwrapErr(getrandom::SysRng),
        )
        .unwrap();
        WalletMigrator::new().init_or_migrate(&mut db).unwrap();
        let birthday =
            AccountBirthday::from_parts(ChainState::empty(1.into(), BlockHash([0; 32])), None);
        let (account, _) = db
            .create_account_from_new_seed("pq", &seed, &birthday, None)
            .unwrap();
        db.update_chain_tip((TARGET - 1).into()).unwrap();
        super::super::pq_address::issue(&mut db, account, &seed, false).unwrap();

        let net = regtest();
        let (coin, _) = bonsai_coin(&seed, 0, 5_000_000);
        let q = quote(
            &net,
            TARGET.into(),
            &[coin],
            &legacy_recipient(),
            PaymentAmount::Max,
            None,
        )
        .unwrap();
        let proposal = q.pczt.serialize();
        let reserved = db.reserve_pq_transparent_payment(account, &q.pczt);
        assert!(
            matches!(
                reserved,
                Err(SqliteClientError::PqTransparent(
                    PqTransparentWalletError::DiscoveryIncomplete
                ))
            ),
            "{reserved:?}"
        );
        let mut signing = q.pczt;
        sign_with_seed(&mut signing, &seed, &doc, TARGET.into()).unwrap();
        verify_and_extract(&proposal, &signing.serialize(), &doc, TARGET.into()).unwrap();
        drop(db);

        let bytes = std::fs::read(&path).unwrap();
        let contains = |needle: &[u8]| bytes.windows(needle.len()).any(|w| w == needle);
        let material = zakura_pq_keys::derive_pq_key_material(
            &seed,
            &PqKeyOrigin {
                account: zip32::AccountId::ZERO,
                network: NetworkType::Regtest,
                policy: PqKeyPolicy::first_slice(),
                scope: PqKeyScope::External,
                index: PqKeyIndex::ZERO,
            },
        )
        .unwrap();
        assert!(!contains(material.expose_secret()));
        assert!(!contains(&seed.expose_secret()[..32]));
        assert!(!contains(&seed.expose_secret()[32..]));
        assert!(!contains(PHRASE.as_bytes()));
        std::fs::remove_file(&path).ok();
    }
}

