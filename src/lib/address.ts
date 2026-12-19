import { StrKey } from "@stellar/stellar-sdk";

// Stellar addresses are canonical uppercase base32 strkeys, but callers
// sometimes send leading/trailing whitespace or lowercase spellings. Normalize
// those before matching so every rendering of one address filters identically,
// and reject values that are neither a valid Ed25519 account (`G...`) nor a
// valid contract (`C...`) address — including muxed (`M...`) addresses, which
// the stream contract never accepts as a sender, recipient, or token issuer.
// Returns null when the input cannot be normalized safely.
export function normalizeAddress(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }

  const candidate = raw.trim().toUpperCase();
  if (!candidate || /\s/.test(candidate)) {
    return null;
  }

  // Reject muxed account addresses (`M...`) and any non-G / non-C strkey prefixes.
  if (!candidate.startsWith("G") && !candidate.startsWith("C")) {
    return null;
  }

  try {
    if (StrKey.isValidEd25519PublicKey(candidate) || StrKey.isValidContract(candidate)) {
      return candidate;
    }
  } catch {
    return null;
  }

  return null;
}