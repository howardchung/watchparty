#!/usr/bin/env node
// Finds, optionally purchases (via Hetzner Robot API), and provisions an Intel
// Hetzner Server Auction / Dedicated Ubuntu/Debian box with Intel Quick Sync
// (/dev/dri/renderD128) and the WatchParty bin-packing host agent over SSH.
//
// Modes:
//   1. Dry-run auction search (identifies best Quick Sync box, does NOT buy):
//      HETZNER_ROBOT_USER="..." HETZNER_ROBOT_PASSWORD="..." \
//        node dev/setupHetznerQuicksyncHost.ts --auction --dry-run --max-price 60 --min-ram 64
//
//   2. Buy from auction and provision:
//      HETZNER_ROBOT_USER="..." HETZNER_ROBOT_PASSWORD="..." VBROWSER_ADMIN_KEY="..." \
//        node dev/setupHetznerQuicksyncHost.ts --auction --ssh-fingerprint "aa:bb:..." --reboot
//
//   3. Provision an existing server:
//      VBROWSER_ADMIN_KEY="..." node dev/setupHetznerQuicksyncHost.ts --host 1.2.3.4 --reboot

import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { NodeSSH } from "node-ssh";

const ROBOT_API_BASE = "https://robot-ws.your-server.de";

export interface AuctionProduct {
  id: number;
  name: string;
  description: string[];
  cpu: string;
  ramGb: number;
  location: string;
  priceEur: number;
  priceHourlyEur: number | null;
  priceSetupEur: number;
  fixedPrice: boolean;
  hasDualVdbox: boolean;
}

/**
 * Returns true if the CPU string corresponds to an Intel CPU with an
 * integrated GPU supporting Intel Quick Sync Video, restricted to 8th-gen
 * i7-8700 and newer (excludes older 4-core i7-6700/7700, F/KF/X/XE SKUs,
 * and non-G Xeons without iGPUs).
 */
export function isQuickSyncCpu(cpu: string): boolean {
  if (!/intel/i.test(cpu)) {
    return false;
  }
  // Intel Core Ultra 5/7/9 (Arrow Lake / Meteor Lake, e.g. Core Ultra 7 265), excluding F SKUs
  const ultraMatch = cpu.match(/\bCore\s+Ultra\s+[579]\s+(\d{3})([A-Za-z]*)\b/i);
  if (ultraMatch) {
    const suffix = (ultraMatch[2] || "").toUpperCase();
    return !suffix.includes("F");
  }
  // Intel Core i5/i7/i9 8700 and newer (excluding no-iGPU F/KF/X/XE suffixes)
  const coreMatch = cpu.match(/\bCore\s+i[579]-(\d{4,5})([A-Za-z]*)\b/i);
  if (coreMatch) {
    const modelNum = Number(coreMatch[1]);
    const suffix = (coreMatch[2] || "").toUpperCase();
    if (modelNum < 8700) {
      return false;
    }
    if (suffix.includes("F") || suffix.includes("X")) {
      return false;
    }
    return true;
  }
  // Intel Xeon E-21xxG / E-22xxG / E-23xxG (8th-gen+ Coffee Lake/Rocket Lake with iGPU)
  if (/\bXeon\s+E-2\d{3}G\b/i.test(cpu)) {
    return true;
  }
  return false;
}

/**
 * Gen 12+ (Alder Lake / Raptor Lake) i5-12500/13500+ with UHD 770 and
 * Core Ultra (Arrow Lake) have dual VDBOX media engines (~2x Quick Sync throughput).
 */
export function isDualVdboxCpu(cpu: string): boolean {
  if (/\bCore\s+Ultra\s+[579]\s+\d{3}/i.test(cpu)) {
    return true;
  }
  const coreMatch = cpu.match(/\bCore\s+i[579]-(\d{5})([A-Za-z]*)\b/i);
  if (!coreMatch) {
    return false;
  }
  const modelNum = Number(coreMatch[1]);
  return modelNum >= 12500;
}

function parseRamGb(raw: any): number {
  if (typeof raw.memory_size === "number" && raw.memory_size > 0) {
    return raw.memory_size;
  }
  const desc: string[] = Array.isArray(raw.description) ? raw.description : [];
  for (const line of desc) {
    const m = line.match(/(\d+)\s*GB\b/i);
    if (m && /ram|ddr|ecc/i.test(line)) {
      return Number(m[1]);
    }
  }
  return 0;
}

