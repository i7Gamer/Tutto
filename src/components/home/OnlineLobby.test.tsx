import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { ReactNode } from 'react';
// AnimatePresence as a pass-through: one test here runs on fake timers, and
// framer-motion's frame loop does not recover once they are restored — so a
// dismissed dialog's exit animation (ModalShell) never finished for the tests
// declared after it, and the panel never left the DOM. Nothing here asserts on
// the animation itself — ModalShell.motion.test does.
vi.mock('framer-motion', async (importOriginal) => ({
  ...(await importOriginal<typeof import('framer-motion')>()),
  AnimatePresence: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import OnlineLobby from './OnlineLobby';
import { MAX_RECENT_ROOMS } from '../../utils/recentRooms';
import { MAX_PLAYER_NAME_LENGTH, MAX_ROOM_ID_LENGTH } from '../../utils/configValidation';
import { JOIN_TIMEOUT_MS } from '../../utils/uiTimings';
import { TOUCH_FIRST_POINTER_QUERY } from '../../utils/shareSupport';
import { useGameStore } from '../../store/useGameStore';
import type { GameStore } from '../../store/useGameStore';
import type { Player } from '../../types';
import { uiBusyState, _resetUiBusyStateForTests } from '../../utils/uiBusyState';

// OnlineLobby subscribes to the store itself (no more `game` prop), so tests
// stage state/action-spies with setState and restore the pristine snapshot
// afterwards.
const pristineStore = useGameStore.getState();
const stageStore = (partial: Partial<GameStore>) => {
  act(() => {
    useGameStore.setState(partial);
  });
};

// Overrides the shared setup mock only to make i18n.language settable — `t`
// keeps returning bare keys, which every assertion in this file relies on.
// Needed because the recent-rooms timestamps are formatted against the UI
// language, and that is only observable by changing it.
const { i18nLanguage } = vi.hoisted(() => ({ i18nLanguage: { current: 'en' } }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: i18nLanguage.current, changeLanguage: () => Promise.resolve() },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

// The real one lazily imports an encoder; these tests are about the toggle and
// what link reaches it, not about QR encoding (RoomQrCode.test.tsx covers that).
vi.mock('./RoomQrCode', () => ({
  default: ({ link }: { link: string }) => <div data-testid="room-qr-code" data-link={link} />,
}));

// Stubbed for the same reason: the real one drives a camera. These tests are
// about what the lobby does with a scan, not about decoding one.
vi.mock('./RoomQrScanner', () => ({
  default: ({ onRoomScanned, onClose }: { onRoomScanned: (id: string) => void; onClose: () => void }) => (
    <div data-testid="room-qr-scanner">
      <button data-testid="scan-result" onClick={() => onRoomScanned('SCANNED')} />
      <button data-testid="scan-close" onClick={onClose} />
    </div>
  ),
}));

const asPlayers = (players: Array<Partial<Player> & { name: string }>): Player[] =>
  players.map(p => ({ score: 0, ...p } as Player));

afterEach(() => {
  act(() => {
    useGameStore.setState(pristineStore, true);
  });
  // Several tests below write tutto_last_room / tutto_recent_rooms, and the
  // lobby PREFILLS the room code from tutto_last_room on mount — so a later
  // test that types only a name and expects "enter both" to refuse the join
  // passed or failed depending on which test ran before it (caught by a
  // seeded --sequence.shuffle). Storage is per-file in jsdom; clear it here.
  localStorage.clear();
  sessionStorage.clear();
  // Unconditionally, not only in the tests that install them: a test that
  // throws before its own vi.useRealTimers() leaves the clock faked for every
  // test after it. That is invisible until something needs a real one —
  // framer-motion drives its exit animations off requestAnimationFrame, which
  // a faked clock freezes, so a dialog that should unmount simply never does.
  vi.useRealTimers();
});

describe('OnlineLobby', () => {
  it('renders join/create room form if no roomId', () => {
    render(<OnlineLobby />);
    expect(screen.getByText('lobby.online.joinOrCreateRoom')).toBeInTheDocument();
    expect(screen.getByText('lobby.online.roomCode')).toBeInTheDocument();
    expect(screen.getByText('lobby.online.yourName')).toBeInTheDocument();
    expect(screen.getByText('lobby.online.joinCreateButton')).toBeInTheDocument();
  });

  // Neither label carried htmlFor, neither input an id, and neither input was
  // nested inside its label — so the only accessible name each had was its
  // placeholder. Clicking the visible "Room Code" text did not focus the
  // field, and voice control could not target it by the words on screen
  // (WCAG 2.5.3 was not even satisfiable: the accessible name shared no word
  // with the visible label). This branch renders on every visit to online
  // mode, invite links included.
  it('gives both join inputs the accessible name their visible label shows', () => {
    render(<OnlineLobby />);

    expect(screen.getByLabelText('lobby.online.roomCode'))
      .toBe(screen.getByPlaceholderText('lobby.online.roomCodePlaceholder'));
    expect(screen.getByLabelText('lobby.online.yourName'))
      .toBe(screen.getByPlaceholderText('lobby.online.yourNamePlaceholder'));
  });

  it('does not label the recent-rooms heading as a form control', () => {
    // <label> for something that is not a control: the list has no control to
    // label, so it is a heading.
    //
    // The heading only renders when there ARE recent rooms, and this used to
    // stage none and loop over the empty result — zero assertions, green
    // whatever the markup said. getByText now fails if the heading is missing,
    // so the check cannot evaporate again.
    localStorage.setItem('tutto_recent_rooms', JSON.stringify(
      [{ roomId: 'ABCD', name: 'Bob', timestamp: 1 }],
    ));
    stageStore({});
    render(<OnlineLobby />);

    expect(screen.getByText('lobby.online.recentRooms').tagName).not.toBe('LABEL');
  });

  // The server caps both (joinRoom rejects an over-long name outright), so
  // without a maxLength the only feedback for typing past the limit was a
  // failed join after a round trip.
  it('caps both join inputs at the lengths the server accepts', () => {
    render(<OnlineLobby />);

    expect(screen.getByPlaceholderText('lobby.online.yourNamePlaceholder'))
      .toHaveAttribute('maxLength', String(MAX_PLAYER_NAME_LENGTH));
    expect(screen.getByPlaceholderText('lobby.online.roomCodePlaceholder'))
      .toHaveAttribute('maxLength', String(MAX_ROOM_ID_LENGTH));
  });

  it('joins on Enter from either input', () => {
    const joinRoom = vi.fn(() => new Promise<never>(() => {}));
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });
    render(<OnlineLobby />);

    const roomInput = screen.getByPlaceholderText('lobby.online.roomCodePlaceholder');
    const nameInput = screen.getByPlaceholderText('lobby.online.yourNamePlaceholder');
    fireEvent.change(roomInput, { target: { value: 'R1' } });
    fireEvent.change(nameInput, { target: { value: 'Alice' } });

    fireEvent.keyDown(nameInput, { key: 'Enter' });
    expect(joinRoom).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(roomInput, { key: 'Enter' });
    // Still one: the re-entrancy guard owns the second press, exactly as it
    // owns a second button click.
    expect(joinRoom).toHaveBeenCalledTimes(1);
  });

  it('does not join on Enter with a field still empty', () => {
    const joinRoom = vi.fn(() => new Promise<never>(() => {}));
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });
    render(<OnlineLobby />);

    const nameInput = screen.getByPlaceholderText('lobby.online.yourNamePlaceholder');
    fireEvent.change(nameInput, { target: { value: 'Alice' } });
    fireEvent.keyDown(nameInput, { key: 'Enter' });

    expect(joinRoom).not.toHaveBeenCalled();
    expect(screen.getByText('lobby.online.enterBoth')).toBeInTheDocument();
  });

  it('leaves other keys alone', () => {
    const joinRoom = vi.fn(() => new Promise<never>(() => {}));
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });
    render(<OnlineLobby />);

    const nameInput = screen.getByPlaceholderText('lobby.online.yourNamePlaceholder');
    fireEvent.change(screen.getByPlaceholderText('lobby.online.roomCodePlaceholder'), { target: { value: 'R1' } });
    fireEvent.change(nameInput, { target: { value: 'Alice' } });
    fireEvent.keyDown(nameInput, { key: 'a' });

    expect(joinRoom).not.toHaveBeenCalled();
  });

  it('renders room lobby if roomId is present', () => {
    stageStore({
      roomId: '1234',
      myName: 'Alice',
      isHost: true,
      players: asPlayers([{ name: 'Alice' }]),
    });
    render(<OnlineLobby />);
    expect(screen.getByText('lobby.online.room')).toBeInTheDocument();
    expect(screen.getByText('lobby.online.youAre')).toBeInTheDocument();
    expect(screen.getByText('lobby.online.leaveRoom')).toBeInTheDocument();
    expect(screen.getByText('lobby.online.playersInLobby')).toBeInTheDocument();
  });
});

