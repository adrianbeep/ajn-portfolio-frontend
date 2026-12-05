// @ts-check
import { defineConfig } from 'astro/config';
import vercel from '@astrojs/vercel';
import react from '@astrojs/react';

// Static output. The public site is content-driven and prerendered at build
// time, and it ships no framework in the client: the only external script is
// a 5 KB module that draws the hero's background in canvas.
//
// `site` is the canonical origin used for canonical links, the sitemap and
// robots.txt. It is read from SITE_URL so the same commit produces the same
// `dist/` in a container, in CI and in production. The default keeps local
// builds working without any environment setup.
const site = process.env.SITE_URL ?? 'https://ajn-portfolio.vercel.app';

// The adapter depends on who is building.
//
// The Node adapter is the local default: it has a preview entrypoint (so
// `astro preview` serves the built site, which is what the e2e harness
// uses) and it does not bundle the function's dependencies, so the local
// build works on Windows without Developer Mode.
//
// The Vercel adapter is the deploy target: it emits the serverless function
// that serves the on-demand admin routes. It does not support `astro
// preview`, and it bundles the function's dependencies with symlinks, which
// Windows refuses without privileges.
//
// On Vercel the deploy adapter is picked automatically. `ASTRO_ADAPTER`
// overrides it, and the CI uses that to verify the deploy build even
// though it does not run on Vercel.
const adapterChoice =
  process.env.ASTRO_ADAPTER ?? (process.env.VERCEL ? 'vercel' : 'node');

const adapter =
  adapterChoice === 'vercel'
    ? vercel()
    : (await import('@astrojs/node')).default({ mode: 'standalone' });

export default defineConfig({
  output: 'static',
  site,
  adapter,
  integrations: [
    // React is installed and scoped to `.tsx`, but the project has NO islands
    // today: there is not a single `.tsx` file in `src/`. It stays because the
    // admin panel (documented in the backend contract, with its API ready) is
    // written in React, and scoping it to `.tsx` means the public site never
    // downloads the framework.
    //
    // The scope is explicit because Astro 7's built-in JSX renderer would
    // otherwise conflict with React and break `.tsx` files in dev mode.
    react({
      include: ['**/components/**/*.tsx', '**/islands/**/*.tsx'],
    }),
  ],
});
