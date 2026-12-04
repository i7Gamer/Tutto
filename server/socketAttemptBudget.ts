import { envLimitOr } from './envLimits';

const SOCKET_ATTEMPT_WINDOW_MS = 10_000;
const DEFAULT_ATTEMPTS_PER_ADDRESS = 30;
const MAX_TRACKED_SOCKET_ADDRESSES = 10_000;

export interface SocketAttemptBudgetOptions {
  windowMs: number;
  max: number;
  maxTrackedAddresses?: number;
  now?: () => number;
}

export const socketAttemptDefaults = (): SocketAttemptBudgetOptions => ({
  windowMs: SOCKET_ATTEMPT_WINDOW_MS,
  max: envLimitOr(process.env.SOCKET_CONN_LIMIT_MAX, DEFAULT_ATTEMPTS_PER_ADDRESS),
});

/** Fixed windows, bounded memory, and no eviction of another address's live
 * budget. For a new address at capacity there can be space for at most one
 * new bucket; the monotonically ordered oldest window is all we need to check. */
export const createSocketAddressAttemptBudget = ({
  windowMs,
  max,
  maxTrackedAddresses = MAX_TRACKED_SOCKET_ADDRESSES,
  now = () => performance.now(),
}: SocketAttemptBudgetOptions): ((address: string) => boolean) => {
  const windows = new Map<string, { end: number; count: number }>();
  return address => {
    const time = now();
    const prior = windows.get(address);
    if (prior && prior.end > time) {
      if (prior.count + 1 > max) return false;
      prior.count += 1;
      return true;
    }
    if (prior) windows.delete(address);
    if (windows.size >= maxTrackedAddresses) {
      const oldest = windows.entries().next().value;
      if (!oldest || oldest[1].end > time) return false;
      windows.delete(oldest[0]);
    }
    windows.set(address, { end: time + windowMs, count: 1 });
    return true;
  };
};

/** Each physical transport already paid for its first namespace connection.
 * Only later attaches on that transport spend this independent address budget. */
export const createSocketNamespaceAdmission = (options = socketAttemptDefaults()) => {
  const attached = new WeakSet<object>();
  const admitRenewal = createSocketAddressAttemptBudget(options);
  return (transport: object, address: string): boolean => {
    if (attached.has(transport)) return admitRenewal(address);
    attached.add(transport);
    return true;
  };
};
