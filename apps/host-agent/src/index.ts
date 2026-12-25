import { join } from "node:path";
import { parseArgs } from "node:util";
import { HostAgent } from "./agent.ts";
import {
  HOSTS_CONNECT_PATH,
  keepConnected,
  openWebSocket,
  readHostToken,
} from "./connection.ts";
import { IncusDriver, type IncusDriverOptions } from "./incus.ts";
import { JobStore } from "./job-store.ts";
import {
  DEFAULT_BACKUP_LIMIT_BYTES,
  DEFAULT_STATE_DIR,
  stateBackupDir,
} from "./lifecycle.ts";
import { DEFAULT_BUILD_RESERVE_GIB } from "./template.ts";

export const HOST_AGENT_VERSION = "0.1.0";

const USAGE = `Usage:
  host-agent run --url wss://<control plane>:<HUSK_LISTEN port>${HOSTS_CONNECT_PATH} --host-id <id>
                 --host-token-file <file> [--project <incus project>] [--state-dir <dir>]
                 [--base <base VM>]

The host token file holds the token that hd host add printed, with mode 600.
--base is the stopped base VM that build-template jobs copy (default husk-base).
Environment: HD_CONTROL_PLANE_URL, HD_HOST_ID, HD_HOST_TOKEN_FILE, HD_INCUS_PROJECT, HD_STATE_DIR, HD_BASE_VM,
HD_BACKUP_LIMIT_MIB (the size limit of a stop's backup, 1 to 1024, default 100),
HD_RUNNING_HUSKS (the planned number of husks that run at the same time, 1 to 999999, default no limit),
HD_BUILD_RESERVE_GIB (the disk that the capacity report keeps free for one template build, 0 to 1024 GiB, default ${DEFAULT_BUILD_RESERVE_GIB}).`;

/**
 * Reads HD_BACKUP_LIMIT_MIB as bytes. The upper bound is 1024 because
 * husk/backup.mjs refuses a restore input over 1 GiB, and the host agent and
 * the husk both read the whole file into memory.
 */
export function backupLimitBytes(value: string | undefined): number {
  if (value === undefined || value === "") return DEFAULT_BACKUP_LIMIT_BYTES;
  const mib = /^[1-9][0-9]*$/.test(value) ? Number(value) : Number.NaN;
  if (!(mib >= 1 && mib <= 1024)) {
    throw new Error(
      `HD_BACKUP_LIMIT_MIB must be a whole number from 1 to 1024, not '${value}'.`,
    );
  }
  return mib * 1024 * 1024;
}

/**
 * Reads HD_RUNNING_HUSKS, the planned running count that hd-setup writes
 * (#199, #408). No value means no count, and so no limit.
 */
export function runningHusks(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  if (!/^[1-9][0-9]{0,5}$/.test(value)) {
    throw new Error(
      `HD_RUNNING_HUSKS must be a whole number from 1 to 999999, not '${value}'.`,
    );
  }
  return Number(value);
}

/**
 * Reads HD_BUILD_RESERVE_GIB, the disk in GiB that the capacity report keeps
 * free for one template build (#768). 0 keeps no reserve.
 */
export function buildReserveGiB(value: string | undefined): number {
  if (value === undefined || value === "") return DEFAULT_BUILD_RESERVE_GIB;
  const gib = /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : Number.NaN;
  if (!(gib >= 0 && gib <= 1024)) {
    throw new Error(
      `HD_BUILD_RESERVE_GIB must be a whole number from 0 to 1024, not '${value}'.`,
    );
  }
  return gib;
}

/** The options of the Incus driver from the command line and the environment. */
export function incusDriverOptions(
  project: string,
  base: string | undefined,
  env: Record<string, string | undefined>,
): IncusDriverOptions {
  return {
    project,
    base: base ?? env.HD_BASE_VM,
    buildReserveGiB: buildReserveGiB(env.HD_BUILD_RESERVE_GIB),
  };
}

function fail(message: string): never {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}

async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      url: { type: "string" },
      "host-id": { type: "string" },
      "host-token-file": { type: "string" },
      project: { type: "string" },
      "state-dir": { type: "string" },
      base: { type: "string" },
    },
  });
  const env = process.env;
  const project = values.project ?? env.HD_INCUS_PROJECT ?? "default";
  let options: IncusDriverOptions;
  try {
    options = incusDriverOptions(project, values.base, env);
  } catch (error) {
    fail((error as Error).message);
  }
  const driver = new IncusDriver(options);

  switch (positionals[0]) {
    case "run": {
      const url = values.url ?? env.HD_CONTROL_PLANE_URL;
      const hostId = values["host-id"] ?? env.HD_HOST_ID;
      const tokenFile = values["host-token-file"] ?? env.HD_HOST_TOKEN_FILE;
      if (!url || !hostId || !tokenFile) {
        fail("run needs --url, --host-id, and --host-token-file.");
      }
      let backupLimit: number;
      let running: number | undefined;
      try {
        backupLimit = backupLimitBytes(env.HD_BACKUP_LIMIT_MIB);
        running = runningHusks(env.HD_RUNNING_HUSKS);
      } catch (error) {
        fail((error as Error).message);
      }
      const token = readHostToken(tokenFile);
      const stateDir =
        values["state-dir"] ?? env.HD_STATE_DIR ?? DEFAULT_STATE_DIR;
      const agent = new HostAgent({
        hostId,
        hostAgentVersion: HOST_AGENT_VERSION,
        driver,
        store: new JobStore(join(stateDir, "jobs.json")),
        backupDir: stateBackupDir(stateDir),
        backupLimitBytes: backupLimit,
        runningHusks: running,
      });
      await agent.init();
      const connection = keepConnected(agent, {
        open: () => openWebSocket(url, { token }),
      });
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        process.on(signal, () => {
          connection.stop();
          agent.stop();
        });
      }
      await connection.done;
      agent.stop();
      return;
    }
    default:
      fail(
        positionals[0]
          ? `Unknown command ${positionals[0]}.`
          : "Name a command.",
      );
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
