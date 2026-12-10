//// Cenote helpers: identifiers, token names, time bounds and output checks.

use aiken/cbor
use aiken/collection/dict.{Dict}
use aiken/collection/list
use aiken/crypto.{blake2b_224}
use aiken/interval.{Finite}
use aiken/primitive/bytearray
use cardano/address.{Address, Script}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, ValidityRange,
}
use cenote/types.{CenoteDatum}

// ------------------------------ identifiers ----------------------------------

/// A raise's id: the hash of the output reference its creation spends.
pub fn raise_id(seed: OutputReference) -> ByteArray {
  blake2b_224(cbor.serialise(seed))
}

/// Tag byte "S": the raise state token.
pub fn state_name(id: ByteArray) -> AssetName {
  bytearray.push(id, 0x53)
}

/// Tag byte "H" plus the round: a share token valid for payout round `round`.
pub fn share_name(id: ByteArray, round: Int) -> AssetName {
  bytearray.concat(
    bytearray.push(id, 0x48),
    bytearray.from_int_big_endian(round, 2),
  )
}

/// Tag byte "P" plus the round: the token marking a genuine payout UTxO.
pub fn payout_name(id: ByteArray, round: Int) -> AssetName {
  bytearray.concat(
    bytearray.push(id, 0x50),
    bytearray.from_int_big_endian(round, 2),
  )
}

/// Tag byte "A": the token marking a genuine agreement UTxO.
pub fn agreement_name(id: ByteArray) -> AssetName {
  bytearray.push(id, 0x41)
}

/// Tag byte "B": the token marking a genuine backing UTxO.
pub fn backing_name(id: ByteArray) -> AssetName {
  bytearray.push(id, 0x42)
}

// --------------------------------- time --------------------------------------

/// The whole validity range ends strictly before `t`.
pub fn ends_before(range: ValidityRange, t: Int) -> Bool {
  when range.upper_bound.bound_type is {
    Finite(upper) ->
      if range.upper_bound.is_inclusive {
        upper < t
      } else {
        upper <= t
      }
    _ -> False
  }
}

/// The whole validity range starts strictly after `t`.
pub fn starts_after(range: ValidityRange, t: Int) -> Bool {
  when range.lower_bound.bound_type is {
    Finite(lower) ->
      if range.lower_bound.is_inclusive {
        lower > t
      } else {
        lower >= t
      }
    _ -> False
  }
}

/// The validity range's finite lower bound (its earliest time).
pub fn lower_bound(range: ValidityRange) -> Int {
  expect Finite(lower) = range.lower_bound.bound_type
  lower
}

/// The validity range's finite upper bound (its latest time).
pub fn upper_bound(range: ValidityRange) -> Int {
  expect Finite(upper) = range.upper_bound.bound_type
  upper
}

// ------------------------------- addresses -----------------------------------

/// The one address every Cenote UTxO lives at: the script, no stake part.
pub fn cenote_address(policy: PolicyId) -> Address {
  Address { payment_credential: Script(policy), stake_credential: None }
}

/// How many of the transaction's inputs the Cenote script locks.
pub fn script_input_count(inputs: List<Input>, policy: PolicyId) -> Int {
  list.count(
    inputs,
    fn(input) { input.output.address.payment_credential == Script(policy) },
  )
}

/// Outputs sent to the Cenote address.
pub fn outputs_at(outputs: List<Output>, policy: PolicyId) -> List<Output> {
  let own = cenote_address(policy)
  list.filter(outputs, fn(output) { output.address == own })
}

/// The Cenote datum of an output: inline, well formed, no reference script.
pub fn cenote_datum(output: Output) -> CenoteDatum {
  expect None = output.reference_script
  expect InlineDatum(data) = output.datum
  expect datum: CenoteDatum = data
  datum
}

// --------------------------------- value -------------------------------------

/// The value holds exactly one token besides ADA: `name` under `policy`.
pub fn holds_only(value: Assets, policy: PolicyId, name: AssetName) -> Bool {
  assets.without_lovelace(value) == assets.from_asset(policy, name, 1)
}

/// Exactly these quantities of the policy's tokens are minted (negative:
/// burned), and nothing else under the policy.
pub fn mints_exactly(
  tx: Transaction,
  policy: PolicyId,
  expected: Dict<AssetName, Int>,
) -> Bool {
  assets.tokens(tx.mint, policy) == expected
}

/// A one-entry mint expectation.
pub fn one(name: AssetName, quantity: Int) -> Dict<AssetName, Int> {
  dict.empty |> dict.insert(name, quantity)
}

/// No tokens of the policy are minted or burned.
pub fn none() -> Dict<AssetName, Int> {
  dict.empty
}

/// The transaction is signed by `key`.
pub fn signed_by(tx: Transaction, key: ByteArray) -> Bool {
  list.has(tx.extra_signatories, key)
}