describe('OnlineLobby join double-submit guard', () => {
  const fillJoinForm = () => {
    fireEvent.change(screen.getByPlaceholderText('lobby.online.roomCodePlaceholder'), { target: { value: 'R1' } });
    fireEvent.change(screen.getByPlaceholderText('lobby.online.yourNamePlaceholder'), { target: { value: 'Alice' } });
  };

  it('fires joinRoom only once for a rapid double-click while the ack is pending', async () => {
    let resolveJoin!: (v: { error?: string }) => void;
    const joinRoom = vi.fn(() => new Promise<{ error?: string }>(res => { resolveJoin = res; }));
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });

    render(<OnlineLobby />);
    fillJoinForm();

    const btn = screen.getByText('lobby.online.joinCreateButton');
    await act(async () => {
      fireEvent.click(btn);
      fireEvent.click(btn); // second click before the server ack returns
    });

    expect(joinRoom).toHaveBeenCalledTimes(1);

    await act(async () => { resolveJoin({ error: 'nope' }); });
  });

  it('re-enables the button once a failed attempt settles, so the user can retry', async () => {
    let resolveJoin!: (v: { error?: string }) => void;
    const joinRoom = vi.fn(() => new Promise<{ error?: string }>(res => { resolveJoin = res; }));
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });

    render(<OnlineLobby />);
    fillJoinForm();

    await act(async () => {
      fireEvent.click(screen.getByText('lobby.online.joinCreateButton'));
    });
    await act(async () => { resolveJoin({ error: 'Username already exists in this room' }); });

    expect(screen.getByText('Username already exists in this room')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByText('lobby.online.joinCreateButton'));
    });
    expect(joinRoom).toHaveBeenCalledTimes(2);

    await act(async () => { resolveJoin({ error: 'nope' }); });
  });

  it('re-enables the button when the server never acks, via the join timeout watchdog', async () => {
    vi.useFakeTimers();
    // Never resolves — simulates socket.io buffering the emit with the server unreachable.
    const joinRoom = vi.fn(() => new Promise<{ error?: string }>(() => {}));
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });

    render(<OnlineLobby />);
    fillJoinForm();

    await act(async () => {
      fireEvent.click(screen.getByText('lobby.online.joinCreateButton'));
    });
    // While pending, the button is locked (label swaps to the joining state).
    expect(screen.queryByText('lobby.online.joinCreateButton')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });

    expect(screen.getByText('lobby.online.joinTimeout')).toBeInTheDocument();
    expect(screen.getByText('lobby.online.joinCreateButton')).toBeInTheDocument();
    vi.useRealTimers();
  });

  // The join error appears above a button the user just pressed and nowhere
  // near where focus is, so a screen reader user got no indication the attempt
  // had failed at all — the form simply went quiet. assertive, not polite: it
  // is the direct answer to an action taken a moment ago.
  it('announces a failed join instead of only showing it', async () => {
    vi.useFakeTimers();
    const joinRoom = vi.fn(() => new Promise<{ error?: string }>(() => {}));
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });

    render(<OnlineLobby />);
    fillJoinForm();

    await act(async () => {
      fireEvent.click(screen.getByText('lobby.online.joinCreateButton'));
    });
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });

    const error = screen.getByText('lobby.online.joinTimeout');
    expect(error).toHaveAttribute('role', 'alert');
    expect(error).toHaveAttribute('aria-live', 'assertive');
    vi.useRealTimers();
  });
});

// The server's refusals are English prose built server-side, so rendering
// `error` straight into the box put "Username already exists in this room" in
// front of a German UI. The ack now carries a stable machine code beside the
// prose (see server/socketRoomHandlers.ts) and that is what gets translated.
describe('OnlineLobby server-side join errors', () => {
  const joinWith = async (result: Record<string, unknown>) => {
    stageStore({ joinRoom: vi.fn().mockResolvedValue(result) as unknown as GameStore['joinRoom'] });
    render(<OnlineLobby />);
    fireEvent.change(screen.getByPlaceholderText('lobby.online.roomCodePlaceholder'), { target: { value: 'R1' } });
    fireEvent.change(screen.getByPlaceholderText('lobby.online.yourNamePlaceholder'), { target: { value: 'Alice' } });
    await act(async () => {
      fireEvent.click(screen.getByText('lobby.online.joinCreateButton'));
    });
  };

  it('shows the translated message for a code it knows', async () => {
    await joinWith({ success: false, code: 'name_taken', error: 'Username already exists in this room' });

    expect(screen.getByText('lobby.online.joinError.nameTaken')).toBeInTheDocument();
    expect(screen.queryByText('Username already exists in this room')).toBeNull();
  });

  it('translates the other refusals the lobby can provoke', async () => {
    await joinWith({ success: false, code: 'game_running', error: 'Game is already running. You cannot join mid-game.' });
    expect(screen.getByText('lobby.online.joinError.gameRunning')).toBeInTheDocument();
  });

  it('falls back to the server prose for a code this build does not know', async () => {
    // A newer server, or one this client was not built against: an untranslated
    // sentence still beats an empty error box.
    await joinWith({ success: false, code: 'some_future_refusal', error: 'Something the server invented' });

    expect(screen.getByText('Something the server invented')).toBeInTheDocument();
  });

  it('falls back to the server prose when the ack carries no code at all', async () => {
    await joinWith({ success: false, error: 'Username already exists in this room' });

    expect(screen.getByText('Username already exists in this room')).toBeInTheDocument();
  });
});

