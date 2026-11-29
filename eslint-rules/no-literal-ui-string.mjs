/**
 * Flags UI text written straight into JSX instead of going through next-intl's t().
 *
 * Key parity across messages/*.json is tested; a component that never calls t() is not,
 * and only a manual pass in another locale found those (#2371 took five PRs). This rule
 * reports the three shapes those misses had:
 *   - JSX text:                           <h3>Tags</h3>
 *   - user-facing attributes:             title="Admin", aria-label="Close menu"
 *   - strings a child expression renders: {busy ? 'Saving…' : 'Save'}, {`Sort by ${x}`}
 *
 * Strings that reach the page through a variable, an object or a call are out of reach
 * without type information and are not reported. Text needs two letters in a row
 * ("v1.2", "12s" and "404" pass); all-caps Latin text is taken for a brand or an acronym
 * (DAATAN, ELO), and a single URL, domain or @handle is not prose.
 */

const UI_ATTRIBUTE =
  /^(?:alt|title|label|placeholder|description|hint|text|tooltip|caption|heading|subtitle|message|aria-(?:label|description|placeholder|roledescription|valuetext))$|(?:Label|Title|Text|Placeholder|Hint|Description|Message|Tooltip|Caption|Heading)$/

const NON_UI_ELEMENTS = new Set(['script', 'Script', 'style', 'code', 'pre', 'kbd'])

const URL_OR_HANDLE = /^(?:@\w+|\w+:\/\/\S+|[\w-]+(?:\.[\w-]+)+(?:\/\S*)?)$/

function isUiText(text) {
  const trimmed = text.trim()
  if (!/\p{L}{2,}/u.test(trimmed)) return false
  if (URL_OR_HANDLE.test(trimmed)) return false
  // Any letter that is not an upper-case one: Latin lower case, Hebrew, Cyrillic…
  return /[^\p{Lu}\P{L}]/u.test(trimmed)
}

/** The string literals an expression can evaluate to without a variable or a call in between. */
function renderedStrings(node) {
  switch (node.type) {
    case 'Literal':
      return typeof node.value === 'string' ? [node] : []
    case 'TemplateLiteral':
      return [node]
    case 'ConditionalExpression':
      return [...renderedStrings(node.consequent), ...renderedStrings(node.alternate)]
    case 'LogicalExpression':
      return node.operator === '&&'
        ? renderedStrings(node.right)
        : [...renderedStrings(node.left), ...renderedStrings(node.right)]
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSNonNullExpression':
      return renderedStrings(node.expression)
    default:
      return []
  }
}

function textOf(node, placeholder) {
  return node.type === 'TemplateLiteral' ? node.quasis.map((q) => q.value.cooked ?? '').join(placeholder) : node.value
}

function elementName(node) {
  return node.type === 'JSXElement' && node.openingElement.name.type === 'JSXIdentifier'
    ? node.openingElement.name.name
    : null
}

/** @type {import('eslint').Rule.RuleModule} */
const rule = {
  meta: {
    type: 'suggestion',
    docs: { description: 'Disallow hard-coded UI text in JSX; render it with next-intl t()' },
    schema: [],
    messages: {
      literal: 'Hard-coded UI text "{{text}}": add a key to messages/{en,he,ru,eo}.json and render it with t().',
    },
  },
  create(context) {
    function check(node) {
      if (!isUiText(textOf(node, ' '))) return
      const shown = textOf(node, '{…}').trim().replace(/\s+/g, ' ')
      context.report({
        node,
        messageId: 'literal',
        data: { text: shown.length > 40 ? `${shown.slice(0, 40)}…` : shown },
      })
    }

    return {
      JSXText(node) {
        if (!NON_UI_ELEMENTS.has(elementName(node.parent))) check(node)
      },
      JSXExpressionContainer(node) {
        if (node.parent.type !== 'JSXElement' && node.parent.type !== 'JSXFragment') return
        if (NON_UI_ELEMENTS.has(elementName(node.parent))) return
        renderedStrings(node.expression).forEach(check)
      },
      JSXAttribute(node) {
        if (node.name.type !== 'JSXIdentifier' || !UI_ATTRIBUTE.test(node.name.name) || !node.value) return
        if (node.value.type === 'Literal') check(node.value)
        else if (node.value.type === 'JSXExpressionContainer') renderedStrings(node.value.expression).forEach(check)
      },
    }
  },
}

export default rule
