# Agent Notes

## Type checking

This project does NOT have `typescript` as a dependency — only `@cloudflare/workers-types` and `wrangler`.

**Do NOT run `npx tsc`** — it will fail.

### How to validate

1. **`npx wrangler deploy --dry-run`** — bundles the worker with esbuild, catches syntax errors and import issues. This is the primary build validation.
2. **VS Code diagnostics** — use the `get_errors` tool to check for TypeScript errors reported by the editor's language service (tsserver runs via the IDE, not via a local `tsc` install).
3. **`npx wrangler dev`** — starts a local dev server; esbuild will surface errors on rebuild.
