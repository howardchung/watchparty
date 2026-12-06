#!/usr/bin/env node
// Provisions an Intel Hetzner Server Auction / Dedicated Ubuntu/Debian box
// with Intel Quick Sync (/dev/dri/renderD128) and the WatchParty bin-packing
// host agent over SSH.
//
// Usage:
//   VBROWSER_ADMIN_KEY="your-key" node dev/setupHetznerQuicksyncHost.ts --host 1.2.3.4
//
// Options:
//   --host <ip-or-hostname>   Target server IP/hostname (required)
//   --user <ssh-user>         SSH user (default: root)
//   --key <path>              SSH private key path (default: ~/.ssh/id_rsa)
//   --port <num>              Host agent HTTP port (default: 4000)
//   --max-slots <num>         Max concurrent containers (default: 64)
//   --vaapi-driver <name>     VA-API driver: iHD or i965 (default: iHD)
//   --image <docker-image>    VBrowser Docker image (default: howardc93/vbrowser)
//   --vmworker-ip <ip>        If UFW is active, restrict agent port to this IP
//   --region <US|USW|EU>      Region label for suggested VM_MANAGER_CONFIG (default: EU)
//   --reboot                  Automatically reboot if i915 changes require it
//   --dry-run                 Print the commands and systemd unit without connecting or modifying the host

import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { NodeSSH } from "node-ssh";

