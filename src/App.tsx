import { localStore } from './utils/storage';
import { resolveInitialTheme } from './utils/themePreference';
import { useState, useEffect, lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import { Sun, Moon } from 'lucide-react';
import { v4 as uuidv4 } from 'uuid';
import { motion, AnimatePresence, MotionConfig } from 'framer-motion';
import { useGameStore } from './store/useGameStore';
import { warnAboutRecentCrash } from './utils/crashLog';
import { TOAST_LIFETIME_MS, JOIN_TIMEOUT_MS } from './utils/uiTimings';
import Home from './components/Home';
import Game from './components/Game';
// Lazy, and the ONLY two lazy routes: between them they own the entire
// charts chunk (chart.js + react-chartjs-2, ~172 kB raw / 60 kB gzipped).
// vite.config.ts has always carved that chunk out, but a static import here
// put it in the entry's modulepreload set, so every player downloaded the
// charting library before the home screen painted — for two screens most
// sessions reach once, at the end, if at all.
const EndScreen = lazy(() => import('./components/EndScreen'));
const Statistics = lazy(() => import('./components/Statistics'));
import LanguageSwitcher from './components/LanguageSwitcher';
import HelpPopup from './components/HelpPopup';
import ModalShell from './components/ModalShell';
import ReactionOverlay from './components/ReactionOverlay';
import IOSHapticProxy from './components/IOSHapticProxy';
import { canRetrySavedRestore, joinErrorMessage } from './utils/joinErrors';
import { setStatsScreenOpen } from './utils/uiBusyState';
import './index.css';
import type { Toast } from './types';

interface ToastItemProps {
  toast: Toast;
  removeToast: (id: number) => void;
}

function ToastItem({ toast, removeToast }: ToastItemProps) {
  useEffect(() => {
    const timer = setTimeout(() => removeToast(toast.id), TOAST_LIFETIME_MS);
    return () => clearTimeout(timer);
  }, [toast.id, removeToast]);

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: -20, scale: 0.9 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, scale: 0.9 }}
      className="bg-gray-900/90 dark:bg-slate-800 text-white px-4 py-2 rounded-xl shadow-lg font-medium border border-gray-700 sm:backdrop-blur-md text-sm max-w-[calc(100vw-2rem)] break-words text-center pointer-events-auto"
    >
      {toast.message}
    </motion.div>
  );
}

function ToastMessage() {
  const toasts = useGameStore(state => state.toasts);
  const removeToast = useGameStore(state => state.removeToast);

  return (
    // Toasts are the app's only channel for a whole class of news — a link
    // copied, a dice game resumed, a join refused, a player kicked — and
    // nothing ever moves focus to them. Announced politely so they do not cut
    // across whatever is being read mid-turn.
    <div
      role="status"
      aria-live="polite"
      className="fixed top-4 left-1/2 -translate-x-1/2 z-150 flex flex-col gap-2 pointer-events-none"
    >
      <AnimatePresence>
        {toasts.map(toast => (
          <ToastItem key={toast.id} toast={toast} removeToast={removeToast} />
        ))}
      </AnimatePresence>
    </div>
  );
}

// Both popups announce themselves by their own heading. Without a name a
// screen reader reads only "dialog" — and for the restore prompt, answering
// "No" gives up the seat.
const RECONNECT_TITLE_ID = 'reconnect-popup-title';
const RESTORE_TITLE_ID = 'restore-session-popup-title';

