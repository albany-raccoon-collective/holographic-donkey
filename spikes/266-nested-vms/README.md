# Nested VMs spike

Scripts and results for [#266](https://github.com/albany-raccoon-collective/holographic-donkey/issues/266): can a husk-sized Incus VM run Incus and a nested VM?

**Answer: yes.** A 2 CPU, 4 GiB, 20 GiB Ubuntu 24.04 VM on chocolate has nested KVM, runs Incus, and boots a nested 1 GiB VM in about 27 s.
A `husk-base` build and one 1 GiB test husk fit in 4 GiB together, with about 0.9 GiB free at the peak and no OOM kill.

## Scripts

They run from an orb on the `chocolate-incus` provider, against the `orb-vms` project, as in the root [AGENTS.md](../../AGENTS.md#incus-in-orbs).
Run them from the repo root, in this order:

| Script | What it does |
| --- | --- |
| `setup-outer.sh` | Launches `hd266-outer` (2 CPU, 4 GiB, 20 GiB), prints its nested KVM facts, installs Incus from Zabbly stable with `deploy/lib.sh`, runs `incus admin init --minimal` (dir storage), installs Bun, and copies this checkout to `/root/repo`. |
| `measure-boot.sh nested\|direct [count]` | Boots a 1 CPU, 1 GiB VM `count` times with `boot-loop.sh`: nested in the outer VM, or direct in `orb-vms` as the control. |
| `fit.sh` | Starts a 1 GiB test VM in the outer VM, runs `husk/build-base.sh` there against the nested Incus, then boots a 1 GiB husk copied from the new `husk-base`. It samples memory each 2 s. |
| `cleanup.sh` | Deletes the outer VM, the `hd266-direct-<n>` control VMs, and the `hd266-ubuntu-2404-vm` image alias. |

The raw output of the runs that the tables below use is in [`results/`](results/).
In `measure-boot-nested-3.txt`, the host memory sampler failed ("User does not have permission"), because that run was before a fix to the query. The boot table of that run is complete.
The fit run between `fit-1.txt` and `fit-2.txt` stopped at once, because `husk-base` from run 1 still existed. Now `fit.sh` deletes it first.

## Environment

Measured on 2026-12-19.

- Host: chocolate, AMD Ryzen 9 7940HS, Incus 7.7 (`incus version` from the orb).
- Outer VM: `images:ubuntu/24.04` (build 20261218_07:42), kernel 6.8.0-155-generic, 3843 MiB total in `free -m`.
- Nested Incus: 7.8 (`1:7.8-ubuntu24.04-202612181622` from Zabbly stable), dir storage, `incusbr0` bridge.
- Other orbs share chocolate, so the host load was not under control. The timings can change with the load.

## Nested KVM is on

In the outer VM:

```text
model name : AMD Ryzen 9 7940HS w/ Radeon 780M Graphics
cpu flags: svm
crw-rw---- 1 root kvm 10, 232 /dev/kvm
kvm_amd               212992  0
kvm_amd nested=1
```

KVM gives a guest the `svm` flag only if the host's `kvm_amd` has `nested=1`.
The kernel default for `kvm_amd.nested` is 1 ([kernel parameters](https://docs.kernel.org/admin-guide/kernel-parameters.html), [nested guests](https://docs.kernel.org/virt/kvm/x86/running-nested-guests.html)).
I did not read `/sys/module/kvm_amd/parameters/nested` on the host, because the orb has no host shell.

## A nested 1 GiB VM boots in about 27 s

`measure-boot.sh`, a 1 CPU, 1 GiB `ubuntu/24.04` VM, seconds from the start of `incus launch`.
"Agent" is the first `incus exec` that works. Memory is 20 s after `systemctl is-system-running --wait`.

| | Runs | `incus launch` returns | Agent: min / median / max | Guest used / available | QEMU RSS in the outer VM |
| --- | --- | --- | --- | --- | --- |
| Nested | 8 | 4.5 to 6.0 s | 24.4 / 26.9 / 31.8 s | 197 to 217 / 611 to 631 MiB | 390 to 410 MiB |
| Direct (control) | 5 | 0.5 to 1.0 s | 10.4 / 11.0 / 13.1 s | 201 to 203 / 620 to 622 MiB | not visible from the orb |

The 8 nested runs are a first run of 3 and a second run of 5.
A nested boot takes about 2.5 times as long as a direct boot.
The guest uses the same memory in both cases.

The outer VM with Incus running and no nested VM used 456 to 473 MiB (`free -m`, "used").
Each idle nested 1 GiB VM added about 400 MiB of QEMU RSS in the outer VM.

The host's `memory.usage` for the outer VM went up to 3649 MiB during the boots.
Incus gets this value from the guest, and it counts the page cache, so it is not the host's real cost.
The restricted client cannot read the QEMU RSS on the host.

## husk-base build plus one 1 GiB test husk fit in 4 GiB

`fit.sh`, run 2 times. The build is the real `husk/build-base.sh`: a nested 2 CPU, 2 GiB, 10 GiB VM with apt, Node 22, gh, and Claude Code 2.1.337.
A 1 CPU, 1 GiB test VM ran during the whole build.

| | Run 1 | Run 2 |
| --- | --- | --- |
| Build result and time | exit 0, 138.3 s | exit 0, 129.3 s |
| Outer VM "used", max (of 3843 MiB) | 2925 MiB | 2974 MiB |
| Outer VM "available", min | 918 MiB | 868 MiB |
| OOM kills in the outer VM (`dmesg`) | none | none |
| Test VM after the build: used / available | 195 / 632 MiB | 205 / 623 MiB |
| 1 GiB husk from `husk-base`: copy, start to agent | 5.2 s, 20.0 s | 10.6 s, 19.2 s |
| Outer disk used, storage pool | 5.0 of 20 GiB, 2.6 GiB | 5.0 of 20 GiB, 2.5 GiB |

The husk from `husk-base` ran `claude --version` (2.1.337).
An estimate of the peak, from the boot numbers above: about 470 MiB for the outer VM, about 400 MiB for the test VM, and the remainder, about 2.1 GiB, for the build VM.
The margin of about 0.9 GiB is 22 % of the outer VM.

## The full test:incus suite needs more than 4 GiB

I did not run `bun run test:incus` in the outer VM.
Most of its husks are 1 GiB, as this spike assumed.
But two parts need more memory than a 4 GiB husk has:

- Template builds use `SETUP_SIZE`, 2 CPU and 4 GiB ([template.ts](../../apps/host-agent/src/template.ts)).
- The memory reclaim test spawns a 4 GiB husk ([TESTS.md](../../apps/host-agent/TESTS.md#memory-reclaim)).

The build issue must make these sizes smaller in a nested test run, or give such projects a larger husk.

## Security: nested KVM is on in the outer VM, and likely on for all VMs on chocolate

The outer VM has nested KVM, so the host's `kvm_amd` has `nested=1` now.
I did not read the host's parameter. Because `nested=1` is the kernel default and the parameter applies to the whole host module, the other VMs on chocolate very likely have it too.
If a host has it off, `options kvm_amd nested=1` (or `kvm_intel` on Intel) in `/etc/modprobe.d/kvm.conf` turns it on, after a reload of the module with all VMs stopped ([Ubuntu docs](https://ubuntu.com/os/docs/latest/how-to/virtualization/virtual-machines/enable-nested-virtualization)).

The risk is the nested SVM code in the host kernel. Earlier bugs there let a guest that runs a nested guest read or write host memory ([CVE-2021-3653](https://nvd.nist.gov/vuln/detail/cve-2021-3653), CVE-2021-3656) or get past access control on host MSRs ([CVE-2021-29657](https://www.cve.org/CVERecord?id=CVE-2021-29657)).
Kernels 5.14 and later have fixes for all three, and [Ubuntu 24.04 is not affected](https://ubuntu.com/security/CVE-2021-3653) by CVE-2021-3653. The risk is new bugs of the same kind.
`kvm_amd nested=0` on the host removes this risk, and it also stops this feature.
Orbs reach the host's Incus through its API and do not need nested KVM, so `nested=0` does not stop their test VMs.

Today, the `husk` user has no sudo and is not in the `kvm` group, so the agent cannot use `/dev/kvm`.
But root in a husk can use it, and a template build runs the repo's `.agents/setup` as root.
Nested Incus in a husk gives the code that the agent writes the same access through the Incus daemon.
