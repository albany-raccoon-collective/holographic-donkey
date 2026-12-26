import {
  type KeyboardEvent,
  type ReactNode,
  useId,
  useRef,
  useState,
} from "react";

/** The most options that the list shows at one time (#884). */
export const PICKER_LIMIT = 20;

/**
 * A search field that adds items to a chosen list (#884): an ARIA combobox
 * with a listbox of options. The field filters `items` by `searchText`, with a
 * case-insensitive substring match, and hides the chosen items. The list shows
 * at most `PICKER_LIMIT` options, in the order of `items`.
 *
 * Up and Down move the active option, Enter adds it, and Escape closes the
 * list. A click adds an option too. After an add, the field clears and keeps
 * the focus. The chosen list shows above the field, each item with a Remove
 * button. An ID in `chosen` that is not in `items` shows as `unknownLabel`, so
 * that the user can still remove it; its Remove button is named by the ID.
 */
export function SearchPicker<T>({
  label,
  placeholder,
  items,
  chosen,
  onChange,
  idOf,
  nameOf,
  searchText,
  describe,
  noneChosen,
  unknownLabel,
}: {
  /** The accessible name of the search field. */
  label: string;
  /** The hint in the empty search field. */
  placeholder?: string;
  /** All the choices, in the order of the options. */
  items: T[];
  /** The IDs of the chosen items, in the order of the chosen list. */
  chosen: string[];
  onChange: (chosen: string[]) => void;
  idOf: (item: T) => string;
  /** A short name, for the Remove button's accessible name. */
  nameOf: (item: T) => string;
  /** The texts that the search matches. */
  searchText: (item: T) => string[];
  /** The content of an option and of a chosen row. */
  describe: (item: T) => ReactNode;
  /**
   * The text when nothing is chosen, or undefined for none, such as when the
   * page shows its own empty state.
   */
  noneChosen?: string;
  /** The content of a chosen row whose ID is not in `items`. */
  unknownLabel: (id: string) => ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();

  const needle = query.trim().toLowerCase();
  const matches = items.filter(
    (item) =>
      !chosen.includes(idOf(item)) &&
      searchText(item).some((text) => text.toLowerCase().includes(needle)),
  );
  const options = matches.slice(0, PICKER_LIMIT);
  const more = matches.length - options.length;
  const shown = open && options.length > 0;
  const at = Math.min(active, options.length - 1);
  const optionId = (i: number) => `${listId}-option-${i}`;

  const add = (item: T) => {
    onChange([...chosen, idOf(item)]);
    setQuery("");
    setActive(0);
    input.current?.focus();
  };
  const remove = (id: string) => onChange(chosen.filter((c) => c !== id));

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive(Math.max(0, Math.min(options.length - 1, at + step)));
    } else if (event.key === "Enter") {
      // Enter in the field never submits the form.
      event.preventDefault();
      const option = options[at];
      if (shown && option !== undefined) add(option);
    } else if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        setOpen(false);
      }
    }
  };

  const byId = new Map(items.map((item) => [idOf(item), item]));
  return (
    <div className="picker">
      {chosen.length === 0 ? (
        noneChosen !== undefined && <p className="muted small">{noneChosen}</p>
      ) : (
        <ul className="picker-chosen">
          {chosen.map((id) => {
            const item = byId.get(id);
            return (
              <li key={id} className="picker-row">
                <span className="grow">
                  {item === undefined ? unknownLabel(id) : describe(item)}
                </span>
                <button
                  type="button"
                  className="small"
                  aria-label={`Remove ${item === undefined ? id : nameOf(item)}`}
                  onClick={() => remove(id)}
                >
                  Remove
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <input
        ref={input}
        type="text"
        role="combobox"
        aria-label={label}
        aria-autocomplete="list"
        aria-expanded={shown}
        aria-controls={listId}
        aria-activedescendant={shown ? optionId(at) : undefined}
        autoComplete="off"
        placeholder={placeholder}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setActive(0);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
      />
      <div
        id={listId}
        role="listbox"
        aria-label={label}
        className="picker-options"
        hidden={!shown}
      >
        {shown &&
          options.map((item, i) => (
            // The combobox field handles the keyboard, with aria-activedescendant.
            // biome-ignore lint/a11y/useKeyWithClickEvents: the field's onKeyDown adds the active option.
            <div
              key={idOf(item)}
              id={optionId(i)}
              role="option"
              tabIndex={-1}
              aria-selected={i === at}
              className={i === at ? "active" : undefined}
              // Keep the focus in the field.
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActive(i)}
              onClick={() => add(item)}
            >
              {describe(item)}
            </div>
          ))}
      </div>
      {shown && more > 0 && (
        <p className="muted small">{more} more: type more to narrow</p>
      )}
      {open && needle !== "" && matches.length === 0 && (
        <p className="muted small">No matches.</p>
      )}
    </div>
  );
}
