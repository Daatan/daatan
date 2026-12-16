'use client'

import { useState } from 'react'
import Link from 'next/link'
import { Newspaper, ExternalLink, ChevronDown, Gavel } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { articlePct, type PanelOutlet, type PanelSource, type SourcesPanel } from '@/lib/panel-sources'
import { articleHost } from '@/lib/utils/source-page'
import { Avatar } from '@/components/Avatar'
import { getSide, type Side } from '@/lib/source-vote'
import { formatDisplayDate } from '@/lib/utils/date'

/** Outlet cards shown per column before "Show all" (#2169). Columns are sorted by
 *  article count, so the cut keeps the outlets that carry most of the pool. */
export const OUTLETS_PER_COLUMN = 5

const dotColor: Record<Side, string> = {
  yes: 'bg-emerald-500',
  no: 'bg-rose-500',
  neutral: 'bg-gray-500',
}

const sideStyle: Record<Side, { label: string; head: string; badge: string }> = {
  yes: { label: 'voteYes', head: 'text-emerald-400', badge: 'bg-emerald-500/20 text-emerald-300' },
  no: { label: 'voteNo', head: 'text-rose-400', badge: 'bg-rose-500/20 text-rose-300' },
  neutral: { label: 'voteNeutral', head: 'text-gray-400', badge: 'bg-gray-500/20 text-gray-400' },
}

const originKey = { oracle: 'originOracul', both: 'originBoth', indexer: 'originIndexer' } as const

/** /authors/[author]/[outlet] profile href — only for rows whose (personName, outletName)
 *  pair the server confirmed has a scored leaderboard row (authorLinkable, #1213), so a
 *  rendered author link can never 404. Null → the byline stays unlinked (tooltip only). */
function authorHref(s: PanelSource): string | null {
  return s.authorLinkable && s.personName && s.outletName
    ? `/authors/${encodeURIComponent(s.personName)}/${encodeURIComponent(s.outletName)}`
    : null
}

/** Tooltip of an article: full headline, then byline, date and how it was found. */
function useArticleHint(s: PanelSource): string | undefined {
  const t = useTranslations('sources')
  // Deterministic date (page locale + UTC) so SSR and client markup agree.
  const date = formatDisplayDate(s.publishedAt, useLocale())
  const meta = [s.author, date, s.origin && t(originKey[s.origin])].filter(Boolean).join(' · ')
  return [s.title, meta].filter(Boolean).join('\n') || undefined
}

// The will/won't word is dropped to declutter; the side stays clear via colour
// (green/red), the column it sits in, an ↑/↓ arrow (colour-blind safe), and the
// full label on hover.
function Badge({ side, pct }: { side: Side; pct: number | null }) {
  const t = useTranslations('sources')
  const arrow = side === 'yes' ? '↑' : side === 'no' ? '↓' : '–'
  const label = t(sideStyle[side].label)
  return (
    <span
      title={pct != null ? `${label} · ${t('badgeHint', { pct })}` : label}
      className={`shrink-0 text-[10px] font-bold tabular-nums px-1.5 py-0.5 rounded-sm ${sideStyle[side].badge}`}
    >
      {arrow}{side !== 'neutral' && pct != null ? ` ${pct}%` : ''}
    </span>
  )
}

// Settlement-pin marker (#1250): this article reported the outcome as already
// decided — it's what made the Oracul discard the pooled estimate for a pin.
// Highlighted so a bad pin is self-diagnosing from the page instead of a DB session.
function SettledFlag() {
  const t = useTranslations('sources')
  return (
    <span
      title={t('settledHint')}
      data-testid="settling-source-flag"
      className="shrink-0 inline-flex items-center gap-0.5 text-[10px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded-sm bg-amber-500/20 text-amber-300"
    >
      <Gavel className="w-2.5 h-2.5" aria-hidden="true" />
      {t('settledBadge')}
    </span>
  )
}

