import { readFile } from "node:fs/promises";

const COOL_DOWN_MS = 7 * 24 * 60 * 60 * 1000;
const EXEMPT_SCOPE = "@future-agi/";
const REGISTRY = "https://registry.npmjs.org/";

const lock = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url), "utf8"));
const locked = new Map();
for (const [path, entry] of Object.entries(lock.packages ?? {})) {
  if (path === "" || entry.link) continue;
  const name = entry.name ?? path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
  locked.set(`${name}@${entry.version}`, { name, version: entry.version });
}

const failures = [];
let checked = 0;
for (const { name, version } of locked.values()) {
  if (name.startsWith(EXEMPT_SCOPE)) continue;
  checked += 1;
  const response = await fetch(new URL(name.replace("/", "%2f"), REGISTRY));
  if (!response.ok) {
    failures.push(`${name}@${version}: the registry answered ${response.status}`);
    continue;
  }
  const published = Date.parse((await response.json()).time?.[version] ?? "");
  if (Number.isNaN(published)) {
    failures.push(`${name}@${version}: no publish time found`);
  } else if (Date.now() - published < COOL_DOWN_MS) {
    failures.push(`${name}@${version}: published ${new Date(published).toISOString()}, less than 7 days ago`);
  }
}

if (failures.length > 0) {
  console.error("Lock age check failed. Pin each package below to an older version with overrides:");
  for (const failure of failures) console.error(`  ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`Lock age check passed: ${checked} package(s) outside ${EXEMPT_SCOPE} are at least 7 days old.`);
}