const { values } = parseArgs({
  options: {
    host: { type: "string" },
    user: { type: "string", default: "root" },
    key: { type: "string", default: path.join(homedir(), ".ssh", "id_rsa") },
    port: { type: "string", default: process.env.BINPACK_HOST_AGENT_PORT || "4000" },
    "max-slots": { type: "string", default: process.env.BINPACK_MAX_SLOTS || "64" },
    "vaapi-driver": { type: "string", default: process.env.BINPACK_VAAPI_DRIVER || "iHD" },
    image: { type: "string", default: process.env.VBROWSER_IMAGE || "howardc93/vbrowser" },
    "vmworker-ip": { type: "string", default: process.env.VMWORKER_IP || "" },
    region: { type: "string", default: "EU" },
    reboot: { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
  },
});

const host = values.host?.trim();
const adminKey = process.env.VBROWSER_ADMIN_KEY || "";

if (!host) {
  console.error("Error: --host <ip-or-hostname> is required");
  process.exit(1);
}
if (!adminKey) {
  console.error("Error: VBROWSER_ADMIN_KEY environment variable must be set");
  process.exit(1);
}

const agentPort = Number(values.port) || 4000;
const maxSlots = Number(values["max-slots"]) || 64;
const vaapiDriver = values["vaapi-driver"] || "iHD";
const vbrowserImage = values.image || "howardc93/vbrowser";
const vmworkerIp = values["vmworker-ip"] || "";
const region = values.region || "EU";
const autoReboot = Boolean(values.reboot);
const dryRun = Boolean(values["dry-run"]);

const localAgentPath = path.resolve(import.meta.dirname, "vbrowser-host-agent.py");
if (!fs.existsSync(localAgentPath)) {
  console.error(`Error: ${localAgentPath} not found`);
  process.exit(1);
}

async function execOrThrow(ssh: NodeSSH, cmd: string): Promise<string> {
  if (dryRun) {
    console.log(`[dry-run] ssh ${values.user}@${host} <<'CMD'\n${cmd}\nCMD`);
    return "";
  }
  const res = await ssh.execCommand(cmd);
  if (res.stdout.trim()) {
    console.log(res.stdout.trim());
  }
  if (res.stderr.trim()) {
    console.error(res.stderr.trim());
  }
  if (res.code !== 0) {
    throw new Error(`Command failed (exit ${res.code}): ${cmd}`);
  }
  return res.stdout.trim();
}

async function main() {
  const ssh = new NodeSSH();
  if (dryRun) {
    console.log(`==> [dry-run] Would connect to ${values.user}@${host} (key: ${values.key})`);
  } else {
    const privateKey = process.env.DOCKER_VM_HOST_SSH_KEY_BASE64
      ? Buffer.from(process.env.DOCKER_VM_HOST_SSH_KEY_BASE64, "base64").toString("utf8")
      : fs.readFileSync(values.key!, "utf8");

    console.log(`==> Connecting to ${values.user}@${host}...`);
    await ssh.connect({
      host,
      username: values.user,
      privateKey,
    });
  }

  try {
    console.log("==> [1/6] Checking CPU and disabling unattended-upgrades");
    if (!dryRun) {
      const cpuCheck = await ssh.execCommand("grep -qi GenuineIntel /proc/cpuinfo && echo intel || echo other");
      if (cpuCheck.stdout.trim() !== "intel") {
        console.warn("Warning: non-Intel CPU detected; Intel Quick Sync (/dev/dri) may not be available.");
      }
    } else {
      console.log("[dry-run] Check /proc/cpuinfo for GenuineIntel");
    }
    await execOrThrow(
      ssh,
      "export DEBIAN_FRONTEND=noninteractive && apt-get update -y && (apt-get remove -y unattended-upgrades || true)",
    );

    console.log("==> [2/6] Enabling Intel i915 kernel driver (unblacklisting Hetzner defaults)");
    const i915Out = await execOrThrow(
      ssh,
      `
set -e
NEEDS_REBOOT=0
for conf in /etc/modprobe.d/*.conf; do
  [ -e "$conf" ] || continue
  if grep -Eq '^[[:space:]]*blacklist[[:space:]]+(i915|intel_agp)\\b' "$conf"; then
    echo "Unblacklisting i915 in $conf"
    sed -i -E 's/^([[:space:]]*blacklist[[:space:]]+(i915|intel_agp)\\b)/# \\1/' "$conf"
    NEEDS_REBOOT=1
  fi
done
if [ -f /etc/default/grub ] && grep -q 'nomodeset' /etc/default/grub; then
  echo "Removing nomodeset from /etc/default/grub"
  sed -i -E 's/\\bnomodeset\\b//g' /etc/default/grub
  update-grub
  NEEDS_REBOOT=1
fi
echo "i915" > /etc/modules-load.d/i915.conf
echo "NEEDS_REBOOT=$NEEDS_REBOOT"
      `.trim(),
    );
    let needsReboot = i915Out.includes("NEEDS_REBOOT=1");

    console.log("==> [3/6] Installing Intel Quick Sync / VA-API drivers and firmware");
    await execOrThrow(
      ssh,
      `
export DEBIAN_FRONTEND=noninteractive
apt-get install -y ca-certificates curl python3 linux-firmware vainfo intel-gpu-tools i965-va-driver || true
apt-get install -y intel-media-va-driver-non-free || apt-get install -y intel-media-va-driver
${needsReboot ? "update-initramfs -u" : ""}
if [ ! -e /dev/dri/renderD128 ]; then
  modprobe i915 2>/dev/null || true
fi
printf 'KERNEL=="renderD*", MODE="0666"\\n' > /etc/udev/rules.d/99-dri-permissions.rules
udevadm control --reload-rules || true
udevadm trigger --subsystem-match=drm || true
      `.trim(),
    );

    console.log(`==> [4/6] Installing Docker and pre-pulling ${vbrowserImage}`);
    await execOrThrow(
      ssh,
      `
set -e
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker
docker pull ${JSON.stringify(vbrowserImage)}
      `.trim(),
    );

    console.log("==> [5/6] Uploading vbrowser-host-agent.py and installing systemd service");
    if (dryRun) {
      console.log(`[dry-run] sftp put ${localAgentPath} -> /usr/local/bin/vbrowser-host-agent.py`);
    } else {
      await ssh.putFile(localAgentPath, "/usr/local/bin/vbrowser-host-agent.py");
    }

    const unitFile = [
      "[Unit]",
      "Description=WatchParty VBrowser Bin-Packing Host Agent (Quick Sync)",
      "After=network-online.target docker.service",
      "Requires=docker.service",
      "",
      "[Service]",
      "Type=simple",
      `Environment=VBROWSER_ADMIN_KEY=${adminKey}`,
      `Environment=BINPACK_HOST_AGENT_PORT=${agentPort}`,
      `Environment=BINPACK_MAX_SLOTS=${maxSlots}`,
      "Environment=BINPACK_QUICKSYNC=auto",
      `Environment=BINPACK_VAAPI_DRIVER=${vaapiDriver}`,
      `Environment=VBROWSER_IMAGE=${vbrowserImage}`,
      "ExecStart=/usr/bin/python3 /usr/local/bin/vbrowser-host-agent.py",
      "Restart=always",
      "RestartSec=2",
      "",
      "[Install]",
      "WantedBy=multi-user.target",
      "",
    ].join("\n");

    if (dryRun) {
      const redactedUnit = unitFile.replace(
        `VBROWSER_ADMIN_KEY=${adminKey}`,
        "VBROWSER_ADMIN_KEY=<REDACTED>",
      );
      console.log(`[dry-run] /etc/systemd/system/vbrowser-host-agent.service:\n${redactedUnit}`);
    }

    const unitB64 = dryRun
      ? "<BASE64_UNIT_FILE>"
      : Buffer.from(unitFile, "utf8").toString("base64");
    const ufwCmd = vmworkerIp
      ? `ufw allow from ${JSON.stringify(vmworkerIp)} to any port ${agentPort} proto tcp`
      : `ufw allow ${agentPort}/tcp`;

    await execOrThrow(
      ssh,
      `
set -e
chmod 755 /usr/local/bin/vbrowser-host-agent.py
echo ${JSON.stringify(unitB64)} | base64 -d > /etc/systemd/system/vbrowser-host-agent.service
systemctl daemon-reload
systemctl enable --now vbrowser-host-agent.service
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ${ufwCmd}
  ufw allow 5000:5063/tcp
  ufw allow 59000:59063/udp
fi
      `.trim(),
    );

    console.log("==> [6/6] Verifying Quick Sync and host agent");
    if (dryRun) {
      console.log(
        `[dry-run] Verify /dev/dri/renderD128, vainfo (${vaapiDriver}), and GET http://127.0.0.1:${agentPort}/health`,
      );
    } else {
      const driCheck = await ssh.execCommand(
        `[ -e /dev/dri/renderD128 ] && echo present || echo missing`,
      );
      if (driCheck.stdout.trim() === "present") {
        console.log("/dev/dri/renderD128 is present!");
        await ssh.execCommand(
          `LIBVA_DRIVER_NAME=${JSON.stringify(vaapiDriver)} vainfo --display drm --device /dev/dri/renderD128 2>&1 | grep -E "Driver version|VAProfileH264" || true`,
        ).then((r) => r.stdout.trim() && console.log(r.stdout.trim()));
      } else {
        console.log("/dev/dri/renderD128 is NOT present yet (reboot required).");
        needsReboot = true;
      }

      const health = await ssh.execCommand(
        `sleep 1 && curl -fsS -H "x-admin-key: ${adminKey}" "http://127.0.0.1:${agentPort}/health"`,
      );
      console.log("Agent /health:", health.stdout.trim() || health.stderr.trim());

      if (needsReboot && autoReboot) {
        console.log("Rebooting host now (--reboot set)...");
        await ssh.execCommand("nohup reboot >/dev/null 2>&1 &");
      }
    }

    console.log("\n============================================================");
    console.log(`Setup complete for ${host}`);
    if (needsReboot && !autoReboot) {
      console.log(`ACTION REQUIRED: Reboot ${host} so Intel i915 initializes /dev/dri/renderD128:`);
      console.log(`  ssh ${values.user}@${host} reboot`);
    }
    console.log("\nAdd this host to VM_MANAGER_CONFIG (semicolon-separate multiple hosts):");
    console.log(`  BinPack:standard:${region}:0:32:${host},BinPack:large:${region}:0:16:${host}`);
    console.log("============================================================");
  } finally {
    if (!dryRun) {
      ssh.dispose();
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
