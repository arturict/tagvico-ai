import globals from "globals";
import pluginJs from "@eslint/js";
import prettier from "eslint-config-prettier";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

// The backend, its tests and the Node scripts are CommonJS, so `require` is
// their import statement. The Next.js app in src/ uses ES modules.
const commonJs = ["*.ts", "config/**", "models/**", "routes/**", "services/**", "tests/**", "scripts/**/*.js"];

/** @type {import('eslint').Linter.Config[]} */
export default [
  {
    ignores: [
      ".next/**", "dist/**", "docs-site/**", "website/**", "node_modules/**", "data/**", "logs/**", "coverage/**",
      "OPENAPI/**", "blood/**", "next-env.d.ts"
    ],
  },
  pluginJs.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: globals.node },
    rules: {
      "prefer-const": ["error", { destructuring: "all" }],
      "@typescript-eslint/no-unused-vars": ["error", {
        argsIgnorePattern: "^_",
        varsIgnorePattern: "^_",
        destructuredArrayIgnorePattern: "^_",
        caughtErrors: "none"
      }],
    },
  },
  {
    files: commonJs,
    rules: {
      "@typescript-eslint/no-require-imports": "off",
      // `export =` can only publish its types through a namespace.
      "@typescript-eslint/no-namespace": "off",
    },
  },
  { files: ["**/*.js"], ignores: ["public/**"], languageOptions: { sourceType: "commonjs" } },
  { files: ["public/**/*.js"], languageOptions: { sourceType: "script", globals: globals.browser } },
  { files: ["telemetry/worker.js"], languageOptions: { sourceType: "module", globals: globals.serviceworker } },
  {
    files: ["src/**"],
    plugins: { "react-hooks": reactHooks },
    languageOptions: { globals: globals.browser },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
    },
  },
  prettier,
];
