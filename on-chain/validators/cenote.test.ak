//// Cenote validator tests: every action, and the attacks each one must stop.
//// See spec/cenote.md §5 and §6.

use aiken/interval
use cardano/address.{Address}
use cardano/assets.{add, from_asset, from_lovelace, merge, zero}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use cenote
use cenote/types.{
  Action, Agreement, AgreementDatum, Approve, Back, Backing, BackingDatum,
  Cancel, CancelBacking, Cancelled, CenoteDatum, Claim, CloseAgreement,
  CreateRaise, Delegate, Deposit, Funded, Lock, MintAction, Open, Payout,
  PayoutDatum, Raise, RaiseDatum, Refund, Settle, SignAgreement, Status,
}
use cenote/utils.{
  agreement_name, backing_name, cenote_address, payout_name, raise_id,
  share_name, state_name,
}
use helpers.{
  mock_settings_input, test_settings_policy, test_settings_token_name,
}

// --------------------------------- fixtures ----------------------------------

const policy = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const other_policy = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const business = #"b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0"

const backer = #"babababababababababababababababababababababababababababa"

const backer2 = #"bcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbc"

const attacker = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const fee_key = #"fefefefefefefefefefefefefefefefefefefefefefefefefefefefe"

const fee_bps = 300

const day = 86_400_000

const min_duration = 7 * day

const max_duration = 90 * day

const goal = 100_000_000

const min_target = 70_000_000

const price = 10_000_000

const deadline = 100 * day

const min_ada = 2_000_000

const deposit = 2_000_000

const terms =
  #"1111111111111111111111111111111111111111111111111111111111111111"

const docs = #"2222222222222222222222222222222222222222222222222222222222222222"

const backer_key =
  #"3333333333333333333333333333333333333333333333333333333333333333"

fn addr(key: ByteArray) -> Address {
  address.from_verification_key(key)
}

fn fee_address() -> Address {
  addr(fee_key)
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
      address: addr(key),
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
    business_address: addr(business),
    goal,
    min_target,
    share_price: price,
    deadline,
    terms_hash: terms,
    docs_hash: docs,
    raised,
    status,
    rounds: 0,
    owed_per_share: 0,
    paid_per_share: 0,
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
  cenote_output(RaiseDatum(r), min_ada, state_name(r.id))
}

fn raise_input(r: Raise) -> Input {
  Input { output_reference: ref(0), output: raise_output(r) }
}

fn raise_reference(status: Status) -> Input {
  Input { output_reference: ref(8), output: raise_output(raise(0, status)) }
}

fn backing(shares: Int, key: ByteArray) -> Backing {
  Backing { id: id(), backer: addr(key), shares }
}

fn backing_output(b: Backing) -> Output {
  cenote_output(BackingDatum(b), b.shares * price + deposit, backing_name(b.id))
}

fn backing_input(b: Backing, i: Int) -> Input {
  Input { output_reference: ref(10 + i), output: backing_output(b) }
}

fn wallet_output(key: ByteArray, lovelace: Int) -> Output {
  Output {
    address: addr(key),
    value: from_lovelace(lovelace),
    datum: transaction.NoDatum,
    reference_script: None,
  }
}

fn before_deadline() {
  interval.between(deadline - 10 * day, deadline - 1)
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
    min_duration,
    max_duration,
    redeemer,
    policy,
    tx,
  )
}

fn run_spend_at(
  datum: CenoteDatum,
  action: Action,
  at: OutputReference,
  tx: Transaction,
) -> Bool {
  cenote.cenote.spend(
    test_settings_policy,
    test_settings_token_name,
    fee_bps,
    fee_address(),
    min_duration,
    max_duration,
    Some(datum),
    action,
    at,
    tx,
  )
}

fn run_spend(datum: CenoteDatum, action: Action, tx: Transaction) -> Bool {
  run_spend_at(datum, action, ref(0), tx)
}

// ---------------------------------- create -----------------------------------

const created_at = deadline - 30 * day

fn create_tx(r: Raise) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [wallet_input(business, seed())],
    outputs: [raise_output(r)],
    mint: from_asset(policy, state_name(id()), 1),
    validity_range: interval.between(created_at, created_at + 120_000),
    extra_signatories: [business],
  }
    |> with_settings(False)
}

test create_succeeds() {
  run_mint(CreateRaise { seed: seed() }, create_tx(raise(0, Open)))
}

test create_succeeds_with_min_target_equal_to_goal() {
  let r = Raise { ..raise(0, Open), min_target: goal }
  run_mint(CreateRaise { seed: seed() }, create_tx(r))
}

test create_succeeds_with_amount_owed() {
  // A loan: each share is owed its price plus 12% over the term.
  let r = Raise { ..raise(0, Open), owed_per_share: price * 112 / 100 }
  run_mint(CreateRaise { seed: seed() }, create_tx(r))
}

