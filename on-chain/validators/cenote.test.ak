//// Cenote validator tests: every action, and the attacks each one must stop.
//// See spec/cenote.md §5 and §6.

use aiken/interval
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{add, from_asset, from_lovelace, merge, zero}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use cenote
use cenote/types.{
  Action, Agreement, AgreementDatum, Approve, Back, Cancel, Cancelled,
  CenoteDatum, Claim, CloseAgreement, CreateRaise, Delegate, Deposit, Funded,
  MintAction, Open, Payout, PayoutDatum, Raise, RaiseDatum, Refund,
  SignAgreement, Status, Withdraw,
}
use cenote/utils.{
  agreement_name, cenote_address, payout_name, raise_id, share_name, state_name,
}
use helpers.{
  mock_settings_input, test_settings_policy, test_settings_token_name,
}

// --------------------------------- fixtures ----------------------------------

const policy = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const business = #"b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0"

const backer = #"babababababababababababababababababababababababababababa"

const attacker = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const fee_key = #"fefefefefefefefefefefefefefefefefefefefefefefefefefefefe"

const fee_bps = 100

const goal = 100_000_000

const price = 10_000_000

const deadline = 1_000_000

const min_ada = 2_000_000

const terms = #"1111111111111111111111111111111111111111111111111111111111111111"

const docs = #"2222222222222222222222222222222222222222222222222222222222222222"

const backer_key = #"3333333333333333333333333333333333333333333333333333333333333333"

fn fee_address() -> Address {
  address.from_verification_key(fee_key)
}

fn seed() -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: 3,
  }
}

fn id() -> ByteArray {
  raise_id(seed())
}

fn own() -> Address {
  cenote_address(policy)
}

fn ref(i: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"9999999999999999999999999999999999999999999999999999999999999999",
    output_index: i,
  }
}

fn wallet_input(key: ByteArray, at: OutputReference) -> Input {
  Input {
    output_reference: at,
    output: Output {
      address: address.from_verification_key(key),
      value: from_lovelace(50_000_000),
      datum: transaction.NoDatum,
      reference_script: None,
    },
  }
}

fn raise(raised: Int, status: Status) -> Raise {
  Raise {
    id: id(),
    business,
    goal,
    share_price: price,
    deadline,
    terms_hash: terms,
    docs_hash: docs,
    raised,
    status,
    rounds: 0,
  }
}