// One article inside an expanded outlet card: stance dot, headline, per-article badge.
// With a confirmed author profile (#1213) the row gains a byline link — as a sibling of
// the article <a>, never nested inside it (same invalid-HTML rule as OutletName), so the
// row's outer element degrades from the article <a> to a <div> only in that case.
function ArticleRow({ s }: { s: PanelSource }) {
  const hint = useArticleHint(s)
  const side = getSide(s.stance)
  const title = s.title || s.source || articleHost(s.url) || s.url
  const profile = authorHref(s)
  if (!profile) {
    return (
      <a
        href={s.url}
        target="_blank"
        rel="noopener noreferrer"
        title={hint}
        className="flex items-start gap-2 px-2 py-1.5 rounded-md hover:bg-navy-600 group/row"
      >
        <span className={`mt-1.5 w-1.5 h-1.5 rounded-full shrink-0 ${dotColor[side]}`} />
        <span className="text-xs text-gray-300 flex-1 min-w-0 line-clamp-2 group-hover/row:text-gray-200">{title}</span>
        {s.settled === true && <SettledFlag />}
        <Badge side={side} pct={articlePct(s)} />
        <ExternalLink className="w-3 h-3 text-gray-600 shrink-0 mt-0.5" />
      </a>
    )
  }
  return (
    <div className="flex items-start gap-2 px-2 py-1.5 rounded-md hover:bg-navy-600 group/row">
      <span className={`mt-1.5 w-1.5 h-1.5 rounded-full shrink-0 ${dotColor[side]}`} />
      <span className="flex-1 min-w-0">
        <a
          href={s.url}
          target="_blank"
          rel="noopener noreferrer"
          title={hint}
          className="block text-xs text-gray-300 line-clamp-2 group-hover/row:text-gray-200 hover:underline"
        >
          {title}
        </a>
        <Link href={profile} className="text-[11px] text-gray-500 hover:text-gray-300 hover:underline">
          {s.personName}
        </Link>
      </span>
      {s.settled === true && <SettledFlag />}
      <Badge side={side} pct={articlePct(s)} />
      <a href={s.url} target="_blank" rel="noopener noreferrer" title={hint}>
        <ExternalLink className="w-3 h-3 text-gray-600 shrink-0 mt-0.5" />
      </a>
    </div>
  )
}

// Outlet name: a link to its /sources/[name] profile (see PanelOutlet.href).
// Never nested inside the row's own article-opening <a>/<summary> (invalid HTML / would
// steal the details-toggle click) — always a sibling with its own stopPropagation.
function OutletName({ o, className }: { o: PanelOutlet; className: string }) {
  return o.href ? (
    <Link
      href={o.href}
      onClick={(e) => e.stopPropagation()}
      className={`${className} hover:underline w-fit`}
    >
      {o.name}
    </Link>
  ) : (
    <span className={className}>{o.name}</span>
  )
}

/** Single-article outlet: a plain link showing the headline inline (no expand). */
function SingleArticleCard({ o }: { o: PanelOutlet }) {
  const s = o.articles[0]
  const hint = useArticleHint(s)
  const profile = authorHref(s)
  return (
    <div className="flex items-center gap-2 px-3 py-2 rounded-lg border border-navy-600 bg-navy-700 hover:bg-navy-600 transition-colors group/card">
      <Avatar src={null} name={o.name} size={20} className="shrink-0" />
      <span className="min-w-0 flex-1">
        <OutletName o={o} className="block font-medium text-white truncate" />
        {profile && (
          <Link href={profile} className="block text-[11px] text-gray-500 truncate hover:text-gray-300 hover:underline">
            {s.personName}
          </Link>
        )}
        {s.title && (
          <a
            href={s.url}
            target="_blank"
            rel="noopener noreferrer"
            title={hint}
            className="block text-xs text-gray-400 truncate group-hover/card:text-gray-300 hover:underline"
          >
            {s.title}
          </a>
        )}
      </span>
      {s.settled === true && <SettledFlag />}
      <Badge side={o.side} pct={o.pct} />
      <a href={s.url} target="_blank" rel="noopener noreferrer" title={hint}>
        <ExternalLink className="w-3 h-3 text-gray-600 shrink-0 group-hover/card:text-gray-300" />
      </a>
    </div>
  )
}

