const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const pino = require("pino");
const QRCode = require("qrcode");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  generateMessageIDV2,
  DisconnectReason,
} = require("@whiskeysockets/baileys");

const { deployMessage } = require("./tutorial");
const { buildSessionId, PRE_KEYS } = require("./session-id");

const logger = pino({ level: "silent" });

// A pairing attempt is abandoned if the code isn't used within this window.
const JOB_TTL = 5 * 60_000;
// Reconnects are expected (see below), but a socket that keeps flapping should
// give up rather than hold a slot for the full TTL.
const MAX_ATTEMPTS = 6;

// Once linked, how long a delivery may take before the time limit applies to it.
const DELIVERY_GRACE = 60_000;
const ACK_WAIT = 8_000;

const jobs = new Map();

const publicView = (job) => ({
  id: job.id,
  state: job.state,
  code: job.code || null,
  // A picture of the QR code, only while there is one to scan.
  qr: job.qr || null,
  error: job.error || null,
  // Set when a new code would be refused too, so the page can suggest a QR.
  rateLimited: !!job.rateLimited,
  sentTo: job.sentTo || null,
  // A plain event trail so a failed pair can be diagnosed from the browser.
  // Deliberately carries no credentials and no phone number.
  trail: job.trail || [],
});

// Finished jobs hold no credentials — those are wiped the moment the socket
// closes — so they're kept around a while longer purely so their event trail
// can still be read after a failure.
const FINISHED_TTL = 30 * 60_000;
const isFinished = (job) => ["sent", "failed"].includes(job.state);

function reap() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    const age = now - job.createdAt;
    if (isFinished(job)) {
      if (age > FINISHED_TTL) jobs.delete(id);
    } else if (age > JOB_TTL) {
      job.abort?.();
      // Left in the map so the trail survives; reaped by the branch above.
    }
  }
}
setInterval(reap, 30_000).unref();

/**
 * Register a small batch of one-time keys, before Baileys registers its own.
 *
 * On first login Baileys 7 uploads 812, and every one has to travel inside the
 * session ID for the bot to use it: that makes an ID of 264,000 characters,
 * four times what WhatsApp will send. Baileys runs one upload at a time, so
 * starting ours at login means its own waits for it and then does nothing.
 * The bot tops the supply back up once it is running.
 */
const registerSmallKeyBatch = (sock) => sock.uploadPreKeys(PRE_KEYS);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Send a text and wait for WhatsApp to confirm it. sendMessage() resolves once
 * the bytes have left, which says nothing about whether they were accepted.
 */
async function sendConfirmed(sock, jid, text) {
  const messageId = generateMessageIDV2(sock.user?.id);
  let stop;
  const answer = new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve("unconfirmed"), ACK_WAIT);
    const onAck = ({ attrs }) => {
      if (attrs.id !== messageId) return;
      if (attrs.error) reject(new Error(`WhatsApp refused the message (${attrs.error})`));
      else resolve("confirmed");
    };
    const onUpdate = ({ connection, lastDisconnect }) => {
      if (connection === "close") reject(lastDisconnect?.error || new Error("Connection Closed"));
    };
    sock.ws.on("CB:ack,class:message", onAck);
    sock.ev.on("connection.update", onUpdate);
    stop = () => {
      clearTimeout(timer);
      sock.ws.off("CB:ack,class:message", onAck);
      sock.ev.off("connection.update", onUpdate);
    };
  });
  answer.catch(() => {}); // sendMessage may reject first
  try {
    await sock.sendMessage(jid, { text }, { messageId });
    return await answer;
  } finally {
    stop();
  }
}

/**
 * Run one pairing attempt: by code when given a phone number, by QR without one.
 *
 * The important subtlety is that WhatsApp *closes the socket* as part of a
 * successful pairing-code link: once the code is accepted it replies 515
 * (restartRequired), expecting the client to reconnect using the credentials
 * it just wrote. So a close is not necessarily a failure — on 515 the socket
 * is rebuilt against the same auth directory and the code is NOT re-requested,
 * because the credentials already carry the registration.
 *
 * Credential hygiene:
 *   • creds live in a per-request temp directory, never a shared one
 *   • the directory is removed in a finally that also runs on timeout/failure
 *   • the session ID is sent to the user and then dropped — never logged
 */
