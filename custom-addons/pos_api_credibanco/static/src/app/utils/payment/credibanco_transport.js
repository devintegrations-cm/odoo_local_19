/** @odoo-module */

/**
 * WebSocket transport of the terminal bridge.
 *
 * Three properties are load-bearing:
 *
 * 1. Every failure settles the promise. The payment screen blocks while waiting
 *    and a promise left pending would freeze the register until the page is
 *    reloaded, so `timeout`, `onerror` and `onclose` all reject.
 * 2. One connection per browser and one request in flight. The bridge answers
 *    every connected browser (it broadcasts), and the terminal itself only
 *    handles one transaction at a time, so serialising here keeps a response
 *    from being applied to the wrong operation.
 * 3. A response is refused when it carries a reference (42, 53 or 43) that
 *    contradicts the request, and an approval of a sale also when it carries
 *    none that matches (see `answerMatches`): the bridge broadcasts every answer
 *    to every connected browser. Anything else is this request's answer, as in
 *    Odoo 17, which took the first message of the socket. An unreadable message
 *    ("" is what the v1 bridge broadcasts when its TEF client printed no
 *    "Response:" line) is handed to the caller at once instead of being
 *    silently dropped: the caller treats it as an unknown outcome (the sale
 *    stays recoverable), so the cashier is not left waiting for the timeout.
 */
import {
    CODE_APPROVED,
    answerMatches,
    parseAnswer,
} from "@pos_api_credibanco/app/utils/payment/credibanco_protocol";

// Same as pos.payment.method.CREDIBANCO_TIMEOUT_DEFAULT, for a method without a
// value (MOD-6: bridge 60 + 90 s plus 10 s of margin, so the browser outlives it).
const DEFAULT_TIMEOUT_MS = 160000;

export class CredibancoTransport {
    constructor() {
        this.socket = null;
        this.queue = [];
        this.inFlight = null;
    }

    /**
     * @param {String} packet fully built protocol packet
     * @param {Object} config { ip_host, port, timeout, expect }
     * @returns {Promise<String>} raw terminal answer belonging to this request
     */
    send(packet, config = {}) {
        return new Promise((resolve, reject) => {
            this.queue.push({ packet, config, resolve, reject, ignored: 0, startedAt: Date.now() });
            this._pump();
        });
    }

    /**
     * Drops the connection and fails the request in flight. Used when the cashier
     * cancels or leaves the payment screen: a late answer must not be applied to
     * anything. Queued requests are kept: they reconnect on their own.
     */
    abort() {
        const pending = this.inFlight;
        this.inFlight = null;
        this._closeSocket();
        if (pending) {
            clearTimeout(pending.timer);
            pending.reject(new Error("credibanco_aborted"));
        }
        this._pump();
    }

    async _pump() {
        if (this.inFlight || !this.queue.length) {
            return;
        }
        const job = this.queue.shift();
        this.inFlight = job;
        try {
            await this._connect(job);
        } catch (error) {
            this._settle(job, "reject", error);
            this._pump();
        }
    }

    _connect(job) {
        return new Promise((resolve, reject) => {
            const { config } = job;
            const socket = new WebSocket(this._url(config));
            this.socket = socket;
            job.socket = socket;

            const timeout =
                (Number(config.timeout) || DEFAULT_TIMEOUT_MS / 1000) * 1000;
            job.timer = setTimeout(() => {
                reject(new Error("credibanco_timeout"));
                this._closeSocket();
            }, timeout);

            socket.onopen = () => {
                // From here on the terminal may act on the request: a later failure
                // leaves the outcome unknown (see `sent` in _settle).
                job.sent = true;
                socket.send(job.packet);
            };
            socket.onmessage = (event) => {
                if (!this._belongs(job, event.data)) {
                    // Somebody else's answer (the bridge broadcasts): ignore it
                    // and keep waiting for ours, or time out honestly. Logged
                    // without card data, so a store can tell this case apart
                    // from a bridge that never answers.
                    job.ignored += 1;
                    const other = parseAnswer(event.data)?.values || {};
                    console.warn("Credibanco: respuesta de otra transacción ignorada", {
                        esperado: job.config.expect,
                        recibido: { 0: other["0"], 42: other["42"], 43: other["43"], 53: other["53"] },
                    });
                    return;
                }
                resolve(event.data);
                this._closeSocket();
            };
            socket.onerror = () => reject(new Error("credibanco_connection_error"));
            socket.onclose = () => reject(new Error("credibanco_closed"));
        }).then(
            (raw) => this._settle(job, "resolve", raw),
            (error) => this._settle(job, "reject", error)
        );
    }

    /**
     * Does this answer belong to this request?
     *
     * `expect` maps protocol positions to the values sent; see `answerMatches`.
     * With `identifyApproval` an approval must carry a matching reference. An
     * unreadable message belongs to the request (see point 3 of the header).
     */
    _belongs(job, raw) {
        const { expect, identifyApproval } = job.config;
        if (!expect || !Object.keys(expect).length) {
            return true;
        }
        const parsed = parseAnswer(raw);
        if (!parsed) {
            return true;
        }
        return answerMatches(expect, parsed.values, {
            requireMatch: Boolean(identifyApproval) && parsed.code === CODE_APPROVED,
        });
    }

    _settle(job, kind, value) {
        clearTimeout(job.timer);
        if (kind === "reject" && value && typeof value === "object") {
            // Whether the packet left the browser: a connection that never opened
            // sent nothing (no sale to recover), a timeout after sending did.
            value.sent = Boolean(job.sent);
            // For the diagnosis at the store: how long it waited and whether the
            // bridge did answer, only with other transactions' references.
            value.ignored = job.ignored || 0;
            value.elapsed = Date.now() - (job.startedAt || Date.now());
        }
        if (this.inFlight === job) {
            this.inFlight = null;
        }
        job[kind](value);
        this._pump();
    }

    _closeSocket() {
        const socket = this.socket;
        this.socket = null;
        if (socket && socket.readyState <= WebSocket.OPEN) {
            socket.onclose = null;
            socket.onerror = null;
            socket.onmessage = null;
            try {
                socket.close();
            } catch (error) {
                // Already closing.
            }
        }
    }

    /**
     * Siempre ws://, como Odoo 17 (origin/main api_credibanco.js:7). El puente v1
     * de las tiendas no tiene TLS: con wss:// (lo que hacía la versión anterior de
     * 19 cuando el POS se abre por https, como en Odoo.sh) ningún cobro conectaba.
     * Que el navegador permita ws:// desde una página https depende de la
     * configuración del equipo de la tienda, igual que en 17.
     */
    _url({ ip_host, port }) {
        return `ws://${ip_host}:${port}/ws`;
    }
}
