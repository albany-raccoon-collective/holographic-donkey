import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

/** How near the end of the scroll part counts as "at the bottom", in pixels. */
const AT_BOTTOM_PX = 40;

function scrollToBottom(element: HTMLElement | null) {
  element?.scrollTo({ top: element.scrollHeight });
}

/**
 * Keeps the newest content of the thread page in view (#227). Put `scrollRef`
 * on the part of the page that scrolls (#450). That part follows new content
 * only while the view is at the bottom. When the user scrolls up, new content
 * does not move the view until `jumpToLatest`.
 *
 * The check runs after each render, so an item that grows in place, such as
 * streamed text, keeps the view at the bottom too. Set `paused` while the
 * part shows something else, such as the Terminal tab.
 */
export function useFollowLatest(paused: boolean) {
  const [following, setFollowing] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastY = useRef(0);

  // No dependency list: each render can add or grow an item.
  useLayoutEffect(() => {
    if (following && !paused) scrollToBottom(scrollRef.current);
  });

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const onScroll = () => {
      const y = element.scrollTop;
      const end = element.scrollHeight;
      if (end - (y + element.clientHeight) <= AT_BOTTOM_PX) setFollowing(true);
      // Only a move up stops following. New content can put the end out of
      // reach before the scroll to the bottom lands, and that is no move up.
      else if (y < lastY.current) setFollowing(false);
      lastY.current = y;
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => element.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    if (!following || paused) return;
    // A smaller window, such as when a phone keyboard opens, moves the end.
    const onResize = () => scrollToBottom(scrollRef.current);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [following, paused]);

  const jumpToLatest = useCallback(() => {
    setFollowing(true);
    scrollToBottom(scrollRef.current);
  }, []);

  return { following, jumpToLatest, scrollRef };
}
