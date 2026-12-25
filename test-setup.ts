import { setDefaultTimeout } from "bun:test";

// The default timeout of each test: 20 s, not the 5 s of bun. Tests near 5 s
// timed out under `bun test --parallel` (#802). A test can still set its own.
// Bun 1.4 does not read `[test] timeout` from bunfig.toml, so the bunfig.toml
// files preload this file.
setDefaultTimeout(20_000);
