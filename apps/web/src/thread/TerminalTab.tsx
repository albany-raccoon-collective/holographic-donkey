import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import {
  TerminalSocket,
  type TerminalStatus,
  terminalUrl,
} from "./terminalSocket.ts";

export const NO_WEBGL_TEXT =
  "The terminal needs WebGL 2. Turn on WebGL or hardware acceleration in your browser, then reload the page.";

/** True if the browser can make the WebGL 2 context that the renderer uses. */
export function hasWebgl2(): boolean {
  try {
    return document.createElement("canvas").getContext("webgl2") !== null;
  } catch {
    return false;
  }
}

/**
 * The husk's shared tmux session in xterm.js. The terminal draws only with the
 * WebGL renderer: the server's CSP blocks the `<style>` elements of the DOM
 * renderer, so that renderer draws an empty box. No clipboard addon loads, so
 * the husk cannot write the clipboard (OSC 52).
 */
export function TerminalTab({ threadId }: { threadId: string }) {
  const [webgl] = useState(hasWebgl2);
  const [contextLost, setContextLost] = useState(false);
  if (!webgl || contextLost) {
    return (
      <section className="terminal-tab">
        <p className="terminal-status error" role="alert">
          {NO_WEBGL_TEXT}
        </p>
      </section>
    );
  }
  return <TerminalView threadId={threadId} onWebglLost={setContextLost} />;
}

function TerminalView({
  threadId,
  onWebglLost,
}: {
  threadId: string;
  /** A stable setter, so the terminal is made one time. */
  onWebglLost: (lost: boolean) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<{ terminal: Terminal; fit: FitAddon } | null>(null);
  const socket = useRef<TerminalSocket | null>(null);
  const [status, setStatus] = useState<TerminalStatus>({ kind: "connecting" });
  // Each Reconnect click opens a new socket.
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const terminal = new Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
      fontSize: 13,
      scrollback: 5000,
      theme: { background: "#1d2329", foreground: "#e9ecef" },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    // Load the WebGL addon before open(): then xterm.js never makes the DOM
    // renderer, and its <style> elements, which the CSP blocks.
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => onWebglLost(true));
      terminal.loadAddon(webgl);
    } catch {
      terminal.dispose();
      onWebglLost(true);
      return;
    }
    terminal.open(element);
    // If the WebGL renderer fails in open(), xterm.js catches the error and
    // uses the DOM renderer, which draws an empty box under the CSP.
    if (element.querySelector(".xterm-rows")) {
      terminal.dispose();
      onWebglLost(true);
      return;
    }
    fit.fit();
    terminal.onData((data) => socket.current?.send(data));
    terminal.onBinary((data) => socket.current?.sendBinary(data));
    terminal.onResize(({ cols, rows }) => socket.current?.resize(cols, rows));
    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(element);
    term.current = { terminal, fit };
    return () => {
      observer.disconnect();
      term.current = null;
      terminal.dispose();
    };
  }, [onWebglLost]);

  useEffect(() => {
    const current = term.current;
    if (!current) return;
    const { terminal, fit } = current;
    if (attempt > 0) terminal.reset();
    fit.fit();
    const open = new TerminalSocket(
      terminalUrl(location, threadId, terminal.cols, terminal.rows),
      { cols: terminal.cols, rows: terminal.rows },
      {
        onData: (bytes) => terminal.write(bytes),
        onStatus: (next) => {
          setStatus(next);
          if (next.kind === "connected") terminal.focus();
        },
      },
    );
    socket.current = open;
    return () => {
      socket.current = null;
      open.close();
    };
  }, [threadId, attempt]);

  return (
    <section className="terminal-tab">
      <StatusBar status={status} onReconnect={() => setAttempt((n) => n + 1)} />
      <div className="terminal-host" ref={host} />
    </section>
  );
}

/** The line above the terminal: why it waits or closed, and Reconnect. */
export function StatusBar({
  status,
  onReconnect,
}: {
  status: TerminalStatus;
  onReconnect: () => void;
}) {
  switch (status.kind) {
    case "connected":
      return null;
    case "connecting":
      return (
        <p className="terminal-status muted" role="status">
          Connecting…
        </p>
      );
    case "waiting":
      return (
        <p className="terminal-status muted" role="status">
          {status.text}
        </p>
      );
    case "closed":
      return (
        <div className="terminal-status closed row" role="alert">
          <span className="grow">{status.text}</span>
          <button type="button" className="small" onClick={onReconnect}>
            Reconnect
          </button>
        </div>
      );
  }
}