test create_succeeds_owing_exactly_the_share_price() {
  let r = Raise { ..raise(0, Open), owed_per_share: price }
  run_mint(CreateRaise { seed: seed() }, create_tx(r))
}

test create_fails_owing_less_than_the_share_price() fail {
  let r = Raise { ..raise(0, Open), owed_per_share: price - 1 }
  run_mint(CreateRaise { seed: seed() }, create_tx(r))
}

test create_fails_owing_a_negative_amount() fail {
  let r = Raise { ..raise(0, Open), owed_per_share: -1 }
  run_mint(CreateRaise { seed: seed() }, create_tx(r))
}

test create_fails_with_payments_already_counted() fail {
  let r = Raise { ..raise(0, Open), paid_per_share: 1 }
  run_mint(CreateRaise { seed: seed() }, create_tx(r))
}

test create_fails_without_spending_seed() fail {
  let tx = Transaction {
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
  let tx = Transaction {
    ..create_tx(raise(0, Open)),
    mint: from_asset(policy, state_name(id()), 2),
  }
  run_mint(CreateRaise { seed: seed() }, tx)
}

test create_fails_with_min_target_above_goal() fail {
  let r = Raise { ..raise(0, Open), min_target: goal + price }
  run_mint(CreateRaise { seed: seed() }, create_tx(r))
}

test create_fails_with_zero_min_target() fail {
  let r = Raise { ..raise(0, Open), min_target: 0 }
  run_mint(CreateRaise { seed: seed() }, create_tx(r))
}

test create_fails_with_min_target_not_whole_shares() fail {
  let r = Raise { ..raise(0, Open), min_target: min_target + 1 }
  run_mint(CreateRaise { seed: seed() }, create_tx(r))
}

test create_fails_with_goal_not_whole_shares() fail {
  let r = Raise { ..raise(0, Open), goal: goal + 1 }
  run_mint(CreateRaise { seed: seed() }, create_tx(r))
}

test create_fails_with_deadline_too_soon() fail {
  let r = Raise { ..raise(0, Open), deadline: created_at + 6 * day }
  run_mint(CreateRaise { seed: seed() }, create_tx(r))
}

test create_fails_with_deadline_too_far() fail {
  let r = Raise { ..raise(0, Open), deadline: created_at + 91 * day }
  run_mint(CreateRaise { seed: seed() }, create_tx(r))
}

test create_fails_unsigned_by_business() fail {
  let tx = Transaction {
    ..create_tx(raise(0, Open)),
    extra_signatories: [attacker],
  }
  run_mint(CreateRaise { seed: seed() }, tx)
}

test create_fails_paying_business_to_a_script() fail {
  let r = Raise {
    ..raise(0, Open),
    business_address: address.from_script(policy),
  }
  run_mint(CreateRaise { seed: seed() }, create_tx(r))
}

test create_fails_with_raised_already_set() fail {
  run_mint(CreateRaise { seed: seed() }, create_tx(raise(price, Open)))
}

// ----------------------------------- back ------------------------------------

fn back_tx(b: Backing, lovelace: Int, status: Status) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [wallet_input(backer, ref(1))],
    reference_inputs: [raise_reference(status)],
    outputs: [cenote_output(BackingDatum(b), lovelace, backing_name(b.id))],
    mint: from_asset(policy, backing_name(id()), 1),
    validity_range: before_deadline(),
  }
    |> with_settings(False)
}

test back_succeeds() {
  run_mint(Back, back_tx(backing(3, backer), 3 * price + deposit, Open))
}

test back_succeeds_with_the_whole_goal() {
  run_mint(Back, back_tx(backing(10, backer), 10 * price + deposit, Open))
}

test back_fails_when_paused() fail {
  let tx = Transaction {
    ..back_tx(backing(3, backer), 3 * price + deposit, Open),
    reference_inputs: [raise_reference(Open)],
  }
  run_mint(Back, tx |> with_settings(True))
}

test back_fails_after_deadline() fail {
  let tx = Transaction {
    ..back_tx(backing(3, backer), 3 * price + deposit, Open),
    validity_range: after_deadline(),
  }
  run_mint(Back, tx)
}

test back_fails_once_locked() fail {
  run_mint(Back, back_tx(backing(3, backer), 3 * price + deposit, Funded))
}

test back_fails_when_cancelled() fail {
  run_mint(Back, back_tx(backing(3, backer), 3 * price + deposit, Cancelled))
}

test back_fails_paying_less_than_the_shares() fail {
  run_mint(Back, back_tx(backing(3, backer), 3 * price + deposit - 1, Open))
}

test back_fails_with_no_shares() fail {
  run_mint(Back, back_tx(backing(0, backer), deposit, Open))
}

test back_fails_past_the_goal() fail {
  run_mint(Back, back_tx(backing(11, backer), 11 * price + deposit, Open))
}

