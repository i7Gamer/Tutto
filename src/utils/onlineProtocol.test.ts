import { describe, expect, it } from 'vitest';
import { isSeatReceipt } from './onlineProtocol';
import { MAX_DEVICE_ID_LENGTH, MAX_ROOM_ID_LENGTH } from './configValidation';

describe('isSeatReceipt', () => {
  const receipt = { roomId: 'ROOM', deviceId: 'device', seatToken: '447b16a4-1948-4afa-b70a-e33da9409803' };

  it('accepts a confirmed receipt or a pending one with an origin', () => {
    expect(isSeatReceipt(receipt)).toBe(true);
    expect(isSeatReceipt({ ...receipt, originSocketId: 'origin' })).toBe(true);
  });

  it.each([
    null, 'room', {}, { ...receipt, roomId: '' }, { ...receipt, roomId: 'r'.repeat(MAX_ROOM_ID_LENGTH + 1) },
    { ...receipt, deviceId: 'd'.repeat(MAX_DEVICE_ID_LENGTH + 1) }, { ...receipt, deviceId: null },
    { ...receipt, seatToken: '' }, { ...receipt, seatToken: receipt.seatToken + 'x' },
    { ...receipt, originSocketId: 7 }, { ...receipt, originSocketId: '' },
  ])('rejects an incomplete, malformed or oversized receipt (%#)', value => {
    expect(isSeatReceipt(value)).toBe(false);
  });
});
