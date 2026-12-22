import { useEffect, useRef, useState } from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import ModalShell from './ModalShell';

describe('ModalShell', () => {
  // The control that opened the dialog, sitting on the page behind it. RTL's
  // auto-cleanup only unmounts its own container, so a node appended straight
  // to document.body has to be taken out by hand — otherwise it stays focusable
  // and findable for every later test in this file.
  const outsideTriggers: HTMLButtonElement[] = [];
  const focusTriggerOutsideDialog = (): HTMLButtonElement => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    outsideTriggers.push(trigger);
    trigger.focus();
    return trigger;
  };

  afterEach(() => {
    outsideTriggers.splice(0).forEach(trigger => { trigger.remove(); });
  });

  const Dialog = ({ open = true, ...props }: { open?: boolean; [key: string]: unknown }) => (
    <ModalShell open={open} {...props}>
      <button>first</button>
      <button>last</button>
    </ModalShell>
  );

  it('renders nothing while closed', () => {
    render(<Dialog open={false} />);

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  // The lobby card, the game controls and the leaderboard all carry a
  // backdrop-filter, which makes each of them the containing block for any
  // position: fixed descendant — so a dialog rendered inside one of them
  // covered that card alone, while the same dialog mounted outside a card
  // covered the page. Rendering through a portal to document.body takes the
  // dialog out from under every such ancestor.
  it('renders through a portal, outside the tree that mounts it', () => {
    const { container } = render(<div data-testid="host-card"><Dialog /></div>);
    const dialog = screen.getByRole('dialog');
    expect(container.contains(dialog)).toBe(false);
    expect(dialog.closest('[data-testid="host-card"]')).toBeNull();
    expect(document.body.contains(dialog)).toBe(true);
  });

  it('announces itself as a modal dialog', () => {
    render(
      <>
        <h2 id="dialog-heading">Heading</h2>
        <Dialog labelledBy="dialog-heading" />
      </>
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAttribute('aria-labelledby', 'dialog-heading');
  });

  // For the one caller whose heading is conditionally rendered: the dice
  // panel swaps its header out for the summary and the drawn-card reveal, so
  // an id to point at is not always there. Without either, a screen reader
  // announces a bare "dialog".
  it('takes a direct name for a dialog whose heading is not always rendered', () => {
    render(<Dialog label="Dice Game - Kleeblatt" />);

    expect(screen.getByRole('dialog')).toHaveAccessibleName('Dice Game - Kleeblatt');
  });

  it('lets a referenced heading win over a direct name', () => {
    // Both would be unusual, but aria-labelledby is the more specific of the
    // two and must not be silently dropped if a caller passes each.
    render(
      <>
        <h2 id="dialog-heading">Heading</h2>
        <Dialog labelledBy="dialog-heading" label="ignored" />
      </>
    );

    expect(screen.getByRole('dialog')).toHaveAccessibleName('Heading');
  });

  it('can announce itself as an alert dialog instead', () => {
    render(<Dialog role="alertdialog" />);

    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
  });

  it('moves focus into the panel on open', () => {
    render(<Dialog />);

    expect(screen.getByRole('button', { name: 'first' })).toHaveFocus();
  });

  it('moves focus past a disabled control on open', () => {
    // A disabled control cannot take focus at all, so aiming at it leaves
    // focus on <body> — outside the panel, where the Tab trap never sees a key.
    render(
      <ModalShell open>
        <button disabled>rolling…</button>
        <button>close</button>
      </ModalShell>
    );

    expect(screen.getByRole('button', { name: 'close' })).toHaveFocus();
  });

  it('falls back to the panel when its content has nothing focusable yet', () => {
    // The dice panel opens with no buttons at all — they appear once the dice
    // have settled. Leaving focus on the trigger behind the backdrop means
    // Tab walks the page underneath and the panel's Tab trap never engages,
    // since it is a handler on the panel itself.
    const trigger = focusTriggerOutsideDialog();

    render(
      <ModalShell open>
        <p>rolling…</p>
      </ModalShell>
    );

    expect(screen.getByRole('dialog')).toHaveFocus();
    expect(trigger).not.toHaveFocus();
  });

  it('focuses the control the caller asks for', () => {
    const Host = () => {
      const lastRef = useRef<HTMLButtonElement>(null);
      return (
        <ModalShell open initialFocusRef={lastRef}>
          <button>first</button>
          <button ref={lastRef}>last</button>
        </ModalShell>
      );
    };
    render(<Host />);

    expect(screen.getByRole('button', { name: 'last' })).toHaveFocus();
  });

  // A reconnect opens the dice dialog straight onto a finished turn: the
  // summary focuses Continue in its own mount effect, which runs first.
  it('keeps focus on a control the content focused while mounting', () => {
    const Summary = () => {
      const continueRef = useRef<HTMLButtonElement>(null);
      useEffect(() => { continueRef.current?.focus(); }, []);
      return <button ref={continueRef}>continue</button>;
    };
    const Resumed = () => {
      const noteRef = useRef<HTMLDivElement>(null);
      return (
        <ModalShell open initialFocusRef={noteRef}>
          <div tabIndex={-1} ref={noteRef}>recap</div>
          <Summary />
        </ModalShell>
      );
    };
    render(<Resumed />);
    expect(screen.getByRole('button', { name: 'continue' })).toHaveFocus();
  });

  it('wraps Shift+Tab from a focused note that sits before the first control', () => {
    const WithNote = () => {
      const noteRef = useRef<HTMLDivElement>(null);
      return (
        <ModalShell open initialFocusRef={noteRef}>
          <div tabIndex={-1} ref={noteRef}><button>dismiss</button></div>
          <button>last</button>
        </ModalShell>
      );
    };
    render(<WithNote />);
    const note = screen.getByRole('button', { name: 'dismiss' }).parentElement!;
    expect(note).toHaveFocus();
    // fireEvent returns false when the browser's own Tab was prevented.
    expect(fireEvent.keyDown(note, { key: 'Tab', shiftKey: true })).toBe(false);
    expect(screen.getByRole('button', { name: 'last' })).toHaveFocus();
  });

  it('gives focus back to whatever had it when the dialog opened', async () => {
    const Host = () => {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>open</button>
          <ModalShell open={open} onDismiss={() => setOpen(false)}>
            <button>inside</button>
          </ModalShell>
        </>
      );
    };
    render(<Host />);
    const trigger = screen.getByRole('button', { name: 'open' });
    trigger.focus();
    fireEvent.click(trigger);

    await waitFor(() => expect(screen.getByRole('button', { name: 'inside' })).toHaveFocus());

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('gives focus back to returnFocusRef when the trigger cannot be inferred', async () => {
    // A dialog opened by something other than a click — a lost connection, a
    // restored session — leaves nothing focused to return to.
    const Host = () => {
      const [open, setOpen] = useState(true);
      const homeRef = useRef<HTMLButtonElement>(null);
      return (
        <>
          <button ref={homeRef}>home</button>
          <ModalShell open={open} returnFocusRef={homeRef} onDismiss={() => setOpen(false)}>
            <button>inside</button>
          </ModalShell>
        </>
      );
    };
    render(<Host />);

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

    await waitFor(() => expect(screen.getByRole('button', { name: 'home' })).toHaveFocus());
  });

  it('leaves focus alone until it has actually been opened', () => {
    // Several of these sit mounted-but-closed in the app at once. If a closed
    // one reached for focus, the last one mounted would take it off whatever
    // the page had legitimately focused — including an open dialog.
    const Host = () => {
      const homeRef = useRef<HTMLButtonElement>(null);
      return (
        <>
          <button>elsewhere</button>
          <button ref={homeRef}>would-be-return-target</button>
          <ModalShell open={false} returnFocusRef={homeRef}>
            <button>inside</button>
          </ModalShell>
        </>
      );
    };
    render(<Host />);
    const elsewhere = screen.getByRole('button', { name: 'elsewhere' });
    elsewhere.focus();

    expect(elsewhere).toHaveFocus();
  });

  it('dismisses on Escape and on a click outside the panel', () => {
    const onDismiss = vi.fn();
    render(<Dialog onDismiss={onDismiss} />);

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onDismiss).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('modal-backdrop'));
    expect(onDismiss).toHaveBeenCalledTimes(2);
  });

  it('stays put when the panel itself is clicked', () => {
    const onDismiss = vi.fn();
    render(<Dialog onDismiss={onDismiss} />);

    fireEvent.click(screen.getByRole('dialog'));

    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('cannot be dismissed when the caller offers no way out', () => {
    // A dialog reporting a state the player cannot walk away from — the lost
    // connection popup — has no dismiss of its own, so neither route may
    // silently close it.
    render(<Dialog />);

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.click(screen.getByTestId('modal-backdrop'));

    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('keeps Tab inside the panel', () => {
    render(<Dialog />);
    const first = screen.getByRole('button', { name: 'first' });
    const last = screen.getByRole('button', { name: 'last' });

    last.focus();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Tab' });
    expect(first).toHaveFocus();

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
  });

  it('wraps Tab around the disabled controls at the end of the panel', () => {
    // The wrap only fires when focus is *on* the edge control. A disabled one
    // can never hold focus, so counting it as the edge makes the branch
    // unreachable and Tab walks straight out into the page behind the backdrop.
    render(
      <ModalShell open>
        <button>first</button>
        <button>last enabled</button>
        <button disabled>tumbling</button>
      </ModalShell>
    );
    const first = screen.getByRole('button', { name: 'first' });

    screen.getByRole('button', { name: 'last enabled' }).focus();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Tab' });

    expect(first).toHaveFocus();
  });

  it('wraps Shift+Tab around the disabled controls at the start of the panel', () => {
    render(
      <ModalShell open>
        <button disabled>tumbling</button>
        <button>first enabled</button>
        <button>last</button>
      </ModalShell>
    );
    const last = screen.getByRole('button', { name: 'last' });

    screen.getByRole('button', { name: 'first enabled' }).focus();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Tab', shiftKey: true });

    expect(last).toHaveFocus();
  });

  it('skips disabled controls of every kind, not just buttons', () => {
    render(
      <ModalShell open>
        <input disabled aria-label="disabled input" />
        <select aria-label="live select">
          <option>one</option>
        </select>
        <span tabIndex={0}>live span</span>
        <textarea disabled aria-label="disabled textarea" />
      </ModalShell>
    );
    const select = screen.getByRole('combobox', { name: 'live select' });
    expect(select).toHaveFocus();

    screen.getByText('live span').focus();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Tab' });

    expect(select).toHaveFocus();
  });

  it('keeps focus on the panel when every control in it is disabled', () => {
    // The dice panel while the dice tumble: every die and all three action
    // buttons are disabled at once. There is nothing to wrap to, so the panel
    // itself has to hold focus — otherwise it sits on whatever opened the
    // dialog, behind the backdrop.
    const trigger = focusTriggerOutsideDialog();

    render(
      <ModalShell open>
        <button disabled>roll</button>
        <button disabled>bank</button>
      </ModalShell>
    );
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveFocus();

    // The assertions below are the ONLY ones here that can fail: jsdom
    // implements no sequential focus navigation, so a Tab keyDown never moves
    // focus in this environment and "still has focus afterwards" would hold
    // however broken the trap was. What the real browser acts on is whether
    // the default was prevented — with no enabled control the handler returned
    // early without preventing it, so the browser moved focus out of the
    // panel on its own, to whatever sits behind the backdrop.
    const notPrevented = fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(notPrevented, 'Tab must be prevented, or the browser moves focus out of the panel').toBe(false);

    expect(dialog).toHaveFocus();
    expect(trigger).not.toHaveFocus();
  });

  it('prevents a Shift+Tab that has nothing to wrap to as well', () => {
    render(
      <ModalShell open>
        <button disabled>roll</button>
      </ModalShell>
    );

    const notPrevented = fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Tab', shiftKey: true });
    expect(notPrevented).toBe(false);
  });

  // The sequel to "keeps focus on the panel when every control is disabled":
  // the dice settle, the buttons come back, and focus is still on the panel
  // because nothing moved it. The panel is neither `first` nor `last`, so
  // neither wrap branch fired and the default was left in place — Tab walked
  // forward into the panel (harmless), but Shift+Tab walked BACKWARDS out of
  // it, to whatever sits behind the backdrop.
  it('wraps Shift+Tab from the panel itself once its controls become enabled', () => {
    const trigger = focusTriggerOutsideDialog();
    const { rerender } = render(
      <ModalShell open>
        <button disabled>roll</button>
        <button disabled>bank</button>
      </ModalShell>
    );
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveFocus();

    rerender(
      <ModalShell open>
        <button>roll</button>
        <button>bank</button>
      </ModalShell>
    );
    expect(dialog, 'nothing re-focuses on re-render, so the panel still holds it').toHaveFocus();

    const notPrevented = fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(notPrevented, 'Shift+Tab from the panel must be prevented, or focus leaves the dialog').toBe(false);
    expect(screen.getByRole('button', { name: 'bank' })).toHaveFocus();
    expect(trigger).not.toHaveFocus();
  });

  it('lets a plain Tab from the panel fall through to the first control', () => {
    // The forward direction needs no interception: the browser's own order
    // takes it from the panel to the first control inside it, which is where
    // a wrap would put it anyway. Asserted so the fix above cannot quietly
    // start swallowing forward Tabs as well.
    const { rerender } = render(
      <ModalShell open>
        <button disabled>roll</button>
        <button disabled>bank</button>
      </ModalShell>
    );
    const dialog = screen.getByRole('dialog');
    rerender(
      <ModalShell open>
        <button>roll</button>
        <button>bank</button>
      </ModalShell>
    );
    expect(dialog).toHaveFocus();

    const notPrevented = fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(notPrevented, 'a forward Tab from the panel is left to the browser').toBe(true);
  });

  it('still lets a non-Tab key through untouched', () => {
    // The early return must not become a blanket preventDefault: typing in a
    // dialog input has to keep working.
    render(
      <ModalShell open>
        <button disabled>roll</button>
      </ModalShell>
    );

    const notPrevented = fireEvent.keyDown(screen.getByRole('dialog'), { key: 'a' });
    expect(notPrevented).toBe(true);
  });

  // UI-5: the keydown trap above only ever sees a key while focus is inside
  // the panel. A control that becomes `disabled` while focused — Roll/Stop in
  // TurnActionBar, for ~1.6s while the dice tumble — is blurred by the
  // browser to <body>, outside the panel: Escape then reaches no handler and
  // Tab walks into the page behind the backdrop. jsdom does not run the
  // browser's "unfocusing steps" for a disabled control on its own, so each
  // test below simulates the resulting blur (relatedTarget null) by hand.
  describe('recovers focus lost to a control disabling itself', () => {
    it('reclaims focus for the panel when the focused control becomes disabled', () => {
      const { rerender } = render(
        <ModalShell open>
          <button>roll</button>
          <button>stop</button>
        </ModalShell>
      );
      const dialog = screen.getByRole('dialog');
      const roll = screen.getByRole('button', { name: 'roll' });
      roll.focus();
      expect(roll).toHaveFocus();

      rerender(
        <ModalShell open>
          <button disabled>roll</button>
          <button disabled>stop</button>
        </ModalShell>
      );
      fireEvent.focusOut(roll, { relatedTarget: null });

      expect(dialog).toHaveFocus();
    });

    it('still dismisses on Escape once focus has been reclaimed from body', () => {
      const onDismiss = vi.fn();
      const { rerender } = render(
        <ModalShell open onDismiss={onDismiss}>
          <button>roll</button>
          <button>stop</button>
        </ModalShell>
      );
      const roll = screen.getByRole('button', { name: 'roll' });
      roll.focus();

      rerender(
        <ModalShell open onDismiss={onDismiss}>
          <button disabled>roll</button>
          <button disabled>stop</button>
        </ModalShell>
      );
      fireEvent.focusOut(roll, { relatedTarget: null });

      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

      expect(onDismiss).toHaveBeenCalledTimes(1);
    });

    // A confirm stacked on the dice panel: the confirm's own open effect
    // moves focus into itself, which fires a focusout on the dice panel too
    // (focusout bubbles). The dice panel must leave focus where it landed
    // instead of fighting the confirm for it.
    it('does not steal focus back once it has moved into a second dialog stacked on top', () => {
      const { rerender } = render(
        <ModalShell open>
          <button>lower</button>
        </ModalShell>
      );
      const lowerButton = screen.getByRole('button', { name: 'lower' });
      expect(lowerButton).toHaveFocus();

      rerender(
        <>
          <ModalShell open>
            <button>lower</button>
          </ModalShell>
          <ModalShell open>
            <button>upper</button>
          </ModalShell>
        </>
      );
      const upperButton = screen.getByRole('button', { name: 'upper' });
      expect(upperButton, "the upper dialog's own open effect takes focus").toHaveFocus();

      fireEvent.focusOut(lowerButton, { relatedTarget: upperButton });

      expect(upperButton, 'the lower dialog must not fight the upper one for focus').toHaveFocus();
    });

    it('does nothing while the shell is closed', () => {
      // A closed dialog renders no panel at all, so this guards the same case
      // as the `wasOpenRef` check in the effect above: nothing here may ever
      // reach for focus while `open` is false.
      const elsewhere = document.createElement('button');
      document.body.appendChild(elsewhere);
      elsewhere.focus();

      const { rerender } = render(
        <ModalShell open={false}>
          <button>roll</button>
        </ModalShell>
      );
      expect(elsewhere).toHaveFocus();

      rerender(
        <ModalShell open={false}>
          <button disabled>roll</button>
        </ModalShell>
      );

      expect(elsewhere, 'a closed dialog must not reach for focus').toHaveFocus();
      elsewhere.remove();
    });
  });

  // The page behind a modal used to keep scrolling for every dialog except the
  // dice panel, which held a lock of its own in Game.tsx. Moving it here makes
  // it the shell's job, which is the only place that knows a dialog is up.
  //
  // NOTE this is the desktop/Android half. iOS Safari scrolls the page anyway
  // under `overflow: hidden`; that needs a different mechanism and is not what
  // these tests describe.
  describe('background scroll lock', () => {
    afterEach(() => {
      document.body.style.overflow = '';
    });

    it('locks the page while a dialog is up and lets go when it closes', () => {
      const { rerender } = render(<Dialog open={false} />);
      expect(document.body.style.overflow).toBe('');

      rerender(<Dialog open />);
      expect(document.body.style.overflow).toBe('hidden');

      rerender(<Dialog open={false} />);
      expect(document.body.style.overflow).toBe('');
    });

    // Game.tsx renders the dice panel as `{showDiceGame && <ModalShell open>}`,
    // so it never transitions to open={false} — it just disappears. A lock tied
    // only to the prop would be left behind, with the page unscrollable and no
    // dialog to explain why.
    it('lets go when a dialog unmounts while still open', () => {
      const { unmount } = render(<Dialog open />);
      expect(document.body.style.overflow).toBe('hidden');

      unmount();
      expect(document.body.style.overflow).toBe('');
    });

    // A confirm stacked on the wiki, or a toast-triggered dialog over the dice
    // panel: the first to close must not unlock the page under the one still up.
    it('stays locked until the last of several dialogs closes', () => {
      const { unmount: closeFirst } = render(<Dialog open />);
      const { unmount: closeSecond } = render(<Dialog open />);
      expect(document.body.style.overflow).toBe('hidden');

      closeFirst();
      expect(document.body.style.overflow, 'one dialog is still up').toBe('hidden');

      closeSecond();
      expect(document.body.style.overflow).toBe('');
    });

    it('gives back whatever overflow the page had before, not a hardcoded value', () => {
      document.body.style.overflow = 'scroll';

      const { unmount } = render(<Dialog open />);
      expect(document.body.style.overflow).toBe('hidden');

      unmount();
      expect(document.body.style.overflow).toBe('scroll');
    });

    it('does not touch the page for a dialog that is only rendered closed', () => {
      document.body.style.overflow = 'auto';
      const { unmount } = render(<Dialog open={false} />);

      expect(document.body.style.overflow).toBe('auto');
      unmount();
      expect(document.body.style.overflow).toBe('auto');
    });
  });
});