test back_fails_minting_two_backing_tokens() fail {
  let tx = Transaction {
    ..back_tx(backing(3, backer), 3 * price + deposit, Open),
    mint: from_asset(policy, backing_name(id()), 2),
  }
  run_mint(Back, tx)
}

test back_fails_against_a_fake_raise() fail {
  // A look-alike raise without the state token.
  let fake = Input {
    output_reference: ref(8),
    output: Output {
      ..raise_output(raise(0, Open)),
      value: from_lovelace(min_ada),
    },
  }
  let tx = Transaction {
    ..back_tx(backing(3, backer), 3 * price + deposit, Open),
    reference_inputs: [fake],
  }
  run_mint(Back, tx |> with_settings(False))
}

test back_fails_to_a_script_backer() fail {
  let b = Backing { ..backing(3, backer), backer: address.from_script(policy) }
  run_mint(Back, back_tx(b, 3 * price + deposit, Open))
}

test back_fails_while_spending_a_cenote_utxo() fail {
  let b = backing(3, backer)
  let tx = Transaction {
    ..back_tx(b, 3 * price + deposit, Open),
    inputs: [backing_input(backing(1, attacker), 0)],
  }
  run_mint(Back, tx)
}

// ------------------------------ cancel backing -------------------------------

fn cancel_backing_tx(status: Status, signer: ByteArray) -> Transaction {
  let b = backing(3, backer)
  Transaction {
    ..placeholder,
    inputs: [backing_input(b, 0)],
    reference_inputs: [raise_reference(status)],
    outputs: [wallet_output(backer, 3 * price + deposit)],
    mint: from_asset(policy, backing_name(id()), -1),
    extra_signatories: [signer],
  }
}

test cancel_backing_succeeds_while_open() {
  let tx = cancel_backing_tx(Open, backer)
  run_spend_at(BackingDatum(backing(3, backer)), CancelBacking, ref(10), tx) && run_mint(
    Delegate,
    tx,
  )
}

test cancel_backing_fails_unsigned() fail {
  run_spend_at(
    BackingDatum(backing(3, backer)),
    CancelBacking,
    ref(10),
    cancel_backing_tx(Open, attacker),
  )
}

test cancel_backing_fails_once_locked() fail {
  run_spend_at(
    BackingDatum(backing(3, backer)),
    CancelBacking,
    ref(10),
    cancel_backing_tx(Funded, backer),
  )
}

test cancel_backing_fails_without_burning() fail {
  let tx = Transaction { ..cancel_backing_tx(Open, backer), mint: zero }
  run_spend_at(BackingDatum(backing(3, backer)), CancelBacking, ref(10), tx)
}

test cancel_backing_fails_keeping_a_cenote_output() fail {
  let tx = Transaction {
    ..cancel_backing_tx(Open, backer),
    outputs: [backing_output(backing(3, backer))],
  }
  run_spend_at(BackingDatum(backing(3, backer)), CancelBacking, ref(10), tx)
}

// ----------------------------------- lock ------------------------------------

fn lock_tx(shown: List<Input>, range) -> Transaction {
  let r = raise(0, Open)
  Transaction {
    ..placeholder,
    inputs: [raise_input(r), wallet_input(attacker, ref(1))],
    reference_inputs: shown,
    outputs: [raise_output(Raise { ..r, status: Funded })],
    validity_range: range,
  }
}

test lock_succeeds_at_the_minimum() {
  let shown = [
    backing_input(backing(4, backer), 0),
    backing_input(backing(3, backer2), 1),
  ]
  run_spend(RaiseDatum(raise(0, Open)), Lock, lock_tx(shown, before_deadline()))
}

test lock_fails_below_the_minimum() fail {
  let shown = [
    backing_input(backing(4, backer), 0),
    backing_input(backing(2, backer2), 1),
  ]
  run_spend(RaiseDatum(raise(0, Open)), Lock, lock_tx(shown, before_deadline()))
}

test lock_fails_after_deadline() fail {
  let shown = [backing_input(backing(7, backer), 0)]
  run_spend(RaiseDatum(raise(0, Open)), Lock, lock_tx(shown, after_deadline()))
}

test lock_fails_counting_a_fake_backing() fail {
  // Same datum, but no backing token: never went through Back.
  let fake = Input {
    output_reference: ref(10),
    output: Output {
      ..backing_output(backing(7, backer)),
      value: from_lovelace(7 * price + deposit),
    },
  }
  run_spend(
    RaiseDatum(raise(0, Open)),
    Lock,
    lock_tx([fake], before_deadline()),
  )
}

