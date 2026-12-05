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

  it('evicts the oldest address window, not a newer caller, and honors an outstanding claim against its original window', () => {
    const addressSlots = 2;
    const attemptsPerWindow = 2;
    const budget = createRoomJoinAdmission({
      windowMs: WINDOW_MS, maxPerAddress: attemptsPerWindow, maxPerAddressRoom: attemptsPerWindow,
      maxTrackedAddresses: addressSlots, now: () => 0,
    });
    const staleClaim = budget.tryBegin(HOUSEHOLD);
    expect(budget.tryBegin(OTHER_HOUSEHOLD)?.(ROOM)).toBe(true);
    expect(budget.tryBegin(OTHER_HOUSEHOLD)?.(ROOM)).toBe(true);
    expect(budget.tryBegin('192.0.2.30')?.(OTHER_ROOM)).toBe(true);
    expect(staleClaim?.(ROOM)).toBe(true);
    expect(staleClaim?.(ROOM)).toBe(false);
    expect(budget.tryBegin(OTHER_HOUSEHOLD)).toBeNull();
    expect(budget.tryBegin(HOUSEHOLD)?.(ROOM)).toBe(true);
  });

  it('keeps the original room quota across expiry without spending the new window', () => {
    let now = 0;
    const roomAttempts = 1;
    const addressAttempts = 3;
    const budget = createRoomJoinAdmission({
      windowMs: WINDOW_MS, maxPerAddress: addressAttempts, maxPerAddressRoom: roomAttempts, now: () => now,
    });
    const first = budget.tryBegin(HOUSEHOLD);
    const second = budget.tryBegin(HOUSEHOLD);
    now += WINDOW_MS;
    expect(budget.tryBegin(HOUSEHOLD)?.(ROOM)).toBe(true);
    expect(first?.(ROOM)).toBe(true);
    expect(first?.(OTHER_ROOM)).toBe(false);
    expect(second?.(ROOM)).toBe(false);
    expect(budget.tryBegin(HOUSEHOLD)?.(ROOM)).toBe(false);
  });

  it('limits distinct room counters per caller without refusing unrelated homes, and resets on expiry', () => {
    let now = 0;
    const roomSlots = 1;
    const addressSlots = 2;
    const attemptsPerWindow = 6;
    const attemptsPerRoom = 2;
    const budget = createRoomJoinAdmission({
      windowMs: WINDOW_MS, maxPerAddress: attemptsPerWindow, maxPerAddressRoom: attemptsPerRoom,
      maxTrackedAddresses: addressSlots, maxRoomsPerAddress: roomSlots, now: () => now,
    });
    expect(budget.tryBegin(HOUSEHOLD)?.(ROOM)).toBe(true);
    expect(budget.tryBegin(HOUSEHOLD)?.(OTHER_ROOM)).toBe(true);
    expect(budget.tryBegin(HOUSEHOLD)?.('TABLE_THREE')).toBe(true);
    expect(budget.tryBegin(HOUSEHOLD)?.('TABLE_FOUR')).toBe(false);
    expect(budget.tryBegin(OTHER_HOUSEHOLD)?.(OTHER_ROOM)).toBe(true);
    expect(budget.tryBegin(HOUSEHOLD)?.(ROOM)).toBe(true);
    now += WINDOW_MS;
    expect(budget.tryBegin(HOUSEHOLD)?.(OTHER_ROOM)).toBe(true);
  });
});
