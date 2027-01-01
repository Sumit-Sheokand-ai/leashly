// Moves saved provider keys from ENCRYPTION_KEY_PREVIOUS to ENCRYPTION_KEY.
// Needs Node 22.18+ (it imports the same lib/encryption.ts that the app uses).
//
//   node scripts/reencrypt-keys.mjs                         check only, writes nothing
//   node scripts/reencrypt-keys.mjs --apply backup.json     back up, then re-encrypt
//   node scripts/reencrypt-keys.mjs --restore backup.json   put the old values back
//
// Env: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ENCRYPTION_KEY,
//      ENCRYPTION_KEY_PREVIOUS (comma-separated, oldest values last)
// It never prints a key. The backup holds encrypted values: keep it out of git.

import { readFileSync, writeFileSync } from "node:fs";

const { assertEncryptionConfigured, decryptWithInfo, encrypt } = await import("../lib/encryption.ts");

const [mode = "--check", file, ...rest] = process.argv.slice(2);
if (!["--check", "--apply", "--restore"].includes(mode) || rest.length || (mode !== "--check") !== Boolean(file)) {
  console.error("Usage: node scripts/reencrypt-keys.mjs [--check | --apply <backup.json> | --restore <backup.json>]");
  process.exit(2);
}

const base = process.env.NEXT_PUBLIC_SUPABASE_URL;
const service = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!base || !service) {
  console.error("Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY first.");
  process.exit(2);
}

async function db(method, params, body) {
  const url = new URL("/rest/v1/ApiKey", base);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method,
    headers: {
      apikey: service,
      Authorization: `Bearer ${service}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Database ${method} failed with HTTP ${res.status}`);
  return res.json();
}

async function allRows() {
  const rows = [];
  for (let after = ""; ; ) {
    const page = await db("GET", {
      select: "id,keyHash,encryptedKey",
      order: "id.asc",
      limit: "500",
      ...(after && { id: `gt.${after}` }),
    });
    if (!page.length) return rows;
    rows.push(...page);
    after = page.at(-1).id;
  }
}

// Writes only if the row still holds the value we read.
async function swap(id, from, to) {
  const changed = await db(
    "PATCH",
    { id: `eq.${id}`, encryptedKey: `eq.${from}`, select: "id" },
    { encryptedKey: to }
  );
  return changed.length === 1;
}

if (mode === "--restore") {
  const { rows } = JSON.parse(readFileSync(file, "utf8"));
  let restored = 0;
  const skipped = [];
  for (const r of rows) {
    if (r.newValue && (await swap(r.id, r.newValue, r.encryptedKey))) restored++;
    else skipped.push(r.id);
  }
  console.log(`Restored: ${restored}. Left as they are (not migrated, or changed since): ${skipped.length}`);
  process.exit(0);
}

assertEncryptionConfigured();

const rows = await allRows();
const plan = [];
const unreadable = [];
let current = 0;
for (const row of rows) {
  try {
    const { text, usedPrevious } = decryptWithInfo(row.encryptedKey, row.keyHash);
    if (!usedPrevious) {
      current++;
      continue;
    }
    const newValue = encrypt(text);
    const back = decryptWithInfo(newValue, row.keyHash);
    if (back.usedPrevious || back.text !== text) throw new Error("round trip failed");
    plan.push({ id: row.id, encryptedKey: row.encryptedKey, newValue });
  } catch {
    unreadable.push(row.id);
  }
}

console.log(`Saved keys:                 ${rows.length}`);
console.log(`Already on ENCRYPTION_KEY:  ${current}`);
console.log(`Still on a previous key:    ${plan.length}`);
console.log(`Not readable with any key:  ${unreadable.length}`);
for (const id of unreadable) console.log(`  not readable: ${id}`);

if (mode === "--apply" && plan.length) {
  // wx: never overwrite an earlier backup.
  writeFileSync(file, JSON.stringify({ rows: plan }, null, 2), { flag: "wx", mode: 0o600 });
  let moved = 0;
  for (const r of plan) {
    if (await swap(r.id, r.encryptedKey, r.newValue)) moved++;
    else console.log(`  changed meanwhile, left alone: ${r.id}`);
  }
  console.log(`Moved: ${moved} of ${plan.length}. Run the check again before you remove ENCRYPTION_KEY_PREVIOUS.`);
}

process.exit(unreadable.length ? 1 : 0);
