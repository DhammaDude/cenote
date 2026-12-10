//// Cenote: community investment crowdfunding. One multi-validator: its hash is
//// the policy of every Cenote token and the payment credential of the one
//// Cenote address. See spec/cenote.md.
////
//// Backings are their own UTxOs (the pattern of Hearth v10's pledges), so any
//// number of backers can back a raise in the same block. A raise is locked
//// once backings adding up to its minimum target are shown on chain before the
//// deadline; then anyone (normally the relayer) settles the backings: shares
//// to each backer, money to the business. A raise that is cancelled, or not
//// locked by its deadline, has its backings refunded in full.

use aiken/collection/dict
use aiken/collection/list
use aiken/primitive/bytearray
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{AssetName, PolicyId, lovelace_of, quantity_of}
use cardano/transaction.{Input, Output, OutputReference, Transaction}
use cenote/types.{
  Action, Agreement, AgreementDatum, Approve, Back, Backing, BackingDatum,
  Cancel, CancelBacking, Cancelled, Claim, CloseAgreement, CreateRaise, Delegate,
  Deposit, Funded, Lock, MintAction, Open, Payout, PayoutDatum, Raise,
  RaiseDatum, Refund, Settle, SignAgreement,
}
use cenote/utils.{
  agreement_name, backing_name, cenote_address, cenote_datum, ends_before,
  holds_only, lower_bound, mints_exactly, none, one, outputs_at, payout_name,
  raise_id, script_input_count, share_name, signed_by, starts_after, state_name,
  upper_bound,
}
use protocol_settings

/// The relayer's share of a settlement, in basis points (Hearth's 0.25%),
/// paid from the business's side, with Hearth's floor of 1 ADA so a small
/// settlement still covers its transaction fee. Refunds carry no relay fee.
pub const relay_bps = 25

pub const relay_min = 1_000_000

/// The smallest deposit a backing carries on top of its backed lovelace, so
/// the share tokens it settles into can be sent with their own min-ADA. It is
/// returned to the backer with the shares or the refund.
pub const backing_deposit = 2_000_000

validator cenote(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  fee_bps: Int,
  fee_address: Address,
  min_duration: Int,
  max_duration: Int,
) {
  mint(redeemer: MintAction, policy: PolicyId, tx: Transaction) {
    when redeemer is {
      CreateRaise { seed } ->
        create_raise(
          tx,
          policy,
          seed,
          min_duration,
          max_duration,
          is_paused(tx, settings_policy, settings_token_name),
        )
      Back ->
        back(tx, policy, is_paused(tx, settings_policy, settings_token_name))
      SignAgreement -> sign_agreement(tx, policy)
      // Any other minting or burning rides on a Cenote spend, whose handler
      // checks the exact quantities.
      Delegate -> script_input_count(tx.inputs, policy) >= 1
    }
  }

  spend(
    datum: Option<types.CenoteDatum>,
    action: Action,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    expect Some(own_input) = transaction.find_input(tx.inputs, own_ref)
    expect Script(policy) = own_input.output.address.payment_credential
    // Only genuine UTxOs at the canonical address.
    expect own_input.output.address == cenote_address(policy)
    let alone = fn() { script_input_count(tx.inputs, policy) == 1 }
    let paused = fn() { is_paused(tx, settings_policy, settings_token_name) }
    when datum is {
      RaiseDatum(raise) -> {
        expect
          quantity_of(own_input.output.value, policy, state_name(raise.id)) == 1
        when action is {
          Lock -> alone() && lock(tx, policy, own_input, raise)
          Cancel -> alone() && cancel(tx, policy, own_input, raise)
          Settle -> settle(tx, policy, own_input, raise, fee_bps, fee_address)
          Refund -> refund(tx, policy, own_input, raise)
          Deposit { per_share } ->
            alone() && deposit(
              tx,
              policy,
              own_input,
              raise,
              per_share,
              paused(),
            )
          _ -> fail @"action does not apply to a raise"
        }
      }
      BackingDatum(backing) -> {
        expect
          quantity_of(own_input.output.value, policy, backing_name(backing.id)) == 1
        when action is {
          CancelBacking -> alone() && cancel_backing(tx, policy, backing)
          // Settle and Refund are checked, for every backing at once, by the
          // spend of the raise itself, which must be in this transaction.
          Settle |
          Refund -> spends_raise(tx, policy, backing.id)
          _ -> fail @"action does not apply to a backing"
        }
      }
      PayoutDatum(payout) -> {
        expect
          quantity_of(
            own_input.output.value,
            policy,
            payout_name(payout.id, payout.round),
          ) == 1
        when action is {
          Claim { shares } ->
            alone() && claim(tx, policy, own_input, payout, shares)
          _ -> fail @"action does not apply to a payout"
        }
      }
      AgreementDatum(agreement) -> {
        expect
          quantity_of(
            own_input.output.value,
            policy,
            agreement_name(agreement.id),
          ) == 1
        when action is {
          Approve { sealed_key } ->
            alone() && approve(tx, policy, own_input, agreement, sealed_key)
          CloseAgreement -> alone() && close_agreement(tx, policy, agreement)
          _ -> fail @"action does not apply to an agreement"
        }
      }
    }
  }

  else(_) {
    fail
  }
}

