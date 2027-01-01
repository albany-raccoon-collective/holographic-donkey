import { describe, expect, test } from "bun:test";
import { threadUrl } from "./routes/threads.ts";

describe("threadUrl (#1135)", () => {
  test("puts one / between the web origin and the path", () => {
    const url = "https://hd.example.lan/threads/thread-1";
    expect(threadUrl("https://hd.example.lan", "thread-1")).toBe(url);
    expect(threadUrl("https://hd.example.lan/", "thread-1")).toBe(url);
  });

  test("keeps a port and encodes the thread ID", () => {
    expect(threadUrl("http://127.0.0.1:5173", "a/b")).toBe(
      "http://127.0.0.1:5173/threads/a%2Fb",
    );
  });
});
