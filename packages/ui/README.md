# `@ysync/ui`

This package contains a small reusable React/Tailwind UI surface. It owns a configurable `Button`, its class-variance definition, and a `cn` class-merging helper. It does not participate in collaborative editing, CRDT state, network communication, or persistence. The web app declares the package as a dependency and includes it in Next.js `transpilePackages`, but current `apps/web/src` code does not import its `Button` or `cn`; the active editor UI is implemented in the web app itself (`apps/web/package.json`, `apps/web/next.config.ts`, `apps/web/src`).

## Exports and behavior

`package.json` exposes source files through `./components/*` and `./lib/*` subpath exports; there is no package-root export or compiled `dist` entry point. `src/components/button.tsx` exports `Button`, `ButtonProps`, and `buttonVariants`. `Button` forwards a ref and standard button HTML props, applies one of six variants (`default`, `destructive`, `outline`, `secondary`, `ghost`, `link`) and four sizes (`default`, `sm`, `lg`, `icon`), and defaults to the default variant/size. `asChild` renders through Radix `Slot` so the child receives the generated classes and forwarded props. The component does not validate child suitability or enforce accessible naming for an icon-only button.

`src/lib/utils.ts` exports `cn`, which combines conditional class inputs through `clsx` and resolves Tailwind class conflicts through `tailwind-merge`. `buttonVariants` returns class names; this package does not supply a stylesheet or runtime theme. Its classes refer to semantic tokens such as primary, secondary, accent, border, input, and ring. A consuming application must provide compatible Tailwind processing and tokens for the intended appearance. The current web stylesheet defines matching theme variables in `apps/web/src/app/globals.css`, but no current web component imports this package's button. The web app also has its own `cn` helper at `apps/web/src/components/utils/utils.ts`.

## Dependencies and development

The package declares React 19 and React DOM 19 as peers and uses Radix Slot, class-variance-authority, clsx, and tailwind-merge at runtime (`package.json`). Its `lint` script runs TypeScript with `--noEmit`; it has no build or test script. From the repository root, `pnpm --filter @ysync/ui lint` checks the package's source types. Because exports point to TSX/TS source, a consumer must transpile it; `apps/web/next.config.ts` explicitly configures that. The current repository has no component behavior, accessibility, or visual regression tests for this package.