fn cenote_output(datum: CenoteDatum, lovelace: Int, token: ByteArray) -> Output {
  Output {
    address: own(),
    value: from_lovelace(lovelace) |> add(policy, token, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn raise_output(r: Raise) -> Output {
  cenote_output(RaiseDatum(r), min_ada + r.raised, state_name(r.id))
}

fn raise_input(r: Raise) -> Input {
  Input { output_reference: ref(0), output: raise_output(r) }
}

fn before_deadline() {
  interval.between(10, deadline - 1)
}

fn after_deadline() {
  interval.between(deadline + 1, deadline + 100)
}

fn with_settings(tx: Transaction, paused: Bool) -> Transaction {
  Transaction {
    ..tx,
    reference_inputs: [mock_settings_input(paused), ..tx.reference_inputs],
  }
}

fn run_mint(redeemer: MintAction, tx: Transaction) -> Bool {
  cenote.cenote.mint(
    test_settings_policy,
    test_settings_token_name,
    fee_bps,
    fee_address(),
    redeemer,
    policy,
    tx,
  )
}

fn run_spend(datum: CenoteDatum, action: Action, tx: Transaction) -> Bool {
  cenote.cenote.spend(
    test_settings_policy,
    test_settings_token_name,
    fee_bps,
    fee_address(),
    Some(datum),
    action,
    ref(0),
    tx,
  )
}

// ---------------------------------- create -----------------------------------

fn create_tx(r: Raise) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [wallet_input(business, seed())],
    outputs: [raise_output(r)],
    mint: from_asset(policy, state_name(id()), 1),
    validity_range: before_deadline(),
    extra_signatories: [business],
  }
    |> with_settings(False)
}

test create_succeeds() {
  run_mint(CreateRaise { seed: seed() }, create_tx(raise(0, Open)))
}

test create_fails_without_spending_seed() fail {
  let tx =
    Transaction {
      ..create_tx(raise(0, Open)),
      inputs: [wallet_input(business, ref(7))],
    }
  run_mint(CreateRaise { seed: seed() }, tx)
}

test create_fails_when_paused() fail {
  let tx = Transaction { ..create_tx(raise(0, Open)), reference_inputs: [] }
  run_mint(CreateRaise { seed: seed() }, tx |> with_settings(True))
}

test create_fails_minting_two_state_tokens() fail {
  let tx =
    Transaction {
      ..create_tx(raise(0, Open)),
      mint: from_asset(policy, state_name(id()), 2),
    }
  run_mint(CreateRaise { seed: seed() }, tx)
}

test create_fails_with_pre_raised_amount() fail {
  run_mint(CreateRaise { seed: seed() }, create_tx(raise(price, Open)))
}

test create_fails_when_deadline_already_passed() fail {
  let tx = Transaction { ..create_tx(raise(0, Open)), validity_range: after_deadline() }
  run_mint(CreateRaise { seed: seed() }, tx)
}

test create_fails_without_business_signature() fail {
  let tx = Transaction { ..create_tx(raise(0, Open)), extra_signatories: [attacker] }
  run_mint(CreateRaise { seed: seed() }, tx)
}

test create_fails_when_goal_not_whole_shares() fail {
  run_mint(
    CreateRaise { seed: seed() },
    create_tx(Raise { ..raise(0, Open), goal: goal + 1 }),
  )
}

test create_fails_with_junk_token_in_raise() fail {
  let r = raise(0, Open)
  let junk = Output { ..raise_output(r), value: raise_output(r).value |> add(#"dd", "junk", 1) }
  let tx = Transaction { ..create_tx(r), outputs: [junk] }
  run_mint(CreateRaise { seed: seed() }, tx)
}

test create_fails_when_raise_has_stake_part() fail {
  let r = raise(0, Open)
  let staked =
    Output {
      ..raise_output(r),
      address: Address {
        payment_credential: Script(policy),
        stake_credential: Some(address.Inline(VerificationKey(attacker))),
      },
    }
  run_mint(CreateRaise { seed: seed() }, Transaction { ..create_tx(r), outputs: [staked] })
}

// ----------------------------------- back ------------------------------------

fn back_tx(before: Raise, _shares: Int, paid: Int, minted: Int) -> Transaction {
  let after = Raise { ..before, raised: before.raised + paid }
  Transaction {
    ..placeholder,
    inputs: [raise_input(before), wallet_input(backer, ref(1))],
    outputs: [raise_output(after)],
    mint: from_asset(policy, share_name(id(), 0), minted),
    validity_range: before_deadline(),
  }
    |> with_settings(False)
}

test back_succeeds() {
  run_spend(RaiseDatum(raise(0, Open)), Back { shares: 3 }, back_tx(raise(0, Open), 3, 3 * price, 3))
    && run_mint(Delegate, back_tx(raise(0, Open), 3, 3 * price, 3))
}

test back_fills_to_exactly_the_goal() {
  let before = raise(goal - 2 * price, Open)
  run_spend(RaiseDatum(before), Back { shares: 2 }, back_tx(before, 2, 2 * price, 2))
}

test back_fails_over_the_cap() fail {
  let before = raise(goal - price, Open)
  run_spend(RaiseDatum(before), Back { shares: 2 }, back_tx(before, 2, 2 * price, 2))
}

test back_fails_minting_more_shares_than_paid() fail {
  run_spend(RaiseDatum(raise(0, Open)), Back { shares: 3 }, back_tx(raise(0, Open), 3, 3 * price, 4))
}

test back_fails_paying_less_than_shares() fail {
  run_spend(RaiseDatum(raise(0, Open)), Back { shares: 3 }, back_tx(raise(0, Open), 3, 2 * price, 3))
}

test back_fails_after_deadline() fail {
  let tx = Transaction { ..back_tx(raise(0, Open), 1, price, 1), validity_range: after_deadline() }
  run_spend(RaiseDatum(raise(0, Open)), Back { shares: 1 }, tx)
}

test back_fails_with_open_ended_validity() fail {
  let tx = Transaction { ..back_tx(raise(0, Open), 1, price, 1), validity_range: interval.after(10) }
  run_spend(RaiseDatum(raise(0, Open)), Back { shares: 1 }, tx)
}

test back_fails_when_paused() fail {
  let tx = Transaction { ..back_tx(raise(0, Open), 1, price, 1), reference_inputs: [] } |> with_settings(True)
  run_spend(RaiseDatum(raise(0, Open)), Back { shares: 1 }, tx)
}

test back_fails_without_settings_reference() fail {
  let tx = Transaction { ..back_tx(raise(0, Open), 1, price, 1), reference_inputs: [] }
  run_spend(RaiseDatum(raise(0, Open)), Back { shares: 1 }, tx)
}

test back_fails_on_cancelled_raise() fail {
  run_spend(RaiseDatum(raise(0, Cancelled)), Back { shares: 1 }, back_tx(raise(0, Cancelled), 1, price, 1))
}

test back_fails_rewriting_the_business() fail {
  let tx = back_tx(raise(0, Open), 1, price, 1)
  let hijacked = Raise { ..raise(price, Open), business: attacker }
  run_spend(RaiseDatum(raise(0, Open)), Back { shares: 1 }, Transaction { ..tx, outputs: [raise_output(hijacked)] })
}

test back_fails_adding_junk_token() fail {
  let tx = back_tx(raise(0, Open), 1, price, 1)
  expect [out] = tx.outputs
  let junk = Output { ..out, value: out.value |> add(#"dd", "junk", 1) }
  run_spend(RaiseDatum(raise(0, Open)), Back { shares: 1 }, Transaction { ..tx, outputs: [junk] })
}

test back_fails_with_two_raise_inputs() fail {
  // Double satisfaction: one payment counted for two raises.
  let tx = back_tx(raise(0, Open), 1, price, 1)
  let second = Input { ..raise_input(raise(0, Open)), output_reference: ref(5) }
  run_spend(RaiseDatum(raise(0, Open)), Back { shares: 1 }, Transaction { ..tx, inputs: [second, ..tx.inputs] })
}

test back_fails_with_zero_shares() fail {
  run_spend(RaiseDatum(raise(0, Open)), Back { shares: 0 }, back_tx(raise(0, Open), 0, 0, 0))
}

// ---------------------------------- cancel -----------------------------------

fn cancel_tx(signer: ByteArray) -> Transaction {
  let r = raise(3 * price, Open)
  Transaction {
    ..placeholder,
    inputs: [raise_input(r)],
    outputs: [raise_output(Raise { ..r, status: Cancelled })],
    validity_range: before_deadline(),
    extra_signatories: [signer],
  }
}

test cancel_succeeds() {
  run_spend(RaiseDatum(raise(3 * price, Open)), Cancel, cancel_tx(business))
}

test cancel_fails_for_non_business() fail {
  run_spend(RaiseDatum(raise(3 * price, Open)), Cancel, cancel_tx(attacker))
}

test cancel_fails_after_deadline() fail {
  run_spend(RaiseDatum(raise(3 * price, Open)), Cancel, Transaction { ..cancel_tx(business), validity_range: after_deadline() })
}

test cancel_fails_taking_money() fail {
  let tx = cancel_tx(business)
  let r = Raise { ..raise(3 * price, Open), status: Cancelled }
  let drained = cenote_output(RaiseDatum(r), min_ada, state_name(id()))
  run_spend(RaiseDatum(raise(3 * price, Open)), Cancel, Transaction { ..tx, outputs: [drained] })
}

// --------------------------------- withdraw ----------------------------------

fn withdraw_tx(r: Raise, kept: Int, fee: Int, signer: ByteArray) -> Transaction {
  let fee_out =
    Output {
      address: fee_address(),
      value: from_lovelace(fee),
      datum: transaction.NoDatum,
      reference_script: None,
    }
  Transaction {
    ..placeholder,
    inputs: [raise_input(r)],
    outputs: [
      cenote_output(RaiseDatum(Raise { ..r, status: Funded }), kept, state_name(id())),
      fee_out,
    ],
    extra_signatories: [signer],
  }
}

test withdraw_succeeds_when_full() {
  run_spend(RaiseDatum(raise(goal, Open)), Withdraw, withdraw_tx(raise(goal, Open), min_ada, goal / 100, business))
}

test withdraw_works_while_paused() {
  let tx = withdraw_tx(raise(goal, Open), min_ada, goal / 100, business) |> with_settings(True)
  run_spend(RaiseDatum(raise(goal, Open)), Withdraw, tx)
}

test withdraw_fails_when_not_full() fail {
  let r = raise(goal - price, Open)
  run_spend(RaiseDatum(r), Withdraw, withdraw_tx(r, min_ada, goal / 100, business))
}

test withdraw_fails_without_fee() fail {
  run_spend(RaiseDatum(raise(goal, Open)), Withdraw, withdraw_tx(raise(goal, Open), min_ada, goal / 100 - 1, business))
}

test withdraw_fails_for_non_business() fail {
  run_spend(RaiseDatum(raise(goal, Open)), Withdraw, withdraw_tx(raise(goal, Open), min_ada, goal / 100, attacker))
}

test withdraw_fails_draining_the_min_ada() fail {
  run_spend(RaiseDatum(raise(goal, Open)), Withdraw, withdraw_tx(raise(goal, Open), min_ada - 1, goal / 100, business))
}

test withdraw_fails_twice() fail {
  let funded = raise(goal, Funded)
  run_spend(RaiseDatum(funded), Withdraw, withdraw_tx(funded, min_ada, goal / 100, business))
}

// ---------------------------------- refund -----------------------------------

fn refund_tx(before: Raise, burned: Int, returned: Int) -> Transaction {
  let after = Raise { ..before, raised: before.raised - returned }
  Transaction {
    ..placeholder,
    inputs: [raise_input(before)],
    outputs: [raise_output(after)],
    mint: from_asset(policy, share_name(id(), 0), -burned),
    validity_range: after_deadline(),
  }
}

test refund_succeeds_after_failed_raise() {
  let r = raise(5 * price, Open)
  run_spend(RaiseDatum(r), Refund { shares: 2 }, refund_tx(r, 2, 2 * price))
    && run_mint(Delegate, refund_tx(r, 2, 2 * price))
}

test refund_succeeds_on_cancelled_raise_before_deadline() {
  let r = raise(5 * price, Cancelled)
  run_spend(RaiseDatum(r), Refund { shares: 5 }, Transaction { ..refund_tx(r, 5, 5 * price), validity_range: before_deadline() })
}

test refund_works_while_paused() {
  let r = raise(5 * price, Open)
  run_spend(RaiseDatum(r), Refund { shares: 1 }, refund_tx(r, 1, price) |> with_settings(True))
}

test refund_fails_before_deadline() fail {
  let r = raise(5 * price, Open)
  run_spend(RaiseDatum(r), Refund { shares: 1 }, Transaction { ..refund_tx(r, 1, price), validity_range: before_deadline() })
}

test refund_fails_when_validity_straddles_deadline() fail {
  let r = raise(5 * price, Open)
  run_spend(RaiseDatum(r), Refund { shares: 1 }, Transaction { ..refund_tx(r, 1, price), validity_range: interval.between(deadline - 5, deadline + 5) })
}

test refund_fails_on_full_raise() fail {
  let r = raise(goal, Open)
  run_spend(RaiseDatum(r), Refund { shares: 1 }, refund_tx(r, 1, price))
}

test refund_fails_taking_more_than_burned() fail {
  let r = raise(5 * price, Open)
  run_spend(RaiseDatum(r), Refund { shares: 1 }, refund_tx(r, 1, 2 * price))
}

test refund_fails_without_burning() fail {
  let r = raise(5 * price, Open)
  run_spend(RaiseDatum(r), Refund { shares: 1 }, refund_tx(r, 0, price))
}

test refund_fails_on_funded_raise() fail {
  let r = raise(goal, Funded)
  run_spend(RaiseDatum(r), Refund { shares: 1 }, refund_tx(r, 1, price))
}

// --------------------------------- deposit -----------------------------------

const per_share = 500_000

fn funded() -> Raise {
  raise(goal, Funded)
}

fn funded_input() -> Input {
  Input { output_reference: ref(0), output: cenote_output(RaiseDatum(funded()), min_ada, state_name(id())) }
}

fn deposit_tx(round: Int, amount: Int, signer: ByteArray) -> Transaction {
  let f = funded()
  Transaction {
    ..placeholder,
    inputs: [funded_input(), wallet_input(business, ref(1))],
    outputs: [
      cenote_output(RaiseDatum(Raise { ..f, rounds: f.rounds + 1 }), min_ada, state_name(id())),
      cenote_output(PayoutDatum(Payout { id: id(), round, per_share }), amount, payout_name(id(), round)),
    ],
    mint: from_asset(policy, payout_name(id(), round), 1),
    extra_signatories: [signer],
  }
    |> with_settings(False)
}

test deposit_succeeds() {
  run_spend(RaiseDatum(funded()), Deposit { per_share }, deposit_tx(0, per_share * 10, business))
}

test deposit_fails_underfunded() fail {
  run_spend(RaiseDatum(funded()), Deposit { per_share }, deposit_tx(0, per_share * 10 - 1, business))
}

test deposit_fails_skipping_a_round() fail {
  run_spend(RaiseDatum(funded()), Deposit { per_share }, deposit_tx(1, per_share * 10, business))
}

test deposit_fails_for_non_business() fail {
  run_spend(RaiseDatum(funded()), Deposit { per_share }, deposit_tx(0, per_share * 10, attacker))
}

test deposit_fails_when_paused() fail {
  let tx = Transaction { ..deposit_tx(0, per_share * 10, business), reference_inputs: [] } |> with_settings(True)
  run_spend(RaiseDatum(funded()), Deposit { per_share }, tx)
}

test deposit_fails_on_open_raise() fail {
  let r = raise(goal, Open)
  run_spend(RaiseDatum(r), Deposit { per_share }, Transaction { ..deposit_tx(0, per_share * 10, business), inputs: [raise_input(r)] })
}

// ---------------------------------- claim ------------------------------------

fn payout_input(round: Int, lovelace: Int) -> Input {
  Input {
    output_reference: ref(0),
    output: cenote_output(PayoutDatum(Payout { id: id(), round, per_share }), lovelace, payout_name(id(), round)),
  }
}

fn claim_tx(round: Int, shares: Int, taken: Int, next_round: Int) -> Transaction {
  let start = per_share * 10 + min_ada
  Transaction {
    ..placeholder,
    inputs: [payout_input(round, start)],
    outputs: [
      cenote_output(PayoutDatum(Payout { id: id(), round, per_share }), start - taken, payout_name(id(), round)),
    ],
    mint: from_asset(policy, share_name(id(), round), -shares)
      |> merge(from_asset(policy, share_name(id(), next_round), shares)),
  }
}

fn payout_datum(round: Int) -> CenoteDatum {
  PayoutDatum(Payout { id: id(), round, per_share })
}

test claim_succeeds_and_rolls_shares() {
  run_spend(payout_datum(0), Claim { shares: 4 }, claim_tx(0, 4, 4 * per_share, 1))
    && run_mint(Delegate, claim_tx(0, 4, 4 * per_share, 1))
}

test claim_succeeds_for_later_round() {
  run_spend(payout_datum(2), Claim { shares: 1 }, claim_tx(2, 1, per_share, 3))
}

test claim_fails_without_rolling_shares() fail {
  // Burn and re-mint the same round: would allow claiming again.
  run_spend(payout_datum(0), Claim { shares: 4 }, claim_tx(0, 4, 4 * per_share, 0))
}

test claim_fails_taking_more() fail {
  run_spend(payout_datum(0), Claim { shares: 4 }, claim_tx(0, 4, 5 * per_share, 1))
}

test claim_fails_with_wrong_round_shares() fail {
  let tx = claim_tx(0, 4, 4 * per_share, 1)
  let wrong = from_asset(policy, share_name(id(), 1), -4) |> merge(from_asset(policy, share_name(id(), 2), 4))
  run_spend(payout_datum(0), Claim { shares: 4 }, Transaction { ..tx, mint: wrong })
}

test claim_fails_minting_extra_shares() fail {
  let tx = claim_tx(0, 4, 4 * per_share, 1)
  let extra = tx.mint |> add(policy, share_name(id(), 0), 100)
  run_spend(payout_datum(0), Claim { shares: 4 }, Transaction { ..tx, mint: extra })
}

// -------------------------------- agreements ---------------------------------

fn raise_reference(status: Status) -> Input {
  Input { output_reference: ref(8), output: raise_output(raise(0, status)) }
}

fn agreement(sealed: Option<ByteArray>) -> Agreement {
  Agreement { id: id(), backer, backer_key, terms_hash: terms, sealed_key: sealed }
}

fn agreement_output(a: Agreement) -> Output {
  cenote_output(AgreementDatum(a), min_ada, agreement_name(id()))
}

fn sign_tx(a: Agreement, status: Status, signer: ByteArray) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [wallet_input(backer, ref(1))],
    reference_inputs: [raise_reference(status)],
    outputs: [agreement_output(a)],
    mint: from_asset(policy, agreement_name(id()), 1),
    extra_signatories: [signer],
  }
}

test sign_succeeds() {
  run_mint(SignAgreement, sign_tx(agreement(None), Open, backer))
}

test sign_succeeds_on_funded_raise() {
  run_mint(SignAgreement, sign_tx(agreement(None), Funded, backer))
}

test sign_fails_with_wrong_terms() fail {
  run_mint(SignAgreement, sign_tx(Agreement { ..agreement(None), terms_hash: docs }, Open, backer))
}

test sign_fails_unsigned() fail {
  run_mint(SignAgreement, sign_tx(agreement(None), Open, attacker))
}

test sign_fails_pre_approved() fail {
  run_mint(SignAgreement, sign_tx(agreement(Some(#"01")), Open, backer))
}

test sign_fails_on_cancelled_raise() fail {
  run_mint(SignAgreement, sign_tx(agreement(None), Cancelled, backer))
}

test sign_fails_against_fake_raise() fail {
  // A look-alike raise without the state token.
  let fake =
    Input {
      output_reference: ref(8),
      output: Output { ..raise_output(raise(0, Open)), value: from_lovelace(min_ada) },
    }
  run_mint(SignAgreement, Transaction { ..sign_tx(agreement(None), Open, backer), reference_inputs: [fake] })
}

const sealed = #"5555555555555555555555555555555555555555555555555555555555555555"

fn approve_tx(next: Agreement, signer: ByteArray) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [Input { output_reference: ref(0), output: agreement_output(agreement(None)) }],
    reference_inputs: [raise_reference(Open)],
    outputs: [agreement_output(next)],
    extra_signatories: [signer],
  }
}

test approve_succeeds() {
  run_spend(AgreementDatum(agreement(None)), Approve { sealed_key: sealed }, approve_tx(agreement(Some(sealed)), business))
}

test approve_fails_for_non_business() fail {
  run_spend(AgreementDatum(agreement(None)), Approve { sealed_key: sealed }, approve_tx(agreement(Some(sealed)), attacker))
}

test approve_fails_redirecting_to_another_backer() fail {
  let swapped = Agreement { ..agreement(Some(sealed)), backer: attacker, backer_key: sealed }
  run_spend(AgreementDatum(agreement(None)), Approve { sealed_key: sealed }, approve_tx(swapped, business))
}

fn close_tx(signer: ByteArray) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [Input { output_reference: ref(0), output: agreement_output(agreement(None)) }],
    mint: from_asset(policy, agreement_name(id()), -1),
    extra_signatories: [signer],
  }
}

test close_agreement_succeeds() {
  run_spend(AgreementDatum(agreement(None)), CloseAgreement, close_tx(backer))
    && run_mint(Delegate, close_tx(backer))
}

test close_agreement_fails_for_someone_else() fail {
  run_spend(AgreementDatum(agreement(None)), CloseAgreement, close_tx(attacker))
}

// ------------------------------ cross-cutting --------------------------------

test delegate_mint_fails_without_a_cenote_spend() fail {
  let tx =
    Transaction {
      ..placeholder,
      inputs: [wallet_input(attacker, ref(1))],
      mint: from_asset(policy, share_name(id(), 0), 1_000),
    }
  run_mint(Delegate, tx)
}

test raise_without_state_token_cannot_be_spent() fail {
  let r = raise(0, Open)
  let fake = Input { output_reference: ref(0), output: Output { ..raise_output(r), value: from_lovelace(min_ada) } }
  run_spend(RaiseDatum(r), Back { shares: 1 }, Transaction { ..back_tx(r, 1, price, 1), inputs: [fake] })
}

test raise_rejects_payout_actions() fail {
  run_spend(RaiseDatum(raise(goal, Funded)), Claim { shares: 1 }, deposit_tx(0, per_share * 10, business))
}

test unused_zero_value_is_zero() {
  zero == from_lovelace(0)
}

// ----------------------- off-chain agreement (codec.ts) -----------------------

test raise_id_matches_off_chain() {
  and {
    raise_id(seed()) == #"6ae42682e2dbea829ac74c5e6edb1a85a0aecda4a8c643b83b1851b0",
    raise_id(
      OutputReference {
        transaction_id: #"abababababababababababababababababababababababababababababababab",
        output_index: 300,
      },
    ) == #"a0c7a793fbab5aabe3d51480dc113745583bedebd0a9bbb976ba0a49",
  }
}
