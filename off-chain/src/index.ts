// Library entry point: the framework-agnostic core, importable from a backend
// or a browser frontend:
//
//   import { CenoteContract, ProtocolSettings, decodeDatum } from "cenote-off-chain";
//
// Node-only helpers (environment, wallets from a mnemonic, deployment files)
// live behind the "cenote-off-chain/node" subpath so they never reach a
// browser bundle.
export * from "./codec.js";
export * from "./contract.js";
export * from "./settings.js";
