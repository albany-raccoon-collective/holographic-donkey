import type { ReactNode } from "react";

/** The user guide on GitHub (#1037). Every guide link starts here. */
export const GUIDE_BASE_URL =
  "https://github.com/albany-raccoon-collective/holographic-donkey/blob/main/docs/guide/";

/** The guide pages that the web UI links to, as file names in docs/guide. */
export type GuidePage =
  | "README.md"
  | "integrations.md"
  | "peers.md"
  | "store.md";

export function guideUrl(page: GuidePage): string {
  return `${GUIDE_BASE_URL}${page}`;
}

/** A link to a guide page. It opens in a new tab. The URL has no user data. */
export function GuideLink({
  page,
  children,
}: {
  page: GuidePage;
  children: ReactNode;
}) {
  return (
    <a href={guideUrl(page)} target="_blank" rel="noopener">
      {children}
    </a>
  );
}
