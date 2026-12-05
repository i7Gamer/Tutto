// At most two named room counters for each live address. Further names share
// one numeric allowance on that address, never the allowance of another home.
const MAX_TRACKED_JOIN_ADDRESSES = 10_000;
const MAX_NAMED_ROOMS_PER_ADDRESS = 2;

interface CallerWindow {
  end: number;
  attempts: number;
  rooms: Map<string, number>;
  overflowAttempts: number;
}

interface RoomJoinAdmissionOptions {
  windowMs: number;
  maxPerAddress: number;
  maxPerAddressRoom: number;
  maxTrackedAddresses?: number;
  maxRoomsPerAddress?: number;
  now?: () => number;
}

export interface RoomJoinAdmission {
  // Begin before validation; charge at most one canonical room to this caller.
  tryBegin(address: string): ((roomId: string) => boolean) | null;
}

export const createRoomJoinAdmission = ({
  windowMs,
  maxPerAddress,
  maxPerAddressRoom,
  maxTrackedAddresses = MAX_TRACKED_JOIN_ADDRESSES,
  maxRoomsPerAddress = MAX_NAMED_ROOMS_PER_ADDRESS,
  now = () => performance.now(),
}: RoomJoinAdmissionOptions): RoomJoinAdmission => {
  const callers = new Map<string, CallerWindow>();

  return {
    tryBegin(address) {
      const time = now();
      // Fixed windows expire in insertion order; prune the expired prefix.
      for (const [key, caller] of callers) {
        if (caller.end > time) break;
        callers.delete(key);
      }
      let entry = callers.get(address);
      if (!entry) {
        // Map insertion order is window age, not most recent activity. Keep
        // pace accounting bounded without turning a full table into a ban
        // on every new address. Held transport slots are a separate limit.
        if (callers.size >= maxTrackedAddresses) {
          const oldest = callers.keys().next();
          if (!oldest.done) callers.delete(oldest.value);
        }
        entry = { end: time + windowMs, attempts: 0, rooms: new Map(), overflowAttempts: 0 };
        callers.set(address, entry);
      }
      if (entry.attempts >= maxPerAddress) return null;
      entry.attempts += 1;

      // The address was charged before stats. Finish at most one room charge
      // against that same window, even after expiry or eviction. This does
      // not reinsert an evicted caller or spend the replacement window.
      const window = entry;
      let used = false;
      return (roomId: string) => {
        if (used) return false;
        used = true;
        const count = window.rooms.get(roomId);
        if (count === undefined && window.rooms.size >= maxRoomsPerAddress) {
          if (window.overflowAttempts >= maxPerAddressRoom) return false;
          window.overflowAttempts += 1;
          return true;
        }
        if (count !== undefined && count >= maxPerAddressRoom) return false;
        window.rooms.set(roomId, (count ?? 0) + 1);
        return true;
      };
    },
  };
};
