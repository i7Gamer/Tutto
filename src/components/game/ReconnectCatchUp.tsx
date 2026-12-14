import { Check, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatInt } from '../../utils/formatNumber';

export interface CatchUpSeat {
  score: number;
  otherPlayer?: string;
  onDismiss: () => void;
}

// Inline, including inside an already resumed dice panel. This is not a
// prompt: it never opens a dialog, starts a timer, or sends a game action.
export default function ReconnectCatchUp({ seat, next }: { seat: CatchUpSeat; next: string }) {
  const { t, i18n } = useTranslation();

  return (
    <section
      aria-label={t('game.catchUp.title')}
      className="w-full flex items-center gap-3 pl-3 pr-1 py-2 rounded-2xl border border-emerald-200 bg-emerald-50 text-emerald-950 dark:border-emerald-700 dark:bg-emerald-950 dark:text-emerald-50"
    >
      <span aria-hidden="true" className="hidden sm:grid place-items-center shrink-0 w-9 h-9 rounded-full bg-emerald-200 text-emerald-900 dark:bg-emerald-800 dark:text-emerald-50">
        <Check size={20} />
      </span>
      <div className="flex-1 min-w-0 text-sm leading-snug [overflow-wrap:anywhere]">
        <div role="status" className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-xs text-emerald-800 dark:text-emerald-200 font-semibold">{t('game.catchUp.title')}</span>
          <span aria-hidden="true" className="text-emerald-600 dark:text-emerald-300">·</span>
          <strong>{seat.otherPlayer ? t('game.catchUp.otherTurn', { name: seat.otherPlayer }) : t('game.yourTurn')}</strong>
        </div>
        <div className="flex flex-wrap gap-x-3 mt-0.5">
          <span className="tabular-nums">{t('game.catchUp.score', { score: formatInt(seat.score, i18n.language) })}</span>
          <span>{next}</span>
        </div>
      </div>
      <button
        type="button"
        aria-label={t('game.catchUp.dismiss')}
        className="grid place-items-center w-11 h-11 shrink-0 rounded-xl hover:bg-emerald-100 dark:hover:bg-emerald-900 focus-visible:ring-2 focus-visible:ring-emerald-500"
        onClick={event => {
          // Don't leave focus on the page behind an open dice dialog.
          event.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
          seat.onDismiss();
        }}
      >
        <X size={18} aria-hidden="true" />
      </button>
    </section>
  );
}
