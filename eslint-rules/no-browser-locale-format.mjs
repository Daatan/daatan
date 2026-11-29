/**
 * Flags date and number formatting that follows the browser's locale instead of the page's.
 *
 * `d.toLocaleString()` with no locale renders in the visitor's browser language (and differs
 * between the server render and hydration), so a /he page showed English dates (#2371).
 * Pass the page locale: `intlLocale(locale)` from src/lib/utils/date.ts for Intl / toLocale*,
 * `dateFnsLocale(locale)` from src/lib/utils/date-fns-locale.ts for date-fns.
 */

const TO_LOCALE = new Set(['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'])
const INTL = new Set(['DateTimeFormat', 'NumberFormat', 'RelativeTimeFormat', 'ListFormat', 'PluralRules', 'DisplayNames'])
const DATE_FNS = new Set(['formatDistance', 'formatDistanceStrict', 'formatDistanceToNow', 'formatDistanceToNowStrict', 'formatRelative'])
const DATE_FNS_OPTIONS_INDEX = { formatDistanceToNow: 1, formatDistanceToNowStrict: 1 }

function noLocale(arg) {
  return !arg || (arg.type === 'Identifier' && arg.name === 'undefined')
}

function hasLocaleOption(arg) {
  return (
    arg?.type === 'ObjectExpression' &&
    arg.properties.some(
      (p) => p.type === 'SpreadElement' || (p.type === 'Property' && !p.computed && p.key.type === 'Identifier' && p.key.name === 'locale'),
    )
  )
}

function propertyName(member) {
  return member.type === 'MemberExpression' && !member.computed && member.property.type === 'Identifier'
    ? member.property.name
    : null
}

/** @type {import('eslint').Rule.RuleModule} */
const rule = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow locale-less date/number formatting in UI code' },
    schema: [],
    messages: {
      browserLocale: '{{call}} without a locale follows the browser, not the page: pass intlLocale(locale) or dateFnsLocale(locale).',
    },
  },
  create(context) {
    function report(node, call) {
      context.report({ node, messageId: 'browserLocale', data: { call } })
    }

    function checkIntl(node) {
      const name = propertyName(node.callee)
      if (!name || !INTL.has(name) || node.callee.object.type !== 'Identifier' || node.callee.object.name !== 'Intl') return
      // `Intl.DateTimeFormat().resolvedOptions().timeZone` reads the browser's zone; it formats nothing.
      if (propertyName(node.parent) === 'resolvedOptions') return
      if (noLocale(node.arguments[0])) report(node, `Intl.${name}`)
    }

    return {
      NewExpression: checkIntl,
      CallExpression(node) {
        checkIntl(node)
        const method = propertyName(node.callee)
        if (method && TO_LOCALE.has(method) && noLocale(node.arguments[0])) report(node, `${method}()`)
        if (node.callee.type === 'Identifier' && DATE_FNS.has(node.callee.name)) {
          const options = node.arguments[DATE_FNS_OPTIONS_INDEX[node.callee.name] ?? 2]
          if (!hasLocaleOption(options)) report(node, `${node.callee.name}()`)
        }
      },
    }
  },
}

export default rule
