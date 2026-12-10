//// Cenote datum and redeemer types. See spec/cenote.md §4 and §5.

use aiken/crypto.{VerificationKeyHash}
use cardano/transaction.{OutputReference}

/// Where a raise stands.
pub type Status {
  Open
  Funded
  Cancelled
}

/// A raise: one per business offering, identified by `id`, held in the UTxO
/// that carries the raise's state token.
pub type Raise {
  id: ByteArray,
  business: VerificationKeyHash,
  /// Lovelace sought; also the cap.
  goal: Int,
  /// Lovelace per share. `goal % share_price == 0`.
  share_price: Int,
  /// POSIX time (ms) after which an unfilled raise can be refunded.
  deadline: Int,
  /// Hash of the offering terms and confidentiality agreement (32 bytes).
  terms_hash: ByteArray,
  /// Hash of the encrypted financial document bundle (32 bytes).
  docs_hash: ByteArray,
  /// Lovelace backed so far.
  raised: Int,
  status: Status,
  /// Payout rounds deposited so far.
  rounds: Int,
}

/// One round of revenue paid out to share holders.
pub type Payout {
  id: ByteArray,
  round: Int,
  /// Lovelace each round-`round` share can claim.
  per_share: Int,
}

/// A backer's signed acceptance of a raise's terms, and the business's answer.
pub type Agreement {
  id: ByteArray,
  backer: VerificationKeyHash,
  /// The backer's X25519 public key (32 bytes) for sealed boxes.
  backer_key: ByteArray,
  /// Must equal the raise's `terms_hash` when signed.
  terms_hash: ByteArray,
  /// The document key, sealed to `backer_key`, once the business approves.
  sealed_key: Option<ByteArray>,
}

/// Every datum the Cenote script holds.
pub type CenoteDatum {
  RaiseDatum(Raise)
  PayoutDatum(Payout)
  AgreementDatum(Agreement)
}

/// Spend redeemer.
pub type Action {
  /// Back an open raise with `shares` shares.
  Back { shares: Int }
  /// Business cancels an open raise before its deadline.
  Cancel
  /// Business takes a full raise (minus the protocol fee).
  Withdraw
  /// Burn `shares` round-0 shares of a failed or cancelled raise for a refund.
  Refund { shares: Int }
  /// Business deposits a payout of `per_share` lovelace per share.
  Deposit { per_share: Int }
  /// Claim a payout round with `shares` shares of that round.
  Claim { shares: Int }
  /// Business approves an agreement, sealing the document key to the backer.
  Approve { sealed_key: ByteArray }
  /// Backer closes their own agreement and takes back its min-ADA.
  CloseAgreement
}

/// Mint redeemer.
pub type MintAction {
  /// Create a raise; `seed` is the output reference the transaction spends.
  CreateRaise { seed: OutputReference }
  /// A backer signs a raise's terms.
  SignAgreement
  /// Minting or burning that a Cenote spend in the same transaction checks.
  Delegate
}