describe('OnlineLobby copy room code button', () => {
  const stageRoom = (overrides: Partial<GameStore> = {}) => stageStore({
    roomId: '1234',
    myName: 'Alice',
    isHost: true,
    players: asPlayers([{ name: 'Alice' }]),
    ...overrides,
  });

  // A bare room code has to be retyped by whoever receives it; a link opens the
  // lobby with the code already in place, and is what a QR code can carry.
  const expectedLink = (roomId = '1234') => `${window.location.origin}/?room=${roomId}`;
  const copyButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'lobby.online.copyRoomLink' });
  const manualLink = () => screen.queryByRole<HTMLInputElement>('textbox', { name: 'lobby.online.manualCopyLink' });
  const copyInvite = () => act(async () => { fireEvent.click(copyButton()); });
  const deferCopy = () => {
    let resolve!: () => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };

  it('copies an invite link, not the bare room code', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const addToast = vi.fn();
    stageRoom({ addToast });

    render(<OnlineLobby />);

    await act(async () => {
      fireEvent.click(screen.getByTitle('lobby.online.copyRoomLink'));
    });

    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(expectedLink()));
    expect(addToast).toHaveBeenCalledWith('lobby.online.roomLinkCopied');
    expect(screen.queryByRole('textbox', { name: 'lobby.online.manualCopyLink' })).not.toBeInTheDocument();
    vi.useRealTimers();
  });

  it.each(['unavailable', 'denied'] as const)('offers a selected invite URL when clipboard is %s', async reason => {
    Object.assign(navigator, { clipboard: reason === 'denied'
      ? { writeText: vi.fn().mockRejectedValue(new Error('denied')) } : undefined });
    const addToast = vi.fn();
    stageRoom({ addToast });
    render(<OnlineLobby />);

    await act(async () => { fireEvent.click(screen.getByTitle('lobby.online.copyRoomLink')); });
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'lobby.online.manualCopyLink' });
    expect(field).toHaveValue(expectedLink());
    expect(field).toHaveAttribute('readonly');
    expect(field).toHaveFocus();
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, expectedLink().length]);
    expect(addToast).not.toHaveBeenCalledWith('lobby.online.roomLinkCopied');
    expect(addToast).toHaveBeenCalledWith('lobby.online.roomLinkCopyFailed');

    stageStore({ roomId: null });
    stageRoom({ roomId: '5678' });
    expect(screen.queryByRole('textbox', { name: 'lobby.online.manualCopyLink' })).not.toBeInTheDocument();
  });

  it('keeps the new room’s manual invite when an earlier room copy succeeds late', async () => {
    const pending = deferCopy();
    const writeText = vi.fn()
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error('denied'));
    Object.assign(navigator, { clipboard: { writeText } });
    const addToast = vi.fn();
    stageRoom({ addToast });
    render(<OnlineLobby />);

    await copyInvite();
    stageStore({ roomId: null });
    stageRoom({ roomId: '5678' });
    await copyInvite();
    expect(writeText.mock.calls).toEqual([[expectedLink()], [expectedLink('5678')]]);
    expect(manualLink()).toHaveValue(expectedLink('5678'));

    await act(async () => { pending.resolve(); });
    expect(manualLink()).toHaveValue(expectedLink('5678'));
    expect(manualLink()).toHaveFocus();
    expect(addToast.mock.calls).toEqual([['lobby.online.roomLinkCopyFailed']]);
  });

  it('ignores an old failure after leaving and rejoining the same room in one render', async () => {
    const pending = deferCopy();
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockReturnValue(pending.promise) } });
    const addToast = vi.fn();
    stageRoom({ addToast });
    render(<OnlineLobby />);

    await copyInvite();
    act(() => {
      useGameStore.setState({ roomId: null });
      useGameStore.setState({ roomId: '1234' });
    });
    await act(async () => { pending.reject(new Error('denied')); });

    expect(manualLink()).not.toBeInTheDocument();
    expect(addToast).not.toHaveBeenCalled();
  });

  it('ignores an earlier failure after a newer copy in the same room succeeds', async () => {
    const pending = deferCopy();
    const writeText = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const addToast = vi.fn();
    stageRoom({ addToast });
    render(<OnlineLobby />);

    await copyInvite();
    await copyInvite();
    expect(copyButton().querySelector('.lucide-check')).toBeInTheDocument();
    await act(async () => { pending.reject(new Error('denied')); });

    expect(manualLink()).not.toBeInTheDocument();
    expect(addToast.mock.calls).toEqual([['lobby.online.roomLinkCopied']]);
  });

  it('refocuses and selects the full invite again on another copy failure', async () => {
    Object.assign(navigator, { clipboard: undefined });
    stageRoom({ addToast: vi.fn() });
    render(<OnlineLobby />);

    await copyInvite();
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'lobby.online.manualCopyLink' });
    field.setSelectionRange(1, 2);
    copyButton().focus();
    expect(copyButton()).toHaveFocus();

    await copyInvite();
    expect(field).toHaveFocus();
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, expectedLink().length]);

    // A mouse activation need not move focus off the input in every browser.
    field.setSelectionRange(1, 2);
    await copyInvite();
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, expectedLink().length]);
  });

  it('clears copied feedback on a room change and gives the new room its own timeout', async () => {
    vi.useFakeTimers();
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
    stageRoom({ addToast: vi.fn() });
    render(<OnlineLobby />);

    await copyInvite();
    expect(copyButton().querySelector('.lucide-check')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1000); });

    stageRoom({ roomId: '5678' });
    expect(copyButton().querySelector('.lucide-check')).not.toBeInTheDocument();
    await copyInvite();
    expect(copyButton().querySelector('.lucide-check')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(500); });
    expect(copyButton().querySelector('.lucide-check')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(copyButton().querySelector('.lucide-check')).not.toBeInTheDocument();
  });

  it('does not toast if a pending copy finishes after unmount', async () => {
    const pending = deferCopy();
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockReturnValue(pending.promise) } });
    const addToast = vi.fn();
    stageRoom({ addToast });
    const { unmount } = render(<OnlineLobby />);

    await copyInvite();
    unmount();
    await act(async () => { pending.resolve(); });

    expect(addToast).not.toHaveBeenCalled();
  });

  describe('the room QR code', () => {
    it('is hidden until asked for, so it does not take over a phone screen', () => {
      stageRoom({ addToast: vi.fn() });

      render(<OnlineLobby />);

      expect(screen.queryByTestId('room-qr-code')).not.toBeInTheDocument();
      expect(screen.getByTitle('lobby.online.showQr')).toBeInTheDocument();
    });

    it('shows the code for this room, and hides it again', () => {
      stageRoom({ addToast: vi.fn() });

      render(<OnlineLobby />);
      act(() => {
        fireEvent.click(screen.getByTitle('lobby.online.showQr'));
      });

      expect(screen.getByTestId('room-qr-code')).toHaveAttribute('data-link', expectedLink());

      act(() => {
        fireEvent.click(screen.getByTitle('lobby.online.hideQr'));
      });
      expect(screen.queryByTestId('room-qr-code')).not.toBeInTheDocument();
    });

    it('does not put itself back up in the next room', () => {
      // The same flag lifetime the scanner is reset for: show the code, leave,
      // join somewhere else, and a new room's invite is on screen — taking over
      // a phone again — with nobody having asked for it.
      stageRoom({ addToast: vi.fn() });

      render(<OnlineLobby />);
      act(() => {
        fireEvent.click(screen.getByTitle('lobby.online.showQr'));
      });
      expect(screen.getByTestId('room-qr-code')).toBeInTheDocument();

      stageStore({ roomId: null });
      stageRoom({ roomId: '5678' });

      expect(screen.queryByTestId('room-qr-code')).not.toBeInTheDocument();
      expect(screen.getByTitle('lobby.online.showQr')).toBeInTheDocument();
    });
  });

  describe('sharing the invite', () => {
    const stubMatchMedia = window.matchMedia;

    afterEach(() => {
      delete (navigator as { share?: unknown }).share;
      window.matchMedia = stubMatchMedia;
    });

    // Both halves are needed for the button to appear: the API, and a
    // touch-first device to hand off to (see utils/shareSupport.ts).
    const withShareSheet = (share: unknown) => {
      Object.assign(navigator, { share });
      window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query === TOUCH_FIRST_POINTER_QUERY,
        media: query, onchange: null,
        addListener: vi.fn(), removeListener: vi.fn(),
        addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
      })) as unknown as typeof window.matchMedia;
    };

    it('hands the link to the native share sheet where there is one', async () => {
      const share = vi.fn().mockResolvedValue(undefined);
      withShareSheet(share);
      stageRoom({ addToast: vi.fn() });

      render(<OnlineLobby />);
      await act(async () => {
        fireEvent.click(screen.getByTitle('lobby.online.shareRoomLink'));
      });

      expect(share).toHaveBeenCalledWith(expect.objectContaining({ url: expectedLink() }));
    });

    it('says nothing when the share sheet is dismissed', async () => {
      // Cancelling is not a failure, and a "could not share" toast for it is
      // just noise over an action the player deliberately backed out of.
      const share = vi.fn().mockRejectedValue(
        Object.assign(new Error('cancelled'), { name: 'AbortError' })
      );
      withShareSheet(share);
      const addToast = vi.fn();
      stageRoom({ addToast });

      render(<OnlineLobby />);
      await act(async () => {
        fireEvent.click(screen.getByTitle('lobby.online.shareRoomLink'));
      });

      expect(addToast).not.toHaveBeenCalled();
    });

    it('offers no share button on a device without a share sheet', () => {
      // Desktop browsers largely have none; the copy button covers them.
      delete (navigator as { share?: unknown }).share;
      stageRoom({ addToast: vi.fn() });

      render(<OnlineLobby />);

      expect(screen.queryByTitle('lobby.online.shareRoomLink')).not.toBeInTheDocument();
      expect(screen.getByTitle('lobby.online.copyRoomLink')).toBeInTheDocument();
    });

    it('offers no share button on a mouse-driven desktop that does have the API', () => {
      // Chrome on Windows: navigator.share exists, but it opens an OS dialog
      // that routinely fails with "Try that again. We couldn't show you all
      // the ways you could share." The copy button is the working path there.
      Object.assign(navigator, { share: vi.fn() });
      stageRoom({ addToast: vi.fn() });

      render(<OnlineLobby />);

      expect(screen.queryByTitle('lobby.online.shareRoomLink')).not.toBeInTheDocument();
      expect(screen.getByTitle('lobby.online.copyRoomLink')).toBeInTheDocument();
    });
  });

  it('clears the pending copy-feedback timeout on unmount instead of leaving it armed', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    stageRoom({ addToast: vi.fn() });

    const { unmount } = render(<OnlineLobby />);

    await act(async () => {
      fireEvent.click(screen.getByTitle('lobby.online.copyRoomLink'));
    });
    await vi.waitFor(() => expect(writeText).toHaveBeenCalled());

    // The copy-feedback timeout is now scheduled (alongside unrelated timers
    // owned by other parts of the component tree, e.g. framer-motion).
    const timersBeforeUnmount = vi.getTimerCount();
    expect(timersBeforeUnmount).toBeGreaterThan(0);

    unmount();

    // Unmounting must clear the copy-feedback timeout rather than leave it
    // armed to fire setRoomCodeCopied(false) against a gone component — so
    // exactly one fewer timer should remain pending.
    expect(vi.getTimerCount()).toBe(timersBeforeUnmount - 1);

    vi.useRealTimers();
  });
});

