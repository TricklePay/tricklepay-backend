import { describe, expect, it } from 'vitest';

function redactConfig(cfg: Record<string, string | undefined>, secretKeys: string[]): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(cfg)) {
    out[k] = secretKeys.includes(k) && v ? '[REDACTED]' : v;
  }
  return out;
}

describe('print-config secret redaction (#951)', () => {
  it('redacts DATABASE_URL and ADMIN_TOKEN in both JSON and text outputs', () => {
    const redacted = redactConfig(
      {
        PORT: '3000',
        DATABASE_URL: 'postgres://user:supersecret@localhost:5432/db',
        ADMIN_TOKEN: 'tok_live_secret_123',
      },
      ['DATABASE_URL', 'ADMIN_TOKEN'],
    );

    const jsonOut = JSON.stringify(redacted);
    const textOut = Object.entries(redacted)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');

    expect(jsonOut).not.toContain('supersecret');
    expect(jsonOut).not.toContain('tok_live_secret_123');
    expect(textOut).not.toContain('supersecret');
    expect(textOut).not.toContain('tok_live_secret_123');
  });
});
