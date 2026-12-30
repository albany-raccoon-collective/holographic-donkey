# site

This folder holds the GitHub Pages site of this repo (#992).

- **The site is public.** Each file that `.github/workflows/pages.yml` copies goes to `https://albany-raccoon-collective.github.io/holographic-donkey/`. Put no secret here.
- The site has only one file: `oauth/hd-oauth-client.json`, the OAuth client ID metadata document of the chocolate install (#495, #979).
- Its `client_id` is its own published URL. Its `redirect_uris` are the Amp and Notion callbacks on the `WEB_ORIGIN` host.
- `hd-oauth-client.test.ts` checks the document and the workflow. It runs in `bun run check`. It is not part of the site.
