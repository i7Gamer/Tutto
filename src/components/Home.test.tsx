import { render, screen, fireEvent, act, cleanup, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Home from './Home';
import { useGameStore } from '../store/useGameStore';

// Mock child components. ModeSelector is intentionally left un-mocked below —
// it's the only way to trigger Home's handleModeChange (its own tests cover
// the presentational rendering; these tests cover Home's confirm/mode-switch
// logic that sits behind its buttons).
vi.mock('./home/LocalLobby', () => ({
  default: () => <div data-testid="local-lobby">LocalLobby</div>
}));
vi.mock('./home/OnlineLobby', () => ({
  default: () => <div data-testid="online-lobby">OnlineLobby</div>
}));

describe('Home Component (i18n)', () => {
  it('uses translation keys for text content', () => {
    render(<Home onShowStats={() => {}} />);

    // We expect the translated keys because of our global react-i18next mock
    // If the component uses t('lobby.online.leaveConfirm'), it will render 'lobby.online.leaveConfirm'
    // Check if the "Clear App Cache" button uses a translation key
    expect(screen.getByText('home.clearCache')).toBeInTheDocument();

    // Check if the confirmation text is passed or used (if visible, but window.confirm is mocked)
    // Actually, window.confirm is inside a handler, so we can't easily query the text without triggering it.
  });
});

describe('Home title', () => {
  afterEach(cleanup);

  it('is the Tutto wordmark image inside a level-1 heading named "Tutto"', () => {
    // The brand name is artwork now, not text — but the heading must keep
    // its accessible name so the page still announces (and e2e still finds)
    // a heading called "Tutto". One raster per theme; both are decorative,
    // otherwise the name would read "TuttoTutto" wherever no stylesheet
    // hides one of them (as here).
    render(<Home onShowStats={() => {}} />);

    const heading = screen.getByRole('heading', { level: 1, name: 'Tutto' });
    const images = heading.querySelectorAll('img');
    expect(images.length).toBe(2);
    const sources = Array.from(images, (img) => img.getAttribute('src'));
    expect(sources[0]).toMatch(/wordmark-light/);
    expect(sources[1]).toMatch(/wordmark-dark/);
    images.forEach((img) => {
      expect(img).toHaveAttribute('alt', '');
      expect(img).toHaveAttribute('aria-hidden', 'true');
    });
  });
});

describe('Home following a join link', () => {
  const originalSetMode = useGameStore.getState().setMode;

  afterEach(() => {
    cleanup();
    useGameStore.setState({ setMode: originalSetMode, roomId: null, mode: 'local' });
    window.history.replaceState({}, '', '/');
    vi.restoreAllMocks();
  });

  it('switches to online play, which a fresh visit is not in', () => {
    // `mode` starts at 'local', so without this the invitation lands on a page
    // that never even mounts the online lobby.
    const setMode = vi.fn();
    useGameStore.setState({ mode: 'local', roomId: null, setMode });
    window.history.replaceState({}, '', '/?room=LINKED');

    render(<Home onShowStats={() => {}} />);

    expect(setMode).toHaveBeenCalledWith('online');
  });

  it('leaves an ordinary visit on whatever mode it was already in', () => {
    const setMode = vi.fn();
    useGameStore.setState({ mode: 'local', roomId: null, setMode });

    render(<Home onShowStats={() => {}} />);

    expect(setMode).not.toHaveBeenCalled();
  });
});

describe('Home handleModeChange', () => {
  // Captured once, before any test below overwrites them on the shared store.
  const originalSetMode = useGameStore.getState().setMode;
  const originalLeaveRoom = useGameStore.getState().leaveRoom;

  afterEach(() => {
    cleanup();
    useGameStore.setState({ setMode: originalSetMode, leaveRoom: originalLeaveRoom, roomId: null, mode: 'local' });
    vi.restoreAllMocks();
  });

  it('switches to online mode directly (no confirm) when not currently in a room', () => {
    const setMode = vi.fn();
    useGameStore.setState({ mode: 'local', roomId: null, setMode });
    render(<Home onShowStats={() => {}} />);

    fireEvent.click(screen.getByText('home.onlinePlay'));

    expect(setMode).toHaveBeenCalledWith('online');
  });

  it('switches to local mode directly (no confirm) when online but not in an active room', () => {
    const setMode = vi.fn();
    useGameStore.setState({ mode: 'online', roomId: null, setMode });
    render(<Home onShowStats={() => {}} />);

    fireEvent.click(screen.getByText('home.localPlay'));

    expect(setMode).toHaveBeenCalledWith('local');
  });

  it('does not leave or switch mode when the leave-room confirm is declined', async () => {
    const setMode = vi.fn();
    const leaveRoom = vi.fn();
    useGameStore.setState({ mode: 'online', roomId: 'ROOM1', setMode, leaveRoom });
    render(<Home onShowStats={() => {}} />);

    fireEvent.click(screen.getByText('home.localPlay'));

    expect(screen.getByText('lobby.online.leaveConfirm')).toBeInTheDocument();
    expect(leaveRoom).not.toHaveBeenCalled();
    expect(setMode).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('common.cancel'));
    expect(leaveRoom).not.toHaveBeenCalled();
    expect(setMode).not.toHaveBeenCalled();
    // Awaited: the dialog fades out (ModalShell exit animation) before it leaves the DOM.
    await waitFor(() => expect(screen.queryByText('lobby.online.leaveConfirm')).toBeNull());
  });

  it('leaves the room and switches to local mode when the leave-room confirm is accepted', () => {
    const setMode = vi.fn();
    const leaveRoom = vi.fn();
    useGameStore.setState({ mode: 'online', roomId: 'ROOM1', setMode, leaveRoom });
    render(<Home onShowStats={() => {}} />);

    fireEvent.click(screen.getByText('home.localPlay'));
    fireEvent.click(screen.getByText('common.confirm'));

    expect(leaveRoom).toHaveBeenCalledTimes(1);
    expect(setMode).toHaveBeenCalledWith('local');
  });
});