function ReconnectPopup() {
  const showReconnectPopup = useGameStore(state => state.showReconnectPopup);
  const hasRestorePrompt = useGameStore(state => !!state.pendingReconnectSession);
  const cancelReconnect = useGameStore(state => state.cancelReconnect);
  const setMode = useGameStore(state => state.setMode);
  const { t } = useTranslation();

  // Don't leave an exiting modal in front of the actionable restore dialog.
  if (!showReconnectPopup && hasRestorePrompt) return null;

  // No onDismiss: this reports a state the player cannot walk away from, so
  // neither Escape nor a click outside may quietly close it.
  return (
    <ModalShell open={showReconnectPopup} labelledBy={RECONNECT_TITLE_ID}>
        <div className="text-amber-500 mb-4 flex justify-center">
          <svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.578"/><path d="M22.016 11.664v-1.664h-1.664"/><path d="M2.383 14.156a10.742 10.742 0 0 1-1.074-6.49M2.08 7.666v1.665h1.665"/><path d="M7 16l-3.32-3.32"/><path d="M20.32 8.68L17 12"/><path d="m2 2 20 20"/></svg>
        </div>
        <h3 id={RECONNECT_TITLE_ID} className="text-xl font-bold text-gray-800 dark:text-gray-100 mb-2">{t('home.reconnect.title', 'Connection Lost')}</h3>
        <p className="text-gray-600 dark:text-gray-400 mb-6">{t('home.reconnect.description', 'You have lost connection to the server. Attempting to automatically reconnect…')}</p>
        <div className="flex flex-col gap-3">
          <button
            className="w-full bg-red-500 hover:bg-red-600 text-white font-bold py-3 px-4 rounded-xl transition-colors"
            onClick={() => {
              const { roomId, pendingReconnectSession } = useGameStore.getState();
              if (!roomId && pendingReconnectSession) {
                cancelReconnect(pendingReconnectSession.roomId, pendingReconnectSession.myName);
              } else {
                cancelReconnect();
              }
              setMode('local', { resume: false });
            }}
          >
            {t('home.reconnect.returnMenu', 'Return to Main Menu')}
          </button>
        </div>
    </ModalShell>
  );
}

function RestoreSessionPopup() {
  const pendingReconnectSession = useGameStore(state => state.pendingReconnectSession);
  const reconnecting = useGameStore(state => state.showReconnectPopup);
  const currentRoomId = useGameStore(state => state.roomId);
  const currentName = useGameStore(state => state.myName);
  const clearPendingReconnect = useGameStore(state => state.clearPendingReconnect);
  const cancelReconnect = useGameStore(state => state.cancelReconnect);
  const joinRoom = useGameStore(state => state.joinRoom);
  const addToast = useGameStore(state => state.addToast);
  const { t } = useTranslation();

  // Unmounted rather than closed, because the body reads the session it is
  // asking about. No onDismiss either: this asks a question with consequences
  // both ways (the "No" answer gives the seat up), so it is answered rather
  // than dismissed.
  if (!pendingReconnectSession || reconnecting || (currentRoomId &&
      (currentRoomId !== pendingReconnectSession.roomId || currentName !== pendingReconnectSession.myName))) return null;

  return (
    <ModalShell open labelledBy={RESTORE_TITLE_ID}>
        <div className="text-indigo-500 mb-4 flex justify-center">
          <svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m19 19-4-4m0-7A7 7 0 1 1 5.1 8a7 7 0 0 1 9.9 0z"/></svg>
        </div>
        <h3 id={RESTORE_TITLE_ID} className="text-xl font-bold text-gray-800 dark:text-gray-100 mb-2">{t('home.restore.title', 'Ongoing Game Found')}</h3>
        <p className="text-gray-600 dark:text-gray-400 mb-6">{t('home.restore.description', 'You were recently in an online room ({{roomId}}). Do you want to reconnect?', { roomId: pendingReconnectSession.roomId })}</p>
        <div className="flex flex-col gap-3">
          <button
            className="w-full bg-indigo-500 hover:bg-indigo-600 text-white font-bold py-3 px-4 rounded-xl transition-colors"
            onClick={async () => {
              const before = useGameStore.getState();
              if (before.showReconnectPopup || before.pendingReconnectSession !== pendingReconnectSession) return;
              const { roomId, myName } = pendingReconnectSession;
              if (before.roomId) {
                if (before.roomId !== roomId || before.myName !== myName) return;
                if (!before.retryActiveReconnect(roomId, myName)) {
                  addToast(t('lobby.online.joinError.disconnected', 'Disconnected. Please try again.'));
                }
                return;
              }

              useGameStore.setState({ showReconnectPopup: true });
              // The same deadline used by ordinary joins. Keep the saved seat
              // during the wait and on transient refusals so this exact prompt
              // can be tried again. A real join ack clears the prompt in the store.
              let watchdog: ReturnType<typeof setTimeout> | undefined;
              const res = await Promise.race([
                joinRoom(roomId, myName, true),
                new Promise<null>((resolve) => {
                  watchdog = setTimeout(() => resolve(null), JOIN_TIMEOUT_MS);
                }),
              ]);
              clearTimeout(watchdog);
              const current = useGameStore.getState();
              if (res?.success || current.pendingReconnectSession !== pendingReconnectSession ||
                  current.deviceId !== before.deviceId || current.roomId !== before.roomId) return;

              // Only this restore may touch its record or popup. A permanent
              // refusal (including legacy codeless refusal) closes the prompt.
              if (res && !canRetrySavedRestore(res)) clearPendingReconnect();
              useGameStore.setState({ showReconnectPopup: false });
              addToast(res
                ? joinErrorMessage(res, (key, defaultValue) => t(key, defaultValue))
                  ?? t('home.restore.failed', 'Failed to reconnect to the game')
                : t('lobby.online.joinTimeout', 'No response from the server. Please try again.'));
            }}
          >
            {t('home.restore.yes', 'Yes, Reconnect')}
          </button>
          <button
            className="w-full bg-slate-100 hover:bg-slate-200 dark:bg-slate-700 dark:hover:bg-slate-600 text-gray-700 dark:text-gray-200 font-bold py-3 px-4 rounded-xl transition-colors"
            onClick={() => {
              const { roomId, myName } = pendingReconnectSession;
              const current = useGameStore.getState();
              if (current.pendingReconnectSession !== pendingReconnectSession) return;
              if (current.roomId === roomId && current.myName === myName) {
                cancelReconnect();
                current.setMode('local', { resume: false });
              } else {
                cancelReconnect(roomId, myName);
              }
            }}
          >
            {t('home.restore.cancel', 'No, Leave the Game')}
          </button>
        </div>
    </ModalShell>
  );
}

