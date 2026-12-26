import { beforeEach, describe, expect, test } from "bun:test";
import { useState } from "react";
import { PICKER_LIMIT, SearchPicker } from "./SearchPicker.tsx";
import { render, resetNetwork, setupDom, step, typeInto } from "./test-dom.tsx";

setupDom();
beforeEach(() => {
  resetNetwork();
});

type Item = { id: string; title: string; repo: string };
const item = (id: string, title: string, repo = "alice-kim/notes"): Item => ({
  id,
  title,
  repo,
});
const few = [
  item("thread-1", "Orchestrator"),
  item("thread-2", "Smoke test", "ceceradio/holographic-donkey"),
  item("thread-3", "Fix the CI cache"),
];

/** The chosen IDs after each change, and the number of form submits. */
let changes: string[][] = [];
let submits = 0;

function Harness({
  items,
  initial = [],
}: {
  items: Item[];
  initial?: string[];
}) {
  const [chosen, setChosen] = useState(initial);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submits++;
      }}
    >
      <SearchPicker
        label="Search threads"
        items={items}
        chosen={chosen}
        onChange={(next) => {
          changes.push(next);
          setChosen(next);
        }}
        idOf={(i) => i.id}
        nameOf={(i) => i.title}
        searchText={(i) => [i.title, i.repo, i.id]}
        describe={(i) => `${i.title} · ${i.repo}`}
        noneChosen="Nothing chosen."
        unknownLabel={(id) => `Unknown ${id}`}
      />
      <button type="submit">Save</button>
    </form>
  );
}

beforeEach(() => {
  changes = [];
  submits = 0;
});

async function open(items: Item[], initial?: string[]) {
  const page = await render(<Harness items={items} initial={initial} />);
  const input = page.querySelector<HTMLInputElement>('[role="combobox"]');
  if (!input) throw new Error("no combobox");
  await step(() => input.focus());
  return { page, input };
}
const options = (page: Element) =>
  [...page.querySelectorAll('[role="option"]')].map((o) => o.textContent);
const chosenRows = (page: Element) =>
  [...page.querySelectorAll(".picker-chosen li .grow")].map(
    (row) => row.textContent,
  );
/** Presses `name` in the field, and returns true if the page took the default. */
async function key(input: HTMLInputElement, name: string) {
  const event = new KeyboardEvent("keydown", {
    key: name,
    bubbles: true,
    cancelable: true,
  });
  await step(() => {
    input.dispatchEvent(event);
  });
  return event.defaultPrevented;
}
const activeOption = (page: Element, input: HTMLInputElement) => {
  const id = input.getAttribute("aria-activedescendant");
  return id ? page.querySelector(`[id="${id}"]`)?.textContent : undefined;
};

