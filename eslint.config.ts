import js from '@eslint/js'
import type { Rule } from 'eslint'
import { defineConfig } from 'eslint/config'
import tseslint from 'typescript-eslint'

const noComments: Rule.RuleModule = {
  meta: {
    type: 'problem',
    messages: { comment: 'Comments are not allowed in this repository.' },
    schema: [],
  },
  create(context) {
    return {
      Program() {
        for (const { loc } of context.sourceCode.getAllComments()) {
          if (loc) context.report({ loc, messageId: 'comment' })
        }
      },
    }
  },
}

export default defineConfig(
  { ignores: ['**/dist', '**/.next', '**/next-env.d.ts'] },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    linterOptions: { noInlineConfig: true },
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    plugins: { repo: { rules: { 'no-comments': noComments } } },
    rules: {
      'repo/no-comments': 'error',
      '@typescript-eslint/no-extraneous-class': ['error', { allowWithDecorator: true }],
      'no-restricted-properties': [
        'error',
        {
          object: 'AbortSignal',
          property: 'timeout',
          message:
            "AbortSignal.any keeps each source that carries a timeout in Node's gcPersistentSignals and passes the flag to what it returns, so deadlines come from deadlineAfter.",
        },
      ],
    },
  },
  {
    files: ['proof/src/reference.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [{ regex: '^@keymaker/service/(?!schema/)', message: 'The reference evaluator shares only the schema with the engine.' }],
        },
      ],
    },
  },
)
