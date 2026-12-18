import { describe, expect, test } from "bun:test";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import type { SierpinskiClient } from "./client.js";
import {
  ConfidentialWallet,
  decodeNotePlaintext,
  encodeNotePlaintext,
  hashNote,
  openOutputNote,
  sealOutputNote,
  type OutputNote,
  NOTE_PLAINTEXT_HEADER_LEN,
} from "./confidential-wallet.js";
import { generateKemKeyPair } from "./kem-wrap.js";

const RCM = new Uint8Array(32).fill(0x11);
const OWNER = new Uint8Array(32).fill(0x22);
const MEMO_HASH = new Uint8Array(32).fill(0x33);
const MEMO = new TextEncoder().encode("invoice-42");

const output: OutputNote = {
  value: 250n,
  rcm: RCM,
  owner: OWNER,
  memoHash: MEMO_HASH,
  memo: MEMO,
};

const commitment = hashNote(1, output.value, RCM, OWNER, MEMO_HASH);

describe("note ciphertext envelopes", () => {
  test("encodes the plaintext layout the wallet contract pins", () => {
    const encoded = encodeNotePlaintext(1, output);
    expect(encoded.length).toBe(NOTE_PLAINTEXT_HEADER_LEN + MEMO.length);
    expect(encoded[0]).toBe(1);
    const dv = new DataView(encoded.buffer);
    expect(dv.getBigUint64(1, true)).toBe(1n);
    expect(dv.getBigUint64(9, true)).toBe(250n);
    expect(bytesToHex(encoded.slice(17, 49))).toBe(bytesToHex(RCM));
    expect(bytesToHex(encoded.slice(49, 81))).toBe(bytesToHex(OWNER));
    expect(bytesToHex(encoded.slice(81, 113))).toBe(bytesToHex(MEMO_HASH));
    expect(dv.getUint16(113, true)).toBe(MEMO.length);
    expect(bytesToHex(encoded.slice(115))).toBe(bytesToHex(MEMO));

    const decoded = decodeNotePlaintext(encoded);
    expect(decoded.tokenId).toBe(1);
    expect(decoded.value).toBe(250n);
    expect(bytesToHex(decoded.memo)).toBe(bytesToHex(MEMO));
  });

  test("round-trips a sealed output note", async () => {
    const recipient = generateKemKeyPair(new Uint8Array(64).fill(7));
    const envelope = await sealOutputNote(1, output, recipient.publicKey);
    const note = await openOutputNote(envelope, recipient.secretKey, commitment);
    expect(note.tokenId).toBe(1);
    expect(note.value).toBe(250n);
    expect(bytesToHex(note.memoHash)).toBe(bytesToHex(MEMO_HASH));
    expect(bytesToHex(note.memo)).toBe(bytesToHex(MEMO));
  });

  test("wrong key, tampering and a mismatched commitment fail closed", async () => {
    const recipient = generateKemKeyPair(new Uint8Array(64).fill(8));
    const other = generateKemKeyPair(new Uint8Array(64).fill(9));
    const envelope = await sealOutputNote(1, output, recipient.publicKey);

    await expect(
      openOutputNote(envelope, other.secretKey, commitment),
    ).rejects.toBeDefined();

    const tampered = Uint8Array.from(envelope);
    tampered[tampered.length - 1] ^= 0x01;
    await expect(
      openOutputNote(tampered, recipient.secretKey, commitment),
    ).rejects.toBeDefined();

    // A valid envelope opened against the wrong leaf is rejected.
    await expect(
      openOutputNote(envelope, recipient.secretKey, new Uint8Array(32).fill(0x44)),
    ).rejects.toThrow("does not match the commitment");
  });

  test("syncNotes opens only this wallet's envelopes", async () => {
    const recipient = generateKemKeyPair(new Uint8Array(64).fill(0x0a));
    const other = generateKemKeyPair(new Uint8Array(64).fill(0x0b));
    const ours = await sealOutputNote(1, output, recipient.publicKey);
    const theirs = await sealOutputNote(1, output, other.publicKey);

    const leaf = {
      index: 0,
      commitment: bytesToHex(commitment),
    };
    const fake = {
      getPoolLeaves: async () => ({ count: 1, from: 0, leaves: [leaf] }),
      getNoteCiphertexts: async () => ({
        notes: [{ commitment: leaf.commitment, envelopes: [bytesToHex(theirs), bytesToHex(ours)] }],
      }),
    } as unknown as SierpinskiClient;

    const wallet = new ConfidentialWallet(fake);
    const notes = await wallet.syncNotes("MYRT", recipient.secretKey);
    expect(notes.length).toBe(1);
    expect(notes[0].index).toBe(0);
    expect(notes[0].value).toBe(250n);
    expect(bytesToHex(notes[0].memoHash)).toBe(bytesToHex(MEMO_HASH));
  });

  test("publishNotes seals to recipient and auditor, skipping zero outputs", async () => {
    const recipient = generateKemKeyPair(new Uint8Array(64).fill(0x0c));
    const auditor = generateKemKeyPair(new Uint8Array(64).fill(0x0d));
    const calls: { commitment: string; envelopes: string[] }[] = [];
    const fake = {
      submitNotes: async (params: { token: string; commitment: string; envelopes: string[] }) => {
        calls.push({ commitment: params.commitment, envelopes: params.envelopes });
        return { status: "ok", commitment: params.commitment, envelopes: params.envelopes.length };
      },
    } as unknown as SierpinskiClient;

    const wallet = new ConfidentialWallet(fake);
    const dummy: OutputNote = {
      value: 0n,
      rcm: new Uint8Array(32).fill(0x55),
      owner: OWNER,
      memoHash: new Uint8Array(32),
    };

    await wallet.publishNotes("MYRT", 1, [output, dummy], {
      recipientPk: recipient.publicKey,
      auditorPk: auditor.publicKey,
    });

    expect(calls.length).toBe(1);
    expect(calls[0].commitment).toBe(bytesToHex(commitment));
    expect(calls[0].envelopes.length).toBe(2);

    // The auditor envelope opens to the same note.
    const auditNote = await openOutputNote(
      hexToBytes(calls[0].envelopes[1]),
      auditor.secretKey,
      commitment,
    );
    expect(auditNote.value).toBe(250n);
  });
});
