# ADR 0002: pnpm monorepo with source-only workspace packages, bundled by tsup

- Status: accepted
- Date: 2026-11-25

## Context

The project shares code (zod schemas, constants, logging) between the API now and a web app,
worker and simulator later. We want one `tsc`/test experience and small production images.

## Options

1. **Compiled packages** (`tsc -b`, project references, `main: dist/index.js`): each package must
   be built before its consumers; watch mode and test runs need ordered builds.
2. **Source-only packages** (`main: src/index.ts`) with path aliases for typecheck/tests and a
   bundler that inlines them for production.
3. A single package with folders: simplest, but no enforced boundaries; the queue core is meant
   to be a separable module.

## Decision

Option 2. `tsconfig.base.json` maps `@busflow/*` to source for type checking; Vitest aliases the
same paths; `tsup` (`noExternal: [/^@busflow\//]`) bundles them into `dist/server.js`. The
Docker runtime image installs only third-party dependencies.

## Consequences

- No build step between editing a package and running tests or `tsx watch`.
- Packages stay real packages (own `package.json`, own tests), so extracting `packages/queue`
  later as a publishable module is mechanical.
- A new workspace package must be added to `tsconfig.base.json` `paths`, the Vitest alias and
  the Dockerfile manifest copy; a small price for no build ordering.
- Browser bundles (Vite) will consume the same sources directly.