/** Multi-article outlet: an expandable card. It carries its strongest recent articles; "Show all"
 *  fetches the rest (daatan#2453). */
function OutletCard({ o, forecastId }: { o: PanelOutlet; forecastId: string }) {
  const t = useTranslations('sources')
  const tCommon = useTranslations('common')
  const [all, setAll] = useState<PanelSource[] | null>(null)
  const [load, setLoad] = useState<'idle' | 'loading' | 'failed'>('idle')

  const showAll = async () => {
    setLoad('loading')
    try {
      const res = await fetch(
        `/api/forecasts/${encodeURIComponent(forecastId)}/outlet-articles?outlet=${encodeURIComponent(o.domain)}`,
      )
      if (!res.ok) throw new Error(`outlet-articles ${res.status}`)
      const { articles } = (await res.json()) as { articles: PanelSource[] }
      setAll(articles)
      setLoad('idle')
    } catch {
      setLoad('failed')
    }
  }

  return (
    <details className="group/card rounded-lg border border-navy-600 bg-navy-700 overflow-hidden">
      <summary className="flex items-center gap-2 px-3 py-2 cursor-pointer select-none list-none hover:bg-navy-600 [&::-webkit-details-marker]:hidden">
        <Avatar src={null} name={o.name} size={20} className="shrink-0" />
        <OutletName o={o} className="font-medium text-white truncate flex-1 min-w-0" />
        <span className="shrink-0 text-[10px] text-gray-500">{o.total}</span>
        <span
          title={t('sourceRange', { count: o.total })}
          className="shrink-0 text-[10px] tabular-nums text-gray-400 px-1.5 py-0.5 rounded-sm border border-navy-600"
        >
          {o.range.min}–{o.range.max}%
        </span>
        {o.settled && <SettledFlag />}
        <Badge side={o.side} pct={o.pct} />
        <ChevronDown className="w-3.5 h-3.5 text-gray-500 shrink-0 transition-transform group-open/card:rotate-180" />
      </summary>
      <div className="px-2 pb-2 pt-0.5 space-y-0.5 border-t border-navy-600">
        {(all ?? o.articles).map((s) => <ArticleRow key={s.url} s={s} />)}
        {!all && o.total > o.articles.length && (
          <div className="px-2 pt-1 flex items-center gap-2 text-xs">
            <button
              type="button"
              onClick={showAll}
              disabled={load === 'loading'}
              className="text-gray-400 hover:text-gray-200 hover:underline disabled:no-underline"
              data-testid="outlet-show-all"
            >
              {load === 'loading' ? tCommon('loading') : t('showAll', { count: o.total })}
            </button>
            {load === 'failed' && <span role="alert" className="text-rose-300">{tCommon('error')}</span>}
          </div>
        )}
      </div>
    </details>
  )
}

/** One side's outlets: the first `OUTLETS_PER_COLUMN`, the rest behind "Show all". */
function OutletColumn({ side, outlets, forecastId }: { side: Side; outlets: PanelOutlet[]; forecastId: string }) {
  const t = useTranslations('sources')
  const [expanded, setExpanded] = useState(false)
  return (
    <div>
      <p className={`text-[11px] font-bold uppercase tracking-wide mb-2 ${sideStyle[side].head}`}>
        {t(sideStyle[side].label)} ({outlets.length})
      </p>
      <div className="space-y-1.5">
        {(expanded ? outlets : outlets.slice(0, OUTLETS_PER_COLUMN)).map((o) =>
          o.total === 1
            ? <SingleArticleCard key={o.domain} o={o} />
            : <OutletCard key={o.domain} o={o} forecastId={forecastId} />,
        )}
      </div>
      {outlets.length > OUTLETS_PER_COLUMN && (
        <button
          type="button"
          onClick={() => setExpanded((e) => !e)}
          className="mt-2 text-xs text-gray-400 hover:text-gray-200 hover:underline"
          data-testid={`sources-toggle-${side}`}
        >
          {expanded ? t('showFewer') : t('showAll', { count: outlets.length })}
        </button>
      )}
    </div>
  )
}

