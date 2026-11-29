// @vitest-environment node
/**
 * The two local i18n lint rules (#2385), run through ESLint's RuleTester. The invalid
 * cases are the shapes #2371 had to find by hand on staging.
 */

import { RuleTester } from 'eslint'
import noLiteralUiString from '../../eslint-rules/no-literal-ui-string.mjs'
import noBrowserLocaleFormat from '../../eslint-rules/no-browser-locale-format.mjs'

const ruleTester = new RuleTester({
  languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
})

const literal = [{ messageId: 'literal' }]

ruleTester.run('no-literal-ui-string', noLiteralUiString, {
  valid: [
    `<h3>{t('tags')}</h3>`,
    `<p title={t('admin')} aria-label={t('close')} />`,
    `<span>{busy ? t('saving') : t('save')}</span>`,
    // Not prose: numbers, punctuation, a unit letter, versions, brands/acronyms in caps.
    `<span>404</span>`,
    `<span>{n}% · {m}s</span>`,
    `<span>v{VERSION}</span>`,
    `<span>DAATAN</span>`,
    `<span>ELO</span>`,
    // URLs, domains and handles.
    `<input placeholder="https://example.com/article" />`,
    `<a>elections.daatan.com</a>`,
    `<span>@daatan_dev</span>`,
    // Attributes that are not shown to the reader.
    `<div className="text-white font-bold" role="status" data-testid="sort-header" />`,
    `<Link href="/forecasts" target="_blank" rel="noopener noreferrer" />`,
    // Strings that never reach the page as text.
    `<Button onClick={() => track('clicked button')} variant="secondary" />`,
    `<span>{status === 'ACTIVE' ? icon : null}</span>`,
    `<span>{format(date, 'MMMM d')}</span>`,
    // Code, scripts and styles.
    `<code>npm run lint</code>`,
    `<Script id="ga">{\`gtag('js', new Date());\`}</Script>`,
    // Template literals with no prose.
    `<span>{\`\${low}–\${high}\`}</span>`,
  ],
  invalid: [
    // JSX text (#2371: "Based on", "Evidence estimate", the "Tags" heading).
    { code: `<h3>Tags</h3>`, errors: literal },
    { code: `<p>Based on {count} articles</p>`, errors: [{ messageId: 'literal' }, { messageId: 'literal' }] },
    // User-facing attributes (#2377: RoleBadge title="Admin").
    { code: `<span title="Admin" />`, errors: literal },
    { code: `<button aria-label="Close menu" />`, errors: literal },
    { code: `<input placeholder="Search forecasts" />`, errors: literal },
    { code: `<img alt="Profile picture" />`, errors: literal },
    { code: `<Field label="Display name" />`, errors: literal },
    { code: `<Badge tooltipText="Lower is better" />`, errors: literal },
    { code: `<button aria-label={\`Load more, \${n} remaining\`} />`, errors: literal },
    // Strings a child expression renders.
    { code: `<span>{busy ? 'Saving…' : 'Save'}</span>`, errors: [{ messageId: 'literal' }, { messageId: 'literal' }] },
    { code: `<span>{name || 'Anonymous'}</span>`, errors: literal },
    { code: `<span>{isNew && 'New'}</span>`, errors: literal },
    { code: `<th>{\`Sort by \${label}\`}</th>`, errors: literal },
    { code: `<>{'Loading your feed...'}</>`, errors: literal },
    // Hard-coded translations are literals too.
    { code: `<span>הדף לא נמצא</span>`, errors: literal },
    { code: `<span>Страница не найдена</span>`, errors: literal },
  ],
})

const browserLocale = [{ messageId: 'browserLocale' }]

ruleTester.run('no-browser-locale-format', noBrowserLocaleFormat, {
  valid: [
    `d.toLocaleDateString(intlLocale(locale))`,
    `d.toLocaleString(intlLocale(locale), { month: 'long' })`,
    `new Intl.DateTimeFormat(locale, { month: 'short' })`,
    `Intl.NumberFormat(locale).format(n)`,
    `Intl.DateTimeFormat().resolvedOptions().timeZone`,
    `formatDistanceToNow(d, { addSuffix: true, locale: dateFnsLocale(locale) })`,
    `formatDistance(a, b, { locale: dateFnsLocale(locale) })`,
    `formatDistanceToNow(d, { ...opts })`,
    `format(d, 'PP')`,
  ],
  invalid: [
    // #2371: dates rendered in the browser's locale on /he pages; #2385: the create flow.
    { code: `d.toLocaleDateString()`, errors: browserLocale },
    { code: `d.toLocaleString(undefined, { month: 'long' })`, errors: browserLocale },
    { code: `d.toLocaleTimeString()`, errors: browserLocale },
    { code: `new Intl.DateTimeFormat(undefined, { month: 'short' })`, errors: browserLocale },
    { code: `Intl.NumberFormat().format(n)`, errors: browserLocale },
    { code: `formatDistanceToNow(d, { addSuffix: true })`, errors: browserLocale },
    { code: `formatDistanceToNow(d)`, errors: browserLocale },
    { code: `formatRelative(a, b)`, errors: browserLocale },
  ],
})
