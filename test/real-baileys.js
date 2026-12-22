/**
 * Runs a whole pairing through the REAL Baileys, with only the network replaced.
 *
 * pairing-flow.js fakes Baileys, so it can't notice Baileys and WhatsApp
 * disagreeing. That is how "bad-request" reached users: from WhatsApp Web
 * 2.3000.1058 on, asking for encryption keys by phone number is refused, and
 * they must be requested by LID. The stand-in server below enforces that.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const jsQR = require("jsqr");
const { PNG } = require("pngjs");
const b = require("@whiskeysockets/baileys");

const ME = "15551234567";
const LID = "777000000000001";
const CONTACTS = 400;

const node = (tag, attrs = {}, content) => ({ tag, attrs, content });
const uint = (n, len) => { const x = Buffer.alloc(len); x.writeUIntBE(n, 0, len); return x; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, timeout = 25_000) => {
  for (const end = Date.now() + timeout; Date.now() < end; await wait(100)) if (fn()) return true;
  return false;
};

const uploads = [];
const messages = [];
const sockets = [];
let serverKeys = 0;
let limited = false;
let done = false;
let refusals = 0;

async function keyBundle(jid) {
  const identity = b.Curve.generateKeyPair();
  const signed = await b.signedKeyPair(identity, 1);
  const pub = (k) => Buffer.from(k.public);
  return node("user", { jid }, [
    node("registration", {}, uint(1234, 4)),
    node("type", {}, Buffer.from([5])),
    node("identity", {}, pub(identity)),
    node("skey", {}, [node("id", {}, uint(1, 3)), node("value", {}, pub(signed.keyPair)), node("signature", {}, Buffer.from(signed.signature))]),
    node("key", {}, [node("id", {}, uint(9, 3)), node("value", {}, pub(b.Curve.generateKeyPair()))]),
  ]);
}

/** What WhatsApp would answer. */
async function answer(request) {
  const ok = (content = []) => node("iq", { id: request.attrs.id, type: "result" }, content);
  const refuse = () => node("iq", { id: request.attrs.id, type: "error" }, [node("error", { code: "400", text: "bad-request" })]);
  const children = Array.isArray(request.content) ? request.content : [];
  const find = (tag) => children.find((c) => c.tag === tag);

  if (find("link_code_companion_reg") && limited) {
    refusals += 1;
    return node("iq", { id: request.attrs.id, type: "error" }, [node("error", { code: "429", text: "rate-overlimit" })]);
  }
  if (find("count")) return ok([node("count", { value: String(serverKeys) })]);
  if (find("digest")) return ok([node("digest")]);
  if (find("list") && request.attrs.xmlns === "encrypt") {
    serverKeys += find("list").content.length;
    uploads.push(find("list").content.length);
    await wait(50);
    return ok();
  }
  if (find("key")) {
    const jids = find("key").content.map((u) => u.attrs.jid);
    if (jids.some((jid) => !jid.endsWith("@lid"))) return refuse();
    return ok([node("list", {}, await Promise.all(jids.map(keyBundle)))]);
  }
  if (find("usync")) {
    const asked = find("usync").content.find((c) => c.tag === "list").content;
    const users = [...new Set(asked.map((u) => u.attrs.jid).filter(Boolean))];
    return ok([node("usync", {}, [node("list", {}, users.map((jid) =>
      node("user", { jid }, [
        node("devices", {}, [node("device-list", {}, [node("device", { id: "0" })])]),
        node("lid", { val: `${LID}@lid` }),
      ])
    ))])]);
  }
  return ok();
}

function makeOfflineSocket(config) {
  const sock = b.makeWASocket({ ...config, waWebSocketUrl: "ws://127.0.0.1:9" });
  Object.defineProperty(sock.ws, "isOpen", { get: () => true });
  sock.ws.socket.removeAllListeners();
  sock.ws.socket.on("error", () => {});
  sock.ws.socket.send = (frame, done) => {
    if (typeof done === "function") done();
    (async () => {
      let request;
      for (const header of [3, 7, 11]) {
        try { request = await b.decodeBinaryNode(Buffer.from(frame).subarray(header)); } catch {}
        if (request?.tag) break;
      }
      if (request?.tag === "message") messages.push(request);
      if (request?.tag === "iq") sock.ws.emit(`TAG:${request.attrs.id}`, await answer(request));
    })();
  };
  sockets.push(sock);
  return sock;
}

const realRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  const loaded = realRequire.apply(this, arguments);
  if (id !== "@whiskeysockets/baileys") return loaded;
  return { ...loaded, default: makeOfflineSocket, fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1060042243] }) };
};
const { startPairing, getJob } = require("../src/pair");
const { MAX_LENGTH } = require("../src/session-id");
Module.prototype.require = realRequire;

let failures = 0;
const assert = (ok, label, detail = "") => {
  if (!ok) failures += 1;
  console.log(`  ${ok ? "✅" : "❌"} ${label}${detail ? `  ${detail}` : ""}`);
};
const crashes = [];
process.on("unhandledRejection", (err) => crashes.push(err.message));