describe('OnlineLobby leave-room confirmation', () => {
  const stageRoom = (overrides: Partial<GameStore> = {}) => stageStore({
    roomId: '1234',
    myName: 'Alice',
    isHost: true,
    players: asPlayers([{ name: 'Alice' }]),
    ...overrides,
  });

  it('does not leave the room when the confirm dialog is declined', async () => {
    const leaveRoom = vi.fn();
    stageRoom({ leaveRoom });
    render(<OnlineLobby />);

    act(() => {
      fireEvent.click(screen.getByText('lobby.online.leaveRoom'));
    });
    expect(screen.getByText('lobby.online.leaveConfirm')).toBeInTheDocument();
    expect(leaveRoom).not.toHaveBeenCalled();

    act(() => {
      fireEvent.click(screen.getByText('common.cancel'));
    });
    expect(leaveRoom).not.toHaveBeenCalled();
    expect(screen.queryByText('lobby.online.leaveConfirm')).toBeNull();
  });

  it('leaves the room once the confirm dialog is accepted', () => {
    const leaveRoom = vi.fn();
    stageRoom({ leaveRoom });
    render(<OnlineLobby />);

    act(() => {
      fireEvent.click(screen.getByText('lobby.online.leaveRoom'));
    });
    act(() => {
      fireEvent.click(screen.getByText('common.confirm'));
    });

    expect(leaveRoom).toHaveBeenCalledTimes(1);
  });

  it('is an X alone on phones, and still names itself to assistive tech', () => {
    // The label costs header width the room code (which truncates) and the
    // three icon buttons beside it need more. Dropping it visually must not
    // drop it from the accessible name.
    stageRoom();
    render(<OnlineLobby />);

    const leaveButton = screen.getByRole('button', { name: 'lobby.online.leaveRoom' });
    expect(leaveButton.querySelector('svg.sm\\:hidden')).not.toBeNull();
    expect(screen.getByText('lobby.online.leaveRoom').className).toContain('hidden sm:inline');
  });
});

describe('OnlineLobby start button / waiting indicator', () => {
  const stageRoom = (overrides: Partial<GameStore> = {}) => stageStore({
    roomId: '1234',
    myName: 'Alice',
    isHost: true,
    hostId: 'socket-alice',
    players: asPlayers([
      { name: 'Alice', socketId: 'socket-alice', color: '#ff0000', disconnected: false },
      { name: 'Bob',   socketId: 'socket-bob',   color: '#00ff00', disconnected: false },
    ]),
    ...overrides,
  });

  it('renders enabled start button for host with 2+ connected players', () => {
    stageRoom();
    render(<OnlineLobby />);
    const startText = screen.getByText('lobby.startGame');
    expect(startText).toBeInTheDocument();
    expect(startText.closest('button')).not.toBeDisabled();
  });

  it('explains why a connected host cannot start a Stop-only deck', () => {
    stageRoom({ initialCards: { Stop: 4 } });
    render(<OnlineLobby />);
    expect(screen.getByText('lobby.emptyDeck').closest('button')).toBeDisabled();
  });

  it('renders disabled start button with reconnect message when a player is disconnected', () => {
    stageRoom({
      players: asPlayers([
        { name: 'Alice', socketId: 'socket-alice', color: '#ff0000', disconnected: false },
        { name: 'Bob',   socketId: 'socket-bob',   color: '#00ff00', disconnected: true },
      ]),
    });
    render(<OnlineLobby />);
    const msg = screen.getByText('lobby.waitingForPlayersToReconnect');
    expect(msg).toBeInTheDocument();
    expect(msg.closest('button')).toBeDisabled();
  });

  it('renders waiting-for-host spinner and no start button for non-host', () => {
    stageRoom({ isHost: false });
    render(<OnlineLobby />);
    expect(screen.getByText('lobby.online.waitingForHost')).toBeInTheDocument();
    expect(screen.queryByText('lobby.startGame')).not.toBeInTheDocument();
  });

  it('places start button outside the room-header section', () => {
    stageRoom();
    render(<OnlineLobby />);
    const startText = screen.getByText('lobby.startGame');
    const leaveText = screen.getByText('lobby.online.leaveRoom');
    const roomSection = leaveText.closest('button')!.parentElement!.parentElement!;
    expect(roomSection).toContainElement(screen.getByText('lobby.online.playersInLobby'));
    expect(roomSection).not.toContainElement(startText);
  });
});

describe('OnlineLobby dice mode enforcement', () => {
  const stageRoom = (overrides: Partial<GameStore> = {}) => stageStore({
    roomId: '1234',
    myName: 'Alice',
    isHost: true,
    hostId: 'socket-alice',
    players: asPlayers([
      { name: 'Alice', socketId: 'socket-alice', color: '#ff0000', disconnected: false },
      { name: 'Bob',   socketId: 'socket-bob',   color: '#00ff00', disconnected: false },
    ]),
    diceMode: 'physical',
    enforcedDiceMode: null,
    ...overrides,
  });

  it('host sees the enforce checkbox and their own dice mode selector', () => {
    stageRoom();
    render(<OnlineLobby />);
    expect(screen.getByText('lobby.enforceDiceMode')).toBeInTheDocument();
    expect(screen.getByText('lobby.digitalDice')).toBeInTheDocument();
    expect(screen.getByText('lobby.physicalDice')).toBeInTheDocument();
    expect(screen.queryByText('lobby.diceModeEnforcedBadge')).not.toBeInTheDocument();
  });

  it('checking the enforce checkbox enforces the host\'s current dice mode', () => {
    const setEnforcedDiceMode = vi.fn();
    stageRoom({ diceMode: 'digital', setEnforcedDiceMode });
    render(<OnlineLobby />);

    const checkbox = screen.getByText('lobby.enforceDiceMode').closest('label')!.querySelector('input[type="checkbox"]')!;
    act(() => {
      fireEvent.click(checkbox);
    });

    expect(setEnforcedDiceMode).toHaveBeenCalledWith('digital');
  });

  it('unchecking the enforce checkbox turns enforcement off', () => {
    const setEnforcedDiceMode = vi.fn();
    stageRoom({ enforcedDiceMode: 'physical', setEnforcedDiceMode });
    render(<OnlineLobby />);

    const checkbox = screen.getByText('lobby.enforceDiceMode').closest('label')!.querySelector('input[type="checkbox"]')!;
    expect(checkbox).toBeChecked();
    act(() => {
      fireEvent.click(checkbox);
    });

    expect(setEnforcedDiceMode).toHaveBeenCalledWith(null);
  });

  it('non-host sees a read-only badge instead of the selector once enforcement is on', () => {
    stageRoom({ isHost: false, enforcedDiceMode: 'digital' });
    render(<OnlineLobby />);
    expect(screen.getByText(/lobby.diceModeEnforcedBadge/)).toBeInTheDocument();
    expect(screen.queryByText('lobby.digitalDice')).not.toBeInTheDocument();
    expect(screen.queryByText('lobby.physicalDice')).not.toBeInTheDocument();
    expect(screen.queryByText('lobby.enforceDiceMode')).not.toBeInTheDocument();
  });

  it('non-host still sees their own selector when enforcement is off', () => {
    stageRoom({ isHost: false, enforcedDiceMode: null });
    render(<OnlineLobby />);
    expect(screen.getByText('lobby.digitalDice')).toBeInTheDocument();
    expect(screen.getByText('lobby.physicalDice')).toBeInTheDocument();
    expect(screen.queryByText(/lobby.diceModeEnforcedBadge/)).not.toBeInTheDocument();
  });
});

