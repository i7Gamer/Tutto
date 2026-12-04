// A room name does not need to exist yet. Keep fixed bounds on both
// short-lived caller windows and their normalized room keys.
const MAX_TRACKED_JOIN_ADDRESSES = 10_000;
const MAX_TRACKED_JOIN_ROOM_KEYS = 20_000;

interface CallerWindow {
  end: number;
  attempts: number;
  rooms: Map<string, number>;
}

interface RoomJoinAdmissionOptions {
  windowMs: number;
  maxPerAddress: number;
  maxPerAddressRoom: number;
  maxTrackedAddresses?: number;
  maxTrackedRoomKeys?: number;
  now?: () => number;
}

export interface RoomJoinAdmission {
  // Begin before validation, then claim at most one validated canonical room
  // synchronously. No room work is admitted if either budget refuses.
  tryBegin(address: string): ((roomId: string) => boolean) | null;
}

export const createRoomJoinAdmission = ({
  windowMs,
  maxPerAddress,
  maxPerAddressRoom,
  maxTrackedAddresses = MAX_TRACKED_JOIN_ADDRESSES,
  maxTrackedRoomKeys = MAX_TRACKED_JOIN_ROOM_KEYS,
  now = () => performance.now(),
}: RoomJoinAdmissionOptions): RoomJoinAdmission => {
  const callers = new Map<string, CallerWindow>();
  let roomKeys = 0;

  return {
    tryBegin(address) {
      const time = now();
      // Every new window has the same length, so only the leading entries
      // can have expired. Never evict another caller's live accounting.
      for (const [key, entry] of callers) {
        if (entry.end > time) break;
        roomKeys -= entry.rooms.size;
        callers.delete(key);
      }
      let entry = callers.get(address);
      if (!entry) {
        if (callers.size >= maxTrackedAddresses) return null;
        entry = { end: time + windowMs, attempts: 0, rooms: new Map() };
        callers.set(address, entry);
      }
      if (entry.attempts >= maxPerAddress) return null;
      entry.attempts += 1;

      const window = entry;
      let used = false;
      return (roomId: string) => {
        if (used || now() >= window.end) return false;
        used = true;
        const count = window.rooms.get(roomId);
        if (count === undefined) {
          if (roomKeys >= maxTrackedRoomKeys) return false;
          roomKeys += 1;
        } else if (count >= maxPerAddressRoom) {
          return false;
        }
        window.rooms.set(roomId, (count ?? 0) + 1);
        return true;
      };
    },
  };
};