/** The phone accepted: WhatsApp hands over the account, then restarts us. */
async function link() {
  sockets[0].ev.emit("creds.update", {
    me: { id: `${ME}:9@s.whatsapp.net`, lid: `${LID}:9@lid`, name: "Test" },
    account: { details: Buffer.alloc(8), accountSignatureKey: Buffer.alloc(32), accountSignature: Buffer.alloc(64), deviceSignature: Buffer.alloc(64) },
    registered: true,
  });
  sockets[0].ws.emit("CB:stream:error", node("stream:error", { code: "515" }));
  assert(await until(() => sockets.length === 2), "reconnected after the 515 restart");
}
const login = () =>
  sockets[1].ws.emit("CB:success", node("success", { lid: `${LID}:9@lid`, t: String(Math.floor(Date.now() / 1000)) }));

const begin = async (title, phone) => {
  console.log(`\n── ${title} ${"─".repeat(Math.max(2, 48 - title.length))}\n`);
  sockets.length = messages.length = uploads.length = 0;
  serverKeys = 0;
  const job = await startPairing(phone, { site: "https://example.com" });
  await until(() => sockets.length === 1); // it connects in the background
  return { view: () => getJob(job.id), dir: path.join(os.tmpdir(), `pair-${job.id}`) };
};
const finished = (view) => until(() => ["sent", "failed"].includes(view().state));
const trail = (view) => view().trail.map((e) => `  ${e.at}ms ${e.event} ${e.detail ?? ""}`).join("\n");

/** What a phone's camera would read off the page. */
function scan(dataUrl) {
  const png = PNG.sync.read(Buffer.from(dataUrl.split(",")[1], "base64"));
  return jsQR(new Uint8ClampedArray(png.data), png.width, png.height)?.data;
}

async function byCode() {
  const { view, dir } = await begin("By code", ME);
  assert(await until(() => view().code), "pairing code issued");
  assert(!view().qr, "no QR shown to someone using a code");
  await link();

  // Logged in, on an account with plenty of contacts being cached to disk.
  login();
  for (let i = 0; i < CONTACTS; i++) {
    fs.writeFileSync(path.join(dir, `lid-mapping-${i}.json`), '"1"');
    fs.writeFileSync(path.join(dir, `session-${i}.0.json`), JSON.stringify("x".repeat(900)));
  }

  await finished(view);
  assert(view().state === "sent", "session ID delivered", view().error || "");
  assert(messages.length === 2, "two messages reached WhatsApp", `got ${messages.length}`);
  assert(uploads.join() === "30", "30 keys registered, not 812", `uploads: ${uploads.join()}`);

  const packed = view().trail.find((e) => e.event === "session-packed")?.detail || "";
  const length = Number(packed.match(/(\d+) chars/)?.[1]);
  assert(length > 5_000 && length <= MAX_LENGTH + 100, "ID is short enough to send and paste", packed);

  // A save that lands after the directory is wiped must not kill the server.
  sockets[1].ev.emit("creds.update", { lastPropHash: "late" });
  await wait(300);
  assert(!fs.existsSync(dir), "credentials wiped");
  if (failures) console.log(trail(view));
}

async function byScanning() {
  const { view, dir } = await begin("By QR", null);
  const shown = [];
  sockets[0].ev.on("connection.update", ({ qr }) => qr && shown.push(qr));
  sockets[0].ws.emit("CB:iq,type:set,pair-device", node("iq", { id: "1" }, [
    node("pair-device", {}, ["first-ref", "second-ref"].map((ref) => node("ref", {}, Buffer.from(ref)))),
  ]));
  assert(await until(() => view().qr), "QR shown");
  assert(view().state === "waiting", "waiting for the scan");
  assert(shown.length === 1 && scan(view().qr) === shown[0], "a phone reads exactly what Baileys issued");
  await wait(2800); // a code would have been requested by now
  assert(!view().code && !refusals && !view().trail.some((e) => e.event === "requesting-code"), "no pairing code requested");
  assert(!JSON.stringify(view().trail).includes("first-ref"), "QR contents kept out of the debug trail");

  await link();
  assert(!view().qr, "QR taken down once scanned");
  login();
  await finished(view);
  assert(view().state === "sent", "session ID delivered", view().error || "");
  assert(messages.length === 2, "two messages reached WhatsApp", `got ${messages.length}`);
  assert(!fs.existsSync(dir), "credentials wiped");
  if (failures) console.log(trail(view));
}

async function refusedCode() {
  limited = true;
  const { view, dir } = await begin("Too many codes", ME);
  await finished(view);
  assert(view().state === "failed" && refusals === 1, "stops after one refusal", `asked ${refusals} time(s)`);
  assert(view().rateLimited, "page is told it is a limit, so it can offer a QR");
  assert(/at least an hour/.test(view().error), "says to wait, in plain words", view().error);
  assert(!fs.existsSync(dir), "credentials wiped");
  limited = false;
}

(async () => {
  await byCode();
  await byScanning();
  await refusedCode();
  done = true;
  assert(!crashes.length, "no unhandled errors in any of it", crashes.join("; "));
  console.log(failures ? `\n❌ ${failures} assertion(s) failed\n` : "\n✅ all real-Baileys assertions passed\n");
  process.exit(failures ? 1 : 0);
})().catch((err) => {
  console.error("\n❌ the test itself broke:", err);
  process.exit(1);
});
// Running out of things to wait for is not a pass.
process.on("exit", (code) => { if (!done && !code) process.exitCode = 1; });
