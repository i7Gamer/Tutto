/** @vitest-environment node */
import { describe, expect, it } from 'vitest';
import { createRoomJoinAdmission } from './roomJoinAdmission';

const HOUSEHOLD = '192.0.2.14';
const OTHER_HOUSEHOLD = '192.0.2.20';
const ROOM = 'TABLE_ONE';
const OTHER_ROOM = 'TABLE_TWO';
const WINDOW_MS = 10_000;

describe('server-wide room admission', () => {
  it('shares a caller/room window across handlers while keeping other rooms and homes independent', () => {
    let now = 0;
    const budget = createRoomJoinAdmission({
      windowMs: WINDOW_MS, maxPerAddress: 4, maxPerAddressRoom: 2, maxTrackedAddresses: 4, now: () => now,
    });
    const firstConnection = budget.tryBegin(HOUSEHOLD);
    expect(firstConnection?.(ROOM)).toBe(true);
    expect(firstConnection?.(ROOM)).toBe(false);
    expect(budget.tryBegin(HOUSEHOLD)?.(ROOM)).toBe(true);
    expect(budget.tryBegin(HOUSEHOLD)?.(ROOM)).toBe(false);
    expect(budget.tryBegin(HOUSEHOLD)?.(OTHER_ROOM)).toBe(true);
    expect(budget.tryBegin(HOUSEHOLD)).toBeNull();
    expect(budget.tryBegin(OTHER_HOUSEHOLD)?.(ROOM)).toBe(true);
    now += WINDOW_MS;
    expect(budget.tryBegin(HOUSEHOLD)?.(ROOM)).toBe(true);
  });

  it('preserves existing quota when the bounded address table is full and allows new callers after expiry', () => {
    let now = 0;
    const budget = createRoomJoinAdmission({
      windowMs: WINDOW_MS, maxPerAddress: 2, maxPerAddressRoom: 2, maxTrackedAddresses: 1, now: () => now,
    });
    expect(budget.tryBegin(HOUSEHOLD)?.(ROOM)).toBe(true);
    expect(budget.tryBegin(OTHER_HOUSEHOLD)).toBeNull();
    // An early payload rejection does not open a room bucket but still used one caller attempt.
    expect(budget.tryBegin(HOUSEHOLD)).not.toBeNull();
    expect(budget.tryBegin(HOUSEHOLD)).toBeNull();
    now += WINDOW_MS;
    expect(budget.tryBegin(OTHER_HOUSEHOLD)?.(ROOM)).toBe(true);
  });

  it('retains existing room keys and reclaims their capacity after the caller window', () => {
    let now = 0;
    const budget = createRoomJoinAdmission({
      windowMs: WINDOW_MS, maxPerAddress: 4, maxPerAddressRoom: 2, maxTrackedRoomKeys: 1, now: () => now,
    });
    expect(budget.tryBegin(HOUSEHOLD)?.(ROOM)).toBe(true);
    expect(budget.tryBegin(OTHER_HOUSEHOLD)?.(OTHER_ROOM)).toBe(false);
    expect(budget.tryBegin(HOUSEHOLD)?.(ROOM)).toBe(true);
    now += WINDOW_MS;
    expect(budget.tryBegin(OTHER_HOUSEHOLD)?.(OTHER_ROOM)).toBe(true);
  });
});