async function startPairing(phone, { site }) {
  const byQr = !phone;
  const id = crypto.randomBytes(8).toString("hex");
  const dir = path.join(os.tmpdir(), `pair-${id}`);

  const job = {
    id,
    state: "starting",
    code: null,
    qr: null,
    error: null,
    sentTo: null,
    createdAt: Date.now(),
    trail: [],
  };
  jobs.set(id, job);

  // Every step is stamped with ms-since-start, which is what makes a stuck
  // pair readable: you can see whether the code took too long to issue, or
  // WhatsApp closed instantly, or nothing came back at all.
  const note = (event, detail) => {
    const at = Date.now() - job.createdAt;
    job.trail.push({ at, event, ...(detail !== undefined ? { detail } : {}) });
    console.log(`[${id}] +${at}ms ${event}${detail !== undefined ? ` ${detail}` : ""}`);
  };

  (async () => {
    let sock = null;
    let settled = false;
    let attempt = 0;
    let codeRequested = false;
    let credsWritten = false;
    let keysRegistered = false;
    let linkedAt = 0;
    const sent = { id: false, guide: false };
    const dropped = new WeakSet();

    // Baileys saves in the background, and a save that overlaps the wipe puts
    // the login back on disk. So saves are tracked, and refused once wiping.
    let wiping = false;
    const saves = new Set();
    const tracked = (save) => async (...args) => {
      if (wiping) return;
      const running = Promise.resolve(save(...args)).finally(() => saves.delete(running));
      saves.add(running);
      return running;
    };

    const cleanup = async () => {
      wiping = true;
      try {
        // ws.close() — NOT logout(). Logging out would invalidate the very
        // credentials just issued, leaving the user with a dead session ID.
        sock?.ws?.close();
      } catch {}
      await Promise.allSettled([...saves]);
      await fs.promises
        .rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        .catch((err) => note("wipe-failed", err.code));
    };

    const fail = async (message, code) => {
      if (settled) return;
      settled = true;
      job.state = "failed";
      job.error = message;
      job.qr = null;
      note("failed", code ? `status=${code}` : message);
      await cleanup();
    };

    job.abort = () => {
      if (linkedAt && Date.now() - linkedAt < DELIVERY_GRACE) return;
      if (linkedAt) return void fail("Linked, but WhatsApp kept disconnecting before your session ID could be sent. Please try again.");
      void fail(`Timed out — the ${byQr ? "QR code was never scanned" : "code was never used"}.`);
    };

    await fs.promises.mkdir(dir, { recursive: true });
    const auth = await useMultiFileAuthState(dir);
    const { state } = auth;
    const saveCreds = tracked(auth.saveCreds);
    state.keys.set = tracked(state.keys.set.bind(state.keys));
    const { version } = await fetchLatestBaileysVersion();
    note("wa-version", version.join("."));

    /**
     * Send the session ID, then the guide, over a connection that just opened.
     *
     * WhatsApp may drop a new device's connection within seconds of its first
     * login. That is not a failure: the close handler reconnects, which calls
     * this again, and `sent` makes it carry on from where it stopped.
     */
    const deliver = async (live) => {
      const firstOpen = !linkedAt;
      if (firstOpen) {
        linkedAt = Date.now();
        attempt = 1; // the attempts so far went on linking, which worked
      }
      job.state = "linked";
      note("connection-open");

      try {
        // creds.json isn't on disk until the first creds.update lands, and the
        // account JID isn't stable for a moment after open.
        const credsPath = path.join(dir, "creds.json");
        const deadline = Date.now() + 15_000;
        while ((!credsWritten || !fs.existsSync(credsPath)) && Date.now() < deadline) await sleep(400);
        await sleep(firstOpen ? 2500 : 500);
        if (settled || dropped.has(live)) return;

        if (!fs.existsSync(credsPath)) throw new Error("WhatsApp never sent the session data.");

        // sock.user.id carries a :device suffix that will not route.
        const me = jidNormalizedUser(live.user.id);

        // Two messages on purpose: the ID alone is one long-press to copy,
        // with no surrounding text to accidentally select.
        if (!sent.id) {
          // Carries the pre-keys and app-state keys as well as the login, so the
          // bot starts with them in place rather than rebuilding them.
          const { sessionId, fileCount, preKeys } = await buildSessionId(dir);
          note("session-packed", `${fileCount} files, ${preKeys} keys on disk, ${sessionId.length} chars`);
          note("id-sent", await sendConfirmed(live, me, sessionId));
          sent.id = true;
        }
        if (!sent.guide) {
          note("guide-sent", await sendConfirmed(live, me, deployMessage({ site })));
          sent.guide = true;
        }
      } catch (err) {
        if (settled) return;
        const closed = dropped.has(live) || err?.output?.statusCode === DisconnectReason.connectionClosed;
        if (closed) return note("delivery-interrupted", err.message);

        // With the ID delivered they have what they came for, guide or not.
        note(sent.id ? "guide-not-sent" : "delivery-failed", err.message);
        if (!sent.id) return void (await fail(`Linked, but I couldn't send your session ID: ${err.message}`));
      }

      if (settled) return;
      settled = true;
      job.state = "sent";
      job.sentTo = jidNormalizedUser(live.user.id).split("@")[0];
      note("delivered");
      await cleanup();
    };

    const connect = async () => {
      if (settled) return;
      attempt += 1;
      note("socket-open", `attempt ${attempt}`);

      const live = (sock = makeWASocket({
        version,
        auth: state,
        logger,
        printQRInTerminal: false,
        browser: ["Ubuntu", "Chrome", "20.0.04"],
        syncFullHistory: false,
        markOnlineOnConnect: false,
      }));

      sock.ev.on("creds.update", async () => {
        if (!credsWritten) note("creds-first-write");
        credsWritten = true;
        // Uncaught, this would take the server down with everyone else's pairing
        // in progress.
        await saveCreds().catch((err) => note("creds-save-failed", err.message));
      });

      // WhatsApp accepted the login. Must run in this same event, not after
      // `connection: open` — by then Baileys has uploaded its own batch.
      sock.ws.on("CB:success", () => {
        if (keysRegistered) return;
        registerSmallKeyBatch(sock).then(
          () => { keysRegistered = true; note("keys-registered", PRE_KEYS); },
          (err) => note("keys-not-registered", err.message)
        );
      });

      // Only ever request one code — on a reconnect the credentials already
      // carry the registration, and asking again would invalidate it.
      if (!byQr && !codeRequested) {
        codeRequested = true;
        setTimeout(async () => {
          if (settled) return;
          note("requesting-code");
          try {
            const code = await sock.requestPairingCode(phone);
            job.code = String(code).match(/.{1,4}/g).join("-");
            job.state = "waiting";
            note("code-issued");
          } catch (err) {
            if (err.message !== "rate-overlimit") {
              return void (await fail(`WhatsApp wouldn't issue a code: ${err.message}`));
            }
            job.rateLimited = true;
            note("rate-overlimit");
            await fail(
              "WhatsApp has paused pairing codes for this number because too many were requested. " +
                "Wait at least an hour before asking for another — trying sooner can make the wait longer."
            );
          }
        }, 2500);
      }

      sock.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (settled) return;

        if (qr && byQr) {
          // WhatsApp replaces the code every 20 to 60 seconds; the page polls.
          const picture = await QRCode.toDataURL(qr, { margin: 2, width: 560 });
          if (settled || !["starting", "waiting"].includes(job.state)) return;
          if (!job.qr) note("qr-shown");
          job.qr = picture;
          job.state = "waiting";
          return;
        }

        // Baileys always offers a QR on first connect, before the pairing code
        // is requested — that one is routine. A QR arriving *after* a code was
        // issued is the interesting case: it means the code was rejected and
        // Baileys fell back to the QR flow, which this site can't display.
        if (qr) note("qr-offered", job.code ? "after a code was issued — code path may have failed" : "routine, before code request");
        if (connection === "connecting") note("connecting");

        if (connection === "open") return void (await deliver(live));
        if (connection !== "close") return;
        dropped.add(live);

        const code = lastDisconnect?.error?.output?.statusCode;
        const why = lastDisconnect?.error?.message;
        note("closed", `status=${code ?? "none"}${why ? ` "${String(why).slice(0, 60)}"` : ""}`);

        // A real rejection — no amount of reconnecting will help.
        if (code === DisconnectReason.loggedOut || code === DisconnectReason.forbidden) {
          return void (await fail(
            linkedAt
              ? "WhatsApp unlinked this device before your session ID could be sent. Please try again."
              : "The pairing was rejected or cancelled on the phone.",
            code
          ));
        }
        if (code === DisconnectReason.multideviceMismatch) {
          return void (await fail(
            "This number needs multi-device enabled in WhatsApp before it can link.",
            code
          ));
        }

        // Everything else is transient. 515 in particular is the *expected*
        // close after a code is accepted — reconnecting is how pairing
        // completes, not a retry of a failure. It's also the first reliable
        // signal that the code worked, so surface it.
        if (code === DisconnectReason.restartRequired && !linkedAt) {
          job.state = "linking";
          job.qr = null;
        }

        if (attempt >= MAX_ATTEMPTS) {
          return void (await fail(
            "WhatsApp kept dropping the connection. Please try again in a minute.",
            code
          ));
        }

        try {
          sock.ev.removeAllListeners("connection.update");
          sock.ev.removeAllListeners("creds.update");
        } catch {}

        setTimeout(() => connect().catch((e) => fail(e.message)), 1200);
      });
    };

    await connect();
  })().catch(async (err) => {
    job.state = "failed";
    job.error = err.message;
    console.log(`[${id}] crashed: ${err.message}`);
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  return publicView(job);
}

const getJob = (id) => {
  const job = jobs.get(id);
  return job ? publicView(job) : null;
};

module.exports = { startPairing, getJob, jobs, JOB_TTL };
