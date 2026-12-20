import { createHash, timingSafeEqual } from "node:crypto";

// Compares two secrets in constant time. Both inputs are hashed to a fixed
// 32-byte digest first so the comparison never short-circuits on a length
// difference (timingSafeEqual throws on unequal buffer lengths, and comparing
// raw strings with `===` leaks a timing signal). Shared by every bearer token
// check (metrics, admin) so they stay consistent.
export function tokenMatches(provided: string, expected: string): boolean {
  const providedDigest = createHash("sha256").update(provided).digest();
  const expectedDigest = createHash("sha256").update(expected).digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}