/**
 * Held for the one network round trip a lazy route costs on first visit.
 *
 * Deliberately anonymous — no title, no explanation. Naming the screen that is
 * loading would flash a heading that the screen itself then renders again, and
 * on a warm cache this is on screen for a frame or not at all.
 */
const RouteSpinner = () => (
  <div className="flex justify-center items-center py-20" role="status" aria-live="polite">
    <div className="w-8 h-8 border-4 border-indigo-200 dark:border-slate-600 border-t-indigo-600 rounded-full animate-spin" />
  </div>
);

export default function App() {
  const { t } = useTranslation();
  const [theme, setTheme] = useState(() => resolveInitialTheme(localStore.read('tutto-theme')));

  const [deviceId] = useState(() => {
    let id = localStore.read('tutto_device_id');
    if (!id) {
      id = uuidv4();
      localStore.write('tutto_device_id', id);
    }
    return id;
  });

  const [showStats, setShowStats] = useState(false);

  // Reported to swUpdate.ts (via isSafeToApplyUpdate): `showStats` is plain
  // component state, never persisted, so a reload would land back on <Home/>
  // rather than reopening Statistics — there is no "same screen" to resume
  // reading on. Cleared on unmount for the same reason OnlineLobby's draft
  // flag is: the app not being mounted at all is never itself "busy".
  useEffect(() => {
    setStatsScreenOpen(showStats);
  }, [showStats]);
  useEffect(() => () => setStatsScreenOpen(false), []);

  useEffect(() => {
    useGameStore.getState().init(deviceId);
    // If the ErrorBoundary auto-reloaded after a crash, the stored report is
    // the only remaining trace — surface it for anyone with devtools open.
    warnAboutRecentCrash();
  }, [deviceId]);

  const finished = useGameStore(state => state.finished);
  const currentPlayerIndex = useGameStore(state => state.currentPlayerIndex);
  const players = useGameStore(state => state.players);
  // Per-device override for a player whose OS asks for reduced motion but
  // wants the animations anyway — set from the lobby (LobbyShared.tsx's
  // AnimationsSettingSelector). Flips both halves that honour "user" motion
  // preference: framer-motion's own MotionConfig below, and the CSS block in
  // index.css gated on the data-motion attribute the effect further down sets.
  const motionOverride = useGameStore(state => state.motionOverride);

  const hasWinner = finished && players.length > 0;
  const isPlaying = currentPlayerIndex !== null && players.length > 0;

  // A player who opened Statistics from the end screen (or Home) must not
  // silently stay on it once a game actually starts underneath them — an
  // online host starting the next round would otherwise cost that player
  // their turn with no indication anything changed. Keyed on `isPlaying`
  // alone (not `hasWinner`) so a game merely finishing while Statistics is
  // already open — no `isPlaying` transition — leaves the screen as-is.
  // This syncs local UI state to an external system (the game store)
  // reacting to a change nothing else here observes, not state derivable at
  // render time — the same shape as the disabled cases in Statistics.tsx.
  useEffect(() => {
    if (isPlaying) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- see above
      setShowStats(false);
    }
  }, [isPlaying]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStore.write('tutto-theme', theme);
  }, [theme]);

  // The CSS half of the override (index.css's `@media (prefers-reduced-motion:
  // reduce)` block excludes `:root[data-motion="always"]`) reads this
  // attribute rather than the store directly — a stylesheet cannot read
  // Zustand state, only the DOM.
  useEffect(() => {
    if (motionOverride) {
      document.documentElement.setAttribute('data-motion', 'always');
    } else {
      document.documentElement.removeAttribute('data-motion');
    }
  }, [motionOverride]);

  const toggleTheme = () => {
    // The effect above applies the DOM attribute (and persists it) whenever
    // `theme` changes — no need to also set it here.
    setTheme(theme === 'light' ? 'dark' : 'light');
  };

  // framer-motion's own default is reducedMotion: "never", so nothing in the
  // app honoured the OS setting: six dice tumbling 360° on every roll, a
  // bouncing "Tutto!", floating reaction emoji. "user" makes every motion
  // component here respect it, and the stylesheet covers the CSS animations
  // framer-motion never sees. motionOverride flips this back to "never" (see
  // the data-motion effect above for the CSS side of the same override).
  return (
    <MotionConfig reducedMotion={motionOverride ? 'never' : 'user'}>
      {/* z-100: the same bare Tailwind z-index ReactionOverlay already uses,
          and now what HelpPopup's own corner trigger uses too — see the
          z-order note there. Bottom-right at every width (B10c) — an earlier
          version moved this to top-right below `sm` because bottom-right sat
          directly over the dice panel's Stop & Score / Roll Again row on a
          phone, and behind the panel, over the Undo / End Game row until
          scrolled. That traded one overlap for a worse one: the HUD then sat
          over every screen's own top-right content instead. The ruling now
          is bottom-right everywhere, with the screens that need it reserving
          the space instead — the dice panel's scroll area (DiceGame.tsx) and
          Game/Home/EndScreen/Statistics's existing pb-20. */}
      {/* The safe-area-inset padding: this element sits at the very bottom
          edge of the viewport at every width (bottom-4), which can be a
          hardware cutout (a home-indicator bar) on a phone with
          viewport-fit=cover (index.html) — hence padding from
          safe-area-inset-bottom rather than the plain bottom-4 gap alone.
          Spelled out this loosely on purpose: Tailwind scans comments too,
          and a class-shaped shorthand with a `*` wildcard in it became a
          real (and invalid) utility in the generated CSS. env() resolves to
          0 with no cutout, so this is a no-op on desktop and in every test
          here (jsdom/Playwright report no safe area). */}
      <div className="fixed bottom-4 right-4 z-100 flex gap-2 items-center pb-[env(safe-area-inset-bottom)]">
        <LanguageSwitcher />
        <button className="theme-toggle" onClick={toggleTheme} aria-label={t('app.toggleTheme', 'Toggle theme')} style={{ background: 'var(--card-bg)', boxShadow: 'var(--shadow-md)' }}>
          {theme === 'light' ? <Moon size={24} /> : <Sun size={24} />}
        </button>
      </div>

      <ToastMessage />
      <ReconnectPopup />
      <RestoreSessionPopup />
      <HelpPopup />
      <ReactionOverlay />
      <IOSHapticProxy />

      {/* Plain wrapper: every screen renders through PageContainer, which
          sizes to its content and clears the bottom-edge HUD itself (pb-20;
          the dice panel pads its own scroll area). Nothing fills the
          viewport any more, so no flex context is passed through here. An
          earlier version reserved a top strip on phones for the HUD — the
          HUD now sits at the bottom at every width (see above). */}
      <div>
        {hasWinner && (
          <div className={showStats ? 'hidden' : undefined} aria-hidden={showStats}>
            <Suspense fallback={<RouteSpinner />}>
              <EndScreen theme={theme} deviceId={deviceId} onShowStats={() => setShowStats(true)} />
            </Suspense>
          </div>
        )}
        {showStats ? (
          <Suspense fallback={<RouteSpinner />}>
            <Statistics deviceId={deviceId} onBack={() => setShowStats(false)} />
          </Suspense>
        ) : !hasWinner && isPlaying ? (
          <Game />
        ) : !hasWinner ? (
          <Home onShowStats={() => setShowStats(true)} />
        ) : null}
      </div>
    </MotionConfig>
  );
}
