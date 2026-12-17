// Parsers for the query string parameters accepted by the stream routes.

import { MAX_INT128, MAX_UINT64, parseUnsignedInteger } from "./unsigned-integer.js";

export function parseIncludeTotal(raw: string | undefined): boolean {
  return raw === "true";
}

export function parseCancelled(raw: string | undefined): boolean | undefined {
  if (raw === "true") return true;
  if (raw === "false") return false;
  return undefined;
}

// Parses an `at` Unix timestamp in seconds. Returns null if it is not a u64.
export function parseAtTimestamp(raw: string | undefined): bigint | null {
  return parseUnsignedInteger(raw, MAX_UINT64);
}

// Parses an amount string (non-negative integer). Returns null if invalid, negative, decimal, or non-numeric.
export function parseAmount(raw: string | undefined): bigint | null {
  return parseUnsignedInteger(raw, MAX_INT128);
}

/**
 * Parses a stream reference filter as either `0x`-prefixed hex bytes or UTF-8
 * text, up to 64 bytes. Returns null when empty, invalid hex, or > 64 bytes.
 */
export function parseReferenceFilter(raw: string): Buffer | null {
  if (raw.length === 0) return null;

  let bytes: Buffer;
  if (raw.startsWith("0x") || raw.startsWith("0X")) {
    const hex = raw.slice(2);
    if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
      return null;
    }
    bytes = Buffer.from(hex, "hex");
  } else {
    bytes = Buffer.from(raw, "utf8");
  }

  if (bytes.length > 64) return null;
  return bytes;
}
