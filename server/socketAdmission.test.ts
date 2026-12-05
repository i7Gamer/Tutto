/** @vitest-environment node */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IncomingMessage } from 'http';
import { Socket } from 'net';
import { EventEmitter } from 'node:events';
import {
  createSocketAdmission,
  isInitialSocketOriginAllowed,
  normalizeConfiguredOrigin,
  PENDING_ADMISSION_TIMEOUT_MS,
} from './socketAdmission';

const request = (
  origin: string | undefined,
  host = 'tutto.example.com',
  encrypted = false,
): IncomingMessage => Object.assign(new IncomingMessage(new Socket()), {
  headers: { ...(origin === undefined ? {} : { origin }), host },
}, { socket: Object.assign(new Socket(), { encrypted }) });

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('normalizeConfiguredOrigin', () => {
  it.each([
    ['https://EXAMPLE.com:443', 'https://example.com'],
    ['http://example.com:80', 'http://example.com'],
    ['http://example.com:8080', 'http://example.com:8080'],
  ])('normalizes %s to %s', (raw, expected) => {
    expect(normalizeConfiguredOrigin(raw)).toBe(expected);
  });

  it.each([
    'ftp://example.com', 'https://user@example.com', 'https://example.com/path',
    'https://example.com?x=1', 'https://example.com/#fragment', ' https://example.com',
  ])('rejects an invalid complete origin %j', raw => {
    expect(() => normalizeConfiguredOrigin(raw)).toThrow(/origin/i);
  });
});

describe('isInitialSocketOriginAllowed', () => {
  it('allows Origin-less native clients', () => {
    expect(isInitialSocketOriginAllowed(request(undefined), 'https://tutto.example.com')).toBe(true);
  });

  it('requires an exact normalized match for an explicit origin', () => {
    expect(isInitialSocketOriginAllowed(request('https://tutto.example.com:443'), 'https://tutto.example.com')).toBe(true);
    expect(isInitialSocketOriginAllowed(request('https://evil.example'), 'https://tutto.example.com')).toBe(false);
  });

  it.each(['null', 'not a url', 'ftp://tutto.example.com'])('rejects malformed browser Origin %j', origin => {
    expect(isInitialSocketOriginAllowed(request(origin), false)).toBe(false);
  });

  it('keeps same-origin Vite/LAN handshakes without accepting a different frontend port', () => {
    const devHost = '192.0.2.1:5173';
    expect(isInitialSocketOriginAllowed(request(`http://${devHost}`, devHost), false)).toBe(true);
    expect(isInitialSocketOriginAllowed(request('http://192.0.2.1:5174', devHost), false)).toBe(false);
  });

  it('derives same-origin only from the direct Host and actual socket scheme', () => {
    expect(isInitialSocketOriginAllowed(request('http://tutto.example.com'), false)).toBe(true);
    expect(isInitialSocketOriginAllowed(request('https://tutto.example.com'), false)).toBe(false);
    expect(isInitialSocketOriginAllowed(request('https://tutto.example.com', 'tutto.example.com', true), false)).toBe(true);
  });
});

