/**
 * MPC request envelopes and binding — mirrors `services/mpc/proto/envelope.ts`.
 *
 * The client builds the envelope locally and computes `binding.tx_hash` from
 * the unsigned transaction fields. The coordinator and every signer recompute
 * the same hash and reject a mismatch, so a tampered or mismatched payload can
 * never be signed. This module must stay byte-for-byte compatible with the
 * service; the KATs in `mpc.test.ts` pin the transfer and treasury preimages.
 */
import { blake3 } from "@noble/hashes/blake3";
import { mpcThresholdPreimage, tokenTransferPreimage, transferPreimage } from "./domain.js";
import type {
  ContractCallPayload,
  SignBinding,
  SignKind,
  SignPayload,
  SignRequestEnvelope,
  TokenTransferPayload,
  TransferPayload,
  TreasuryExecPayload,
} from "./mpc-types.js";
import { mpcFail } from "./mpc-types.js";
import { fromHex, toHex } from "./wallet-transaction.js";

const UTF8 = new TextEncoder();

export interface EnvelopeDefaults {
  requestId?: string;
  chainId?: bigint;
  purpose?: string;
  dappOrigin?: string;
  policyId?: string;
  expiresAtMs?: number;
  threshold?: { t: number; n: number };
  rounds?: { signers: string[] };
}

/** The exact bytes an MPC signature covers for this envelope. */
export function envelopePreimage(envelope: SignRequestEnvelope): Uint8Array {
  const p = envelope.payload;
  switch (envelope.kind) {
    case "transfer": {
      const t = p as TransferPayload;
      return transferPreimage(big(t.chain_id), t.from, t.to, big(t.amount), big(t.nonce));
    }
    case "token_transfer": {
      const t = p as TokenTransferPayload;
      return tokenTransferPreimage(
        big(t.chain_id),
        t.from,
        t.token_symbol,
        t.to,
        big(t.amount),
        big(t.nonce),
      );
    }
    case "contract_call": {
      const c = p as ContractCallPayload;
      // `callContract` on the node verifies a raw signature over the
      // chain-bound UTF-8 preimage (rpc_server.zig `verifyContractCallerAuth`).
      // The aggregate must match those bytes, not a v2 caller-auth frame.
      return UTF8.encode(
        `spc-contract-call-v1|${c.chain_id}|${c.contract_sp}|${c.method}|${c.args}|${c.timestamp_ms}|${c.nonce}`,
      );
    }
    case "treasury_exec": {
      const t = p as TreasuryExecPayload;
      const data = t.data ? fromHex(t.data) : new Uint8Array(0);
      return mpcThresholdPreimage(
        big(t.chain_id),
        big(t.account_id),
        big(t.tx_id),
        t.proposal_type,
        data,
      );
    }
  }
}

/** Expected `binding.tx_hash` (lowercase hex). */
export function computeBindingHash(envelope: SignRequestEnvelope): string {
  return toHex(blake3(envelopePreimage(envelope)));
}

/** Fill `binding.tx_hash` in place and return the envelope. */
export function withBinding(envelope: SignRequestEnvelope): SignRequestEnvelope {
  envelope.binding.tx_hash = computeBindingHash(envelope);
  return envelope;
}

/** Client-side guard: refuse to send an envelope whose declared hash is wrong. */
export function assertClientBinding(envelope: SignRequestEnvelope): void {
  const expected = computeBindingHash(envelope);
  if (expected !== envelope.binding.tx_hash.toLowerCase()) {
    mpcFail("BINDING_MISMATCH", "envelope binding does not commit to the payload");
  }
}

// ── Builders ─────────────────────────────────────────────────────────────────

export function transferEnvelope(
  from: string,
  to: string,
  amount: bigint,
  nonce: bigint,
  defaults: EnvelopeDefaults = {},
): SignRequestEnvelope {
  return finish(
    "transfer",
    from,
    { chain_id: chainId(defaults), from, to, amount: amount.toString(), nonce: nonce.toString() },
    nonce,
    defaults,
  );
}

export function tokenTransferEnvelope(
  from: string,
  tokenSymbol: string,
  to: string,
  amount: bigint,
  nonce: bigint,
  defaults: EnvelopeDefaults = {},
): SignRequestEnvelope {
  return finish(
    "token_transfer",
    from,
    {
      chain_id: chainId(defaults),
      from,
      token_symbol: tokenSymbol,
      to,
      amount: amount.toString(),
      nonce: nonce.toString(),
    },
    nonce,
    defaults,
  );
}

export function contractCallEnvelope(
  from: string,
  contractSp: string,
  method: string,
  args: string,
  principal: bigint,
  timestampMs: number | bigint,
  nonce: bigint,
  defaults: EnvelopeDefaults = {},
): SignRequestEnvelope {
  return finish(
    "contract_call",
    from,
    {
      chain_id: chainId(defaults),
      contract_sp: contractSp,
      method,
      args,
      principal: principal.toString(),
      timestamp_ms: BigInt(timestampMs).toString(),
      nonce: nonce.toString(),
    },
    nonce,
    defaults,
  );
}

export function treasuryExecEnvelope(
  account: string,
  accountId: bigint,
  txId: bigint,
  proposalType: number,
  dataHex: string | undefined,
  defaults: EnvelopeDefaults = {},
): SignRequestEnvelope {
  const payload: TreasuryExecPayload = {
    chain_id: chainId(defaults),
    account_id: accountId.toString(),
    tx_id: txId.toString(),
    proposal_type: proposalType,
  };
  if (dataHex) payload.data = dataHex.toLowerCase();
  return finish("treasury_exec", account, payload, txId, defaults);
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function finish(
  kind: SignKind,
  account: string,
  payload: SignPayload,
  nonce: bigint,
  defaults: EnvelopeDefaults,
): SignRequestEnvelope {
  const envelope: SignRequestEnvelope = {
    request_id: defaults.requestId ?? randomRequestId(),
    account,
    kind,
    binding: {
      tx_hash: "",
      nonce: nonce.toString(),
      expires_at_ms: defaults.expiresAtMs ?? Date.now() + 5 * 60_000,
    } satisfies SignBinding,
    purpose: defaults.purpose ?? "mpc_request",
    dapp_origin: defaults.dappOrigin ?? "unspecified",
    policy_id: defaults.policyId ?? "",
    payload,
  };
  if (defaults.threshold) envelope.threshold = defaults.threshold;
  if (defaults.rounds) envelope.rounds = defaults.rounds;
  return withBinding(envelope);
}

function chainId(defaults: EnvelopeDefaults): string {
  return (defaults.chainId ?? 1n).toString();
}

function big(value: string): bigint {
  return BigInt(value);
}

/** `request_id` must match `[A-Za-z0-9._:-]+` (see the service parser). */
export function randomRequestId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return `mpc-${cryptoObj.randomUUID()}`;
  }
  // Fallback for environments without WebCrypto UUIDs; still unique enough for
  // idempotency within a request window, and matches the allowed charset.
  let out = "mpc-";
  const bytes = cryptoObj ? cryptoObj.getRandomValues(new Uint8Array(16)) : null;
  if (bytes) {
    for (const b of bytes) out += b.toString(16).padStart(2, "0");
  } else {
    out += `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
  return out;
}
