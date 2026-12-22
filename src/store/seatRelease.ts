import { io } from 'socket.io-client';
import { v4 as uuidv4 } from 'uuid';
import type { JoinRoomResponse } from '../types';
import { ONLINE_PROTOCOL_VERSION, isSeatReceipt, type JoinRoomRequest, type SeatReceipt } from '../utils/onlineProtocol';
import { localStore, sessionStore } from '../utils/storage';
import { SEAT_RELEASE_BUDGET_MS, SEAT_RELEASE_RETRY_MS } from '../utils/uiTimings';
import type { OnlineClientSocket } from './socketRef';

const ACTIVE = 'tutto_active_seat';
const UNCONFIRMED = 'tutto_unconfirmed_seat_joins';
const prefix = (deviceId: string) => `tutto_seat_release:${JSON.stringify(deviceId)}:`;
const keyOf = (r: SeatReceipt) => prefix(r.deviceId) + JSON.stringify([r.roomId, r.seatToken]);
const MAX_RELEASES_PER_SEND = 8;
const MAX_BACKGROUND_SENDS = 8;

let active: SeatReceipt | undefined;
let unconfirmed: SeatReceipt[] | undefined;
let legacy: { roomId: string; deviceId: string; socket: OnlineClientSocket; socketId: string } | undefined;
let stopBackground: (() => void) | undefined;
const pendingInMemory = new Map<string, SeatReceipt>();

function parse(raw: string | null): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw) as unknown; } catch { return null; }
}

function unconfirmedJoins() {
  if (!unconfirmed) {
    const stored = parse(sessionStore.read(UNCONFIRMED));
    unconfirmed = Array.isArray(stored) ? stored.filter(isSeatReceipt) : [];
  }
  return unconfirmed;
}

function setUnconfirmed(receipts: SeatReceipt[]) {
  unconfirmed = receipts;
  if (receipts.length) sessionStore.write(UNCONFIRMED, JSON.stringify(receipts));
  else sessionStore.remove(UNCONFIRMED);
}

function forgetAttempt(attempt: SeatReceipt | undefined) {
  if (!attempt) return;
  setUnconfirmed(unconfirmedJoins().filter(r => keyOf(r) !== keyOf(attempt)));
}

/** Called only once the originating transport is connected. The token is
 * known before transmission, so losing the join ack does not make an accepted
 * occupancy impossible to leave. It is never a gameplay/broadcast field. */
export function sendSeatJoin(
  socket: OnlineClientSocket, payload: JoinRoomRequest,
  onAck: (result: JoinRoomResponse, attempt: SeatReceipt | undefined) => void,
) {
  const attempt = payload.deviceId && socket.id ? {
    roomId: payload.roomId, deviceId: payload.deviceId, seatToken: uuidv4(), originSocketId: socket.id,
  } : undefined;
  if (attempt) setUnconfirmed([...unconfirmedJoins(), attempt]);
  // Socket.IO can still buffer an emit after heartbeat expiry, even while
  // connected is true. A replay must not gain admission on a replacement id.
  const scoped = attempt && { seatToken: attempt.seatToken, originSocketId: attempt.originSocketId };
  socket.emit('joinRoom', { ...payload, ...scoped }, result => {
    if (!result.success) forgetAttempt(attempt);
    onAck(result, attempt);
  });
}

/**
 * Duplicating a tab copies its sessionStorage, receipt included. The copy can
 * then decline the restore prompt and queue a release for a seat the original
 * is still playing: refused while that is connected, but honoured at its next
 * network blip. The page that holds the seat therefore withdraws it, and the
 * page that queued it drops its in-memory copy when the record disappears.
 */
function watchOtherTabs(event: StorageEvent) {
  if (!event.key) return;
  if (event.newValue === null) pendingInMemory.delete(event.key);
  else if (active && event.key === keyOf(active)) localStore.remove(event.key);
}

export function clearActiveSeat() {
  active = undefined;
  legacy = undefined;
  sessionStore.remove(ACTIVE);
}

export function acceptSeat(
  socket: OnlineClientSocket, roomId: string, deviceId: string | null,
  result: JoinRoomResponse, attempt: SeatReceipt | undefined,
) {
  forgetAttempt(attempt);
  clearActiveSeat();
  const receipt = { roomId, deviceId, seatToken: result.seatToken };
  if (isSeatReceipt(receipt)) {
    active = receipt;
    window.addEventListener('storage', watchOtherTabs);
    // The copy can have queued this very token while the join was in flight.
    // A join this page gave up itself never gets here.
    pendingInMemory.delete(keyOf(receipt));
    localStore.remove(keyOf(receipt));
    sessionStore.write(ACTIVE, JSON.stringify(receipt));
  } else if (result.seatToken === undefined && socket.id && deviceId) {
    legacy = { roomId, deviceId, socket, socketId: socket.id };
  }
}

function queueRelease(receipt: SeatReceipt) {
  // Keep a separate key per occupancy. An old tab's ack cannot erase
  // another tab's later leave, and blocked storage still works for this page.
  const key = keyOf(receipt);
  pendingInMemory.set(key, receipt);
  localStore.write(key, JSON.stringify(receipt));
}