function parseCpu(raw: any): string {
  if (typeof raw.cpu === "string" && raw.cpu.trim()) {
    return raw.cpu.trim();
  }
  const desc: string[] = Array.isArray(raw.description) ? raw.description : [];
  const cpuLine = desc.find((d) => /intel|amd|xeon|core|ryzen/i.test(d));
  return cpuLine?.trim() || "";
}

export function normalizeAuctionProducts(rawList: any[]): AuctionProduct[] {
  return rawList
    .map((item) => item?.product ?? item)
    .filter((p) => p && p.id != null)
    .map((p) => {
      const cpu = parseCpu(p);
      return {
        id: Number(p.id),
        name: String(p.name || ""),
        description: Array.isArray(p.description) ? p.description : [],
        cpu,
        ramGb: parseRamGb(p),
        location: String(p.location || p.datacenter || ""),
        priceEur: Number(p.price) || 0,
        priceHourlyEur: p.price_hourly != null ? Number(p.price_hourly) : null,
        priceSetupEur: Number(p.price_setup) || 0,
        fixedPrice: Boolean(p.fixed_price),
        hasDualVdbox: isDualVdboxCpu(cpu),
      };
    });
}

export function filterAndRankAuctionProducts(
  products: AuctionProduct[],
  opts: {
    minRamGb: number;
    maxPriceEur: number;
    dc?: string;
    allowSetupFee?: boolean;
  },
): AuctionProduct[] {
  const dcUpper = opts.dc?.trim().toUpperCase();
  return products
    .filter((p) => isQuickSyncCpu(p.cpu))
    .filter((p) => p.ramGb >= opts.minRamGb)
    .filter((p) => opts.maxPriceEur <= 0 || p.priceEur <= opts.maxPriceEur)
    .filter((p) => opts.allowSetupFee || p.priceSetupEur === 0)
    .filter((p) => !dcUpper || p.location.toUpperCase().startsWith(dcUpper))
    .sort((a, b) => {
      // Cheapest monthly price first; tie-break by dual-VDBOX then higher RAM
      const priceDiff = a.priceEur - b.priceEur;
      if (Math.abs(priceDiff) > 0.01) {
        return priceDiff;
      }
      if (a.hasDualVdbox !== b.hasDualVdbox) {
        return a.hasDualVdbox ? -1 : 1;
      }
      return b.ramGb - a.ramGb;
    });
}

function getRobotAuthHeader(): string {
  const user = process.env.HETZNER_ROBOT_USER || "";
  const pass = process.env.HETZNER_ROBOT_PASSWORD || "";
  if (!user || !pass) {
    throw new Error(
      "HETZNER_ROBOT_USER and HETZNER_ROBOT_PASSWORD environment variables are required for --auction mode",
    );
  }
  return "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");
}

async function fetchAuctionProducts(): Promise<AuctionProduct[]> {
  const resp = await fetch(`${ROBOT_API_BASE}/order/server_market/product`, {
    method: "GET",
    headers: { Authorization: getRobotAuthHeader() },
  });
  if (!resp.ok) {
    throw new Error(
      `Hetzner Robot API GET /order/server_market/product failed (HTTP ${resp.status}): ${await resp.text()}`,
    );
  }
  const raw = await resp.json();
  return normalizeAuctionProducts(Array.isArray(raw) ? raw : []);
}