/**
 * The publications that fed the Oracul's estimate, grouped by outlet and shown as
 * "voters" in the same "will happen / won't happen" language readers use to vote.
 * A tug-of-war lean bar summarises where the press sits; below it, outlets split
 * into will / won't / neutral columns by their single most-decisive article's
 * stance (highest |stance| × certainty) — not an outlet-wide average, which could
 * cancel a strong signal against an unrelated article from the same domain and
 * mislabel the whole outlet "neutral"; not raw certainty either, since the Oracul
 * can be very certain about an off-topic article's stance on its own subject.
 * An outlet with several articles is an expandable card; a single-article outlet is a
 * plain link. Articles news-indexer matched but the Oracul gate-rejected as off-topic
 * (no stance) are not shown at all.
 * Sits below the human forecasters and never affects the community number.
 *
 * The server builds the panel (`buildSourcesPanel`): every number is over all the
 * articles, while a card carries only its strongest recent ones (daatan#2453).
 *
 * Every percentage on this panel is the same quantity: implied P(YES)
 * (articlePct — (1 + stance) / 2, the vote the Oracul pool casts, #2139). Badges,
 * the outlet range and the lean bar all share it (#1249). A card's badge is the number on
 * its first row; the ends of the range may be behind "Show all". The ↑/↓ arrow
 * carries the stance side; the number is never raw certainty.
 */
export function ContributingSources({ panel, forecastId }: { panel: SourcesPanel | null | undefined; forecastId: string }) {
  const t = useTranslations('sources')
  if (!panel) return null

  const { leanPct, total } = panel
  const summary =
    leanPct > 50 ? t('pressLeanYes', { pct: leanPct })
    : leanPct < 50 ? t('pressLeanNo', { pct: 100 - leanPct })
    : t('pressSplit')
  const bySide = (side: Side) => panel.outlets.filter((o) => o.side === side)
  const yes = bySide('yes')
  const no = bySide('no')
  const neutral = bySide('neutral')

  return (
    <div className="mt-12" data-testid="contributing-sources">
      <h2 className="text-lg font-semibold text-white flex items-center gap-2 mb-1">
        <Newspaper className="w-5 h-5" />
        {t('title')}
        <span className="text-sm font-normal text-gray-500">({total === 1 ? t('count', { count: 1 }) : t('countPlural', { count: total })})</span>
      </h2>
      <p className="text-sm text-gray-400 mb-4">{t('subtitle')}</p>

      {/* Hero: a tug-of-war bar — green ("will happen") vs red ("won't"), filled to
          the press lean, with a centre marker. The decorative bar is aria-hidden;
          the sr-only summary below carries the same information for screen readers. */}
      <div className="mb-5 max-w-md">
        <div className="flex items-center justify-between text-[11px] font-medium mb-1.5">
          <span className="uppercase tracking-wide text-gray-400">{t('leanCaption')}</span>
          <span className="tabular-nums text-gray-300">{leanPct}% · {t('shortYes')}</span>
        </div>
        <div className="relative h-2.5 rounded-full overflow-hidden bg-rose-500/30" aria-hidden="true">
          <div className="absolute inset-y-0 left-0 bg-emerald-500/70" style={{ width: `${leanPct}%` }} />
          <div className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-white/50" />
        </div>
        <span className="sr-only">{summary}</span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {yes.length > 0 && <OutletColumn side="yes" outlets={yes} forecastId={forecastId} />}
        {no.length > 0 && <OutletColumn side="no" outlets={no} forecastId={forecastId} />}
      </div>

      {neutral.length > 0 && (
        <div className="mt-4 opacity-80">
          <OutletColumn side="neutral" outlets={neutral} forecastId={forecastId} />
        </div>
      )}
    </div>
  )
}
