//// Cenote: community investment crowdfunding. One multi-validator: its hash is
//// the policy of every Cenote token and the payment credential of the one
//// Cenote address. See spec/cenote.md.

use aiken/collection/dict
use aiken/collection/list
use aiken/primitive/bytearray
use cardano/address.{Address, Script}
use cardano/assets.{AssetName, PolicyId, lovelace_of, quantity_of}
use cardano/transaction.{Input, Output, OutputReference, Transaction}
use cenote/types.{
  Action, Agreement, AgreementDatum, Approve, Back, Cancel, Cancelled, Claim,
  CloseAgreement, CreateRaise, Delegate, Deposit, Funded, MintAction, Open,
  Payout, PayoutDatum, Raise, RaiseDatum, Refund, SignAgreement, Withdraw,
}
use cenote/utils.{
  agreement_name, cenote_address, cenote_datum, ends_before, holds_only,
  mints_exactly, none, one, outputs_at, payout_name, raise_id,
  script_input_count, share_name, signed_by, starts_after, state_name,
}
use protocol_settings

validator cenote(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  fee_bps: Int,
  fee_address: Address,
) {
  mint(redeemer: MintAction, policy: PolicyId, tx: Transaction) {
    when redeemer is {
      CreateRaise { seed } ->
        create_raise(
          tx,
          policy,
          seed,
          is_paused(tx, settings_policy, settings_token_name),
        )
      SignAgreement -> sign_agreement(tx, policy)
      // Any other minting or burning rides on a Cenote spend, whose handler
      // checks the exact quantities.
      Delegate -> script_input_count(tx.inputs, policy) == 1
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
    // Only genuine UTxOs at the canonical address, one per transaction.
    expect own_input.output.address == cenote_address(policy)
    expect script_input_count(tx.inputs, policy) == 1
    let paused = fn() { is_paused(tx, settings_policy, settings_token_name) }
    when datum is {
      RaiseDatum(raise) -> {
        expect
          quantity_of(own_input.output.value, policy, state_name(raise.id)) == 1
        when action is {
          Back { shares } -> back(tx, policy, own_input, raise, shares, paused())
          Cancel -> cancel(tx, policy, own_input, raise)
          Withdraw -> withdraw(tx, policy, own_input, raise, fee_bps, fee_address)
          Refund { shares } -> refund(tx, policy, own_input, raise, shares)
          Deposit { per_share } ->
            deposit(tx, policy, own_input, raise, per_share, paused())
          _ -> fail @"action does not apply to a raise"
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
          Claim { shares } -> claim(tx, policy, own_input, payout, shares)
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
            approve(tx, policy, own_input, agreement, sealed_key)
          CloseAgreement -> close_agreement(tx, policy, agreement)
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

/// The single output going back to the Cenote address.
fn single_continuation(tx: Transaction, policy: PolicyId) -> Output {
  expect [continuation] = outputs_at(tx.outputs, policy)
  continuation
}

fn continuing_raise(output: Output) -> Raise {
  expect RaiseDatum(raise) = cenote_datum(output)
  raise
}

/// The raise `id`, read from a reference input carrying its state token.
fn referenced_raise(tx: Transaction, policy: PolicyId, id: ByteArray) -> Raise {
  let own = cenote_address(policy)
  expect Some(input) =
    list.find(
      tx.reference_inputs,
      fn(input) {
        input.output.address == own && quantity_of(
          input.output.value,
          policy,
          state_name(id),
        ) == 1
      },
    )
  expect RaiseDatum(raise) = cenote_datum(input.output)
  raise
}

// -------------------------------- create -------------------------------------

fn create_raise(
  tx: Transaction,
  policy: PolicyId,
  seed: OutputReference,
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
    bytearray.length(raise.terms_hash) == 32,
    bytearray.length(raise.docs_hash) == 32,
    bytearray.length(raise.business) == 28,
    raise.raised == 0,
    raise.status == Open,
    raise.rounds == 0,
    ends_before(tx.validity_range, raise.deadline),
    signed_by(tx, raise.business),
  }
}

// --------------------------------- raise -------------------------------------

fn back(
  tx: Transaction,
  policy: PolicyId,
  own_input: Input,
  raise: Raise,
  shares: Int,
  paused: Bool,
) -> Bool {
  let amount = shares * raise.share_price
  let continuation = single_continuation(tx, policy)
  let next = continuing_raise(continuation)
  and {
    !paused,
    raise.status == Open,
    shares > 0,
    ends_before(tx.validity_range, raise.deadline),
    raise.raised + amount <= raise.goal,
    next == Raise { ..raise, raised: raise.raised + amount },
    holds_only(continuation.value, policy, state_name(raise.id)),
    lovelace_of(continuation.value) == lovelace_of(own_input.output.value) + amount,
    mints_exactly(tx, policy, one(share_name(raise.id, 0), shares)),
  }
}

fn cancel(tx: Transaction, policy: PolicyId, own_input: Input, raise: Raise) -> Bool {
  let continuation = single_continuation(tx, policy)
  and {
    raise.status == Open,
    signed_by(tx, raise.business),
    ends_before(tx.validity_range, raise.deadline),
    continuing_raise(continuation) == Raise { ..raise, status: Cancelled },
    continuation.value == own_input.output.value,
    mints_exactly(tx, policy, none()),
  }
}

fn withdraw(
  tx: Transaction,
  policy: PolicyId,
  own_input: Input,
  raise: Raise,
  fee_bps: Int,
  fee_address: Address,
) -> Bool {
  let continuation = single_continuation(tx, policy)
  let fee = raise.raised * fee_bps / 10_000
  let fee_paid =
    fee == 0 || list.any(
      tx.outputs,
      fn(output) {
        output.address == fee_address && lovelace_of(output.value) >= fee
      },
    )
  and {
    fee_bps >= 0,
    fee_bps <= 1_000,
    raise.status == Open,
    raise.raised == raise.goal,
    signed_by(tx, raise.business),
    continuing_raise(continuation) == Raise { ..raise, status: Funded },
    holds_only(continuation.value, policy, state_name(raise.id)),
    lovelace_of(continuation.value) == lovelace_of(own_input.output.value) - raise.raised,
    fee_paid,
    mints_exactly(tx, policy, none()),
  }
}

fn refund(
  tx: Transaction,
  policy: PolicyId,
  own_input: Input,
  raise: Raise,
  shares: Int,
) -> Bool {
  let amount = shares * raise.share_price
  let continuation = single_continuation(tx, policy)
  let failed =
    raise.status == Open && raise.raised < raise.goal && starts_after(
      tx.validity_range,
      raise.deadline,
    )
  and {
    raise.status == Cancelled || failed,
    shares > 0,
    raise.raised - amount >= 0,
    continuing_raise(continuation) == Raise {
      ..raise,
      raised: raise.raised - amount,
    },
    holds_only(continuation.value, policy, state_name(raise.id)),
    lovelace_of(continuation.value) == lovelace_of(own_input.output.value) - amount,
    mints_exactly(tx, policy, one(share_name(raise.id, 0), -shares)),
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
  let total_shares = raise.goal / raise.share_price
  expect [first, second] = outputs_at(tx.outputs, policy)
  // The raise keeps its state token; the new payout holds the round token.
  let (raise_out, payout_out) =
    if quantity_of(first.value, policy, state_name(raise.id)) == 1 {
      (first, second)
    } else {
      (second, first)
    }
  expect PayoutDatum(payout) = cenote_datum(payout_out)
  and {
    !paused,
    raise.status == Funded,
    per_share > 0,
    signed_by(tx, raise.business),
    continuing_raise(raise_out) == Raise { ..raise, rounds: round + 1 },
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
  let expected_mint =
    dict.empty
      |> dict.insert(share_name(payout.id, payout.round), -shares)
      |> dict.insert(share_name(payout.id, payout.round + 1), shares)
  and {
    shares > 0,
    cenote_datum(continuation) == PayoutDatum(payout),
    holds_only(
      continuation.value,
      policy,
      payout_name(payout.id, payout.round),
    ),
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

fn close_agreement(tx: Transaction, policy: PolicyId, agreement: Agreement) -> Bool {
  and {
    signed_by(tx, agreement.backer),
    outputs_at(tx.outputs, policy) == [],
    mints_exactly(tx, policy, one(agreement_name(agreement.id), -1)),
  }
}
