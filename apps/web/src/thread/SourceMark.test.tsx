import { beforeEach, expect, test } from "bun:test";
import { forgetPeerNames } from "../peerNames.ts";
import {
  type FakeFetch,
  render,
  resetNetwork,
  settle,
  setupDom,
} from "../test-dom.tsx";
import { isUnknownSource, isWakeSource, SourceMark } from "./SourceMark.tsx";

setupDom();

let net: FakeFetch;
beforeEach(() => {
  net = resetNetwork();
  forgetPeerNames();
});

const peerSource = {
  kind: "peer" as const,
  peerId: "peer-1",
  inReplyTo: null,
};
const peers = (...list: { id: string; name: string }[]) => ({
  status: 200,
  body: { peers: list },
});

test("a peer message names the peer for its owner, with the peer style (#709)", async () => {
  net.answer(
    "GET /api/peers",
    peers({ id: "peer-1", name: "chocolate-deploy" }),
  );
  const page = await render(
    <>
      <SourceMark source={peerSource} subscriber="you" />
      <SourceMark source={peerSource} subscriber="you" />
    </>,
  );
  await settle();
  const badges = [...page.querySelectorAll(".source-badge")];
  expect(badges.map((b) => b.textContent)).toEqual([
    "From peer chocolate-deploy (outside HD)",
    "From peer chocolate-deploy (outside HD)",
  ]);
  for (const badge of badges) expect(badge.classList).toContain("peer");
  // The marks share one request.
  expect(net.sent("GET /api/peers")).toHaveLength(1);
  expect(isUnknownSource(peerSource)).toBe(false);
});

test("a reader who does not own the peer sees no name", async () => {
  net.answer("GET /api/peers", peers({ id: "peer-2", name: "other" }));
  const page = await render(
    <SourceMark source={peerSource} subscriber="Bob" />,
  );
  await settle();
  expect(page.querySelector(".source-badge.peer")?.textContent).toBe(
    "From a peer (outside HD)",
  );
});

test("a failed peer list still marks the message, and the next mark asks again", async () => {
  net.answer("GET /api/peers", { status: 500, body: {} });
  const page = await render(
    <SourceMark source={peerSource} subscriber="you" />,
  );
  await settle();
  expect(page.querySelector(".source-badge.peer")?.textContent).toBe(
    "From a peer (outside HD)",
  );
  net.answer(
    "GET /api/peers",
    peers({ id: "peer-1", name: "chocolate-deploy" }),
  );
  const again = await render(
    <SourceMark source={peerSource} subscriber="you" />,
  );
  await settle();
  expect(again.querySelector(".source-badge.peer")?.textContent).toBe(
    "From peer chocolate-deploy (outside HD)",
  );
});

test("a person's message has no mark and loads no peers", async () => {
  const page = await render(<SourceMark source="person" subscriber="you" />);
  await settle();
  expect(page.querySelector(".source-mark")).toBeNull();
  expect(net.sent("GET /api/peers")).toHaveLength(0);
});

test("a wake source is not an unknown source (#771)", () => {
  const wake = { kind: "wake", wake: "husk" } as const;
  expect(isWakeSource(wake)).toBe(true);
  expect(isUnknownSource(wake)).toBe(false);
  expect(isWakeSource("github")).toBe(false);
  expect(isUnknownSource({ kind: "newer" } as never)).toBe(true);
});
