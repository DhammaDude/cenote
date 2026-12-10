import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";

import { cenoteScript, hasBundledBlueprint } from "./contract.js";
import {
  CENOTE_DEPLOYMENT_FILE,
  type CenoteEnv,
  createCenoteFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  loadCenoteDeployment,
  loadEnv,
  resolveNetwork,
  saveCenoteDeployment,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { launchSettings, settingsRefFor } from "./settings.js";

// Command line for Cenote: deploy a Settings instance and the protocol config,
// then drive raises from a mnemonic wallet (see .env.example). Submits to the
// local devnet when ../.env has INDEXER_URL, else to Demeter.
//
//   npm start                                   # status
//   npx tsx src/cli.ts deploy [feeBps] [feeAddress|wallet] [applyDelayMs] [minDurationMs] [maxDurationMs]
//   npx tsx src/cli.ts pause | unpause
//   npx tsx src/cli.ts raises
//   npx tsx src/cli.ts create <goalAda> <sharePriceAda> <minutes> [minTargetAda] [terms text]
//   npx tsx src/cli.ts back <id> <shares>
//   npx tsx src/cli.ts unback <id>            # take back the wallet's backings
//   npx tsx src/cli.ts backings <id>
//   npx tsx src/cli.ts lock <id> | cancel <id>
//   npx tsx src/cli.ts settle <id> | refund <id>
//   npx tsx src/cli.ts deposit <id> <perShareAda>
//   npx tsx src/cli.ts claim <id> <round> <shares>
//
// The relayer (../relayer) does lock, settle and refund on its own.

const ADA = 1_000_000n;

const ada = (lovelace: bigint) => {
  const whole = lovelace / ADA;
  const frac = (lovelace % ADA).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
};

function toLovelace(value: string): bigint {
  if (!/^\d+(\.\d{1,6})?$/.test(value)) throw new Error(`not an ADA amount: ${value}`);
  const [whole, frac = ""] = value.split(".");
  return BigInt(whole!) * ADA + BigInt(frac.padEnd(6, "0"));
}

function requireEnv(): CenoteEnv {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build");
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. See .env.example.`,
    );
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadCenoteDeployment();
  if (deployment === null) {
    throw new Error(`No deployment (${CENOTE_DEPLOYMENT_FILE} missing). Run: npx tsx src/cli.ts deploy`);
  }
  if (deployment.network !== env.network && env.provider.kind !== "yaci") {
    throw new Error(`${CENOTE_DEPLOYMENT_FILE} is for ${deployment.network}, not ${env.network}`);
  }
  return createCenoteFromEnv({ env, deployment });
}

async function submit(
  built: { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string },
  provider: Parameters<typeof waitForTx>[0],
  address: string,
): Promise<string> {
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  return built.txHash;
}

async function printStatus(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled. Build the on-chain component first.");
    return;
  }
  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }
  const deployment = loadCenoteDeployment();
  if (deployment === null) {
    console.log("Environment ready. No deployment yet: npx tsx src/cli.ts deploy");
    return;
  }
  const { contract, settings } = await createCenoteFromEnv({ env: env.env, deployment });
  console.log(`Cenote on ${deployment.network}`);
  console.log(`  script: ${contract.script.address}`);
  console.log(`  policy: ${contract.script.policyId}`);
  console.log(`  fee:    ${deployment.feeBps} bps to ${deployment.feeAddress}`);
  try {
    console.log(`  paused: ${(await settings.read()).paused}`);
  } catch (err) {
    console.log(`  settings: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function deploy(
  feeBps: number,
  feeAddress: string | undefined,
  applyDelay: number,
  minDurationMs?: number,
  maxDurationMs?: number,
) {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}... from the devnet faucet.`);
  }
  const network = await resolveNetwork(env, provider);
  const { built, deployment: settings } = await launchSettings({
    provider,
    wallet,
    network,
    applyDelay,
  });
  const txHash = await submit(built, provider, address);
  saveDeployment(settings);
  const ref = settingsRefFor(settings, env.networkId);
  const config = {
    settings: ref,
    feeBps,
    feeAddress: feeAddress ?? address,
    minDurationMs,
    maxDurationMs,
  };
  const script = cenoteScript(config, network);
  saveCenoteDeployment({
    network: env.network,
    settings,
    feeBps,
    feeAddress: config.feeAddress,
    ...(minDurationMs === undefined ? {} : { minDurationMs }),
    ...(maxDurationMs === undefined ? {} : { maxDurationMs }),
    policyId: script.policyId,
    address: script.address,
  });
  console.log("Cenote deployed (Settings launched, pause_protocol = false).");
  console.log(`  tx:     ${txHash}`);
  console.log(`  script: ${script.address}`);
  console.log(`  policy: ${script.policyId}`);
  console.log(`  saved:  ${DEPLOYMENT_FILE}, ${CENOTE_DEPLOYMENT_FILE}`);
}

async function setPaused(paused: boolean): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  const state = await settings.read();
  if (state.paused === paused && state.pending === null) {
    console.log(`Already pause_protocol = ${paused}.`);
    return;
  }
  let applyAfter: number;
  if (state.pending?.paused === paused) {
    applyAfter = state.pending.applyAfter;
  } else {
    const proposal = await settings.proposePaused(paused);
    console.log(`Proposed pause_protocol = ${paused}: ${await submit(proposal.built, provider, address)}`);
    applyAfter = proposal.applyAfter;
  }
  await waitUntil(provider, applyAfter);
  console.log(`Applied: ${await submit(await settings.apply(), provider, address)}`);
}

async function listRaises(): Promise<void> {
  const { contract } = await connect();
  const raises = await contract.raises();
  if (raises.length === 0) console.log("No raises yet.");
  const backings = await contract.backings();
  for (const { raise } of raises) {
    const pending = backings
      .filter((b) => b.backing.id === raise.id)
      .reduce((n, b) => n + b.backing.shares * raise.sharePrice, 0n);
    console.log(
      `${raise.id}  ${raise.status.padEnd(9)} settled ${ada(raise.raised)}, backed ${ada(pending)} ` +
        `(min ${ada(raise.minTarget)}, goal ${ada(raise.goal)}) ADA, ` +
        `share ${ada(raise.sharePrice)} ADA, deadline ${new Date(raise.deadline).toISOString()}, ` +
        `rounds ${raise.rounds}`,
        raise.owedPerShare > 0n
          ? `paid ${raise.paidPerShare} of ${raise.owedPerShare} lovelace per share`
          : `paid ${raise.paidPerShare} lovelace per share`,
    );
  }
}

async function withRaise(id: string) {
  const ctx = await connect();
  const found = await ctx.contract.raise(id);
  if (found === undefined) throw new Error(`No raise ${id}`);
  return { ...ctx, found, address: await ctx.wallet.getChangeAddress() };
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const need = (n: number, usage: string) => {
    if (args.length < n) throw new Error(`usage: ${usage}`);
  };

  switch (command) {
    case undefined:
    case "status":
      return printStatus();
    case "deploy":
      return deploy(
        Number(args[0] ?? "300"),
        args[1] && args[1] !== "wallet" ? args[1] : undefined,
        Number(args[2] ?? "0"),
        args[3] === undefined ? undefined : Number(args[3]),
        args[4] === undefined ? undefined : Number(args[4]),
      );
    case "settings-init":
      return deploy(300, undefined, Number(args[0] ?? "0"));
    case "pause":
      return setPaused(true);
    case "unpause":
      return setPaused(false);
    case "raises":
      return listRaises();
    case "create": {
      need(3, "create <goalAda> <sharePriceAda> <minutes> [minTargetAda] [terms text] [--owed=<adaPerShare>]");
      const owedFlag = args.find((a) => a.startsWith("--owed="));
      if (owedFlag) args.splice(args.indexOf(owedFlag), 1);
      const { contract, provider, wallet } = await connect();
      const address = await wallet.getChangeAddress();
      await topupOnDevnet(provider, address, "10000");
      const hasMin = args[3] !== undefined && /^\d+(\.\d+)?$/.test(args[3]);
      const terms = args.slice(hasMin ? 4 : 3).join(" ") || "Cenote offering terms";
      const { built, id } = await contract.createRaise({
        ...(hasMin ? { minTarget: toLovelace(args[3]!) } : {}),
        goal: toLovelace(args[0]!),
        sharePrice: toLovelace(args[1]!),
        deadline: Date.now() + Number(args[2]) * 60_000,
        termsHash: bytesToHex(sha256(utf8ToBytes(terms))),
        docsHash: bytesToHex(sha256(utf8ToBytes(""))),
        ...(owedFlag ? { owedPerShare: toLovelace(owedFlag.slice("--owed=".length)) } : {}),
      });
      console.log(`Raise ${id} created: ${await submit(built, provider, address)}`);
      return;
    }
    case "back": {
      need(2, "back <id> <shares>");
      const { contract, provider, found, address } = await withRaise(args[0]!);
      console.log(`Backed: ${await submit(await contract.back(found, BigInt(args[1]!)), provider, address)}`);
      return;
    }
    case "cancel": {
      need(1, "cancel <id>");
      const { contract, provider, found, address } = await withRaise(args[0]!);
      console.log(`Cancelled: ${await submit(await contract.cancel(found), provider, address)}`);
      return;
    }
    case "backings": {
      need(1, "backings <id>");
      const { contract, found } = await withRaise(args[0]!);
      for (const { utxo, backing } of await contract.backings(args[0]!)) {
        console.log(
          `${utxo.input.txHash}#${utxo.input.outputIndex}  ${backing.shares} shares ` +
            `(${ada(backing.shares * found.raise.sharePrice)} ADA) from ${backing.backer}`,
        );
      }
      return;
    }
    case "unback": {
      need(1, "unback <id>");
      const { contract, provider, found, address } = await withRaise(args[0]!);
      const mine = (await contract.backings(args[0]!)).filter((b) => b.backing.backer === address);
      if (mine.length === 0) throw new Error("This wallet has no backings of that raise");
      for (const b of mine) {
        console.log(`Taken back: ${await submit(await contract.cancelBacking(b, found), provider, address)}`);
      }
      return;
    }
    case "lock": {
      need(1, "lock <id>");
      const { contract, provider, found, address } = await withRaise(args[0]!);
      const built = await contract.lock(found, await contract.backings(args[0]!));
      console.log(`Locked: ${await submit(built, provider, address)}`);
      return;
    }
    case "settle":
    case "refund": {
      need(1, `${command} <id>`);
      const ctx = await withRaise(args[0]!);
      let found = ctx.found;
      for (;;) {
        const backings = await ctx.contract.backings(args[0]!);
        if (backings.length === 0) break;
        const built =
          command === "settle"
            ? await ctx.contract.settle(found, backings)
            : await ctx.contract.refund(found, backings);
        console.log(`${command === "settle" ? "Settled" : "Refunded"}: ${await submit(built, ctx.provider, ctx.address)}`);
        const next = await ctx.contract.raise(args[0]!);
        if (next === undefined) throw new Error("The raise disappeared");
        found = next;
      }
      return;
    }
    case "deposit": {
      need(2, "deposit <id> <perShareAda>");
      const { contract, provider, found, address } = await withRaise(args[0]!);
      const built = await contract.deposit(found, toLovelace(args[1]!));
      console.log(`Deposited: ${await submit(built, provider, address)}`);
      return;
    }
    case "claim": {
      need(3, "claim <id> <round> <shares>");
      const { contract, provider, address } = await withRaise(args[0]!);
      const payout = (await contract.payouts(args[0]!)).find(
        (p) => p.payout.round === Number(args[1]),
      );
      if (payout === undefined) throw new Error(`No payout round ${args[1]}`);
      const built = await contract.claim(payout, BigInt(args[2]!));
      console.log(`Claimed: ${await submit(built, provider, address)}`);
      return;
    }
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | deploy | pause | unpause | raises | ` +
          "create | back | unback | backings | lock | cancel | settle | refund | deposit | claim",
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