describe('createSocketAdmission', () => {
  it('releases an aborted request and refuses a closed transport', () => {
    const admission = createSocketAdmission({ allowedOrigin: false, maxConcurrentTransports: 1, activeClients: () => 0 });
    const req = request(undefined);
    admission.allowRequest(req, vi.fn());
    req.emit('aborted');
    expect(req.socket.destroyed).toBe(true);
    expect(admission.pendingCount()).toBe(0);
    const ack = vi.fn();
    admission.allowRequest(req, ack);
    expect(ack).toHaveBeenCalledWith(expect.any(String), false);
    expect(admission.pendingCount()).toBe(0);
  });

  it('reserves an initial request only once and transfers it on connection/error events', () => {
    const admission = createSocketAdmission({ allowedOrigin: false, maxConcurrentTransports: 1, activeClients: () => 0 });
    const engine = new EventEmitter();
    admission.bindEngine(engine);
    const first = request(undefined);
    admission.allowRequest(first, vi.fn());
    admission.allowRequest(first, vi.fn());
    expect(admission.pendingCount()).toBe(1);
    engine.emit('connection', connected(first));
    expect(admission.pendingCount()).toBe(0);
    const second = request(undefined);
    admission.allowRequest(second, vi.fn());
    engine.emit('connection_error', {});
    expect(admission.pendingCount()).toBe(1);
    engine.emit('connection_error', { req: second });
    expect(admission.pendingCount()).toBe(0);
    expect(second.socket.listenerCount('close')).toBe(0);
  });

  it.each(['close', 'error'])('releases a pending handshake on socket %s and removes hooks', event => {
    const admission = createSocketAdmission({ allowedOrigin: false, maxConcurrentTransports: 1, activeClients: () => 0 });
    const req = request(undefined);
    admission.allowRequest(req, vi.fn());
    req.socket.emit(event);
    expect(admission.pendingCount()).toBe(0);
    expect(req.socket.listenerCount('close')).toBe(0);
    expect(req.socket.listenerCount('error')).toBe(0);
    expect(req.listenerCount('aborted')).toBe(0);
    admission.release(req);
    expect(admission.pendingCount()).toBe(0);
  });

  it('destroys an abandoned handshake before its bounded reservation expires', () => {
    vi.useFakeTimers();
    const admission = createSocketAdmission({ allowedOrigin: false, maxConcurrentTransports: 1, activeClients: () => 0 });
    const req = request(undefined);
    const destroy = vi.spyOn(req.socket, 'destroy').mockImplementation(() => {
      expect(admission.pendingCount()).toBe(1);
      return req.socket;
    });
    admission.allowRequest(req, vi.fn());
    vi.advanceTimersByTime(PENDING_ADMISSION_TIMEOUT_MS);
    expect(destroy).toHaveBeenCalledOnce();
    expect(admission.pendingCount()).toBe(0);
    expect(req.socket.listenerCount('close')).toBe(0);
  });

  it('cancels expiry on successful release so an accepted transport stays open', () => {
    vi.useFakeTimers();
    const admission = createSocketAdmission({ allowedOrigin: false, maxConcurrentTransports: 1, activeClients: () => 0 });
    const req = request(undefined);
    const destroy = vi.spyOn(req.socket, 'destroy');
    admission.allowRequest(req, vi.fn());
    admission.release(req);
    vi.advanceTimersByTime(PENDING_ADMISSION_TIMEOUT_MS);
    expect(destroy).not.toHaveBeenCalled();
  });

  it('reserves pending initial handshakes and rejects at active plus pending capacity', () => {
    let active = 1;
    const admission = createSocketAdmission({
      allowedOrigin: false, maxConcurrentTransports: 2, activeClients: () => active,
    });
    const first = request(undefined);
    const second = request(undefined);
    const firstDone = vi.fn();
    const secondDone = vi.fn();

    admission.allowRequest(first, firstDone);
    admission.allowRequest(second, secondDone);

    expect(firstDone).toHaveBeenCalledWith(null, true);
    expect(secondDone).toHaveBeenCalledWith(expect.stringMatching(/capacity/i), false);
    expect(admission.pendingCount()).toBe(1);

    active = 2;
    admission.release(first);
    expect(admission.pendingCount()).toBe(0);
  });

  it('rejects a hostile origin without spending capacity and releases idempotently', () => {
    const admission = createSocketAdmission({
      allowedOrigin: 'https://tutto.example.com', maxConcurrentTransports: 1, activeClients: () => 0,
    });
    const hostile = request('https://evil.example');
    const done = vi.fn();
    admission.allowRequest(hostile, done);
    expect(done).toHaveBeenCalledWith(expect.stringMatching(/origin/i), false);
    expect(admission.pendingCount()).toBe(0);

    const allowed = request('https://tutto.example.com');
    admission.allowRequest(allowed, vi.fn());
    admission.release(allowed);
    admission.release(allowed);
    expect(admission.pendingCount()).toBe(0);
  });
});

const requestFrom = (address: string): IncomingMessage => {
  const req = request(undefined);
  Object.defineProperty(req.socket, 'remoteAddress', { value: address });
  return req;
};

const connected = (req: IncomingMessage) => Object.assign(new EventEmitter(), {
  request: req,
  readyState: 'open',
  close: vi.fn(),
});

const HOUSEHOLD = '192.0.2.14';
const OTHER_HOUSEHOLD = '192.0.2.20';

