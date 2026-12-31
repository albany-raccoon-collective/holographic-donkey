import { FakeNotion } from "./fake-notion.ts";

// A fake Amp for the Amp connect tests (#979). It is the fake Notion with
// Amp's OAuth rules: no dynamic client registration, a CIMD client, `iss` in
// each callback, and an authorize request that Amp refuses before the
// sign-in when its client ID, redirect URI, or scope is not right. It never
// calls the real Amp. Every token holds `test-token-not-real`.

/** The CIMD document URL of the tests: a fake that is never fetched. */
export const TEST_CLIENT_ID_URL =
  "https://cimd.example/holographic-donkey/oauth/hd-oauth-client.json";

export class FakeAmp extends FakeNotion {
  protected override readonly kind = "amp";
  protected override readonly dcr = false;
  override cimd = true;
  /** The three tools of the Amp tool list read on 2026-12-31 (#1022). */
  protected override readonly tools = ["orbs", "puck", "new_puck_conversation"];

  constructor(
    /** The `client_id` that the fake accepts. */
    readonly clientIdUrl: string,
    /** The `redirect_uris` of the CIMD document. */
    readonly redirectUris: string[],
  ) {
    super();
  }

  protected override checkAuthorize(q: URLSearchParams): void {
    if (q.get("client_id") !== this.clientIdUrl)
      throw new Error("invalid_client");
    if (!this.redirectUris.includes(q.get("redirect_uri") ?? ""))
      throw new Error("invalid_redirect_uri");
    const scopes = (q.get("scope") ?? "").split(" ");
    if (!scopes.includes("openid") || !scopes.includes("offline_access"))
      throw new Error("invalid_scope");
    if (!q.get("state") || !q.get("resource"))
      throw new Error("invalid_request");
  }
}
