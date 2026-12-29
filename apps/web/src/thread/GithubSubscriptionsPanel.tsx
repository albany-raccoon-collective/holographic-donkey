import {
  api,
  type GithubEventKind,
  type GithubSubscription,
  type GithubSubscriptionFilter,
  type GithubSubscriptionListResponse,
  type User,
} from "../api.ts";
import { ErrorText, formatTime, useAction, useLoad } from "../ui.tsx";

const kindLabel: Record<GithubEventKind, string> = {
  "issue.opened": "Issue opened",
  "issue.closed": "Issue closed",
  "issue.comment": "Issue or PR comment",
  "pr.opened": "PR opened",
  "pr.closed": "PR closed",
  "pr.merged": "PR merged",
  "pr.review": "PR review",
  "pr.review_comment": "PR review comment",
  "ci.completed": "CI result",
  "pr.pushed": "PR pushed",
  "deploy.waiting": "Deploy waiting",
  "deploy.completed": "Deploy result",
  "status.changed": "Commit status",
};

/** The label of an event kind. A kind this UI does not know shows as it is. */
export function eventKindLabel(kind: string): string {
  return kindLabel[kind as GithubEventKind] ?? kind;
}

function filterText(filter: GithubSubscriptionFilter): string {
  switch (filter.type) {
    case "number":
      return `Issue or PR #${filter.number}`;
    case "branch":
      return `Branch ${filter.branch}`;
    default:
      return "All of the repo";
  }
}

/**
 * The thread's active GitHub subscriptions (#580). Each matching event of the
 * project repo comes to the thread as a message from the subscriber. Any
 * member can remove a subscription. Agents and MCP clients make them, so the
 * panel has no form to add one.
 *
 * The branch in a filter comes from the subscriber, so it shows only as text.
 */
export function GithubSubscriptionsPanel({
  threadId,
  members,
  me,
}: {
  threadId: string;
  members: User[];
  me: User;
}) {
  const base = `/api/threads/${encodeURIComponent(threadId)}/github-subscriptions`;
  const loaded = useLoad(
    () => api.get<GithubSubscriptionListResponse>(base),
    [base],
  );
  const action = useAction();
  const subscriptions = loaded.data?.subscriptions ?? [];
  const names = new Map(members.map((m) => [m.id, m.displayName]));
  const subscriber = (id: string) =>
    id === me.id ? "you" : (names.get(id) ?? "a former member");

  // As in the Portals panel, the list loads again after a failed removal too.
  // Every member and the server can end a subscription, so a failure, such as
  // one that another member removed, means that the list is out of date.
  const remove = (subscription: GithubSubscription) =>
    action.run(async () => {
      try {
        await api.delete(`${base}/${encodeURIComponent(subscription.id)}`);
      } finally {
        loaded.reload();
      }
    });

  return (
    // An agent can subscribe at any time, so the list loads again on each open.
    <details
      className="panel github-subscriptions"
      onToggle={(event) => {
        if (event.currentTarget.open) loaded.reload();
      }}
    >
      <summary>
        GitHub subscriptions ({loaded.data ? subscriptions.length : "…"})
      </summary>
      <p className="muted small">
        The server sends the matching GitHub events of this repo to the thread
        as a message. The subscriber is the sender, and the turn is billed to
        them. Agents and MCP clients make subscriptions.
      </p>
      {loaded.data && subscriptions.length === 0 && (
        <p className="muted">This thread has no GitHub subscriptions.</p>
      )}
      <ul className="list">
        {subscriptions.map((subscription) => (
          <li key={subscription.id} data-subscription-id={subscription.id}>
            <div className="grow">
              <div className="subscription-kinds">
                {subscription.kinds.map(eventKindLabel).join(", ")}
              </div>
              <div className="subscription-filter">
                {filterText(subscription.filter)}
                {subscription.includeOutsideAuthors &&
                  " · also from outside authors"}
              </div>
              <div className="muted">
                Subscribed by {subscriber(subscription.subscriberUserId)} · ends
                on {formatTime(subscription.expiresAt)}
              </div>
            </div>
            <button
              type="button"
              className="danger small"
              disabled={action.busy}
              onClick={() => remove(subscription)}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
      <ErrorText error={loaded.error ?? action.error} />
    </details>
  );
}