describe('OnlineLobby arriving from a join link', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('fills in the room the link is asking for', () => {
    render(<OnlineLobby initialRoomCode="LINKED" />);

    const roomInput = screen.getByPlaceholderText('lobby.online.roomCodePlaceholder') as HTMLInputElement;
    expect(roomInput.value).toBe('LINKED');
  });

  it('prefers the link over the last room this device joined', () => {
    localStorage.setItem('tutto_last_room', 'REMEMBERED');

    render(<OnlineLobby initialRoomCode="LINKED" />);

    const roomInput = screen.getByPlaceholderText('lobby.online.roomCodePlaceholder') as HTMLInputElement;
    expect(roomInput.value).toBe('LINKED');
  });

  it('still uses the remembered room when there is no link', () => {
    localStorage.setItem('tutto_last_room', 'REMEMBERED');

    render(<OnlineLobby />);

    const roomInput = screen.getByPlaceholderText('lobby.online.roomCodePlaceholder') as HTMLInputElement;
    expect(roomInput.value).toBe('REMEMBERED');
  });

  it('puts the cursor in the name field, the only thing still missing', () => {
    render(<OnlineLobby initialRoomCode="LINKED" />);

    expect(document.activeElement).toBe(screen.getByPlaceholderText('lobby.online.yourNamePlaceholder'));
  });

  it('does not join on its own', () => {
    // A link cannot know the player's name, and silently joining a room
    // because someone sent a URL is a surprise. It fills in, they tap Join.
    const joinRoom = vi.fn();
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });
    localStorage.setItem('tutto_last_name', 'Alice');

    render(<OnlineLobby initialRoomCode="LINKED" />);

    expect(joinRoom).not.toHaveBeenCalled();
  });
});

// "abc" and "ABC" used to be two different rooms. joinRoom itself normalizes
// (socketSlice.ts, covered in useGameStore.test.ts) — these tests cover the
// lobby's own half: it must persist the CANONICAL id (Recent Rooms,
// tutto_last_room), not whatever was typed, even against a mocked joinRoom
// that bypasses the real normalization.
describe('OnlineLobby persists the canonical room id, not what was typed', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('remembers the upper-cased form when the ack carries no canonical id (older server)', async () => {
    const joinRoom = vi.fn().mockResolvedValue({ success: true });
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });

    render(<OnlineLobby />);
    fireEvent.change(screen.getByPlaceholderText('lobby.online.roomCodePlaceholder'), { target: { value: 'abc' } });
    fireEvent.change(screen.getByPlaceholderText('lobby.online.yourNamePlaceholder'), { target: { value: 'Alice' } });
    await act(async () => {
      fireEvent.click(screen.getByText('lobby.online.joinCreateButton'));
    });

    expect(localStorage.getItem('tutto_last_room')).toBe('ABC');
    expect(JSON.parse(localStorage.getItem('tutto_recent_rooms') || '[]')).toEqual([
      expect.objectContaining({ roomId: 'ABC', name: 'Alice' }),
    ]);
  });

  it('prefers the canonical id the ack names over what was typed', async () => {
    const joinRoom = vi.fn().mockResolvedValue({ success: true, roomId: 'ABC-CANON' });
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });

    render(<OnlineLobby />);
    fireEvent.change(screen.getByPlaceholderText('lobby.online.roomCodePlaceholder'), { target: { value: 'abc' } });
    fireEvent.change(screen.getByPlaceholderText('lobby.online.yourNamePlaceholder'), { target: { value: 'Alice' } });
    await act(async () => {
      fireEvent.click(screen.getByText('lobby.online.joinCreateButton'));
    });

    expect(localStorage.getItem('tutto_last_room')).toBe('ABC-CANON');
    expect(JSON.parse(localStorage.getItem('tutto_recent_rooms') || '[]')).toEqual([
      expect.objectContaining({ roomId: 'ABC-CANON', name: 'Alice' }),
    ]);
  });
});

