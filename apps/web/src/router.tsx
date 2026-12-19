import { type MouseEvent, type ReactNode, useSyncExternalStore } from "react";

// A small router on the History API. Paths are the source of truth, so a
// reload or a shared link opens the same screen.

function subscribe(onChange: () => void) {
  addEventListener("popstate", onChange);
  return () => removeEventListener("popstate", onChange);
}

/** The current path and query, such as `/settings/github?connected=1`. */
export function useLocation(): string {
  return useSyncExternalStore(
    subscribe,
    () => location.pathname + location.search,
  );
}

export function navigate(to: string, replace = false) {
  if (replace) history.replaceState(null, "", to);
  else history.pushState(null, "", to);
  dispatchEvent(new PopStateEvent("popstate"));
}

export function Link({
  to,
  className,
  current,
  onNavigate,
  children,
}: {
  to: string;
  className?: string;
  /** Marks the link as the page that is open now. */
  current?: boolean;
  /** Runs when a click opens `to` in this tab. */
  onNavigate?: () => void;
  children: ReactNode;
}) {
  function onClick(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey)
      return;
    event.preventDefault();
    onNavigate?.();
    navigate(to);
  }
  return (
    <a
      href={to}
      className={className}
      aria-current={current ? "page" : undefined}
      onClick={onClick}
    >
      {children}
    </a>
  );
}
