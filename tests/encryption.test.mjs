// Run: node --test tests/*.test.mjs   (Node 22.18+)
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertEncryptionConfigured, decrypt, decryptWithInfo, encrypt } from "../lib/encryption.ts";

const OLD_DEFAULT = "32-char-secret-key-change-in-prod";
const OWN = "a".repeat(8) + "B7_x-".repeat(5);
const SAVED = "sk-test-not-a-real-key-Wxyz";

// The code as it was before this change.
function legacyEncrypt(text, key) {
  const iv = crypto.randomBytes(16);
  const c = crypto.createCipheriv("aes-256-cbc", Buffer.from(key.padEnd(32, "0").slice(0, 32), "utf8"), iv);
  return iv.toString("hex") + ":" + Buffer.concat([c.update(text, "utf8"), c.final()]).toString("hex");
}
function env(key, previous) {
  for (const [k, v] of [["ENCRYPTION_KEY", key], ["ENCRYPTION_KEY_PREVIOUS", previous]])
    v === undefined ? delete process.env[k] : (process.env[k] = v);
}

test("refuses a missing, blank, short or example key", () => {
  for (const bad of [undefined, "", "   ", "too-short", OLD_DEFAULT, OLD_DEFAULT.slice(0, 32), "0".repeat(32)]) {
    env(bad);
    assert.throws(() => assertEncryptionConfigured(), { name: "EncryptionConfigError" });
    assert.throws(() => encrypt("x"), { name: "EncryptionConfigError" });
  }
});

test("rows saved earlier with your own key still open, with no migration", () => {
  env(OWN);
  assert.deepEqual(decryptWithInfo(legacyEncrypt(SAVED, OWN), "Wxyz"), { text: SAVED, usedPrevious: false });
});

test("rows saved with the old default open only while it is listed as previous", () => {
  const row = legacyEncrypt(SAVED, OLD_DEFAULT);
  env(OWN);
  assert.throws(() => decrypt(row, "Wxyz"), /cannot be decrypted/);
  env(OWN, `some-other-old-key,${OLD_DEFAULT}`);
  assert.deepEqual(decryptWithInfo(row, "Wxyz"), { text: SAVED, usedPrevious: true });
});

test("a previous key is never used to encrypt", () => {
  env(OWN, OLD_DEFAULT);
  const fresh = encrypt(SAVED);
  env(OWN);
  assert.equal(decrypt(fresh, "Wxyz"), SAVED);
});

test("a wrong key never returns garbage", () => {
  env(OWN);
  for (let i = 0; i < 3000; i++)
    assert.throws(() => decrypt(legacyEncrypt(SAVED, crypto.randomBytes(16).toString("hex")), "Wxyz"));
});

test("script: check writes nothing, apply moves, a second run is a no-op, restore undoes", async () => {
  const table = [
    { id: "a1", keyHash: "Wxyz", encryptedKey: legacyEncrypt(SAVED, OLD_DEFAULT) },
    { id: "b2", keyHash: "Wxyz", encryptedKey: legacyEncrypt(SAVED, OWN) },
    { id: "c3", keyHash: "Wxyz", encryptedKey: legacyEncrypt(SAVED, "a-key-nobody-has-any-more") },
  ];
  const before = structuredClone(table);
  let writes = 0;
  const server = http.createServer(async (req, res) => {
    const q = new URL(req.url, "http://x").searchParams;
    let out;
    if (req.method === "GET") {
      const after = q.get("id")?.replace("gt.", "") ?? "";
      out = table.filter((r) => r.id > after);
    } else {
      let body = "";
      for await (const c of req) body += c;
      out = table.filter((r) => `eq.${r.id}` === q.get("id") && `eq.${r.encryptedKey}` === q.get("encryptedKey"));
      for (const r of out) Object.assign(r, JSON.parse(body)), writes++;
    }
    res.end(JSON.stringify(out));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const run = (...args) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, ["scripts/reencrypt-keys.mjs", ...args], {
        env: { PATH: process.env.PATH, NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${server.address().port}`,
               SUPABASE_SERVICE_ROLE_KEY: "test", ENCRYPTION_KEY: OWN, ENCRYPTION_KEY_PREVIOUS: OLD_DEFAULT },
      });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (out += d));
      p.on("close", (code) => resolve({ code, out }));
    });
  try {
    const backup = join(mkdtempSync(join(tmpdir(), "leashly-")), "backup.json");

    const check = await run();
    assert.match(check.out, /previous key:\s+1\n.*any key:\s+1/);
    assert.equal(writes, 0);

    const apply = await run("--apply", backup);
    assert.match(apply.out, /Moved: 1 of 1/);
    env(OWN);
    assert.equal(decrypt(table[0].encryptedKey, "Wxyz"), SAVED);
    assert.deepEqual(table.slice(1), before.slice(1));
    for (const text of [check.out, apply.out, readFileSync(backup, "utf8")]) assert.ok(!text.includes(SAVED));

    assert.match((await run()).out, /previous key:\s+0/);
    assert.equal(writes, 1);

    assert.match((await run("--restore", backup)).out, /Restored: 1/);
    assert.deepEqual(table, before);
  } finally {
    server.close();
  }
});