test lock_fails_counting_another_raises_backing() fail {
  let other = Backing {
    id: #"00112233445566778899aabbccddeeff00112233445566778899aabb",
    backer: addr(backer),
    shares: 7,
  }
  let input = Input {
    output_reference: ref(10),
    output: cenote_output(
      BackingDatum(other),
      7 * price + deposit,
      backing_name(other.id),
    ),
  }
  run_spend(
    RaiseDatum(raise(0, Open)),
    Lock,
    lock_tx([input], before_deadline()),
  )
}

test lock_fails_when_already_locked() fail {
  let r = raise(0, Funded)
  let tx = Transaction {
    ..lock_tx([backing_input(backing(7, backer), 0)], before_deadline()),
    inputs: [raise_input(r)],
    outputs: [raise_output(r)],
  }
  run_spend(RaiseDatum(r), Lock, tx)
}

test lock_fails_taking_the_raise_deposit() fail {
  let r = raise(0, Open)
  let tx = Transaction {
    ..lock_tx([backing_input(backing(7, backer), 0)], before_deadline()),
    outputs: [
      cenote_output(
        RaiseDatum(Raise { ..r, status: Funded }),
        min_ada - 1,
        state_name(id()),
      ),
    ],
  }
  run_spend(RaiseDatum(r), Lock, tx)
}

test lock_fails_with_a_backing_spent_alongside() fail {
  let tx = Transaction {
    ..lock_tx([backing_input(backing(7, backer), 0)], before_deadline()),
    inputs: [raise_input(raise(0, Open)), backing_input(backing(1, backer), 1)],
  }
  run_spend(RaiseDatum(raise(0, Open)), Lock, tx)
}

// ---------------------------------- cancel -----------------------------------

fn cancel_tx(r: Raise, signer: ByteArray) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [raise_input(r)],
    outputs: [raise_output(Raise { ..r, status: Cancelled })],
    extra_signatories: [signer],
  }
}

test cancel_succeeds() {
  run_spend(
    RaiseDatum(raise(0, Open)),
    Cancel,
    cancel_tx(raise(0, Open), business),
  )
}

test cancel_fails_for_non_business() fail {
  run_spend(
    RaiseDatum(raise(0, Open)),
    Cancel,
    cancel_tx(raise(0, Open), attacker),
  )
}

test cancel_fails_once_locked() fail {
  run_spend(
    RaiseDatum(raise(0, Funded)),
    Cancel,
    cancel_tx(raise(0, Funded), business),
  )
}

// ---------------------------------- settle -----------------------------------

const settled_shares = 7

const settled_amount = 70_000_000

// 3% protocol fee on 70 ADA; the 0.25% relay fee (175_000) is below its
// 1 ADA floor.
const settle_fee = 2_100_000

const settle_relay = 1_000_000

fn settle_backings() -> List<Input> {
  [backing_input(backing(4, backer), 0), backing_input(backing(3, backer2), 1)]
}

fn shares_to(key: ByteArray, n: Int) -> Output {
  Output {
    ..wallet_output(key, deposit),
    value: from_lovelace(deposit) |> add(policy, share_name(id(), 0), n),
  }
}

fn settle_tx(to_business: Int, to_fee: Int) -> Transaction {
  let r = raise(0, Funded)
  Transaction {
    ..placeholder,
    inputs: [raise_input(r), ..settle_backings()],
    outputs: [
      raise_output(Raise { ..r, raised: settled_amount }),
      shares_to(backer, 4),
      shares_to(backer2, 3),
      wallet_output(business, to_business),
      wallet_output(fee_key, to_fee),
    ],
    mint: from_asset(policy, share_name(id(), 0), settled_shares)
      |> merge(from_asset(policy, backing_name(id()), -2)),
  }
}

fn good_settle() -> Transaction {
  settle_tx(settled_amount - settle_fee - settle_relay, settle_fee)
}

test settle_succeeds() {
  run_spend(RaiseDatum(raise(0, Funded)), Settle, good_settle())
}

test settle_succeeds_for_each_backing_and_the_mint() {
  let tx = good_settle()
  and {
    run_spend_at(BackingDatum(backing(4, backer)), Settle, ref(10), tx),
    run_spend_at(BackingDatum(backing(3, backer2)), Settle, ref(11), tx),
    run_mint(Delegate, tx),
  }
}

test settle_fails_paying_the_business_short() fail {
  run_spend(
    RaiseDatum(raise(0, Funded)),
    Settle,
    settle_tx(settled_amount - settle_fee - settle_relay - 1, settle_fee),
  )
}

test settle_fails_without_the_fee() fail {
  run_spend(
    RaiseDatum(raise(0, Funded)),
    Settle,
    settle_tx(settled_amount - settle_fee - settle_relay, settle_fee - 1),
  )
}

test settle_fails_while_open() fail {
  let tx = good_settle()
  let open = raise(0, Open)
  run_spend(
    RaiseDatum(open),
    Settle,
    Transaction {
      ..tx,
      inputs: [raise_input(open), ..settle_backings()],
      outputs: [
        raise_output(Raise { ..open, raised: settled_amount }),
        ..list_tail(tx.outputs)
      ],
    },
  )
}

