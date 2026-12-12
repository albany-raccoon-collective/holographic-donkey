import { main, UsageError } from "./hd-services.ts";

// The entry point of the hd-services script. hd-services.ts holds the logic,
// so tests can import it without running a command.

if (process.getuid?.() === 0) {
  console.error("Run hd-services as husk, not as root.");
  process.exit(2);
}
// Claude Code and `incus exec` do not set it, and systemctl --user needs it.
process.env.XDG_RUNTIME_DIR ||= `/run/user/${process.getuid?.()}`;
main(process.argv.slice(2)).catch((error) => {
  console.error(
    `hd-services: ${error instanceof Error ? error.message : error}`,
  );
  process.exit(error instanceof UsageError ? 2 : 1);
});