describe('OnlineLobby scanning a friend\'s QR code', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  const openScanner = () => act(() => {
    fireEvent.click(screen.getByTitle('lobby.online.scanQr'));
  });

  it('is closed until asked for, so no camera is touched on arrival', () => {
    render(<OnlineLobby />);

    expect(screen.queryByTestId('room-qr-scanner')).not.toBeInTheDocument();
  });

  it('fills in the room a scanned invite points at, and closes itself', () => {
    render(<OnlineLobby />);
    openScanner();
    expect(screen.getByTestId('room-qr-scanner')).toBeInTheDocument();

    act(() => {
      fireEvent.click(screen.getByTestId('scan-result'));
    });

    const roomInput = screen.getByPlaceholderText('lobby.online.roomCodePlaceholder') as HTMLInputElement;
    expect(roomInput.value).toBe('SCANNED');
    // Leaving the camera running once it has what it came for reads as the
    // app still watching.
    expect(screen.queryByTestId('room-qr-scanner')).not.toBeInTheDocument();
  });

  it('joins the scanned room straight away when a name is already filled in', async () => {
    // Unlike a link, a scan is a deliberate act aimed at one specific room, and
    // with a name already on the form there is nothing left to ask for — the
    // Join tap would only be a formality.
    const joinRoom = vi.fn().mockResolvedValue({});
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });
    localStorage.setItem('tutto_last_name', 'Alice');

    render(<OnlineLobby />);
    openScanner();
    await act(async () => {
      fireEvent.click(screen.getByTestId('scan-result'));
    });

    // The scanned code, not the stale one the form was showing.
    expect(joinRoom).toHaveBeenCalledWith('SCANNED', 'Alice');
  });

  it('remembers the auto-joined room, exactly as a tapped join does', async () => {
    const joinRoom = vi.fn().mockResolvedValue({});
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });
    localStorage.setItem('tutto_last_name', 'Alice');

    render(<OnlineLobby />);
    openScanner();
    await act(async () => {
      fireEvent.click(screen.getByTestId('scan-result'));
    });

    expect(localStorage.getItem('tutto_last_room')).toBe('SCANNED');
    expect(JSON.parse(localStorage.getItem('tutto_recent_rooms') || '[]')).toEqual([
      expect.objectContaining({ roomId: 'SCANNED', name: 'Alice' }),
    ]);
  });

  // A mid-game rejoin is refused a rename: the server keeps the seat's
  // original name and returns it, and the store adopts it as myName. The
  // lobby remembered what was TYPED, so it kept prefilling — and listing under
  // Recent Rooms — a name the room will not seat.
  it('remembers the name the server seated us under, not the one that was typed', async () => {
    const joinRoom = vi.fn().mockResolvedValue({ success: true, name: 'Robert' });
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });

    render(<OnlineLobby />);
    fireEvent.change(screen.getByPlaceholderText('lobby.online.roomCodePlaceholder'), { target: { value: 'R1' } });
    fireEvent.change(screen.getByPlaceholderText('lobby.online.yourNamePlaceholder'), { target: { value: 'Bob' } });
    await act(async () => {
      fireEvent.click(screen.getByText('lobby.online.joinCreateButton'));
    });

    expect(localStorage.getItem('tutto_last_name')).toBe('Robert');
    expect(JSON.parse(localStorage.getItem('tutto_recent_rooms') || '[]')).toEqual([
      expect.objectContaining({ roomId: 'R1', name: 'Robert' }),
    ]);
  });

  it('still remembers the room when the watchdog fires first but the join then succeeds', async () => {
    // The watchdog only decides how long the FORM waits. A late ack that
    // succeeds still seated this client, so the room they are now sitting in
    // has to reach Recent Rooms — and the timeout message has to go, because
    // by then it is untrue.
    vi.useFakeTimers();
    let resolveJoin!: (v: { success: boolean; name?: string }) => void;
    const joinRoom = vi.fn(() => new Promise<{ success: boolean; name?: string }>(res => { resolveJoin = res; }));
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });

    render(<OnlineLobby />);
    fireEvent.change(screen.getByPlaceholderText('lobby.online.roomCodePlaceholder'), { target: { value: 'SLOW' } });
    fireEvent.change(screen.getByPlaceholderText('lobby.online.yourNamePlaceholder'), { target: { value: 'Alice' } });

    await act(async () => { fireEvent.click(screen.getByText('lobby.online.joinCreateButton')); });
    await act(async () => { vi.advanceTimersByTime(JOIN_TIMEOUT_MS + 10); });
    expect(screen.getByText('lobby.online.joinTimeout')).toBeInTheDocument();

    await act(async () => { resolveJoin({ success: true, name: 'Alice' }); });

    expect(JSON.parse(localStorage.getItem('tutto_recent_rooms') || '[]')).toEqual([
      expect.objectContaining({ roomId: 'SLOW', name: 'Alice' }),
    ]);
    expect(screen.queryByText('lobby.online.joinTimeout')).toBeNull();
    vi.useRealTimers();
  });

  it('records the room only once when the join wins the race outright', async () => {
    const joinRoom = vi.fn().mockResolvedValue({ success: true, name: 'Alice' });
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });

    render(<OnlineLobby />);
    fireEvent.change(screen.getByPlaceholderText('lobby.online.roomCodePlaceholder'), { target: { value: 'R1' } });
    fireEvent.change(screen.getByPlaceholderText('lobby.online.yourNamePlaceholder'), { target: { value: 'Alice' } });
    await act(async () => { fireEvent.click(screen.getByText('lobby.online.joinCreateButton')); });

    expect(JSON.parse(localStorage.getItem('tutto_recent_rooms') || '[]')).toHaveLength(1);
  });

  it('falls back to the typed name when the ack names no seat', async () => {
    const joinRoom = vi.fn().mockResolvedValue({ success: true });
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });

    render(<OnlineLobby />);
    fireEvent.change(screen.getByPlaceholderText('lobby.online.roomCodePlaceholder'), { target: { value: 'R1' } });
    fireEvent.change(screen.getByPlaceholderText('lobby.online.yourNamePlaceholder'), { target: { value: 'Bob' } });
    await act(async () => {
      fireEvent.click(screen.getByText('lobby.online.joinCreateButton'));
    });

    expect(localStorage.getItem('tutto_last_name')).toBe('Bob');
  });

  it('waits for a name instead of joining when the form has none', () => {
    const joinRoom = vi.fn();
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });

    render(<OnlineLobby />);
    openScanner();
    act(() => {
      fireEvent.click(screen.getByTestId('scan-result'));
    });

    expect(joinRoom).not.toHaveBeenCalled();
    // And says so by putting the cursor in the one field still missing.
    expect(document.activeElement).toBe(screen.getByPlaceholderText('lobby.online.yourNamePlaceholder'));
  });

  it('treats a name of nothing but whitespace as no name at all', () => {
    const joinRoom = vi.fn();
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });

    render(<OnlineLobby />);
    fireEvent.change(screen.getByPlaceholderText('lobby.online.yourNamePlaceholder'), { target: { value: '   ' } });
    openScanner();
    act(() => {
      fireEvent.click(screen.getByTestId('scan-result'));
    });

    expect(joinRoom).not.toHaveBeenCalled();
  });

  it('reports a rejected auto-join on the form the player is left looking at', async () => {
    const joinRoom = vi.fn().mockResolvedValue({ error: 'Username already exists in this room' });
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });
    localStorage.setItem('tutto_last_name', 'Alice');

    render(<OnlineLobby />);
    openScanner();
    await act(async () => {
      fireEvent.click(screen.getByTestId('scan-result'));
    });

    expect(screen.getByText('Username already exists in this room')).toBeInTheDocument();
    // And the form is usable again: change the name, tap Join.
    expect(screen.getByText('lobby.online.joinCreateButton')).toBeEnabled();
  });

  it('does not fire a second join when a scan lands mid-join', async () => {
    // The camera keeps decoding while the first ack is outstanding.
    let resolveJoin!: (v: { error?: string }) => void;
    const joinRoom = vi.fn(() => new Promise<{ error?: string }>(res => { resolveJoin = res; }));
    stageStore({ joinRoom: joinRoom as unknown as GameStore['joinRoom'] });
    localStorage.setItem('tutto_last_name', 'Alice');

    render(<OnlineLobby />);
    fireEvent.change(screen.getByPlaceholderText('lobby.online.roomCodePlaceholder'), { target: { value: 'TYPED' } });
    openScanner();

    await act(async () => {
      fireEvent.click(screen.getByText('lobby.online.joinCreateButton'));
      fireEvent.click(screen.getByTestId('scan-result'));
    });

    expect(joinRoom).toHaveBeenCalledTimes(1);
    expect(joinRoom).toHaveBeenCalledWith('TYPED', 'Alice');

    await act(async () => { resolveJoin({ error: 'nope' }); });
  });

  it('does not bring the camera back after a room is joined and then left', () => {
    // The flag outlives the join form: open the scanner, join by typing
    // instead, play a game, leave — and the camera would come back on with
    // nobody having asked for it.
    render(<OnlineLobby />);
    openScanner();
    expect(screen.getByTestId('room-qr-scanner')).toBeInTheDocument();

    act(() => {
      useGameStore.setState({
        roomId: '1234', myName: 'Alice', isHost: true, players: asPlayers([{ name: 'Alice' }]),
      });
    });
    expect(screen.queryByTestId('room-qr-scanner')).not.toBeInTheDocument();

    act(() => {
      useGameStore.setState({ roomId: null });
    });

    expect(screen.queryByTestId('room-qr-scanner')).not.toBeInTheDocument();
    expect(screen.getByTitle('lobby.online.scanQr')).toBeInTheDocument();
  });

  it('can be closed without scanning anything', () => {
    render(<OnlineLobby />);
    openScanner();

    act(() => {
      fireEvent.click(screen.getByTestId('scan-close'));
    });

    expect(screen.queryByTestId('room-qr-scanner')).not.toBeInTheDocument();
  });
});

