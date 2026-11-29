import coreWebVitals from 'eslint-config-next/core-web-vitals'
import jsxA11y from 'eslint-plugin-jsx-a11y'
import noBrowserLocaleFormat from './eslint-rules/no-browser-locale-format.mjs'
import noLiteralUiString from './eslint-rules/no-literal-ui-string.mjs'

const config = [
  {
    ignores: ['node_modules/**', '.next/**', 'out/**', 'build/**', 'infra/**', 'next-env.d.ts', 'src/generated/**', 'prisma/generated/**'],
  },
  ...coreWebVitals,
  // eslint-config-next registers the jsx-a11y plugin (scoped to these files); recommended's
  // own plugin object is a different instance and ESLint rejects the redefinition, so take
  // only its rules.
  { files: ['**/*.{js,jsx,mjs,ts,tsx,mts,cts}'], rules: jsxA11y.flatConfigs.recommended.rules },
  {
    files: ['**/*.{js,jsx,mjs,ts,tsx,mts,cts}'],
    settings: {
      // eslint-plugin-react's "detect" calls an API removed in ESLint 10 and crashes lint.
      // Keep in step with the installed React major.
      react: { version: '19.3.1' },
    },
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "Property[key.name='__html'] > CallExpression[callee.object.name='JSON'][callee.property.name='stringify']",
          message: 'Do not serialize data directly into dangerouslySetInnerHTML — JSON.stringify does not escape </script> (stored XSS). Render structured data through the <JsonLd> component, or use jsonLdSafe() from @/lib/jsonLd.',
        },
      ],
    },
  },
  {
    files: ['**/*.{js,jsx,mjs,ts,tsx,mts,cts}'],
    ignores: ['src/lib/llm/providers/gemini.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@google/generative-ai',
              message: 'Deprecated SDK, confined to src/lib/llm/providers/gemini.ts (#1763). Import Schema / SchemaType from @/lib/llm/schema-types.',
            },
          ],
        },
      ],
    },
  },
  // i18n guard for public UI (#2385). Hits that predate it are counted per file in
  // eslint-suppressions.json; a new one fails lint, and a fixed one fails until it is
  // pruned (`npx eslint . --prune-suppressions`), so the count only goes down.
  {
    files: ['src/app/**/*.tsx', 'src/components/**/*.tsx'],
    ignores: [
      '**/__tests__/**',
      '**/*.test.tsx',
      '**/*.stories.tsx',
      'src/app/api/**',
      // Staff-only screens stay English (#2371).
      'src/app/admin/**',
      'src/app/oracle-v2/**',
      'src/app/ibi/**',
      'src/components/ibi/**',
      'src/app/**/*Admin.tsx',
      // Long-form pages written separately per locale, or English-authoritative by design.
      'src/app/about/page.tsx',
      'src/app/methodology/page.tsx',
      'src/app/\\[locale\\]/about/**',
      'src/app/\\[locale\\]/methodology/**',
      'src/app/help/**',
      'src/components/legal/**',
      // OG cards are English by design; the environment banners are internal.
      '**/opengraph-image.tsx',
      'src/components/StagingBanner.tsx',
      'src/components/NextBanner.tsx',
    ],
    plugins: {
      daatan: { rules: { 'no-literal-ui-string': noLiteralUiString, 'no-browser-locale-format': noBrowserLocaleFormat } },
    },
    rules: {
      'daatan/no-literal-ui-string': 'error',
      'daatan/no-browser-locale-format': 'error',
    },
  },
]

export default config