function pendingReleases(deviceId: string) {
  window.addEventListener('storage', watchOtherTabs);
  for (const key of localStore.keysWithPrefix(prefix(deviceId))) {
    const receipt = parse(localStore.read(key));
    if (isSeatReceipt(receipt) && receipt.deviceId === deviceId && keyOf(receipt) === key) {
      pendingInMemory.set(key, receipt);
    }
  }
  return [...pendingInMemory.values()].filter(r => r.deviceId === deviceId);
}

function sendReleaseBatch(socket: OnlineClientSocket, queue: readonly SeatReceipt[], onSettled?: () => void) {
  if (!socket.connected) return;
  const sent = new Set<string>();
  for (const receipt of queue) {
    if (sent.size === MAX_RELEASES_PER_SEND) break;
    const key = keyOf(receipt);
    if (sent.has(key)) continue;
    sent.add(key);
    socket.emit('releaseSeat', receipt, done => {
      if (done !== true) return;
      pendingInMemory.delete(key);
      localStore.remove(key);
      if (onSettled && !pendingReleases(receipt.deviceId).length) onSettled();
    });
  }
}

export function flushSeatReleases(
  socket: OnlineClientSocket, deviceId: string | null, offset = 0, onSettled?: () => void,
) {
  if (!socket.connected || !deviceId) return;
  const queue = pendingReleases(deviceId);
  if (!queue.length) return;
  // Rotate bounded background batches so busy receipts do not monopolize
  // retries. Explicit live leaves have their own batch on the owning socket.
  const cursor = offset % queue.length;
  sendReleaseBatch(socket, [...queue.slice(cursor), ...queue.slice(0, cursor)], onSettled);
}

export function resumeSeatReleases(deviceId: string | null) {
  if (!deviceId || stopBackground || !pendingReleases(deviceId).length) return;

  // This connection has no join path. Keep its deadline across reconnects,
  // including when it never connects, without expiring an exact leave record.
  const socket = io(window.location.origin, {
    forceNew: true, auth: { protocolVersion: ONLINE_PROTOCOL_VERSION },
  }) as OnlineClientSocket;
  let sends = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (stopBackground !== stop) return;
    stopBackground = undefined;
    clearTimeout(timer);
    clearTimeout(deadline);
    socket.disconnect();
  };
  stopBackground = stop;
  const deadline = setTimeout(stop, SEAT_RELEASE_BUDGET_MS);
  const send = () => {
    clearTimeout(timer);
    if (!pendingReleases(deviceId).length || sends >= MAX_BACKGROUND_SENDS) return stop();
    if (!socket.connected) return;
    timer = setTimeout(send, SEAT_RELEASE_RETRY_MS);
    flushSeatReleases(socket, deviceId, sends++ * MAX_RELEASES_PER_SEND, stop);
  };
  socket.on('connect', send);
  socket.on('disconnect', () => clearTimeout(timer));
  socket.on('connect_error', () => { if (!socket.active) stop(); });
}

export function giveUpSeat(
  socket: OnlineClientSocket | null, roomId: string | null, deviceId: string | null, abandonAllJoins = false,
) {
  if (!deviceId) return;
  const matches = (r: SeatReceipt) => r.deviceId === deviceId && (roomId === null || roomId === r.roomId);
  const attempts = unconfirmedJoins();
  const abandon = (r: SeatReceipt) => r.deviceId === deviceId && (abandonAllJoins || matches(r));
  const abandoning = attempts.filter(abandon);
  const held = active ?? parse(sessionStore.read(ACTIVE));
  const confirmed = isSeatReceipt(held) && matches(held) ? [held] : [];
  if (confirmed.length) {
    confirmed.forEach(queueRelease);
    clearActiveSeat();
  }
  if (abandoning.length) {
    abandoning.forEach(queueRelease);
    setUnconfirmed(attempts.filter(r => !abandon(r)));
  }
  if (socket?.connected) {
    const newest = [...abandoning].reverse();
    const currentAttempt = newest.find(r => r.originSocketId === socket.id);
    // Prioritize the current admission and confirmed seat on their owner
    // connection. A sidecar must not remove a live seat; older outbox rows
    // therefore cannot be allowed to crowd this explicit leave off the wire.
    sendReleaseBatch(socket, [...(currentAttempt ? [currentAttempt] : []), ...confirmed, ...newest]);
  }
  resumeSeatReleases(deviceId);
  // A legacy server can still accept the existing connected owner's explicit
  // leave. Never reclaim a seat to emulate this, nor guess after a newer join
  // went unacknowledged on the same connection.
  if (legacy?.roomId === roomId && legacy.deviceId === deviceId && socket === legacy.socket &&
      socket.connected && socket.id === legacy.socketId && !attempts.some(r => r.originSocketId === socket.id)) {
    socket.emit('leaveRoom');
    clearActiveSeat();
  }
}

export function resetSeatReleaseForTests() {
  stopBackground?.();
  active = undefined;
  unconfirmed = undefined;
  legacy = undefined;
  pendingInMemory.clear();
  window.removeEventListener('storage', watchOtherTabs);
}