describe('OnlineLobby recent rooms history', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    i18nLanguage.current = 'en';
  });

  // The date was formatted with an explicit `undefined` locale, i.e. the
  // device's, so a German UI on an English-locale machine dated its own room
  // list "Aug 17".
  //
  // BOTH directions are asserted deliberately. Checking only one passes for
  // free on a runner whose system locale already matches the language under
  // test — which is the case on at least one machine this suite runs on. With
  // both, a component still reading the system locale must fail one of them,
  // whatever that locale is.
  it('dates recent rooms in the UI language, not the device locale', () => {
    const timestamp = Date.UTC(2026, 7, 17, 12, 0, 0);
    const dateOptions = { month: 'short', day: 'numeric' } as const;
    const expected = {
      de: new Date(timestamp).toLocaleDateString('de', dateOptions),
      en: new Date(timestamp).toLocaleDateString('en', dateOptions),
    };
    expect(expected.de, 'the two renderings must differ or this proves nothing').not.toBe(expected.en);

    localStorage.setItem(
      'tutto_recent_rooms',
      JSON.stringify([{ roomId: 'ROOM123', name: 'Bob', timestamp }])
    );

    for (const language of ['de', 'en'] as const) {
      i18nLanguage.current = language;
      const { unmount } = render(<OnlineLobby />);

      expect(screen.getByText(expected[language]), `dated in ${language}`).toBeInTheDocument();
      unmount();
    }
  });

  it('renders recent rooms from localStorage if present', () => {
    localStorage.setItem(
      'tutto_recent_rooms',
      JSON.stringify([
        { roomId: 'ROOM123', name: 'Bob', timestamp: Date.now() }
      ])
    );
    render(<OnlineLobby />);
    expect(screen.getByText('lobby.online.recentRooms')).toBeInTheDocument();
    expect(screen.getByText(/ROOM123/)).toBeInTheDocument();
  });

  it('clicking a recent room populates the room code and name fields', () => {
    localStorage.setItem(
      'tutto_recent_rooms',
      JSON.stringify([
        { roomId: 'ROOM123', name: 'Bob', timestamp: Date.now() }
      ])
    );
    render(<OnlineLobby />);

    const recentBtn = screen.getByText(/ROOM123/).closest('button')!;
    act(() => {
      fireEvent.click(recentBtn);
    });

    const roomInput = screen.getByPlaceholderText('lobby.online.roomCodePlaceholder') as HTMLInputElement;
    const nameInput = screen.getByPlaceholderText('lobby.online.yourNamePlaceholder') as HTMLInputElement;

    expect(roomInput.value).toBe('ROOM123');
    expect(nameInput.value).toBe('Bob');
  });

  // Nothing removed this key: neither Home's "Clear Cache & Reload" nor the
  // ErrorBoundary's recovery path touches tutto_recent_rooms, so a room you
  // joined once stayed on the list for good.
  describe('forgetting a room', () => {
    const seedRooms = (...roomIds: string[]) => {
      localStorage.setItem(
        'tutto_recent_rooms',
        JSON.stringify(roomIds.map((roomId, i) => ({ roomId, name: 'Bob', timestamp: 1000 - i })))
      );
    };
    const forgetButtonFor = (roomId: string) =>
      screen.getByRole('button', { name: `lobby.online.forgetRoom ${roomId}` });

    it('removes the room from the list and from storage', () => {
      seedRooms('ROOM1');
      render(<OnlineLobby />);

      act(() => {
        fireEvent.click(forgetButtonFor('ROOM1'));
      });

      expect(screen.queryByText(/ROOM1/)).not.toBeInTheDocument();
      expect(JSON.parse(localStorage.getItem('tutto_recent_rooms') ?? '[]')).toEqual([]);
      // The whole section goes with the last room rather than leaving a header
      // over an empty box.
      expect(screen.queryByText('lobby.online.recentRooms')).not.toBeInTheDocument();
    });

    it('leaves the other remembered rooms alone', () => {
      seedRooms('ROOM1', 'ROOM2', 'ROOM3');
      render(<OnlineLobby />);

      act(() => {
        fireEvent.click(forgetButtonFor('ROOM2'));
      });

      expect(screen.getByText(/ROOM1/)).toBeInTheDocument();
      expect(screen.getByText(/ROOM3/)).toBeInTheDocument();
      expect(screen.queryByText(/ROOM2/)).not.toBeInTheDocument();
      const stored = JSON.parse(localStorage.getItem('tutto_recent_rooms') ?? '[]') as { roomId: string }[];
      expect(stored.map(room => room.roomId)).toEqual(['ROOM1', 'ROOM3']);
    });

    it('does not also select the room it is removing', () => {
      // The row was a single button; the remove control has to sit beside it,
      // not inside it, or one click would do both (and nest a button in a button).
      seedRooms('ROOM1');
      render(<OnlineLobby />);

      act(() => {
        fireEvent.click(forgetButtonFor('ROOM1'));
      });

      const roomInput = screen.getByPlaceholderText('lobby.online.roomCodePlaceholder') as HTMLInputElement;
      expect(roomInput.value).toBe('');
    });
  });

  it('deduplicates recent rooms on join and moves the most recent to the top', async () => {
    localStorage.setItem(
      'tutto_recent_rooms',
      JSON.stringify([
        { roomId: 'ROOM123', name: 'Bob', timestamp: 1000 },
        { roomId: 'ROOM456', name: 'Alice', timestamp: 2000 }
      ])
    );
    stageStore({ joinRoom: vi.fn().mockResolvedValue({ success: true }) });
    render(<OnlineLobby />);

    const roomInput = screen.getByPlaceholderText('lobby.online.roomCodePlaceholder') as HTMLInputElement;
    const nameInput = screen.getByPlaceholderText('lobby.online.yourNamePlaceholder') as HTMLInputElement;
    const joinBtn = screen.getByText('lobby.online.joinCreateButton');

    act(() => {
      fireEvent.change(roomInput, { target: { value: 'ROOM123' } });
      fireEvent.change(nameInput, { target: { value: 'Bob2' } });
    });

    await act(async () => {
      fireEvent.click(joinBtn);
    });

    await waitFor(() => {
      const updatedRaw = localStorage.getItem('tutto_recent_rooms');
      const updated = JSON.parse(updatedRaw!);
      expect(updated.length).toBe(2);
      expect(updated[0].roomId).toBe('ROOM123');
      expect(updated[0].name).toBe('Bob2');
      expect(updated[1].roomId).toBe('ROOM456');
    });
  });

  it('caps recent rooms to a maximum of 5', async () => {
    const seed = Array.from({ length: 5 }).map((_, i) => ({
      roomId: `ROOM${i}`, name: 'Bob', timestamp: i * 1000
    }));
    localStorage.setItem('tutto_recent_rooms', JSON.stringify(seed));

    stageStore({ joinRoom: vi.fn().mockResolvedValue({ success: true }) });
    render(<OnlineLobby />);

    const roomInput = screen.getByPlaceholderText('lobby.online.roomCodePlaceholder') as HTMLInputElement;
    const nameInput = screen.getByPlaceholderText('lobby.online.yourNamePlaceholder') as HTMLInputElement;
    const joinBtn = screen.getByText('lobby.online.joinCreateButton');

    act(() => {
      fireEvent.change(roomInput, { target: { value: 'ROOM_NEW' } });
      fireEvent.change(nameInput, { target: { value: 'Bob' } });
    });

    await act(async () => {
      fireEvent.click(joinBtn);
    });

    await waitFor(() => {
      const updatedRaw = localStorage.getItem('tutto_recent_rooms');
      const updated = JSON.parse(updatedRaw!);
      expect(updated.length).toBe(5);
      expect(updated[0].roomId).toBe('ROOM_NEW');
      expect(updated.find((r: { roomId: string }) => r.roomId === 'ROOM4')).toBeUndefined();
    });
  });

  it('handles malformed localStorage data gracefully', () => {
    localStorage.setItem('tutto_recent_rooms', 'not json');
    render(<OnlineLobby />);
    expect(screen.queryByText('lobby.online.recentRooms')).not.toBeInTheDocument();
  });

  it('renders when localStorage itself refuses to be read', () => {
    // Reading storage throws in real browsers — site data blocked, third-party
    // cookies blocked in an iframe, dom.storage.enabled=false. The room-code
    // and name reads three lines below have always guarded for it; the recent
    // rooms read must too, or the whole lobby goes to the ErrorBoundary.
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError');
    });
    try {
      expect(() => render(<OnlineLobby />)).not.toThrow();
      expect(screen.getByText('lobby.online.joinOrCreateRoom')).toBeInTheDocument();
      expect(screen.queryByText('lobby.online.recentRooms')).not.toBeInTheDocument();
    } finally {
      getItemSpy.mockRestore();
    }
  });

  it('renders one row per remembered room even when the cache repeats one', () => {
    // Duplicate roomIds are duplicate React keys — the write path only removes
    // the room being joined, so an older duplicate survives in storage.
    localStorage.setItem(
      'tutto_recent_rooms',
      JSON.stringify([
        { roomId: 'ROOM1', name: 'Bob', timestamp: 3000 },
        { roomId: 'ROOM1', name: 'Alice', timestamp: 1000 },
      ])
    );
    render(<OnlineLobby />);
    expect(screen.getAllByText(/^ROOM1$/)).toHaveLength(1);
  });

  // 'not json' above only covers the JSON.parse throw. Everything below parses
  // fine and is still not a RecentRoom[] — the shapes a hand-edited or
  // half-migrated entry actually produces. Two of them used to take the whole
  // lobby down (`.map is not a function`, and "Objects are not valid as a React
  // child"), and nothing in the app clears this key, so the ErrorBoundary's
  // reload landed on the same bad value every time.
  it('ignores a stored value that parses to a non-array', () => {
    localStorage.setItem('tutto_recent_rooms', JSON.stringify({ length: 3 }));
    render(<OnlineLobby />);
    expect(screen.queryByText('lobby.online.recentRooms')).not.toBeInTheDocument();
  });

  it('drops entries that are not objects', () => {
    localStorage.setItem('tutto_recent_rooms', JSON.stringify(['ROOM1', 'ROOM2']));
    render(<OnlineLobby />);
    expect(screen.queryByText('lobby.online.recentRooms')).not.toBeInTheDocument();
  });

  it('drops an entry whose fields are the wrong type', () => {
    localStorage.setItem(
      'tutto_recent_rooms',
      JSON.stringify([
        { roomId: { nested: 1 }, name: 'Bob', timestamp: 1000 },
        { roomId: 'ROOM_NO_NAME', timestamp: 1000 },
        { roomId: 'ROOM_BAD_TIME', name: 'Bob', timestamp: 'yesterday' },
        { roomId: '', name: 'Bob', timestamp: 1000 },
      ])
    );
    render(<OnlineLobby />);
    expect(screen.queryByText('lobby.online.recentRooms')).not.toBeInTheDocument();
  });

  it('keeps the valid entries alongside invalid ones', () => {
    // Per-entry filtering, not the whole-array rejection parseSavedDiceState
    // uses: these entries are independent rows, not positionally coupled to
    // anything, so one bad row is no reason to forget every remembered room.
    localStorage.setItem(
      'tutto_recent_rooms',
      JSON.stringify([
        { roomId: 'GOOD1', name: 'Bob', timestamp: 2000 },
        { roomId: { nested: 1 }, name: 'Bob', timestamp: 1000 },
        { roomId: 'GOOD2', name: 'Alice', timestamp: 1000 },
      ])
    );
    render(<OnlineLobby />);
    expect(screen.getByText('lobby.online.recentRooms')).toBeInTheDocument();
    expect(screen.getByText(/GOOD1/)).toBeInTheDocument();
    expect(screen.getByText(/GOOD2/)).toBeInTheDocument();
  });

  it('caps an oversized stored list on read, not just on write', () => {
    // The write path trims to MAX_RECENT_ROOMS, so only an edited file gets
    // here — but without a cap on read it renders one button per entry.
    const seed = Array.from({ length: 40 }).map((_, i) => ({
      roomId: `ROOM${i}`, name: 'Bob', timestamp: i * 1000,
    }));
    localStorage.setItem('tutto_recent_rooms', JSON.stringify(seed));
    render(<OnlineLobby />);
    expect(screen.getByText(/ROOM0\b/)).toBeInTheDocument();
    expect(screen.queryByText(/ROOM39/)).not.toBeInTheDocument();
    expect(screen.getAllByText(/^ROOM\d+$/).length).toBe(MAX_RECENT_ROOMS);
  });

  it('rejects whitespace-only room code or name with error message', async () => {
    const joinRoom = vi.fn();
    stageStore({ joinRoom });
    render(<OnlineLobby />);

    const roomInput = screen.getByPlaceholderText('lobby.online.roomCodePlaceholder');
    const nameInput = screen.getByPlaceholderText('lobby.online.yourNamePlaceholder');
    const joinBtn = screen.getByText('lobby.online.joinCreateButton');

    act(() => {
      fireEvent.change(roomInput, { target: { value: '   ' } });
      fireEvent.change(nameInput, { target: { value: 'Alice' } });
    });

    await act(async () => {
      fireEvent.click(joinBtn);
    });

    expect(screen.getByText('lobby.online.enterBoth')).toBeInTheDocument();
    expect(joinRoom).not.toHaveBeenCalled();
  });

  it('trims leading and trailing whitespace from room code and name before joining and storing', async () => {
    const joinRoom = vi.fn().mockResolvedValue({ success: true });
    stageStore({ joinRoom });
    render(<OnlineLobby />);

    const roomInput = screen.getByPlaceholderText('lobby.online.roomCodePlaceholder');
    const nameInput = screen.getByPlaceholderText('lobby.online.yourNamePlaceholder');
    const joinBtn = screen.getByText('lobby.online.joinCreateButton');

    act(() => {
      fireEvent.change(roomInput, { target: { value: '  ROOM123  ' } });
      fireEvent.change(nameInput, { target: { value: '  Alice  ' } });
    });

    await act(async () => {
      fireEvent.click(joinBtn);
    });

    expect(joinRoom).toHaveBeenCalledWith('ROOM123', 'Alice');
    expect(localStorage.getItem('tutto_last_room')).toBe('ROOM123');
    expect(localStorage.getItem('tutto_last_name')).toBe('Alice');
  });
});

