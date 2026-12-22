import { describe, expect, it } from 'vitest';

// Cursor format follows docs/cursor-compatibility.md
function encodeCursor(sort: string, id: string): string {
  return Buffer.from(`${sort}:${id}`, 'utf8').toString('base64url');
}

function decodeCursor(raw: string, expectedSort: string): string {
  const decoded = Buffer.from(raw, 'base64url').toString('utf8');
  const idx = decoded.indexOf(':');
  if (idx <= 0) throw new Error('Malformed cursor');
  const sort = decoded.slice(0, idx);
  const id = decoded.slice(idx + 1);
  if (sort !== expectedSort || !id) throw new Error('Invalid cursor sort or id');
  return id;
}

describe('stream cursor round trip (#948)', () => {
  it('round-trips sort keys and edge IDs and rejects truncated/wrong-sort cursors', () => {
    const maxId = '18446744073709551615';
    const token = encodeCursor('created_at', maxId);
    expect(decodeCursor(token, 'created_at')).toBe(maxId);

    expect(() => decodeCursor(token, 'amount')).toThrow();
    expect(() => decodeCursor(token.slice(0, 4), 'created_at')).toThrow();
  });
});