describe("SearchPicker (#884)", () => {
  test("the field is an ARIA combobox that controls a listbox of options", async () => {
    const { page, input } = await open(few);
    expect(input.getAttribute("aria-label")).toBe("Search threads");
    expect(input.getAttribute("aria-expanded")).toBe("true");
    const listId = input.getAttribute("aria-controls");
    const list = page.querySelector(`[id="${listId}"]`);
    expect(list?.getAttribute("role")).toBe("listbox");
    expect(list?.querySelectorAll('[role="option"]')).toHaveLength(3);
    expect(
      [...page.querySelectorAll('[role="option"]')].map((o) =>
        o.getAttribute("aria-selected"),
      ),
    ).toEqual(["true", "false", "false"]);
    expect(activeOption(page, input)).toBe("Orchestrator · alice-kim/notes");
    expect(page.textContent).toContain("Nothing chosen.");
  });

  test("typing filters by title, repo, or ID, with no case", async () => {
    const { page, input } = await open(few);
    await step(() => typeInto(input, "SMOKE"));
    expect(options(page)).toEqual([
      "Smoke test · ceceradio/holographic-donkey",
    ]);
    await step(() => typeInto(input, "Alice-Kim"));
    expect(options(page)).toEqual([
      "Orchestrator · alice-kim/notes",
      "Fix the CI cache · alice-kim/notes",
    ]);
    await step(() => typeInto(input, "thread-3"));
    expect(options(page)).toEqual(["Fix the CI cache · alice-kim/notes"]);
    await step(() => typeInto(input, "nothing like it"));
    expect(options(page)).toEqual([]);
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(page.textContent).toContain("No matches.");
  });

  test("a chosen item is not an option", async () => {
    const { page } = await open(few, ["thread-2"]);
    expect(options(page)).toEqual([
      "Orchestrator · alice-kim/notes",
      "Fix the CI cache · alice-kim/notes",
    ]);
    expect(chosenRows(page)).toEqual([
      "Smoke test · ceceradio/holographic-donkey",
    ]);
  });

  test(`it shows at most ${PICKER_LIMIT} options, in item order, and says how many more`, async () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      item(`thread-${i}`, `Thread ${i}`),
    );
    const { page, input } = await open(many);
    expect(options(page)).toHaveLength(PICKER_LIMIT);
    expect(options(page)[0]).toBe("Thread 0 · alice-kim/notes");
    expect(options(page)[19]).toBe("Thread 19 · alice-kim/notes");
    expect(page.textContent).toContain("5 more: type more to narrow");
    // A narrower search has no "more" line.
    await step(() => typeInto(input, "Thread 1"));
    expect(options(page)).toHaveLength(11);
    expect(page.textContent).not.toContain("more: type more");
  });

  test("a click adds an option, then the field clears and keeps the focus", async () => {
    const { page, input } = await open(few);
    await step(() => typeInto(input, "smoke"));
    const option = page.querySelector<HTMLElement>('[role="option"]');
    // A press on an option does not take the focus from the field.
    const down = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    });
    option?.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    await step(() => option?.click());
    expect(changes).toEqual([["thread-2"]]);
    expect(chosenRows(page)).toEqual([
      "Smoke test · ceceradio/holographic-donkey",
    ]);
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(options(page)).toEqual([
      "Orchestrator · alice-kim/notes",
      "Fix the CI cache · alice-kim/notes",
    ]);
  });

  test("Down and Up move the active option, and Enter adds it without a submit", async () => {
    const { page, input } = await open(few);
    await key(input, "ArrowDown");
    expect(activeOption(page, input)).toBe(
      "Smoke test · ceceradio/holographic-donkey",
    );
    await key(input, "ArrowDown");
    await key(input, "ArrowDown");
    // The last option stays active.
    expect(activeOption(page, input)).toBe(
      "Fix the CI cache · alice-kim/notes",
    );
    await key(input, "ArrowUp");
    expect(activeOption(page, input)).toBe(
      "Smoke test · ceceradio/holographic-donkey",
    );
    // Enter never submits the form, as a browser does for a text field.
    expect(await key(input, "Enter")).toBe(true);
    expect(changes).toEqual([["thread-2"]]);
    expect(submits).toBe(0);
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    // The active option goes back to the first one.
    expect(activeOption(page, input)).toBe("Orchestrator · alice-kim/notes");
  });

  test("typing makes the first match active, and Enter adds it", async () => {
    const { page, input } = await open(few);
    await key(input, "ArrowDown");
    await step(() => typeInto(input, "alice"));
    expect(activeOption(page, input)).toBe("Orchestrator · alice-kim/notes");
    await key(input, "Enter");
    expect(changes).toEqual([["thread-1"]]);
  });

  test("Escape closes the list, and Down opens it again", async () => {
    const { page, input } = await open(few);
    await key(input, "Escape");
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
    expect(options(page)).toEqual([]);
    // Enter with a closed list adds nothing and does not submit.
    // Enter never submits the form, as a browser does for a text field.
    expect(await key(input, "Enter")).toBe(true);
    expect(changes).toEqual([]);
    expect(submits).toBe(0);
    await key(input, "ArrowDown");
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(options(page)).toHaveLength(3);
  });

  test("the list closes when the field loses the focus", async () => {
    const { page, input } = await open(few);
    await step(() => input.blur());
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(options(page)).toEqual([]);
  });

  test("Remove drops a chosen item, which is an option again", async () => {
    const { page } = await open(few, ["thread-1", "thread-gone", "thread-3"]);
    expect(chosenRows(page)).toEqual([
      "Orchestrator · alice-kim/notes",
      "Unknown thread-gone",
      "Fix the CI cache · alice-kim/notes",
    ]);
    const remove = page.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove Orchestrator"]',
    );
    await step(() => remove?.click());
    expect(changes).toEqual([["thread-gone", "thread-3"]]);
    expect(options(page)).toContain("Orchestrator · alice-kim/notes");
    // An unknown ID can be removed too.
    const unknown = page.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove thread-gone"]',
    );
    await step(() => unknown?.click());
    expect(changes.at(-1)).toEqual(["thread-3"]);
  });
});