// swUpdate.ts (isSafeToApplyUpdate) refuses to apply a waiting update while
// this is true — a reload would silently drop whatever is typed here or
// close a camera the player opened on purpose, neither of which is
// persisted anywhere. See uiBusyState.ts.
describe('OnlineLobby reporting a form draft to uiBusyState', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetUiBusyStateForTests();
  });

  afterEach(() => {
    _resetUiBusyStateForTests();
  });

  it('starts clear on a fresh, empty form', () => {
    render(<OnlineLobby />);

    expect(uiBusyState.getState().hasFormDraft).toBe(false);
  });

  it('goes busy the moment either field is typed into', () => {
    render(<OnlineLobby />);

    act(() => {
      fireEvent.change(screen.getByPlaceholderText('lobby.online.roomCodePlaceholder'), { target: { value: 'ROOM' } });
    });

    expect(uiBusyState.getState().hasFormDraft).toBe(true);
  });

  it('goes idle again once the typed text is cleared', () => {
    render(<OnlineLobby />);
    const roomInput = screen.getByPlaceholderText('lobby.online.roomCodePlaceholder');

    act(() => {
      fireEvent.change(roomInput, { target: { value: 'ROOM' } });
    });
    expect(uiBusyState.getState().hasFormDraft).toBe(true);

    act(() => {
      fireEvent.change(roomInput, { target: { value: '' } });
    });
    expect(uiBusyState.getState().hasFormDraft).toBe(false);
  });

  // A returning player's remembered room/name pre-fill the fields on mount —
  // that is already-saved data, not a draft that would be lost, so it must
  // not itself count as busy.
  it('does not count a prefilled remembered room/name as a draft', () => {
    localStorage.setItem('tutto_last_room', 'OLDROOM');
    localStorage.setItem('tutto_last_name', 'Bob');

    render(<OnlineLobby />);

    expect(uiBusyState.getState().hasFormDraft).toBe(false);
  });

  it('goes busy while the QR scanner is open, and idle once it closes', () => {
    render(<OnlineLobby />);

    act(() => {
      fireEvent.click(screen.getByTitle('lobby.online.scanQr'));
    });
    expect(uiBusyState.getState().hasFormDraft).toBe(true);

    act(() => {
      fireEvent.click(screen.getByTestId('scan-close'));
    });
    expect(uiBusyState.getState().hasFormDraft).toBe(false);
  });

  it('clears the flag on unmount so a closed lobby cannot leave an update stuck', () => {
    const { unmount } = render(<OnlineLobby />);

    act(() => {
      fireEvent.change(screen.getByPlaceholderText('lobby.online.roomCodePlaceholder'), { target: { value: 'ROOM' } });
    });
    expect(uiBusyState.getState().hasFormDraft).toBe(true);

    unmount();

    expect(uiBusyState.getState().hasFormDraft).toBe(false);
  });
});
