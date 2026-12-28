// Tests the needrestart config and the restart step of an update (#797,
// #860),
// without needrestart, systemd, or Incus: each test sources hd-setup in bash
// with stubs and with every path in a temporary directory.
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hdSetup = join(import.meta.dir, "hd-setup");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hd-needrestart-"));
  writeFileSync(join(dir, "setup-state"), "");
  mkdirSync(join(dir, "conf.d"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const conf = () => join(dir, "conf.d", "50-holographic-donkey.conf");
const read = (name: string) => {
  try {
    return readFileSync(join(dir, name), "utf8");
  } catch {
    return "";
  }
};

// Runs `body` after hd-setup, with the config in `dir`. systemctl and incus
// record their calls in `calls`. FAIL_READY makes `incus admin waitready`
// fail, and FAIL_RESTART makes `systemctl restart` fail.
function sh(body: string, env: Record<string, string> = {}) {
  const r = Bun.spawnSync(
    [
      "bash",
      "-c",
      `set -euo pipefail
. ${hdSetup}
state_dir=${dir} state=${dir}/setup-state
needrestart_conf=${conf()} needrestart_bin=${dir}/needrestart
calls=${dir}/calls
systemctl() { echo "systemctl $*" >>"$calls"; [[ -z \${FAIL_RESTART:-} ]]; }
incus() { echo "incus $*" >>"$calls"; [[ -z \${FAIL_READY:-} ]]; }
${body}`,
    ],
    { env: { PATH: process.env.PATH ?? "", ...env }, stdin: "ignore" },
  );
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

// A fake `needrestart -b` that prints `out`, as needrestart 3.11 does.
function fakeNeedrestart(out: string, code = 0) {
  const file = join(dir, "needrestart");
  writeFileSync(join(dir, "nr-out"), out);
  writeFileSync(
    file,
    `#!/bin/sh\necho "$*" >>${dir}/nr-args\ncat ${dir}/nr-out\nexit ${code}\n`,
  );
  chmodSync(file, 0o755);
}

// An example output of `needrestart -b` in the format of needrestart 3.11,
// with the units that needrestart restarted on chocolate on 2026-12-25 (TASK
// s7), and some more units.
const LXCFS_NOTE =
  "needrestart: incus-lxcfs.service uses an old library. No update restarts it, because a restart can break /proc in the running containers. A reboot of the host applies the new library.";

const BATCH = `NEEDRESTART-VER: 3.11
NEEDRESTART-KCUR: 6.8.0-90-generic
NEEDRESTART-KEXP: 6.8.0-90-generic
NEEDRESTART-KSTA: 1
NEEDRESTART-SVC: avahi-daemon.service
NEEDRESTART-SVC: hd-auto-update.service
NEEDRESTART-SVC: hd-backup.service
NEEDRESTART-SVC: hd-mdns.service
NEEDRESTART-SVC: hd-portal-mdns.service
NEEDRESTART-SVC: incus-lxcfs.service
NEEDRESTART-SVC: incus.service
NEEDRESTART-SVC: polkit.service
NEEDRESTART-SVC: hd-bad;unit.service
NEEDRESTART-CONT: LXC hd-control
NEEDRESTART-SESS: root @ session #12
`;

test("the config holds incus.service, incus.socket, incus-lxcfs.service, and the hd-* units, a second run changes nothing, and uninstall removes it", () => {
  const first = sh("ensure_needrestart");
  expect(first.code).toBe(0);
  expect(first.out).toContain(`file ${conf()}`);
  const text = readFileSync(conf(), "utf8");
  expect(text).toContain(
    "$nrconf{override_rc}->{qr(^incus\\.service\\z)} = 0;\n",
  );
  expect(text).toContain(
    "$nrconf{override_rc}->{qr(^incus\\.socket\\z)} = 0;\n",
  );
  expect(text).toContain(
    "$nrconf{override_rc}->{qr(^incus-lxcfs\\.service\\z)} = 0;\n",
  );
  expect(text).toContain("$nrconf{override_rc}->{qr(^hd-)} = 0;\n");
  expect(statSync(conf()).mode & 0o777).toBe(0o644);
  expect(read("setup-state")).toBe(`file ${conf()}\n`);

  const second = sh("ensure_needrestart");
  expect(second.code).toBe(0);
  expect(second.out).toBe("");

  // uninstall removes the files in the install state.
  // state_dir is a subdirectory, because uninstall deletes it.
  const r =
    sh(`state_dir=${dir}/state-dir assume_yes=1 purge=1 backups=${dir}/backups key_keep=${dir}/key
id() { echo 0; }; exists() { return 1; }; check_no_open_upgrade() { :; }; take_lock() { :; }
cmd_uninstall`);
  expect(r.code).toBe(0);
  expect(r.out).toContain(`  - file ${conf()}`);
  expect(existsSync(conf())).toBe(false);
  expect(existsSync(join(dir, "conf.d"))).toBe(true);
});

test("without needrestart, so without its conf.d directory, the config is not written", () => {
  rmSync(join(dir, "conf.d"), { recursive: true });
  const r = sh("ensure_needrestart");
  expect(r.code).toBe(0);
  expect(existsSync(join(dir, "conf.d"))).toBe(false);
  expect(read("setup-state")).toBe("");
});

// needrestart reads the file as Perl, as needrestart.conf 3.11 does with
// each file in conf.d, and takes the first regex of
// override_rc in sorted order that matches the unit. This runs the same
// choice on the written file.
test("in Perl, the regexes of the config match exactly the units that held_unit holds", () => {
  expect(sh("ensure_needrestart").code).toBe(0);
  const units = [
    "incus.service",
    "incus.socket",
    "hd-mdns.service",
    "hd-portal-mdns.service",
    "hd-husk-input.service",
    "hd-auto-update.service",
    "incus-lxcfs.service",
    "incus-user.service",
    "incus-lxcfs.service.d",
    "lxcfs.service",
    "incus.service.d",
    "xincus.service",
    "avahi-daemon.service",
    "polkit.service",
    "chd-x.service",
  ];
  const perl = Bun.spawnSync(
    [
      "perl",
      "-e",
      `use strict; our %nrconf = (override_rc => {});
my $fn = shift @ARGV;
eval do { local(@ARGV, $/) = $fn; <> };
die "Error parsing $fn: $@" if $@;
my @keys = sort keys %{$nrconf{override_rc}};
for my $rc (@ARGV) {
  my $restart = 1;
  for my $re (@keys) { next unless $rc =~ /$re/; $restart = $nrconf{override_rc}->{$re}; last; }
  print "$rc ", ($restart ? "restart" : "held"), "\\n";
}`,
      conf(),
      ...units,
    ],
    { env: { PATH: process.env.PATH ?? "" } },
  );
  expect(perl.stderr.toString()).toBe("");
  expect(perl.exitCode).toBe(0);
  const bash = sh(
    `for u in ${units.join(" ")}; do if held_unit "$u"; then echo "$u held"; else echo "$u restart"; fi; done`,
  );
  expect(perl.stdout.toString()).toBe(bash.out);
  expect(bash.out).toBe(
    `${units.map((u, i) => `${u} ${i < 7 ? "held" : "restart"}`).join("\n")}\n`,
  );
});

test("from a fixed needrestart -b output, the update restarts incus first, then the hd-* units, but not itself, the backup, or incus-lxcfs", () => {
  writeFileSync(join(dir, "batch"), BATCH);
  const out = sh(`held_restarts "$(cat ${dir}/batch)"`);
  expect(out.code).toBe(0);
  expect(out.out).toBe(
    "incus.service\nhd-mdns.service\nhd-portal-mdns.service\n",
  );

  writeFileSync(
    join(dir, "batch"),
    "NEEDRESTART-SVC: hd-mdns.service\nNEEDRESTART-SVC: incus-lxcfs.service\nNEEDRESTART-SVC: incus.service\nNEEDRESTART-SVC: incus.socket\n",
  );
  expect(sh(`held_restarts "$(cat ${dir}/batch)"`).out).toBe(
    "incus.socket\nincus.service\nhd-mdns.service\n",
  );
  // incus-lxcfs alone: no line, because only a reboot restarts it.
  writeFileSync(join(dir, "batch"), "NEEDRESTART-SVC: incus-lxcfs.service\n");
  expect(sh(`held_restarts "$(cat ${dir}/batch)"`).out).toBe("");
  // Nothing held, or nothing at all: no line.
  writeFileSync(
    join(dir, "batch"),
    "NEEDRESTART-VER: 3.6\nNEEDRESTART-SVC: avahi-daemon.service\nNEEDRESTART-SVC: hd-auto-update.service\n",
  );
  expect(sh(`held_restarts "$(cat ${dir}/batch)"`).out).toBe("");
  expect(sh(`held_restarts ""`).out).toBe("");
});

test("restart_held_units restarts and logs each unit, then waits for incusd", () => {
  fakeNeedrestart(BATCH);
  const r = sh("restart_held_units");
  expect(r.code).toBe(0);
  expect(read("nr-args")).toBe("-b\n");
  expect(read("calls")).toBe(
    "systemctl restart incus.service\nsystemctl restart hd-mdns.service\nsystemctl restart hd-portal-mdns.service\nincus admin waitready --timeout=60\n",
  );
  expect(r.out).toContain(
    "Restart incus.service: needrestart says that it uses an old library.",
  );
  expect(r.out).toContain(
    "Restart hd-portal-mdns.service: needrestart says that it uses an old library.",
  );
  expect(r.out).toContain(LXCFS_NOTE);
  expect(r.out).not.toContain("Restart incus-lxcfs");
});

test("restart_held_units does not wait for incusd when only hd-* units restart", () => {
  fakeNeedrestart("NEEDRESTART-SVC: hd-mdns.service\n");
  expect(sh("restart_held_units").code).toBe(0);
  expect(read("calls")).toBe("systemctl restart hd-mdns.service\n");
});

test("restart_held_units does not restart incus-lxcfs.service when needrestart lists it, and says that a reboot applies the new library", () => {
  fakeNeedrestart("NEEDRESTART-SVC: incus-lxcfs.service\n");
  const r = sh("restart_held_units");
  expect(r.code).toBe(0);
  expect(read("calls")).toBe("");
  expect(r.out).toContain(LXCFS_NOTE);
  expect(r.out).toContain(
    "needrestart: no unit that the update restarts uses an old library.",
  );
});

// cmd_status with stubs for Incus and the settings, as in hd-setup.test.ts.
const status = () => {
  writeFileSync(join(dir, "setup-state"), "set ROLE=host\n");
  return sh(`exists() { return 1; }
repo_settings() { :; }; gate_settings() { :; }; auto_status() { echo "auto status"; }
cmd_status`);
};

test("status shows a line when needrestart lists incus-lxcfs.service, and no line when it does not, fails, or is not installed", () => {
  const none = status();
  expect(none.code).toBe(0);
  expect(none.out).toContain("Husk kind: vm");
  expect(none.out).not.toContain("incus-lxcfs");

  fakeNeedrestart(BATCH);
  const held = status();
  expect(held.code).toBe(0);
  expect(held.out).toContain(`${LXCFS_NOTE}\n`);
  expect(read("nr-args")).toBe("-b\n");
  // status restarts nothing.
  expect(read("calls")).not.toContain("systemctl restart");

  fakeNeedrestart("NEEDRESTART-SVC: incus.service\n");
  expect(status().out).not.toContain("incus-lxcfs");
  // A failed needrestart -b does not stop status: the steps after it run.
  fakeNeedrestart("NEEDRESTART-SVC: incus-lxcfs.service\n", 1);
  const failed = status();
  expect(failed.code).toBe(0);
  expect(failed.out).not.toContain("incus-lxcfs");
  expect(failed.out).toEndWith("auto status\n");
});

test("restart_held_units fails when incusd does not answer after its restart", () => {
  fakeNeedrestart("NEEDRESTART-SVC: incus.service\n");
  const r = sh("if restart_held_units; then echo ok; else echo failed; fi", {
    FAIL_READY: "1",
  });
  expect(r.out).toContain(
    "incusd does not answer 60 seconds after its restart.",
  );
  expect(r.out).toEndWith("failed\n");
});

test("restart_held_units warns when a restart of an hd-* unit fails, and goes on", () => {
  fakeNeedrestart(
    "NEEDRESTART-SVC: hd-mdns.service\nNEEDRESTART-SVC: hd-portal-mdns.service\n",
  );
  const r = sh("restart_held_units", { FAIL_RESTART: "1" });
  expect(r.code).toBe(0);
  expect(r.out).toContain("Warning: cannot restart hd-mdns.service.");
  expect(read("calls")).toBe(
    "systemctl restart hd-mdns.service\nsystemctl restart hd-portal-mdns.service\n",
  );
});

test("restart_held_units restarts nothing without needrestart, with no held unit, or when needrestart fails", () => {
  expect(sh("restart_held_units").code).toBe(0);
  fakeNeedrestart("NEEDRESTART-SVC: avahi-daemon.service\n");
  const none = sh("restart_held_units");
  expect(none.code).toBe(0);
  expect(none.out).toContain(
    "no unit that the update restarts uses an old library",
  );
  fakeNeedrestart("NEEDRESTART-SVC: incus.service\n", 1);
  const failed = sh("restart_held_units");
  expect(failed.code).toBe(0);
  expect(failed.out).toContain("Warning: needrestart -b failed");
  expect(read("calls")).toBe("");
});

test("update writes the config and restarts the held units, but not incus-lxcfs, before it updates a container, and stops if incusd does not answer", () => {
  fakeNeedrestart(
    "NEEDRESTART-SVC: incus-lxcfs.service\nNEEDRESTART-SVC: incus.service\n",
  );
  const update = (env: Record<string, string> = {}) =>
    sh(
      `backup_limit_mib='' commit='' branch=main deploy=${dir}/deploy
id() { echo 0; }
setting() { echo control; }
take_lock() { :; }
repo_settings() { :; }
ensure_base_vm() { :; }
unset_husk_cpu() { :; }
step() { echo "step $*" >>"$calls"; exit 0; }
cmd_update`,
      env,
    );
  const ok = update();
  expect(ok.code).toBe(0);
  expect(ok.out).toContain(LXCFS_NOTE);
  expect(existsSync(conf())).toBe(true);
  expect(read("calls")).toBe(
    "systemctl restart incus.service\nincus admin waitready --timeout=60\nstep Update hd-control\n",
  );

  rmSync(join(dir, "calls"));
  const failed = update({ FAIL_READY: "1" });
  expect(failed.code).toBe(1);
  expect(failed.out).toContain(
    "incusd does not answer after its restart for a new library. No container was updated.",
  );
  expect(read("calls")).not.toContain("step");
});