fn list_tail(xs: List<Output>) -> List<Output> {
  when xs is {
    [] -> []
    [_, ..rest] -> rest
  }
}

test settle_fails_giving_a_backer_fewer_shares() fail {
  let tx = good_settle()
  expect [raise_out, _, second, ..rest] = tx.outputs
  run_spend(
    RaiseDatum(raise(0, Funded)),
    Settle,
    Transaction {
      ..tx,
      outputs: [raise_out, shares_to(backer, 3), second, ..rest],
    },
  )
}

test settle_fails_sending_shares_to_someone_else() fail {
  let tx = good_settle()
  expect [raise_out, _, second, ..rest] = tx.outputs
  run_spend(
    RaiseDatum(raise(0, Funded)),
    Settle,
    Transaction {
      ..tx,
      outputs: [raise_out, shares_to(attacker, 4), second, ..rest],
    },
  )
}

test settle_fails_paying_two_backings_with_one_output() fail {
  // Two backings by the same backer, one output carrying one backing's shares.
  let r = raise(0, Funded)
  let tx = Transaction {
    ..placeholder,
    inputs: [
      raise_input(r),
      backing_input(backing(4, backer), 0),
      backing_input(backing(4, backer), 1),
    ],
    outputs: [
      raise_output(Raise { ..r, raised: 80_000_000 }),
      shares_to(backer, 4),
      wallet_output(business, 80_000_000),
      wallet_output(fee_key, 2_400_000),
    ],
    mint: from_asset(policy, share_name(id(), 0), 8)
      |> merge(from_asset(policy, backing_name(id()), -2)),
  }
  run_spend(RaiseDatum(r), Settle, tx)
}

test settle_fails_without_counting_raised() fail {
  let tx = good_settle()
  let r = raise(0, Funded)
  run_spend(
    RaiseDatum(r),
    Settle,
    Transaction { ..tx, outputs: [raise_output(r), ..list_tail(tx.outputs)] },
  )
}

test settle_fails_minting_extra_shares() fail {
  let tx = good_settle()
  run_spend(
    RaiseDatum(raise(0, Funded)),
    Settle,
    Transaction { ..tx, mint: tx.mint |> add(policy, share_name(id(), 0), 1) },
  )
}

test settle_fails_with_a_foreign_cenote_input() fail {
  let tx = good_settle()
  let stray = Input {
    output_reference: ref(30),
    output: cenote_output(
      PayoutDatum(Payout { id: id(), round: 0, per_share: 1 }),
      min_ada,
      payout_name(id(), 0),
    ),
  }
  run_spend(
    RaiseDatum(raise(0, Funded)),
    Settle,
    Transaction { ..tx, inputs: [stray, ..tx.inputs] },
  )
}

test backing_cannot_be_settled_without_its_raise() fail {
  let tx = good_settle()
  run_spend_at(
    BackingDatum(backing(4, backer)),
    Settle,
    ref(10),
    Transaction { ..tx, inputs: settle_backings() },
  )
}

test settle_takes_the_percentage_relay_fee_above_its_floor() fail {
  // 1,000 ADA: 30 ADA fee and 2.5 ADA relay. Paying the business as if the
  // relay were 3.5 ADA must fail.
  let r = Raise {
    ..raise(0, Funded),
    goal: 1_000_000_000,
    share_price: 1_000_000_000,
  }
  let b = Backing { id: id(), backer: addr(backer), shares: 1 }
  let b_in = Input {
    output_reference: ref(10),
    output: cenote_output(
      BackingDatum(b),
      1_000_000_000 + deposit,
      backing_name(id()),
    ),
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [raise_input(r), b_in],
    outputs: [
      raise_output(Raise { ..r, raised: 1_000_000_000 }),
      shares_to(backer, 1),
      wallet_output(business, 1_000_000_000 - 30_000_000 - 3_500_000),
      wallet_output(fee_key, 30_000_000),
    ],
    mint: from_asset(policy, share_name(id(), 0), 1)
      |> merge(from_asset(policy, backing_name(id()), -1)),
  }
  run_spend(RaiseDatum(r), Settle, tx)
}

test settle_mints_shares_of_the_current_round() {
  let r = Raise { ..raise(0, Funded), rounds: 2 }
  let b = backing(4, backer)
  let to_backer = Output {
    ..wallet_output(backer, deposit),
    value: from_lovelace(deposit) |> add(policy, share_name(id(), 2), 4),
  }
  let tx = Transaction {
    ..placeholder,
    inputs: [raise_input(r), backing_input(b, 0)],
    outputs: [
      raise_output(Raise { ..r, raised: 40_000_000 }),
      to_backer,
      wallet_output(business, 40_000_000 - 1_200_000 - 1_000_000),
      wallet_output(fee_key, 1_200_000),
    ],
    mint: from_asset(policy, share_name(id(), 2), 4)
      |> merge(from_asset(policy, backing_name(id()), -1)),
  }
  run_spend(RaiseDatum(r), Settle, tx)
}