describe('Home handleClearCache', () => {
  // Every test below swaps window.location for a plain object so it can spy
  // on reload(). Neither vi.unstubAllGlobals nor vi.restoreAllMocks puts the
  // real one back, and a plain object never follows history.replaceState —
  // so under a shuffled order the join-link tests above read an address bar
  // frozen at whatever this describe left there (seed 3 found it).
  const originalLocation = Object.getOwnPropertyDescriptor(window, 'location');

  beforeEach(() => {
    localStorage.setItem('tutto_dice_turn_state', 'digital turn');
    localStorage.setItem('tutto_physical_turn_state', 'physical turn');
    localStorage.setItem('tutto_local_game', JSON.stringify({ players: [{ name: 'Ada' }] }));
    localStorage.setItem('last_crash_time', 'x');
    sessionStorage.setItem('tutto_online_session', 'resume session');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (originalLocation) Object.defineProperty(window, 'location', originalLocation);
    localStorage.clear();
    sessionStorage.clear();
  });

  it('reloads with fresh app caches without erasing players, an unfinished turn or the room session', async () => {
    const reloadMock = vi.fn();
    Object.defineProperty(window, 'location', {
      value: { ...window.location, reload: reloadMock },
      writable: true,
    });
    const deleteMock = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('caches', { keys: vi.fn().mockResolvedValue(['cache-a', 'cache-b']), delete: deleteMock });

    render(<Home onShowStats={() => {}} />);
    fireEvent.click(screen.getByText('home.clearCache'));

    // Waited on the OUTCOME, not on a fixed number of microtask flushes. The
    // clear runs caches.keys() -> delete-all -> unregister -> reload; two
    // Promise.resolve()s happened to drain exactly that chain, and any await
    // added to it later would have left these assertions running too early.
    await waitFor(() => expect(reloadMock).toHaveBeenCalledTimes(1));

    expect(localStorage.getItem('tutto_dice_turn_state')).toBe('digital turn');
    expect(localStorage.getItem('tutto_physical_turn_state')).toBe('physical turn');
    expect(localStorage.getItem('tutto_local_game')).toBe(JSON.stringify({ players: [{ name: 'Ada' }] }));
    expect(localStorage.getItem('last_crash_time')).toBeNull();
    expect(sessionStorage.getItem('tutto_online_session')).toBe('resume session');
    expect(deleteMock).toHaveBeenCalledWith('cache-a');
    expect(deleteMock).toHaveBeenCalledWith('cache-b');
  });

  it('unregisters the worker too, so the reload actually re-precaches', async () => {
    // src/sw.js only ever fills the precache from its `install` event, and an
    // unchanged worker never installs again. Deleting the caches underneath a
    // still-registered worker therefore leaves the app with no offline support
    // at all until some future deploy happens to change an asset.
    const reloadMock = vi.fn();
    Object.defineProperty(window, 'location', {
      value: { ...window.location, reload: reloadMock },
      writable: true,
    });
    vi.stubGlobal('caches', { keys: vi.fn().mockResolvedValue(['cache-a']), delete: vi.fn().mockResolvedValue(true) });
    const unregister = vi.fn().mockResolvedValue(true);
    Object.defineProperty(window.navigator, 'serviceWorker', {
      value: { getRegistrations: vi.fn().mockResolvedValue([{ unregister }]) },
      configurable: true,
    });

    render(<Home onShowStats={() => {}} />);
    await act(async () => {
      fireEvent.click(screen.getByText('home.clearCache'));
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });

    expect(unregister).toHaveBeenCalledTimes(1);
    expect(reloadMock).toHaveBeenCalledTimes(1);
    delete (window.navigator as unknown as Record<string, unknown>).serviceWorker;
  });

  it('still reloads even if deleting the caches fails', async () => {
    const reloadMock = vi.fn();
    Object.defineProperty(window, 'location', {
      value: { ...window.location, reload: reloadMock },
      writable: true,
    });
    vi.stubGlobal('caches', {
      keys: vi.fn().mockResolvedValue(['cache-a']),
      delete: vi.fn().mockRejectedValue(new Error('delete failed')),
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    render(<Home onShowStats={() => {}} />);
    await act(async () => {
      fireEvent.click(screen.getByText('home.clearCache'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it('reloads directly, without touching caches, when the Cache Storage API is unavailable (e.g. insecure http:// origin)', async () => {
    // The Cache Storage API is only exposed on secure contexts (HTTPS/localhost).
    // This app is explicitly played over plain http:// on a LAN (see DiceGame.tsx),
    // where `caches` is undefined — referencing it directly would throw before
    // the reload below ever ran.
    const reloadMock = vi.fn();
    Object.defineProperty(window, 'location', {
      value: { ...window.location, reload: reloadMock },
      writable: true,
    });
    vi.stubGlobal('caches', undefined);

    render(<Home onShowStats={() => {}} />);
    expect(() => fireEvent.click(screen.getByText('home.clearCache'))).not.toThrow();

    expect(localStorage.getItem('tutto_dice_turn_state')).toBe('digital turn');
    expect(localStorage.getItem('tutto_physical_turn_state')).toBe('physical turn');
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });
});
