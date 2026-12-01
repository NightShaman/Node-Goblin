<p align="center">
  <img src="docs/assets/hero.png" alt="Node Goblin connecting remote execution nodes to Burrow" width="720">
</p>

# Node Goblin [Burrow Mod]

Node Goblin lets Burrow agents run commands and work with files on other machines.

- **Node Goblin** is the mod installed on your Burrow controller. It manages host connections, pairing, and agent assignments.
- **Mini Node Goblin** is the small runtime installed on each execution host. It connects outbound to the controller over TLS. You do not need a full Burrow installation on each host.

“Mini” only distinguishes the host runtime; it uses the same Node Goblin protocol.

## Before you start

You need:

- A working Burrow installation that supports the `execution-provider-v1` mod capability.
- An execution host: **Windows x64** using the bundled Setup.exe, or **Linux with systemd**, Node.js 24.x and Python 3.
- For Linux installation: root/sudo access, `curl`, `tar`, `sha256sum`, and standard account utilities. Windows Setup runs as your normal signed-in user.
- A controller address and TLS port reachable from the host. The default port is **7443**.
- OpenSSL on the controller if Node Goblin will generate its TLS certificate automatically.

**Windows:** download the versioned **windows-x64-setup.exe** from [Development releases](https://github.com/NightShaman/Node-Goblin/releases), run Setup, and connect/pair in its window. Node is bundled; no terminal is needed. See [Windows installation](docs/windows-host-development.md) for the complete path.

**Linux:** Mini uses an existing Node.js 24.x runtime. If Node is missing or unusable, the installer can install or replace it system-wide on Ubuntu with your consent. See the [installation guide](docs/installation.md).

> Pairing gives Burrow access to run processes and read or change files as the host's `burrow` service account. Choose hosts and accounts you trust. A workspace path is a working location, not a sandbox.

Current controller releases expose approved execution hosts to Core’s generic minion catalog, so mods such as Auditor can discover them without re-entering host IDs. Disconnected hosts remain visible as unavailable; revoked or untrusted entries are not new selectable targets. Native harness eligibility still requires the matching installed CLI and protocol capability on that host. This controller-side discovery update does not require upgrading or restarting Mini Node Goblin on execution hosts.

## Quick start

### 1. Install the mod on your Burrow controller

Install into the `mods` directory of the Burrow runtime you actually use:

```bash
BURROW_RUNTIME_ROOT="${BURROW_RUNTIME_ROOT:-${XDG_DATA_HOME:-$HOME/.local/share}/burrow}"
mkdir -p "$BURROW_RUNTIME_ROOT/mods"
git clone https://github.com/GoblinKing-Burrow/Node-Goblin.git \
  "$BURROW_RUNTIME_ROOT/mods/node-goblin"
```

Restart Burrow to load the mod. Node Goblin is installed and managed through the normal mod lifecycle. Its manifest marks it as a system mod and requests only the Core-owned `execution-provider-v1` privileged capability; system status does not grant unrelated Core access, and no separate environment grant is required.

### 2. Enable the controller listener

In Burrow, open **Node Goblin → Controller & TLS**:

1. Enable the controller.
2. Set the bind host to an interface the execution host can reach.
3. Choose the TLS port, save, and restart Burrow.

The listener is **disabled by default** and defaults to `127.0.0.1:7443`. Loopback only works for connections from the same machine. For remote hosts, use a reachable interface and restrict access to the port with your firewall/network policy.

If no TLS key and certificate are configured, Node Goblin generates them using OpenSSL. See [configuration](docs/configuration.md) for your own certificates and CA trust.

### 3. Install and start Mini Node Goblin on the execution host

Node Goblin owns its release version, gateway archives, checksum, and bootstrap installer. Burrow does not rebuild or republish them under a Burrow version. This command explicitly selects the public release repository and downloads its latest Node Goblin release and runs its verified installer as root. Review [`install.sh`](install.sh) first, or use the [selected-release installation procedure](docs/installation.md#install-mini-node-goblin) to inspect and pin a package.

```bash
sudo env NODE_GOBLIN_REPOSITORY=GoblinKing-Burrow/Node-Goblin sh -c '
  curl -fsSL https://raw.githubusercontent.com/GoblinKing-Burrow/Node-Goblin/main/install.sh | sh -s --
'
```

Keep `sudo` outside the pipeline as shown so it retains terminal input for the Node.js prompt. Piping `curl` directly into `sudo sh` can display the prompt but leave it unable to receive your answer when sudo uses a private pseudo-terminal. On Ubuntu, answer **Y** or **Yes**, then press Enter, to authorize Node.js provisioning if needed. For unattended installs, pass `--install-node` using `sh -s -- --install-node` in the bootstrap command. On other Linux distributions, install Node.js 24.x manually and make it available on the installer and system service PATH.

The package installer creates or adopts the `burrow` account and installs the service. It does not start it until you connect. To pin a specific release, pass its Node Goblin version (for example `--version 2026.10.19`).

Replace the example controller address and host ID below with your own:

```bash
sudo node-goblin configure controller.example:7443 worker-01
sudo node-goblin connect
sudo node-goblin pairing-code
```

Use a unique, stable host ID beginning with a letter or digit; letters, digits, dots, underscores, and hyphens are suitable. Avoid the reserved ID `local`.

### 4. Compare and approve the pairing

For the default first-time pairing flow:

1. In Burrow's **Pending pairings**, find the same host ID.
2. Compare its code with `sudo node-goblin pairing-code` on the host through a trusted channel.
3. On the host, confirm the exact matching code:

   ```bash
   sudo node-goblin confirm-pairing CODE
   ```

4. Approve the intended host in Burrow. Reject unexpected requests.
5. Check that it appears approved and connected.

Use the current code: reconnecting can create a new pairing transcript. Controller approval alone is insufficient for a new host without an explicitly configured CA. For CA-verified pairing or existing shared-secret deployments, follow the [pairing guide](docs/pairing.md).

### 5. Assign an agent and verify it

In **Node Goblin → Agent assignments**:

1. Select the agent.
2. Under **Add host**, choose the approved gateway and enter an absolute workspace path that the host account can access.
3. Select **Add host**. The first saved host becomes the default. If other hosts are assigned, select **Make default** only if ordinary work should move to this host.

Assignments apply to **future turns**. Start a new turn with a harmless command or file read in a disposable workspace, then check the returned host identity, working directory, and result.

An active systemd service only means the daemon is running. Verify pairing, connection, and actual execution separately.

## Everyday operation

Run these on the execution host:

```bash
sudo node-goblin status
sudo journalctl -u burrow-host-gateway.service -n 100 --no-pager
```

Configuration and installed files:

- `/etc/burrow-host-gateway/gateway.env`: controller address, host ID, and optional enrollment/TLS settings
- `/var/lib/burrow-host-gateway`: persistent identity, controller trust, pairing state, and operation journal
- `/opt/burrow-host-gateway`: installed runtime
- `burrow-host-gateway.service`: systemd service, running as `burrow`

Keep secrets in the protected configuration file, never in command arguments or URLs. Protect state backups and logs; they can contain credentials, pairing codes, command output, or file contents.

`configure` saves settings without restarting a running daemon. After draining active work, apply saved changes with:

```bash
sudo node-goblin apply --restart
```

`connect` starts/enables the service but does not restart an already-running daemon. See the [command reference](docs/cli.md) for unpairing and other commands.

## Updating and uninstalling

**Controller mod:** review the incoming revision, update the checkout, then restart Burrow.

```bash
BURROW_RUNTIME_ROOT="${BURROW_RUNTIME_ROOT:-${XDG_DATA_HOME:-$HOME/.local/share}/burrow}"
git -C "$BURROW_RUNTIME_ROOT/mods/node-goblin" pull --ff-only
```

**Host runtime:** after draining work, update and restart together from a local terminal or SSH session on the host:

```bash
sudo env NODE_GOBLIN_REPOSITORY=GoblinKing-Burrow/Node-Goblin sh -c '
  curl -fsSL https://raw.githubusercontent.com/GoblinKing-Burrow/Node-Goblin/main/install.sh | sh -s -- --update
'
```

The explicit repository override selects **public releases** from
`GoblinKing-Burrow/Node-Goblin`, regardless of the bootstrap snapshot's default.
The override must reach the root installer, not just `curl`. Development packages
and public releases are separate. Confirm the selected public release contains
`deploy/update.sh`; a newer source checkout does not prove a public package exists.

For an intentionally selected **development** update instead:

```bash
sudo env NODE_GOBLIN_REPOSITORY=NightShaman/Node-Goblin sh -c '
  curl -fsSL https://raw.githubusercontent.com/NightShaman/Node-Goblin/main/install.sh | sh -s -- --update
'
```

This verifies the latest release package, preserves configuration/identity/trust, installs it, and restarts the service. No separate `apply --restart` is needed. Service-owned child processes stop during the update; do not launch this through the Node Goblin service being updated. To select a version, download/review the bootstrap and use `sudo env NODE_GOBLIN_REPOSITORY=GoblinKing-Burrow/Node-Goblin sh install.sh --update --version YYYY.MM.DD[.N]` with an actual published version. An extracted package also contains `deploy/update.sh`. See the [upgrade procedure](docs/operations.md#upgrade-procedure) for backup and verification.

**Uninstall the host runtime:**

```bash
sudo node-goblin uninstall
```

This stops/removes the service and installed program. It **preserves** the `burrow` account, configuration, identity/trust, and operation journal for reinstall. It does not purge credentials or remove the controller-side mod.

## Troubleshooting and documentation

- **Active service, no connection:** check the controller is enabled, restarted, and reachable on the configured interface/port.
- **Pairing is stuck:** compare the current code on both sides, confirm on the host, and approve the matching live request in Burrow.
- **Certificate or identity changed:** investigate the change and follow the re-pairing procedure rather than bypassing trust checks.
- **Connection dropped during work:** the host operation may continue. Check its outcome before retrying side effects.

For detailed help:

- [Installation](docs/installation.md) · [Pairing and assignments](docs/pairing.md)
- [Operations and recovery](docs/operations.md) · [Security](docs/security.md)
- [Configuration](docs/configuration.md) · [Commands](docs/cli.md)
- [Filesystem operations and traversal limits](docs/filesystem.md)
- [Architecture, APIs, and developer guide](docs/index.md)
- [Build the documentation locally](docs/development.md#documentation-setup)

## Links

- [Burrow](https://github.com/GoblinKing-Burrow/Burrow)
- [Releases](https://github.com/GoblinKing-Burrow/Node-Goblin/releases)
- [Issues](https://github.com/GoblinKing-Burrow/Node-Goblin/issues)