// ---------------------------------- refund -----------------------------------

fn refund_tx(r: Raise, range, back_to: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [raise_input(r), ..settle_backings()],
    outputs: [
      raise_output(r),
      wallet_output(backer, back_to),
      wallet_output(backer2, 3 * price + deposit),
    ],
    mint: from_asset(policy, backing_name(id()), -2),
    validity_range: range,
  }
}

test refund_succeeds_when_cancelled() {
  let r = raise(0, Cancelled)
  run_spend(
    RaiseDatum(r),
    Refund,
    refund_tx(r, before_deadline(), 4 * price + deposit),
  )
}

test refund_succeeds_after_a_missed_deadline() {
  let r = raise(0, Open)
  let tx = refund_tx(r, after_deadline(), 4 * price + deposit)
  run_spend(RaiseDatum(r), Refund, tx) && run_spend_at(
    BackingDatum(backing(4, backer)),
    Refund,
    ref(10),
    tx,
  )
}

test refund_fails_before_the_deadline() fail {
  let r = raise(0, Open)
  run_spend(
    RaiseDatum(r),
    Refund,
    refund_tx(r, before_deadline(), 4 * price + deposit),
  )
}

test refund_fails_once_locked() fail {
  let r = raise(0, Funded)
  run_spend(
    RaiseDatum(r),
    Refund,
    refund_tx(r, after_deadline(), 4 * price + deposit),
  )
}

test refund_fails_returning_less() fail {
  let r = raise(0, Cancelled)
  run_spend(
    RaiseDatum(r),
    Refund,
    refund_tx(r, before_deadline(), 4 * price + deposit - 1),
  )
}

test refund_fails_paying_someone_else() fail {
  let r = raise(0, Cancelled)
  let tx = refund_tx(r, before_deadline(), 4 * price + deposit)
  expect [raise_out, _, second] = tx.outputs
  run_spend(
    RaiseDatum(r),
    Refund,
    Transaction {
      ..tx,
      outputs: [raise_out, wallet_output(attacker, 4 * price + deposit), second],
    },
  )
}

test refund_fails_changing_the_raise() fail {
  let r = raise(0, Cancelled)
  let tx = refund_tx(r, before_deadline(), 4 * price + deposit)
  expect [_, ..rest] = tx.outputs
  run_spend(
    RaiseDatum(r),
    Refund,
    Transaction { ..tx, outputs: [raise_output(raise(0, Open)), ..rest] },
  )
}

// --------------------------------- deposit -----------------------------------

const per_share = 500_000

fn funded() -> Raise {
  raise(settled_amount, Funded)
}

fn deposit_tx(
  r: Raise,
  round: Int,
  amount: Int,
  signer: ByteArray,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [raise_input(r), wallet_input(business, ref(1))],
    outputs: [
      raise_output(
        Raise {
          ..r,
          rounds: r.rounds + 1,
          paid_per_share: r.paid_per_share + per_share,
        },
      ),
      cenote_output(
        PayoutDatum(Payout { id: id(), round, per_share }),
        amount,
        payout_name(id(), round),
      ),
    ],
    mint: from_asset(policy, payout_name(id(), round), 1),
    extra_signatories: [signer],
  }
    |> with_settings(False)
}

test deposit_succeeds_for_issued_shares() {
  run_spend(
    RaiseDatum(funded()),
    Deposit { per_share },
    deposit_tx(funded(), 0, per_share * settled_shares, business),
  )
}

test deposit_fails_underfunded() fail {
  run_spend(
    RaiseDatum(funded()),
    Deposit { per_share },
    deposit_tx(funded(), 0, per_share * settled_shares - 1, business),
  )
}

test deposit_fails_with_wrong_round() fail {
  run_spend(
    RaiseDatum(funded()),
    Deposit { per_share },
    deposit_tx(funded(), 1, per_share * settled_shares, business),
  )
}

test deposit_fails_for_non_business() fail {
  run_spend(
    RaiseDatum(funded()),
    Deposit { per_share },
    deposit_tx(funded(), 0, per_share * settled_shares, attacker),
  )
}

test deposit_fails_when_paused() fail {
  let tx = Transaction {
    ..deposit_tx(funded(), 0, per_share * settled_shares, business),
    reference_inputs: [],
  }
  run_spend(
    RaiseDatum(funded()),
    Deposit { per_share },
    tx |> with_settings(True),
  )
}

test deposit_fails_on_open_raise() fail {
  let r = raise(settled_amount, Open)
  run_spend(
    RaiseDatum(r),
    Deposit { per_share },
    deposit_tx(r, 0, per_share * settled_shares, business),
  )
}