async function orderAuctionServer(opts: {
  productId: number;
  sshFingerprint: string;
  dist: string;
}): Promise<{ transactionId: string; serverIp?: string }> {
  const body = new URLSearchParams();
  body.set("product_id", String(opts.productId));
  body.append("authorized_key[]", opts.sshFingerprint);
  body.set("dist", opts.dist);
  body.append("addon[]", "primary_ipv4");

  const resp = await fetch(
    `${ROBOT_API_BASE}/order/server_market/transaction`,
    {
      method: "POST",
      headers: {
        Authorization: getRobotAuthHeader(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
    },
  );
  if (!resp.ok) {
    throw new Error(
      `Hetzner Robot API order failed (HTTP ${resp.status}): ${await resp.text()}`,
    );
  }
  const data = await resp.json();
  const tx = data?.transaction ?? data;
  return {
    transactionId: String(tx.id),
    serverIp: tx.server_ip || undefined,
  };
}

async function waitForAuctionOrderReady(
  transactionId: string,
  timeoutMs = 20 * 60 * 1000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const resp = await fetch(
      `${ROBOT_API_BASE}/order/server_market/transaction/${encodeURIComponent(transactionId)}`,
      {
        method: "GET",
        headers: { Authorization: getRobotAuthHeader() },
      },
    );
    if (resp.ok) {
      const data = await resp.json();
      const tx = data?.transaction ?? data;
      console.log(
        `    Order ${transactionId}: status=${tx.status}, ip=${tx.server_ip || "pending"}`,
      );
      if (tx.status === "ready" && tx.server_ip) {
        return String(tx.server_ip);
      }
      if (tx.status === "cancelled") {
        throw new Error(`Auction order ${transactionId} was cancelled`);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
  throw new Error(
    `Timed out waiting for auction order ${transactionId} to become ready`,
  );
}

async function execOrThrow(ssh: NodeSSH, cmd: string): Promise<string> {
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

async function provisionHost(opts: {
  host: string;
  user: string;
  keyPath: string;
  adminKey: string;
  agentPort: number;
  maxSlots: number;
  vaapiDriver: string;
  vbrowserImage: string;
  vmworkerIp: string;
  region: string;
  autoReboot: boolean;
}) {
  const localAgentPath = path.resolve(
    import.meta.dirname,
    "vbrowser-host-agent.py",
  );
  if (!fs.existsSync(localAgentPath)) {
    throw new Error(`${localAgentPath} not found`);
  }

  const ssh = new NodeSSH();
  const privateKey = process.env.DOCKER_VM_HOST_SSH_KEY_BASE64
    ? Buffer.from(process.env.DOCKER_VM_HOST_SSH_KEY_BASE64, "base64").toString(
        "utf8",
      )
    : fs.readFileSync(opts.keyPath, "utf8");

  console.log(`==> Connecting to ${opts.user}@${opts.host}...`);
  await ssh.connect({
    host: opts.host,
    username: opts.user,
    privateKey,
  });

  try {
    console.log("==> [1/6] Checking CPU and disabling unattended-upgrades");
    const cpuCheck = await ssh.execCommand(
      "grep -qi GenuineIntel /proc/cpuinfo && echo intel || echo other",
    );
    if (cpuCheck.stdout.trim() !== "intel") {
      console.warn(
        "Warning: non-Intel CPU detected; Intel Quick Sync (/dev/dri) may not be available.",
      );
    }
    await execOrThrow(
      ssh,
      "export DEBIAN_FRONTEND=noninteractive && apt-get update -y && (apt-get remove -y unattended-upgrades || true)",
    );

    console.log(
      "==> [2/6] Enabling Intel i915 kernel driver (unblacklisting Hetzner defaults)",
    );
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

    console.log(
      "==> [3/6] Installing Intel Quick Sync / VA-API drivers and firmware",
    );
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

    console.log(
      `==> [4/6] Installing Docker and pre-pulling ${opts.vbrowserImage}`,
    );
    await execOrThrow(
      ssh,
      `
set -e
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker
docker pull ${JSON.stringify(opts.vbrowserImage)}
      `.trim(),
    );

    console.log(
      "==> [5/6] Uploading vbrowser-host-agent.py and installing systemd service",
    );
    await ssh.putFile(localAgentPath, "/usr/local/bin/vbrowser-host-agent.py");

    const unitFile = [
      "[Unit]",
      "Description=WatchParty VBrowser Bin-Packing Host Agent (Quick Sync)",
      "After=network-online.target docker.service",
      "Requires=docker.service",
      "",
      "[Service]",
      "Type=simple",
      `Environment=VBROWSER_ADMIN_KEY=${opts.adminKey}`,
      `Environment=BINPACK_HOST_AGENT_PORT=${opts.agentPort}`,
      `Environment=BINPACK_MAX_SLOTS=${opts.maxSlots}`,
      "Environment=BINPACK_QUICKSYNC=auto",
      `Environment=BINPACK_VAAPI_DRIVER=${opts.vaapiDriver}`,
      `Environment=VBROWSER_IMAGE=${opts.vbrowserImage}`,
      "ExecStart=/usr/bin/python3 /usr/local/bin/vbrowser-host-agent.py",
      "Restart=always",
      "RestartSec=2",
      "",
      "[Install]",
      "WantedBy=multi-user.target",
      "",
    ].join("\n");

    const unitB64 = Buffer.from(unitFile, "utf8").toString("base64");
    const ufwCmd = opts.vmworkerIp
      ? `ufw allow from ${JSON.stringify(opts.vmworkerIp)} to any port ${opts.agentPort} proto tcp`
      : `ufw allow ${opts.agentPort}/tcp`;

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
    const driCheck = await ssh.execCommand(
      `[ -e /dev/dri/renderD128 ] && echo present || echo missing`,
    );
    if (driCheck.stdout.trim() === "present") {
      console.log("/dev/dri/renderD128 is present!");
      await ssh
        .execCommand(
          `LIBVA_DRIVER_NAME=${JSON.stringify(opts.vaapiDriver)} vainfo --display drm --device /dev/dri/renderD128 2>&1 | grep -E "Driver version|VAProfileH264" || true`,
        )
        .then((r) => r.stdout.trim() && console.log(r.stdout.trim()));
    } else {
      console.log(
        "/dev/dri/renderD128 is NOT present yet (reboot required).",
      );
      needsReboot = true;
    }

    const health = await ssh.execCommand(
      `sleep 1 && curl -fsS -H "x-admin-key: ${opts.adminKey}" "http://127.0.0.1:${opts.agentPort}/health"`,
    );
    console.log("Agent /health:", health.stdout.trim() || health.stderr.trim());

    if (needsReboot && opts.autoReboot) {
      console.log("Rebooting host now (--reboot set)...");
      await ssh.execCommand("nohup reboot >/dev/null 2>&1 &");
    }

    console.log(
      "\n============================================================",
    );
    console.log(`Setup complete for ${opts.host}`);
    if (needsReboot && !opts.autoReboot) {
      console.log(
        `ACTION REQUIRED: Reboot ${opts.host} so Intel i915 initializes /dev/dri/renderD128:`,
      );
      console.log(`  ssh ${opts.user}@${opts.host} reboot`);
    }
    console.log(
      "\nAdd this host to VM_MANAGER_CONFIG (semicolon-separate multiple hosts):",
    );
    console.log(
      `  BinPack:standard:${opts.region}:0:32:${opts.host},BinPack:large:${opts.region}:0:16:${opts.host}`,
    );
    console.log(
      "============================================================",
    );
  } finally {
    ssh.dispose();
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      host: { type: "string" },
      auction: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "product-id": { type: "string" },
      "min-ram": { type: "string", default: "32" },
      "max-price": { type: "string", default: "0" },
      dc: { type: "string", default: "" },
      "allow-setup-fee": { type: "boolean", default: false },
      top: { type: "string", default: "5" },
      "ssh-fingerprint": {
        type: "string",
        default: process.env.HETZNER_ROBOT_SSH_FINGERPRINT || "",
      },
      dist: { type: "string", default: "Ubuntu 24.04.1 LTS base" },
      user: { type: "string", default: "root" },
      key: { type: "string", default: path.join(homedir(), ".ssh", "id_rsa") },
      port: {
        type: "string",
        default: process.env.BINPACK_HOST_AGENT_PORT || "4000",
      },
      "max-slots": {
        type: "string",
        default: process.env.BINPACK_MAX_SLOTS || "64",
      },
      "vaapi-driver": {
        type: "string",
        default: process.env.BINPACK_VAAPI_DRIVER || "iHD",
      },
      image: {
        type: "string",
        default: process.env.VBROWSER_IMAGE || "howardc93/vbrowser",
      },
      "vmworker-ip": { type: "string", default: process.env.VMWORKER_IP || "" },
      region: { type: "string", default: "EU" },
      reboot: { type: "boolean", default: false },
    },
  });

  const isAuction = Boolean(values.auction || values["dry-run"]);
  const isDryRun = Boolean(values["dry-run"]);
  let targetHost = values.host?.trim() || "";

  if (isAuction) {
    console.log("==> Querying Hetzner Server Auction for Intel Quick Sync hosts...");
    const allProducts = await fetchAuctionProducts();
    const minRamGb = Number(values["min-ram"]) || 32;
    const maxPriceEur = Number(values["max-price"]) || 0;
    const topN = Math.max(1, Number(values.top) || 5);

    const matches = filterAndRankAuctionProducts(allProducts, {
      minRamGb,
      maxPriceEur,
      dc: values.dc || undefined,
      allowSetupFee: Boolean(values["allow-setup-fee"]),
    });

    if (matches.length === 0) {
      console.error(
        `No matching Intel Quick Sync servers found (scanned ${allProducts.length} auction listings; filters: minRam=${minRamGb}GB, maxPrice=${maxPriceEur || "any"} EUR, dc=${values.dc || "any"}).`,
      );
      process.exit(1);
    }

    console.log(
      `Found ${matches.length} matching Intel Quick Sync server(s) out of ${allProducts.length} listings. Top ${Math.min(topN, matches.length)}:\n`,
    );
    console.table(
      matches.slice(0, topN).map((p) => ({
        productId: p.id,
        cpu: p.cpu,
        dualVdbox: p.hasDualVdbox ? "yes" : "no",
        ramGb: p.ramGb,
        dc: p.location,
        priceEurMo: p.priceEur.toFixed(2),
        setupEur: p.priceSetupEur.toFixed(2),
      })),
    );

    const explicitId = values["product-id"] ? Number(values["product-id"]) : 0;
    const chosen = explicitId
      ? matches.find((p) => p.id === explicitId)
      : matches[0];

    if (!chosen) {
      console.error(`Requested --product-id ${explicitId} not found in matching Quick Sync listings.`);
      process.exit(1);
    }

    if (isDryRun) {
      console.log(
        `[DRY RUN] Selected server #${chosen.id} (${chosen.cpu}, ${chosen.ramGb} GB RAM, ${chosen.location}, €${chosen.priceEur.toFixed(2)}/mo) — NOT purchasing.`,
      );
      console.log("\nTo purchase and provision this exact server:");
      console.log(
        `  HETZNER_ROBOT_USER=... HETZNER_ROBOT_PASSWORD=... VBROWSER_ADMIN_KEY=... \\`,
      );
      console.log(
        `    node dev/setupHetznerQuicksyncHost.ts --auction --product-id ${chosen.id} --ssh-fingerprint "<fp>" --reboot`,
      );
      return;
    }

    const sshFingerprint = values["ssh-fingerprint"]?.trim() || "";
    if (!sshFingerprint) {
      console.error(
        "Error: --ssh-fingerprint (or HETZNER_ROBOT_SSH_FINGERPRINT) is required to order an auction server",
      );
      process.exit(1);
    }

    const adminKey = process.env.VBROWSER_ADMIN_KEY || "";
    if (!adminKey) {
      console.error("Error: VBROWSER_ADMIN_KEY environment variable must be set");
      process.exit(1);
    }

    console.log(
      `==> Ordering auction server #${chosen.id} (${chosen.cpu}, ${chosen.ramGb} GB, ${chosen.location}, €${chosen.priceEur.toFixed(2)}/mo)...`,
    );
    const order = await orderAuctionServer({
      productId: chosen.id,
      sshFingerprint,
      dist: values.dist || "Ubuntu 24.04.1 LTS base",
    });
    console.log(`==> Order submitted (transaction ${order.transactionId}), waiting for provisioning...`);
    targetHost = order.serverIp || (await waitForAuctionOrderReady(order.transactionId));
  }

  if (!targetHost) {
    console.error("Error: pass --host <ip> to provision an existing box, or --auction [--dry-run] to search/order from Hetzner Server Auction");
    process.exit(1);
  }

  const adminKey = process.env.VBROWSER_ADMIN_KEY || "";
  if (!adminKey) {
    console.error("Error: VBROWSER_ADMIN_KEY environment variable must be set");
    process.exit(1);
  }

  await provisionHost({
    host: targetHost,
    user: values.user || "root",
    keyPath: values.key || path.join(homedir(), ".ssh", "id_rsa"),
    adminKey,
    agentPort: Number(values.port) || 4000,
    maxSlots: Number(values["max-slots"]) || 64,
    vaapiDriver: values["vaapi-driver"] || "iHD",
    vbrowserImage: values.image || "howardc93/vbrowser",
    vmworkerIp: values["vmworker-ip"] || "",
    region: values.region || "EU",
    autoReboot: Boolean(values.reboot),
  });
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
