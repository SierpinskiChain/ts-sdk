import { AppStateClient } from "@sierpinskichain/sdk/app-state";

/**
 * App Namespace walkthrough. Requires a node with the private app-state surface
 * and a wallet that can sign text (TriWallet `spc_signMessage` or an HD key).
 *
 * Set SIERPINSKI_RPC_URL / SIERPINSKI_RPC_TOKEN and the two addresses below.
 */
const NODE_URL = process.env.SIERPINSKI_RPC_URL ?? "http://127.0.0.1:40506";
const AUTH_TOKEN = process.env.SIERPINSKI_RPC_TOKEN;
const OWNER = process.env.SIERPINSKI_APP_OWNER ?? "2zDGnzwBeJdccJDQyRfPRZ.sp";
const MEMBER = process.env.SIERPINSKI_APP_MEMBER ?? "8B7AaEZ6Dv9gSjRzGdtgBCBbJ9j7CnnHH5XKcsf7B5gD.sp";

/** Replace with a real signer (TriWallet or HdWallet). */
declare function signText(text: string): Promise<{ pubkeyHex: string; signatureHex: string }>;

async function main(): Promise<void> {
  const app = new AppStateClient({ nodeUrl: NODE_URL, authToken: AUTH_TOKEN });

  const created = await app.createApp({ appId: "notes", address: OWNER });
  console.log("namespace:", created.namespaceId, "height:", created.height);

  // Optional: grant a reader. The sealed key travels off-chain; only the
  // 32-byte commitment is committed.
  await app.grant({
    namespaceId: created.namespaceId,
    address: OWNER,
    member: MEMBER,
    role: "reader",
    keyVersion: 1,
  });

  // Writes: ask the node for the exact preimage per op, sign it, submit proofs.
  const value = "hello from the app-state example";
  const nonce = Date.now();
  const prepared = await app.prepare({
    op: "appPut",
    namespaceId: created.namespaceId,
    key: "note:1",
    address: OWNER,
    value,
    encoding: "utf8",
    nonce,
  });
  const proofs = await Promise.all(
    prepared.ops.map(async (op) => {
      const signed = await signText(op.preimage);
      return { pubkey: signed.pubkeyHex, signature: signed.signatureHex, nonce: op.nonce };
    }),
  );
  const put = await app.put({
    namespaceId: created.namespaceId,
    key: "note:1",
    address: OWNER,
    value,
    encoding: "utf8",
    proofs,
  });
  console.log("put:", put.opId, "chunks:", put.chunks, "height:", put.height);

  // Reads can reuse a wallet-signed session instead of signing every call.
  const entry = await app.get({ namespaceId: created.namespaceId, key: "note:1", address: OWNER });
  console.log("read:", new TextDecoder().decode(entry.value));

  const root = await app.root(created.namespaceId);
  console.log("root:", root.rootHex, "keyVersion:", root.keyVersion);

  // Lifecycle: freeze -> thaw -> retire (owner only).
  await app.freeze({ namespaceId: created.namespaceId, address: OWNER });
  await app.unfreeze({ namespaceId: created.namespaceId, address: OWNER });
  await app.retire({ namespaceId: created.namespaceId, address: OWNER });
  console.log("retired:", created.namespaceId);
}

void main();
