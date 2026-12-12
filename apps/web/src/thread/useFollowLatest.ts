import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

/** How near the end of the page counts as "at the bottom", in pixels. */
const AT_BOTTOM_PX = 40;

function scrollToBottom() {
  window.scrollTo({ top: document.documentElement.scrollHeight });
}

/**
 * Keeps the newest content of the thread page in view (#227). The page
 * follows new content only while the view is at the bottom. When the user
 * scrolls up, new content does not move the view until `jumpToLatest`.
 *
 * The check runs after each render, so an item that grows in place, such as
 * streamed text, keeps the view at the bottom too. Set `paused` while the
 * page shows something else, such as the Terminal tab.
 */
export function useFollowLatest(paused: boolean) {
  const [following, setFollowing] = useState(true);
  const lastY = useRef(0);

  // No dependency list: each render can add or grow an item.
  useLayoutEffect(() => {
    if (following && !paused) scrollToBottom();
  });

  useEffect(() => {
    const onScroll = () => {
      const y = window.scrollY;
      const end = document.documentElement.scrollHeight;
      if (end - (y + window.innerHeight) <= AT_BOTTOM_PX) setFollowing(true);
      // Only a move up stops following. New content can put the end out of
      // reach before the scroll to the bottom lands, and that is no move up.
      else if (y < lastY.current) setFollowing(false);
      lastY.current = y;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    if (!following || paused) return;
    // A smaller window, such as when a phone keyboard opens, moves the end.
    window.addEventListener("resize", scrollToBottom);
    return () => window.removeEventListener("resize", scrollToBottom);
  }, [following, paused]);

  const jumpToLatest = useCallback(() => {
    setFollowing(true);
    scrollToBottom();
  }, []);

  return { following, jumpToLatest };
}