test deposit_fails_before_any_shares_are_issued() fail {
  let r = raise(0, Funded)
  run_spend(
    RaiseDatum(r),
    Deposit { per_share },
    deposit_tx(r, 0, per_share, business),
  )
}

fn owing(owed: Int, paid: Int, rounds: Int) -> Raise {
  Raise { ..funded(), owed_per_share: owed, paid_per_share: paid, rounds }
}

test deposit_succeeds_below_the_amount_owed() {
  let r = owing(per_share * 3, per_share, 1)
  run_spend(
    RaiseDatum(r),
    Deposit { per_share },
    deposit_tx(r, 1, per_share * settled_shares, business),
  )
}

test deposit_succeeds_reaching_exactly_the_amount_owed() {
  let r = owing(per_share * 2, per_share, 1)
  run_spend(
    RaiseDatum(r),
    Deposit { per_share },
    deposit_tx(r, 1, per_share * settled_shares, business),
  )
}

test deposit_fails_past_the_amount_owed() fail {
  let r = owing(per_share * 2 - 1, per_share, 1)
  run_spend(
    RaiseDatum(r),
    Deposit { per_share },
    deposit_tx(r, 1, per_share * settled_shares, business),
  )
}

test deposit_fails_once_repaid() fail {
  let r = owing(per_share * 2, per_share * 2, 2)
  run_spend(
    RaiseDatum(r),
    Deposit { per_share },
    deposit_tx(r, 2, per_share * settled_shares, business),
  )
}

test deposit_fails_without_counting_the_payment() fail {
  let r = owing(per_share * 3, per_share, 1)
  let tx = deposit_tx(r, 1, per_share * settled_shares, business)
  let tx = Transaction {
    ..tx,
    outputs: when tx.outputs is {
      [_, payout_out] -> [raise_output(Raise { ..r, rounds: 2 }), payout_out]
      _ -> fail
    },
  }
  run_spend(RaiseDatum(r), Deposit { per_share }, tx)
}

test deposit_fails_without_counting_the_payment_when_uncapped() fail {
  let r = funded()
  let tx = deposit_tx(r, 0, per_share * settled_shares, business)
  let tx = Transaction {
    ..tx,
    outputs: when tx.outputs is {
      [_, payout_out] -> [raise_output(Raise { ..r, rounds: 1 }), payout_out]
      _ -> fail
    },
  }
  run_spend(RaiseDatum(r), Deposit { per_share }, tx)
}

// --------------------------------- payouts -----------------------------------

fn payout_input(round: Int, lovelace: Int) -> Input {
  Input {
    output_reference: ref(0),
    output: cenote_output(
      PayoutDatum(Payout { id: id(), round, per_share }),
      lovelace,
      payout_name(id(), round),
    ),
  }
}

fn claim_tx(round: Int, shares: Int, taken: Int, next_round: Int) -> Transaction {
  let start = per_share * 10 + min_ada
  Transaction {
    ..placeholder,
    inputs: [payout_input(round, start)],
    outputs: [
      cenote_output(
        PayoutDatum(Payout { id: id(), round, per_share }),
        start - taken,
        payout_name(id(), round),
      ),
    ],
    mint: from_asset(policy, share_name(id(), round), -shares)
      |> merge(from_asset(policy, share_name(id(), next_round), shares)),
  }
}

fn payout_datum(round: Int) -> CenoteDatum {
  PayoutDatum(Payout { id: id(), round, per_share })
}

test claim_succeeds_and_rolls_shares() {
  run_spend(
    payout_datum(0),
    Claim { shares: 4 },
    claim_tx(0, 4, 4 * per_share, 1),
  ) && run_mint(Delegate, claim_tx(0, 4, 4 * per_share, 1))
}

test claim_succeeds_for_later_round() {
  run_spend(payout_datum(2), Claim { shares: 1 }, claim_tx(2, 1, per_share, 3))
}

test claim_fails_without_rolling_shares() fail {
  // Burn and re-mint the same round: would allow claiming again.
  run_spend(
    payout_datum(0),
    Claim { shares: 4 },
    claim_tx(0, 4, 4 * per_share, 0),
  )
}

test claim_fails_taking_more() fail {
  run_spend(
    payout_datum(0),
    Claim { shares: 4 },
    claim_tx(0, 4, 5 * per_share, 1),
  )
}

test claim_fails_with_wrong_round_shares() fail {
  let tx = claim_tx(0, 4, 4 * per_share, 1)
  let wrong = from_asset(policy, share_name(id(), 1), -4)
    |> merge(from_asset(policy, share_name(id(), 2), 4))
  run_spend(
    payout_datum(0),
    Claim { shares: 4 },
    Transaction { ..tx, mint: wrong },
  )
}

