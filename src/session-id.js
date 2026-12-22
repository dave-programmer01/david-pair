const fs = require("fs");
const path = require("path");

/** One-time keys to register while pairing. See registerSmallKeyBatch in pair.js. */
const PRE_KEYS = 30;

/**
 * WhatsApp cuts text messages off at 65,536 characters, and hosts cap the size
 * of an environment variable, which is where most people paste this. A normal
 * ID is around 12,000.
 */
const MAX_LENGTH = 30_000;

const preKeyId = (file) => Number(file.match(/^pre-key-(\d+)\.json$/)?.[1]) || null;

/**
 * Pack a session directory into one pasteable string: a JSON object of
 * filename → base64 contents, itself base64 encoded.
 *
 * Only what the bot can't get back on its own goes in. Baileys also stores
 * phone/LID mappings, device lists and similar caches, one file per contact,
 * and on a busy account those alone would make the ID too long to send.
 */
async function buildSessionId(dir) {
  const names = (await fs.promises.readdir(dir)).filter((f) => f.endsWith(".json"));

  const required = [
    "creds.json",
    ...names.filter((f) => f.startsWith("app-state-sync-key-")),
    ...names.filter(preKeyId).sort((a, b) => preKeyId(a) - preKeyId(b)).slice(0, PRE_KEYS),
  ];
  // Nice to have: without these WhatsApp just sets the chat's encryption up again.
  const optional = names.filter((f) => /^(session|identity-key|sender-key(?!-memory))-/.test(f));

  const files = {};
  let size = 0;
  const add = async (file) => {
    const data = (await fs.promises.readFile(path.join(dir, file))).toString("base64");
    const cost = Math.ceil(((file.length + data.length + 6) * 4) / 3);
    if (!required.includes(file) && size + cost > MAX_LENGTH) return;
    files[file] = data;
    size += cost;
  };
  for (const file of [...required, ...optional]) await add(file);

  const sessionId = `David~${Buffer.from(JSON.stringify(files)).toString("base64")}`;
  return { sessionId, fileCount: Object.keys(files).length, preKeys: names.filter(preKeyId).length };
}

module.exports = { buildSessionId, PRE_KEYS, MAX_LENGTH };