describe('pre-transport address accounting', () => {
  it('keeps an address slot through pending, active and closed states without blocking another home', () => {
    const admission = createSocketAdmission({
      allowedOrigin: false, maxConcurrentTransports: 10, activeClients: () => 0,
      maxConcurrentTransportsPerAddress: 1,
    });
    const engine = new EventEmitter();
    admission.bindEngine(engine);

    const first = requestFrom(HOUSEHOLD);
    const initial = vi.fn();
    admission.allowRequest(first, initial);
    expect(initial).toHaveBeenCalledWith(null, true);
    const pendingHome = vi.fn();
    admission.allowRequest(requestFrom(HOUSEHOLD), pendingHome);
    expect(pendingHome).toHaveBeenCalledWith(expect.stringMatching(/address/i), false);

    const activeHome = connected(first);
    engine.emit('connection', activeHome);
    expect(admission.pendingCount()).toBe(0);
    const occupiedHome = vi.fn();
    admission.allowRequest(requestFrom(HOUSEHOLD), occupiedHome);
    expect(occupiedHome).toHaveBeenCalledWith(expect.stringMatching(/address/i), false);

    const other = requestFrom(OTHER_HOUSEHOLD);
    const acceptedOther = vi.fn();
    admission.allowRequest(other, acceptedOther);
    expect(acceptedOther).toHaveBeenCalledWith(null, true);
    admission.release(other);

    activeHome.emit('close');
    activeHome.emit('close');
    const replacement = requestFrom(HOUSEHOLD);
    const acceptedReplacement = vi.fn();
    admission.allowRequest(replacement, acceptedReplacement);
    expect(acceptedReplacement).toHaveBeenCalledWith(null, true);
    admission.release(replacement);
  });

  it('counts an initial attempt once across retries of the same request and retains pacing after release', () => {
    let now = 0;
    const windowMs = 10_000;
    const admission = createSocketAdmission({
      allowedOrigin: false, maxConcurrentTransports: 10, activeClients: () => 0,
      connectionAttemptLimit: { windowMs, max: 1, now: () => now },
    });
    const req = requestFrom(HOUSEHOLD);
    const initial = vi.fn();
    admission.allowRequest(req, initial);
    admission.allowRequest(req, initial);
    expect(initial.mock.calls).toEqual([[null, true], [null, true]]);
    admission.release(req);

    const coolingDown = vi.fn();
    admission.allowRequest(requestFrom(HOUSEHOLD), coolingDown);
    expect(coolingDown).toHaveBeenCalledWith('Too many connections', false);
    expect(admission.pendingCount()).toBe(0);

    now += windowMs;
    const next = requestFrom(HOUSEHOLD);
    const admitted = vi.fn();
    admission.allowRequest(next, admitted);
    expect(admitted).toHaveBeenCalledWith(null, true);
    admission.release(next);
  });

  it('uses the declared proxy address for an ordinary client, not its shared transport peer', () => {
    vi.stubEnv('TRUST_PROXY', '1');
    const admission = createSocketAdmission({
      allowedOrigin: false, maxConcurrentTransports: 10, activeClients: () => 0,
      maxConcurrentTransportsPerAddress: 1,
    });
    const proxyPeer = '192.0.2.1';
    const clientViaProxy = (address: string) => {
      const req = requestFrom(proxyPeer);
      req.headers['x-forwarded-for'] = address;
      return req;
    };
    const first = clientViaProxy(HOUSEHOLD);
    const second = clientViaProxy(OTHER_HOUSEHOLD);
    const mappedFirst = clientViaProxy(`::ffff:${HOUSEHOLD}`);
    const admitFirst = vi.fn();
    const admitSecond = vi.fn();
    const admitMapped = vi.fn();
    admission.allowRequest(first, admitFirst);
    admission.allowRequest(second, admitSecond);
    admission.allowRequest(mappedFirst, admitMapped);
    expect(admitFirst).toHaveBeenCalledWith(null, true);
    expect(admitSecond).toHaveBeenCalledWith(null, true);
    expect(admitMapped).toHaveBeenCalledWith(expect.stringMatching(/address/i), false);
    admission.release(first);
    admission.release(second);
  });

  it('does not turn a late connection without a held request into an unaccounted active transport', () => {
    const admission = createSocketAdmission({
      allowedOrigin: false, maxConcurrentTransports: 10, activeClients: () => 0,
    });
    const engine = new EventEmitter();
    admission.bindEngine(engine);
    const socket = connected(requestFrom(HOUSEHOLD));
    engine.emit('connection', socket);
    expect(socket.close).toHaveBeenCalledOnce();
  });
});

it('evicts the oldest attempt window and keeps the other live address budgets intact', () => {
  const windowMs = 10_000;
  const trackedAddresses = 2;
  const perAddressAttempts = 1;
  const transportSlots = 10;
  const thirdHousehold = '192.0.2.30';
  const admission = createSocketAdmission({
    allowedOrigin: false, maxConcurrentTransports: transportSlots, activeClients: () => 0,
    connectionAttemptLimit: { windowMs, max: perAddressAttempts, maxTrackedAddresses: trackedAddresses, now: () => 0 },
  });
  const allowed = (address: string) => {
    const req = requestFrom(address);
    const outcome = vi.fn();
    admission.allowRequest(req, outcome);
    admission.release(req);
    return outcome.mock.calls[0];
  };
  expect(allowed(HOUSEHOLD)).toEqual([null, true]);
  expect(allowed(OTHER_HOUSEHOLD)).toEqual([null, true]);
  expect(allowed(thirdHousehold)).toEqual([null, true]);
  expect(allowed(OTHER_HOUSEHOLD)).toEqual(['Too many connections', false]);
  expect(allowed(HOUSEHOLD)).toEqual([null, true]);
});