// ------------------------------- settings ------------------------------------

fn is_paused(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Bool {
  protocol_settings.read(tx, settings_policy, settings_token_name).pause_protocol
}

// ------------------------------- helpers -------------------------------------

fn max(a: Int, b: Int) -> Int {
  if a > b {
    a
  } else {
    b
  }
}

/// The single output going back to the Cenote address.
fn single_continuation(tx: Transaction, policy: PolicyId) -> Output {
  expect [continuation] = outputs_at(tx.outputs, policy)
  continuation
}

fn continuing_raise(output: Output) -> Raise {
  expect RaiseDatum(raise) = cenote_datum(output)
  raise
}

/// A genuine Cenote UTxO carrying the token `name`.
fn carries(input: Input, policy: PolicyId, name: AssetName) -> Bool {
  input.output.address == cenote_address(policy) && quantity_of(
    input.output.value,
    policy,
    name,
  ) == 1
}

/// The raise `id`, read from a reference input carrying its state token.
fn referenced_raise(tx: Transaction, policy: PolicyId, id: ByteArray) -> Raise {
  expect Some(input) = list.find(
    tx.reference_inputs,
    fn(input) { carries(input, policy, state_name(id)) },
  )
  expect RaiseDatum(raise) = cenote_datum(input.output)
  raise
}

/// The raise `id` is spent in this transaction.
fn spends_raise(tx: Transaction, policy: PolicyId, id: ByteArray) -> Bool {
  list.any(tx.inputs, fn(input) { carries(input, policy, state_name(id)) })
}

/// The genuine backings of raise `id` among `inputs`, in their order, each
/// with its datum.
fn backings_of(
  inputs: List<Input>,
  policy: PolicyId,
  id: ByteArray,
) -> List<(Input, Backing)> {
  list.filter_map(
    inputs,
    fn(input) {
      if carries(input, policy, backing_name(id)) {
        expect BackingDatum(backing) = cenote_datum(input.output)
        expect backing.id == id
        Some((input, backing))
      } else {
        None
      }
    },
  )
}

/// Every pair of a backing and the output at the same position meets `paid`.
/// Outputs are matched by position, so one output can never pay two backings.
fn pays_in_order(
  backings: List<(Input, Backing)>,
  outputs: List<Output>,
  paid: fn(Input, Backing, Output) -> Bool,
) -> Bool {
  when backings is {
    [] -> True
    [(input, backing), ..rest] -> {
      expect [output, ..more] = outputs
      paid(input, backing, output) && pays_in_order(rest, more, paid)
    }
  }
}

fn sum_shares(backings: List<(Input, Backing)>) -> Int {
  list.foldl(backings, 0, fn(pair, total) { total + pair.2nd.shares })
}

/// The address pays to a key (so a wallet can spend what is sent to it).
fn key_address(address: Address) -> Bool {
  when address.payment_credential is {
    VerificationKey(_) -> True
    _ -> False
  }
}

// -------------------------------- create -------------------------------------

fn create_raise(
  tx: Transaction,
  policy: PolicyId,
  seed: OutputReference,
  min_duration: Int,
  max_duration: Int,
  paused: Bool,
) -> Bool {
  let id = raise_id(seed)
  expect Some(_) = transaction.find_input(tx.inputs, seed)
  expect [output] = outputs_at(tx.outputs, policy)
  expect RaiseDatum(raise) = cenote_datum(output)
  and {
    !paused,
    mints_exactly(tx, policy, one(state_name(id), 1)),
    holds_only(output.value, policy, state_name(id)),
    raise.id == id,
    raise.goal > 0,
    raise.share_price > 0,
    raise.goal % raise.share_price == 0,
    raise.goal / raise.share_price <= 1_000_000_000,
    raise.min_target > 0,
    raise.min_target <= raise.goal,
    raise.min_target % raise.share_price == 0,
    key_address(raise.business_address),
    bytearray.length(raise.terms_hash) == 32,
    bytearray.length(raise.docs_hash) == 32,
    bytearray.length(raise.business) == 28,
    raise.raised == 0,
    raise.status == Open,
    raise.rounds == 0,
    // Nothing owed, or at least the share price back.
    raise.owed_per_share == 0 || raise.owed_per_share >= raise.share_price,
    raise.paid_per_share == 0,
    // Open for between min_duration and max_duration from now.
    raise.deadline - upper_bound(tx.validity_range) >= min_duration,
    raise.deadline - lower_bound(tx.validity_range) <= max_duration,
    signed_by(tx, raise.business),
  }
}

// -------------------------------- backing ------------------------------------

fn back(tx: Transaction, policy: PolicyId, paused: Bool) -> Bool {
  expect [output] = outputs_at(tx.outputs, policy)
  expect BackingDatum(backing) = cenote_datum(output)
  let raise = referenced_raise(tx, policy, backing.id)
  let amount = backing.shares * raise.share_price
  and {
    !paused,
    script_input_count(tx.inputs, policy) == 0,
    raise.status == Open,
    ends_before(tx.validity_range, raise.deadline),
    backing.shares > 0,
    amount <= raise.goal,
    key_address(backing.backer),
    holds_only(output.value, policy, backing_name(backing.id)),
    lovelace_of(output.value) >= amount + backing_deposit,
    mints_exactly(tx, policy, one(backing_name(backing.id), 1)),
  }
}

fn cancel_backing(tx: Transaction, policy: PolicyId, backing: Backing) -> Bool {
  let raise = referenced_raise(tx, policy, backing.id)
  expect VerificationKey(key) = backing.backer.payment_credential
  and {
    // Free to leave until the raise is locked (or cancelled, when it is
    // refunded instead).
    raise.status == Open,
    signed_by(tx, key),
    outputs_at(tx.outputs, policy) == [],
    mints_exactly(tx, policy, one(backing_name(backing.id), -1)),
  }
}

// --------------------------------- raise -------------------------------------

fn lock(
  tx: Transaction,
  policy: PolicyId,
  own_input: Input,
  raise: Raise,
) -> Bool {
  let shown = backings_of(tx.reference_inputs, policy, raise.id)
  let continuation = single_continuation(tx, policy)
  and {
    raise.status == Open,
    ends_before(tx.validity_range, raise.deadline),
    sum_shares(shown) * raise.share_price >= raise.min_target,
    continuing_raise(continuation) == Raise { ..raise, status: Funded },
    continuation.value == own_input.output.value,
    mints_exactly(tx, policy, none()),
  }
}

fn cancel(
  tx: Transaction,
  policy: PolicyId,
  own_input: Input,
  raise: Raise,
) -> Bool {
  let continuation = single_continuation(tx, policy)
  and {
    raise.status == Open,
    signed_by(tx, raise.business),
    continuing_raise(continuation) == Raise { ..raise, status: Cancelled },
    continuation.value == own_input.output.value,
    mints_exactly(tx, policy, none()),
  }
}

/// Settle backings of a locked raise. Outputs, in order: the raise continuing,
/// then one output per backing (in input order) paying that backer their
/// shares and deposit, then anything else, which must include the business's
/// payment and the protocol fee.
fn settle(
  tx: Transaction,
  policy: PolicyId,
  own_input: Input,
  raise: Raise,
  fee_bps: Int,
  fee_address: Address,
) -> Bool {
  let backings = backings_of(tx.inputs, policy, raise.id)
  let count = list.length(backings)
  let shares = sum_shares(backings)
  let amount = shares * raise.share_price
  let fee = amount * fee_bps / 10_000
  let relay = max(amount * relay_bps / 10_000, relay_min)
  let round = raise.rounds
  expect [continuation, ..after] = tx.outputs
  let rest = list.drop(after, count)
  let paid_backer = fn(input: Input, backing: Backing, output: Output) {
    and {
      output.address == backing.backer,
      quantity_of(output.value, policy, share_name(raise.id, round)) == backing.shares,
      lovelace_of(output.value) >= lovelace_of(input.output.value) - backing.shares * raise.share_price,
    }
  }
  let expected_mint = dict.empty
    |> dict.insert(share_name(raise.id, round), shares)
    |> dict.insert(backing_name(raise.id), -count)
  and {
    raise.status == Funded,
    count > 0,
    fee_bps >= 0,
    fee_bps <= 1_000,
    // The raise and these backings are the only Cenote inputs.
    script_input_count(tx.inputs, policy) == 1 + count,
    continuation.address == cenote_address(policy),
    continuing_raise(continuation) == Raise {
      ..raise,
      raised: raise.raised + amount,
    },
    continuation.value == own_input.output.value,
    outputs_at(tx.outputs, policy) == [continuation],
    pays_in_order(backings, after, paid_backer),
    list.any(
      rest,
      fn(output) {
        output.address == raise.business_address && lovelace_of(output.value) >= amount - fee - relay
      },
    ),
    fee == 0 || list.any(
      rest,
      fn(output) {
        output.address == fee_address && lovelace_of(output.value) >= fee
      },
    ),
    mints_exactly(tx, policy, expected_mint),
  }
}

/// Refund backings of a cancelled raise, or of one not locked by its deadline.
/// Outputs, in order: the raise continuing unchanged, then one output per
/// backing (in input order) returning everything that backing held.
fn refund(
  tx: Transaction,
  policy: PolicyId,
  own_input: Input,
  raise: Raise,
) -> Bool {
  let backings = backings_of(tx.inputs, policy, raise.id)
  let count = list.length(backings)
  expect [continuation, ..after] = tx.outputs
  let failed = raise.status == Open && starts_after(
    tx.validity_range,
    raise.deadline,
  )
  let refunded = fn(input: Input, backing: Backing, output: Output) {
    and {
      output.address == backing.backer,
      lovelace_of(output.value) >= lovelace_of(input.output.value),
    }
  }
  and {
    raise.status == Cancelled || failed,
    count > 0,
    script_input_count(tx.inputs, policy) == 1 + count,
    continuation.address == cenote_address(policy),
    continuing_raise(continuation) == raise,
    continuation.value == own_input.output.value,
    outputs_at(tx.outputs, policy) == [continuation],
    pays_in_order(backings, after, refunded),
    mints_exactly(tx, policy, one(backing_name(raise.id), -count)),
  }
}

fn deposit(
  tx: Transaction,
  policy: PolicyId,
  own_input: Input,
  raise: Raise,
  per_share: Int,
  paused: Bool,
) -> Bool {
  let round = raise.rounds
  // Shares issued so far: backings settled later receive shares of the round
  // current at their settlement.
  let total_shares = raise.raised / raise.share_price
  expect [first, second] = outputs_at(tx.outputs, policy)
  // The raise keeps its state token; the new payout holds the round token.
  let (raise_out, payout_out) = if quantity_of(
    first.value,
    policy,
    state_name(raise.id),
  ) == 1 {
    (first, second)
  } else {
    (second, first)
  }
  expect PayoutDatum(payout) = cenote_datum(payout_out)
  and {
    !paused,
    raise.status == Funded,
    total_shares > 0,
    per_share > 0,
    signed_by(tx, raise.business),
    // Never more than the stated total, once one is set.
    raise.owed_per_share == 0 || raise.paid_per_share + per_share <= raise.owed_per_share,
    continuing_raise(raise_out) == Raise {
      ..raise,
      rounds: round + 1,
      paid_per_share: raise.paid_per_share + per_share,
    },
    raise_out.value == own_input.output.value,
    payout == Payout { id: raise.id, round, per_share },
    holds_only(payout_out.value, policy, payout_name(raise.id, round)),
    lovelace_of(payout_out.value) >= per_share * total_shares,
    mints_exactly(tx, policy, one(payout_name(raise.id, round), 1)),
  }
}

// -------------------------------- payout -------------------------------------

fn claim(
  tx: Transaction,
  policy: PolicyId,
  own_input: Input,
  payout: Payout,
  shares: Int,
) -> Bool {
  let continuation = single_continuation(tx, policy)
  let expected_mint = dict.empty
    |> dict.insert(share_name(payout.id, payout.round), -shares)
    |> dict.insert(share_name(payout.id, payout.round + 1), shares)
  and {
    shares > 0,
    cenote_datum(continuation) == PayoutDatum(payout),
    holds_only(continuation.value, policy, payout_name(payout.id, payout.round)),
    lovelace_of(continuation.value) == lovelace_of(own_input.output.value) - shares * payout.per_share,
    mints_exactly(tx, policy, expected_mint),
  }
}

// ------------------------------ agreements -----------------------------------

fn sign_agreement(tx: Transaction, policy: PolicyId) -> Bool {
  expect [output] = outputs_at(tx.outputs, policy)
  expect AgreementDatum(agreement) = cenote_datum(output)
  let raise = referenced_raise(tx, policy, agreement.id)
  and {
    script_input_count(tx.inputs, policy) == 0,
    raise.status != Cancelled,
    agreement.terms_hash == raise.terms_hash,
    agreement.sealed_key == None,
    bytearray.length(agreement.backer_key) == 32,
    bytearray.length(agreement.backer) == 28,
    signed_by(tx, agreement.backer),
    holds_only(output.value, policy, agreement_name(agreement.id)),
    mints_exactly(tx, policy, one(agreement_name(agreement.id), 1)),
  }
}

fn approve(
  tx: Transaction,
  policy: PolicyId,
  own_input: Input,
  agreement: Agreement,
  sealed_key: ByteArray,
) -> Bool {
  let raise = referenced_raise(tx, policy, agreement.id)
  let continuation = single_continuation(tx, policy)
  let key_length = bytearray.length(sealed_key)
  and {
    signed_by(tx, raise.business),
    key_length > 0,
    key_length <= 256,
    cenote_datum(continuation) == AgreementDatum(
      Agreement { ..agreement, sealed_key: Some(sealed_key) },
    ),
    continuation.value == own_input.output.value,
    mints_exactly(tx, policy, none()),
  }
}

fn close_agreement(
  tx: Transaction,
  policy: PolicyId,
  agreement: Agreement,
) -> Bool {
  and {
    signed_by(tx, agreement.backer),
    outputs_at(tx.outputs, policy) == [],
    mints_exactly(tx, policy, one(agreement_name(agreement.id), -1)),
  }
}
