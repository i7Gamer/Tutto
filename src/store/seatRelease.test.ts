import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SEAT_RELEASE_BUDGET_MS, SEAT_RELEASE_RETRY_MS } from '../utils/uiTimings';
import { acceptSeat, giveUpSeat, flushSeatReleases, resetSeatReleaseForTests, resumeSeatReleases } from './seatRelease';
import type { OnlineClientSocket } from './socketRef';

const transport = vi.hoisted(() => ({
  emit: vi.fn(), disconnect: vi.fn(), connected: true, active: true,
  events: new Map<string, () => void>(),
}));
vi.mock('socket.io-client', () => ({
  io: () => ({
    ...transport, on: (event: string, fn: () => void) => transport.events.set(event, fn),
  }),
}));

const receipt = { roomId: 'OLD', deviceId: 'one-device', seatToken: 'acknowledged-token' };

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.setItem('tutto_active_seat', JSON.stringify(receipt));
});

afterEach(() => {
  resetSeatReleaseForTests();
  sessionStorage.clear();
  localStorage.clear();
  transport.events.clear();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('bounded release-only transport', () => {
  it('stops even when the transport never opens, without discarding the leave', () => {
    giveUpSeat(null, receipt.roomId, receipt.deviceId);
    vi.advanceTimersByTime(SEAT_RELEASE_BUDGET_MS - 1);
    expect(transport.disconnect).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(transport.disconnect).toHaveBeenCalledOnce();
    expect(transport.emit).not.toHaveBeenCalled();

    resetSeatReleaseForTests();
    const newConnection = transport as unknown as OnlineClientSocket;
    flushSeatReleases(newConnection, receipt.deviceId);
    expect(transport.emit).toHaveBeenCalledExactlyOnceWith('releaseSeat', receipt, expect.any(Function));
  });

  it('retries a busy release and clears it, rather than retrying again after a true ack', () => {
    giveUpSeat(null, receipt.roomId, receipt.deviceId);
    transport.events.get('connect')!();
    transport.emit.mock.calls[0][2](false);
    vi.advanceTimersByTime(SEAT_RELEASE_RETRY_MS);
    expect(transport.emit).toHaveBeenCalledTimes(2);
    transport.emit.mock.calls[1][2](true);
    expect(transport.disconnect).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(SEAT_RELEASE_BUDGET_MS);
    expect(transport.emit).toHaveBeenCalledTimes(2);
    expect(localStorage.length).toBe(0);
  });

  it('does not restart the send budget on reconnect', () => {
    giveUpSeat(null, receipt.roomId, receipt.deviceId);
    for (let i = 0; i < 12; i++) {
      transport.events.get('connect')!();
      transport.events.get('disconnect')!();
    }
    expect(transport.emit).toHaveBeenCalledTimes(8);
    expect(transport.disconnect).toHaveBeenCalledOnce();
    expect(Object.values(localStorage)).toContain(JSON.stringify(receipt));
  });
});

describe('a tab duplicated from the one that holds the seat', () => {
  // The browser copies sessionStorage, receipt included, into the duplicate.
  const releaseKey = `tutto_seat_release:${JSON.stringify(receipt.deviceId)}:${JSON.stringify([receipt.roomId, receipt.seatToken])}`;
  const socket = transport as unknown as OnlineClientSocket;
  const fromOtherTab = (key: string, newValue: string | null) =>
    window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
  const holdSeat = () => acceptSeat(socket, receipt.roomId, receipt.deviceId,
    { success: true, seatToken: receipt.seatToken } as Parameters<typeof acceptSeat>[3], undefined);

  it('cannot leave a release queued against the seat this tab is playing', () => {
    holdSeat();
    localStorage.setItem(releaseKey, JSON.stringify(receipt));
    fromOtherTab(releaseKey, JSON.stringify(receipt));
    expect(localStorage.getItem(releaseKey)).toBeNull();
  });

  it('drops a release that was queued before this tab learned its join was accepted', () => {
    localStorage.setItem(releaseKey, JSON.stringify(receipt));
    holdSeat();
    expect(localStorage.getItem(releaseKey)).toBeNull();
    flushSeatReleases(socket, receipt.deviceId);
    expect(transport.emit).not.toHaveBeenCalled();
  });

  it('stops retrying a release it only picked up from storage', () => {
    // A reloaded duplicate: it queued nothing itself in this page.
    localStorage.setItem(releaseKey, JSON.stringify(receipt));
    resumeSeatReleases(receipt.deviceId);
    localStorage.removeItem(releaseKey);
    fromOtherTab(releaseKey, null);
    transport.events.get('connect')!();
    expect(transport.emit).not.toHaveBeenCalled();
    expect(transport.disconnect).toHaveBeenCalledOnce();
  });

  it('leaves releases for other seats alone', () => {
    holdSeat();
    const other = releaseKey.replace(receipt.roomId, 'OTHER');
    localStorage.setItem(other, 'queued');
    fromOtherTab(other, 'queued');
    expect(localStorage.getItem(other)).toBe('queued');
  });

  it('does not veto its own leave once it has given the seat up', () => {
    holdSeat();
    giveUpSeat(null, receipt.roomId, receipt.deviceId);
    fromOtherTab(releaseKey, JSON.stringify(receipt));
    expect(localStorage.getItem(releaseKey)).toBe(JSON.stringify(receipt));
  });

  it('stops retrying from memory once the holder removed the release', () => {
    giveUpSeat(null, receipt.roomId, receipt.deviceId);
    localStorage.removeItem(releaseKey);
    fromOtherTab(releaseKey, null);
    flushSeatReleases(socket, receipt.deviceId);
    expect(transport.emit).not.toHaveBeenCalled();
  });
});
