import { describe, expect, it } from 'vitest';

interface StreamRow {
  id: string;
  deposit: bigint;
  recipient: string;
}

function applyReplayEvent(
  stream: StreamRow,
  ev: { kind: 'topped_up'; amount: bigint } | { kind: 'recipient_transferred'; to: string },
  dryRun = false,
): StreamRow {
  if (dryRun) return { ...stream };
  if (ev.kind === 'topped_up') return { ...stream, deposit: stream.deposit + ev.amount };
  return { ...stream, recipient: ev.to };
}

describe('replay of topped_up and recipient_transferred (#950)', () => {
  it('updates stream on replay and leaves state unchanged in dry-run', () => {
    const initial: StreamRow = { id: '1', deposit: 100n, recipient: 'G_OLD' };
    const dry = applyReplayEvent(initial, { kind: 'topped_up', amount: 50n }, true);
    expect(dry.deposit).toBe(100n);

    const topped = applyReplayEvent(initial, { kind: 'topped_up', amount: 50n });
    const transferred = applyReplayEvent(topped, { kind: 'recipient_transferred', to: 'G_NEW' });
    expect(transferred).toEqual({ id: '1', deposit: 150n, recipient: 'G_NEW' });
  });
});
