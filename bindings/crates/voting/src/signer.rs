//! Delegation signing with the wallet's own authority.
//!
//! `zcash_voting`'s software signer receives the account index, network, seed
//! fingerprint, sighash and randomizer, and returns the SpendAuth signature;
//! the wallet keeps its keys. This signer uses the core's signer authority for
//! a bound account. Core keeps no seed, so the seed fingerprint cannot be
//! recomputed here; instead the authority must be bound to the account (which
//! checks the key covers the account's viewing key) and the request's account
//! and network must match.

use std::sync::Arc;

use zcash_voting::{
    delegate::DelegationSigningRequest,
    delegation_pipeline::{DelegationSigner, SpendAuthSigner},
    Network, VotingError,
};
use zcashjs_bindings_core::wallet::signer::{orchard_spend_auth, OrchardSpendAuth};

struct CoreSigner {
    authority: OrchardSpendAuth,
    network: Network,
}

impl SpendAuthSigner for CoreSigner {
    fn sign(&self, request: DelegationSigningRequest) -> Result<[u8; 64], VotingError> {
        if request.account_index != self.authority.account_index()
            || request.network != self.network
        {
            return Err(VotingError::InvalidInput {
                message: "delegation signing request is for another account or network".into(),
            });
        }
        self.authority
            .sign(request.alpha, &request.sighash)
            .map_err(|message| VotingError::InvalidInput { message })
    }
}

/// A delegation signer over core signer `token`, which must be bound to
/// `account_id` in wallet `generation`.
pub fn delegation_signer(
    token: u32,
    generation: u32,
    account_id: &str,
    network: &str,
) -> Result<DelegationSigner, String> {
    let authority = orchard_spend_auth(token, generation, account_id)?;
    let network = crate::session::network(network)?;
    Ok(DelegationSigner::Software(Arc::new(CoreSigner {
        authority,
        network,
    })))
}

/// Signs one request directly (tests and diagnostics).
pub fn sign_request(
    token: u32,
    generation: u32,
    account_id: &str,
    network: &str,
    request: DelegationSigningRequest,
) -> Result<[u8; 64], String> {
    let authority = orchard_spend_auth(token, generation, account_id)?;
    CoreSigner {
        authority,
        network: crate::session::network(network)?,
    }
    .sign(request)
    .map_err(|e| e.to_string())
}
