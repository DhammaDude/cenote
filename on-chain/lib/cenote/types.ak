//// Cenote datum and redeemer types. See spec/cenote.md §4 and §5.

use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Address}
use cardano/transaction.{OutputReference}

/// Where a raise stands.
pub type Status {
  /// Taking backings.
  Open
  /// Locked: its minimum target was shown on chain before the deadline. No
  /// new backings; existing backings are settled to the business.
  Funded
  /// Cancelled by the business before it was locked; backings are refunded.
  Cancelled
}

/// A raise: one per business offering, identified by `id`, held in the UTxO
/// that carries the raise's state token. Backings are separate UTxOs (see
/// `Backing`), so the raise itself changes only when it is locked, cancelled,
/// settled or paid out from.
pub type Raise {
  id: ByteArray,
  business: VerificationKeyHash,
  /// Where settled backings are paid (minus the protocol and relay fees).
  business_address: Address,
  /// Lovelace sought; also the cap (no backings once the raise is locked).
  goal: Int,
  /// Lovelace that must be backed before the deadline for the raise to lock.
  /// `0 < min_target <= goal`, a whole number of shares.
  min_target: Int,
  /// Lovelace per share. `goal % share_price == 0`.
  share_price: Int,
  /// POSIX time (ms): the raise must be locked before it, or it is refunded.
  deadline: Int,
  /// Hash of the offering terms and confidentiality agreement (32 bytes).
  terms_hash: ByteArray,
  /// Hash of the encrypted financial document bundle (32 bytes).
  docs_hash: ByteArray,
  /// Lovelace settled to the business so far (shares issued x share price).
  raised: Int,
  status: Status,
  /// Payout rounds deposited so far.
  rounds: Int,
  /// Lovelace the terms say each share is owed in total (a loan: principal
  /// plus scheduled interest; a capped revenue share: the cap). 0 means no
  /// total is set (an uncapped revenue share). Fixed at creation.
  owed_per_share: Int,
  /// Lovelace deposited per share so far, over all rounds. A raise with
  ///  is repaid once this reaches it; deposits never take
  /// it past.
  paid_per_share: Int,
}

/// One backer's backing of a raise: its own UTxO, holding the backed lovelace
/// (`shares x share_price`) plus a deposit returned with it, and the backing
/// token. Many backings can be made at once without touching the raise.
pub type Backing {
  id: ByteArray,
  /// Where the shares (on settlement) or the money (on refund) go. Its
  /// payment key signs a cancellation.
  backer: Address,
  shares: Int,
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
  BackingDatum(Backing)
}

/// Spend redeemer.
pub type Action {
  /// Anyone locks an open raise before its deadline by showing, as reference
  /// inputs, genuine backings that add up to its minimum target.
  Lock
  /// Business cancels an open raise; its backings can then be refunded.
  Cancel
  /// Anyone settles backings of a locked raise: each backer gets their shares,
  /// the business the money (minus the protocol and relay fees).
  Settle
  /// Anyone refunds backings of a cancelled raise, or of one that was not
  /// locked by its deadline, in full to each backer.
  Refund
  /// A backer takes back their own backing while the raise is still open.
  CancelBacking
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
  /// Back an open raise: a new backing UTxO with its backing token.
  Back
  /// A backer signs a raise's terms.
  SignAgreement
  /// Minting or burning that a Cenote spend in the same transaction checks.
  Delegate
}
