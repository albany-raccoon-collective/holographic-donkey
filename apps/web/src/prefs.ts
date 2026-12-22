/**
 * UI preferences that last across reloads, such as which sidebar groups are
 * collapsed (#609). This is the only file that may use `localStorage`: it
 * holds layout choices only, never tokens or session data.
 * Values are JSON. A missing value, a value that does not parse, or a value
 * that `valid` refuses gives the fallback.
 */
export function readPref<T>(
  key: string,
  fallback: T,
  valid: (value: unknown) => value is T,
): T {
  try {
    const text = storage()?.getItem(prefKey(key));
    if (text == null) return fallback;
    const value: unknown = JSON.parse(text);
    return valid(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

/** Stores a preference. If storage is full or off, the choice lasts only for this page. */
export function writePref(key: string, value: unknown) {
  try {
    storage()?.setItem(prefKey(key), JSON.stringify(value));
  } catch {
    // Private mode or a full quota: keep the choice in memory only.
  }
}

export const prefKey = (key: string) => `hd.prefs.${key}`;

/** The browser's storage, or undefined where there is none. Tests use it to store raw values. */
export const storage = (): Storage | undefined => globalThis.localStorage;