test claim_fails_minting_extra_shares() fail {
  let tx = claim_tx(0, 4, 4 * per_share, 1)
  let extra = tx.mint |> add(policy, share_name(id(), 0), 100)
  run_spend(
    payout_datum(0),
    Claim { shares: 4 },
    Transaction { ..tx, mint: extra },
  )
}

// -------------------------------- agreements ---------------------------------

fn agreement(sealed: Option<ByteArray>) -> Agreement {
  Agreement {
    id: id(),
    backer,
    backer_key,
    terms_hash: terms,
    sealed_key: sealed,
  }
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
  run_mint(
    SignAgreement,
    sign_tx(Agreement { ..agreement(None), terms_hash: docs }, Open, backer),
  )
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
  let fake = Input {
    output_reference: ref(8),
    output: Output {
      ..raise_output(raise(0, Open)),
      value: from_lovelace(min_ada),
    },
  }
  run_mint(
    SignAgreement,
    Transaction {
      ..sign_tx(agreement(None), Open, backer),
      reference_inputs: [fake],
    },
  )
}

const sealed =
  #"5555555555555555555555555555555555555555555555555555555555555555"

fn approve_tx(next: Agreement, signer: ByteArray) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: ref(0),
        output: agreement_output(agreement(None)),
      },
    ],
    reference_inputs: [raise_reference(Open)],
    outputs: [agreement_output(next)],
    extra_signatories: [signer],
  }
}

test approve_succeeds() {
  run_spend(
    AgreementDatum(agreement(None)),
    Approve { sealed_key: sealed },
    approve_tx(agreement(Some(sealed)), business),
  )
}

test approve_fails_for_non_business() fail {
  run_spend(
    AgreementDatum(agreement(None)),
    Approve { sealed_key: sealed },
    approve_tx(agreement(Some(sealed)), attacker),
  )
}

test approve_fails_redirecting_to_another_backer() fail {
  let swapped = Agreement {
    ..agreement(Some(sealed)),
    backer: attacker,
    backer_key: sealed,
  }
  run_spend(
    AgreementDatum(agreement(None)),
    Approve { sealed_key: sealed },
    approve_tx(swapped, business),
  )
}

fn close_tx(signer: ByteArray) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: ref(0),
        output: agreement_output(agreement(None)),
      },
    ],
    mint: from_asset(policy, agreement_name(id()), -1),
    extra_signatories: [signer],
  }
}

test close_agreement_succeeds() {
  run_spend(AgreementDatum(agreement(None)), CloseAgreement, close_tx(backer)) && run_mint(
    Delegate,
    close_tx(backer),
  )
}

test close_agreement_fails_for_someone_else() fail {
  run_spend(AgreementDatum(agreement(None)), CloseAgreement, close_tx(attacker))
}

// ------------------------------ cross-cutting --------------------------------

test delegate_mint_fails_without_a_cenote_spend() fail {
  let tx = Transaction {
    ..placeholder,
    inputs: [wallet_input(attacker, ref(1))],
    mint: from_asset(policy, share_name(id(), 0), 1_000),
  }
  run_mint(Delegate, tx)
}

test raise_without_state_token_cannot_be_spent() fail {
  let r = raise(0, Open)
  let fake = Input {
    output_reference: ref(0),
    output: Output { ..raise_output(r), value: from_lovelace(min_ada) },
  }
  run_spend(
    RaiseDatum(r),
    Cancel,
    Transaction { ..cancel_tx(r, business), inputs: [fake] },
  )
}

test backing_without_its_token_cannot_be_spent() fail {
  let b = backing(3, backer)
  let fake = Input {
    output_reference: ref(10),
    output: Output { ..backing_output(b), value: from_lovelace(3 * price) },
  }
  run_spend_at(
    BackingDatum(b),
    CancelBacking,
    ref(10),
    Transaction { ..cancel_backing_tx(Open, backer), inputs: [fake] },
  )
}

test raise_rejects_payout_actions() fail {
  run_spend(
    RaiseDatum(funded()),
    Claim { shares: 1 },
    deposit_tx(funded(), 0, per_share * settled_shares, business),
  )
}

test backing_rejects_raise_actions() fail {
  run_spend_at(
    BackingDatum(backing(3, backer)),
    Lock,
    ref(10),
    cancel_backing_tx(Open, backer),
  )
}

test cenote_utxo_at_a_staked_address_cannot_be_spent() fail {
  // Same script, but with a stake part: not the one canonical address.
  let r = raise(0, Open)
  let staked = Input {
    output_reference: ref(0),
    output: Output {
      ..raise_output(r),
      address: address.from_script(policy)
        |> address.with_delegation_script(other_policy),
    },
  }
  run_spend(
    RaiseDatum(r),
    Cancel,
    Transaction { ..cancel_tx(r, business), inputs: [staked] },
  )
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
