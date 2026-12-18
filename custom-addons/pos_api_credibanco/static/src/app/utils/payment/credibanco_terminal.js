/** @odoo-module */

import { _t } from "@web/core/l10n/translation";
import { PaymentInterface } from "@point_of_sale/app/utils/payment/payment_interface";
import { register_payment_method } from "@point_of_sale/app/services/pos_store";
import { markup } from "@odoo/owl";
import { AlertDialog } from "@web/core/confirmation_dialog/confirmation_dialog";
import { ask, makeAwaitable } from "@point_of_sale/app/utils/make_awaitable_dialog";
import { TextListPopup } from "@pos_api_credibanco/app/components/popups/text_list_popup/text_list_popup";
import { CredibancoTransport } from "@pos_api_credibanco/app/utils/payment/credibanco_transport";
import {
    applyRecoveredSale,
    clearMethodPending,
    currentCashierName,
    findLocalPendingLine,
    readMethodPending,
    reconcileAnulationPending,
    reconcileSalePending,
    setMethodPending,
} from "@pos_api_credibanco/app/utils/payment/credibanco_reconcile";
import {
    ANSWER,
    CODE_APPROVED,
    CODE_BRIDGE_UNKNOWN,
    CODE_NO_FINAL_ANSWER,
    CODE_TERMINAL_TIMEOUT,
    TRANSACTION,
    FIELD_LIMITS,
    answerMatches,
    buildPacket,
    cashRegisterRepresentation,
    cashierCode,
    formatMoney,
    getChargedAmount,
    getResponseMessage,
    isDefinitiveRejection,
    parseAnswer,
    protocolAmount,
    protocolField,
    readJson,
    taxBreakdown,
    withoutCardData,
} from "@pos_api_credibanco/app/utils/payment/credibanco_protocol";

/**
 * Textos al cajero. La mayoría son los de Odoo 17 (origin/main
 * payment_screen.js), pedidos por Credibanco: se conservan tal cual, incluida
 * la ortografía, porque son los que conocen las tiendas. Los que nombran teclas
 * de la Lane3000 se reescribieron para el DX4000 (MOD-2): **estos textos son
 * los que verá Credibanco en la certificación**.
 */
const MSG17 = {
    approved: ["Transacción aprobada.", "Transacción realizada exitosamente."],
    connection: ["Error en la petición al datafono.", "Revisar la conexión con el WebSocket."],
    totalValue: ["Error con el valor total.", "El monto a pagar no puede ser igual o menor a 0."],
    partialValue: [
        "Error parametrizando los datos de pago.",
        "El monto parcial debe ser mayor a 0 y menor al monto total.",
    ],
    digits: [
        "Error con la cantidad de digitos de los valores en la orden.",
        "Por favor, contacte con el area de IT.",
    ],
    inconsistent: [
        "Error con los valores de la orden.",
        "Los impuestos y/o propina no pueden presentan igualdad o superioridad en el valor total de la compra.",
    ],
    waitSale: "Oprima el botón verde en el datáfono. El cliente paga con tarjeta o escaneando el QR.",
    waitAnulation:
        "En el datáfono: F6 Anulación → clave del datáfono → pase la tarjeta del cliente o " +
        "pídale que escanee el QR con la misma app con la que pagó.",
    // Recuperación automática (función 00): en las pruebas del DX4000 la
    // operación se inicia en el equipo con F3 Solicitudes.
    waitRecover:
        "Recuperando la última transacción del datáfono. Si el datáfono lo pide: " +
        "F3 Solicitudes → Recuperación última transacción.",
};

/**
 * Host y puerto por defecto de Odoo 17 (origin/main payment_screen.js,
 * generatePaymentWithTerminal y deletePaymentLine: `pos_ip_host || "localhost"`,
 * `pos_websocket_port || "8080"`) para los métodos traídos de 17 con esos
 * campos vacíos; sin ellos el navegador intentaba `ws://false:...`.
 *
 * El nombre de la terminal NO tiene valor por defecto, aunque 17 usaba
 * "dataf001": la higiene de staging y la neutralización (`data/neutralize.sql`)
 * lo vacían justamente para que una base de pruebas no llegue a un datáfono
 * real. Un nombre vacío se rechaza con un aviso antes de enviar nada.
 */
const DEFAULTS17 = { host: "localhost", port: "8080" };

function isJson(raw) {
    try {
        JSON.parse(raw);
        return true;
    } catch {
        return false;
    }
}

/** El aviso de espera se renderiza con `t-out` (HTML), así que se escapa. */
function escapeHtml(text) {
    return String(text)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

/**
 * Credibanco terminal, built on Odoo 19's payment-terminal framework.
 *
 * Registering it as `use_payment_terminal === "credibanco"` buys, from the core,
 * the things the Odoo 17 module reimplemented by hand: one electronic payment at
 * a time, the pending/retry/done status of the payment line, and a hook to run
 * before the payment request is sent.
 *
 * What the cashier sees is deliberately unchanged from Odoo 17: the amount is
 * entered, the four message values are confirmed, and the terminal is asked.
 * `fastPayments` is false so the core does not fire the request before the
 * cashier has fixed a partial amount.
 *
 * Two rules of this class are load-bearing and should not be "simplified":
 *
 * 1. Nothing that identifies a transaction is ever truncated. A value that does
 *    not fit is an error shown to the cashier, never a shortened value: a
 *    shortened cash register or transaction number could be echoed back against
 *    somebody else's sale.
 * 2. Cancellation and anulación echo what was *sent*, read back from the payment
 *    itself.  Recomputing those positions from the session (device ids and
 *    counters move) or taking them from the terminal's answer would pair an
 *    anulación with the wrong transaction.
 */
export class PaymentCredibanco extends PaymentInterface {
    setup(pos, paymentMethod) {
        super.setup(...arguments);
        this.api = new CredibancoTransport();
        // The core's "Reverse Payment" button is the trigger, but the reversal
        // itself is done the Odoo 17 way: send the protocol anulación and
        // register a compensating negative payment line on the order. The core
        // would set the amount to 0 (`reversed` status), which accounting and
        // the bank statement cannot reconcile against: the sale and its
        // cancellation need to be visible as two movements. See
        // `sendPaymentReversal`.
        this.supports_reversals = true;
        this.taxMap = null;
        // MOD-3: hora del último envío sin respuesta, en esta pestaña. La del
        // servidor vive en pos.credibanco.pending y solo la escriben los RPC.
        this._pendingSentAt = null;
        this._pendingAnulationAt = null;
        // 19.0.1.2.0 (C-2): configuración fresca del datáfono, leída del
        // servidor antes de cada cobro. Vacía al entrar: mientras tanto manda
        // la del método cargado con la sesión.
        this._freshConfig = {};
    }

    get fastPayments() {
        return false;
    }

    get paymentMethod() {
        return this.payment_method_id;
    }

    async sendPaymentRequest(uuid) {
        const line = this._getLine(uuid);
        if (!line) {
            return false;
        }

        // A previous sale of this line never got a final answer and may have
        // been approved on the terminal: sending a new sale here would charge
        // the customer twice. The guided reconciliation decides what the
        // datáfono shows (MOD-3); a new sale is only possible once the
        // terminal gave a definitive answer or the cashier declared it absent.
        if (line.credibanco_pending_sale) {
            return reconcileSalePending(this.pos, line, this);
        }

        // M-8: un método sin datáfono no puede cobrar; el servidor tampoco
        // respondería la consulta y el aviso sería «no se sabe si está libre».
        const unassigned = this._unassignedProblem();
        if (unassigned) {
            this._alert(unassigned.title, unassigned.body);
            return false;
        }

        // C-2: mientras el datáfono tenga una venta pendiente —de este pedido
        // o de otro, en esta pestaña o en otra— no se envía ningún cobro.
        // A1: primero las líneas de esta pestaña, que no dependen del
        // servidor; después el servidor, por lo que registraron otras
        // pestañas. Si el servidor responde con error no se cobra: no se sabe
        // si el datáfono está libre. Sin conexión solo queda la revisión local.
        const localPending = findLocalPendingLine(this.pos, this.paymentMethod, line);
        if (localPending) {
            await this._resolveRemotePending({
                amount: localPending.getAmount(),
                order_uuid: localPending.pos_order_id?.uuid,
                at: null,
            });
            return false;
        }
        const { pending, terminal, failed } = await readMethodPending(
            this.pos,
            this.paymentMethod
        );
        if (failed) {
            this._alertPendingUnknown();
            return false;
        }
        // C-2: el datáfono se reconfiguró con la caja abierta: el cambio se
        // aplica en este mismo cobro, antes de validar nada contra él.
        if (terminal) {
            this._applyTerminalConfig(terminal);
        }
        if (pending && !(await this._resolveRemotePending(pending))) {
            return false;
        }

        // Before asking the cashier for anything: without a terminal name the
        // bridge can not route the packet (see DEFAULTS17).
        const problem = this._configProblem();
        if (problem) {
            this._alert(problem.title, problem.body);
            return false;
        }

        // El monto lo eligió el cajero en «Tipo de pago» (payment_screen.js)
        // o lo cambió en la línea antes de reintentar: se vuelve a validar.
        if (!this._validateAmount(line)) {
            return false;
        }

        let prepared;
        try {
            prepared = await this._prepareFields(line);
        } catch (error) {
            console.error("Credibanco: no se pudieron preparar los valores", error);
            this._alert(
                _t("No se pudieron calcular los valores del datáfono"),
                _t(
                    "El punto de venta no pudo preparar la transacción " +
                        "(impuestos o número de transacción). Verifique la conexión " +
                        "con el servidor e intente de nuevo; si persiste, avise a IT."
                )
            );
            return false;
        }
        if (!prepared.ok) {
            this._alert(prepared.title, prepared.body);
            return false;
        }

        // Certificación Credibanco: el cajero ve y confirma los valores que se
        // envían antes de que la trama salga.
        if (!(await this._confirmSummary(prepared.fields))) {
            return false;
        }

        // The references are stored before contacting the device: if the answer
        // never arrives, cancellation and reconciliation still echo this exact
        // sale.
        this._storeReferences(line, prepared.references);

        return this._runSale(line, prepared.fields, prepared.references);
    }

    /**
     * Cancelling while the terminal is waiting is not safe: the customer may
     * approve a second later. So the cancellation goes through the protocol
     * cancellation, and the line stays pending if that fails.
     */
    async sendPaymentCancel(order, uuid) {
        const line = this._getLine(uuid);
        this.api.abort();
        const positions = line && this._sentPositions(line);
        if (!positions) {
            // Nothing was ever sent to the terminal for this line.
            return true;
        }
        // C-2: la configuración fresca se aplica también aquí: esta ruta no
        // pasa por sendPaymentRequest.
        await this._refreshTerminalConfig();
        // No expectation here: the answer of an anulación (OUTPUT_FIELDS_02)
        // carries the terminal reference (43), which a sale that never answered
        // does not have yet.
        const cancelled = await this._send(TRANSACTION.CANCEL, positions);
        if (cancelled?.code === CODE_APPROVED) {
            line.credibanco_pending_sale = "";
            await this._clearMethodPending(line.pos_order_id?.uuid);
            return true;
        }
        this._alert(
            _t("No se pudo cancelar la transacción"),
            _t(
                "El datáfono no confirmó la cancelación. No cancele ni cobre de " +
                    "nuevo: concilie la venta pendiente antes de continuar, o la " +
                    "venta puede quedar registrada en el terminal sin pago en Odoo."
            )
        );
        return false;
    }

    /**
     * Reversal of an approved payment, done the Odoo 17 way so accounting and
     * the bank statement keep seeing a sale and its cancellation as two
     * movements: send the protocol anulación (echoed from the values this
     * payment actually sent plus the reference the terminal returned) and, if
     * the terminal approves it, register a compensating negative payment line.
     *
     * It deliberately returns `false` to the core even on success. `true` would
     * make the core zero the approved line (`setAmount(0)` + `reversed`), which
     * is exactly the single 0-valued record the migration wanted to avoid. With
     * `false`, the core only marks the line non-reversible again and restores
     * `done`, so the `+X` stays and our `-X` line cancels it. This is not a bug
     * to "fix" back to `true`.
     */
    async sendPaymentReversal(uuid) {
        await this.sendAnulation(this._getLine(uuid));
        return false;
    }

    /**
     * Anulación de un pago aprobado (botón X de la línea, como en Odoo 17, o
     * «Reverse» del núcleo). Flujo de 17 con el aviso del DX4000 (MOD-2, sin
     * la clave 3141): pantalla bloqueada con la secuencia F6 Anulación, trama
     * 02 y, si se aprueba, la línea negativa y la notificación «Transacción
     * aprobada.» (MOD-8/UX-3). Ante un resultado incierto (03, 99, timeout,
     * trama ilegible) se abre la conciliación guiada (MOD-3), igual que en una
     * venta.
     *
     * @returns {Promise<Boolean>} true si la anulación quedó aprobada.
     */
    async sendAnulation(line) {
        // MOD-4: BRE-B no se anula por datáfono. La franquicia sale de la
        // línea (materializada desde la 49) o, en pagos antiguos al campo,
        // de la respuesta cruda guardada: la 49 ya viajaba en la venta.
        if (this._isBreB(line)) {
            this._alert(
                _t("Pago BRE-B no anulable"),
                _t(
                    "Los pagos BRE-B no se pueden anular en el datáfono. Registre " +
                        "la devolución con el procedimiento de Credibanco " +
                        "(pendiente de definir) y avise al administrador."
                )
            );
            return false;
        }
        const positions = line && this._sentPositions(line);
        if (!positions) {
            this._alert(
                _t("No se puede anular el pago"),
                _t(
                    "Este pago no guardó las referencias enviadas al datáfono, así " +
                        "que no se puede construir la anulación. Registre una " +
                        "devolución manual y avise a IT."
                )
            );
            return false;
        }
        const order = line.pos_order_id;
        if (order?.payment_ids?.some((p) => p.credibanco_anulation_of === line.uuid)) {
            this._alert(
                _t("Venta ya anulada"),
                _t("Este pago ya tiene registrada su anulación en el datáfono.")
            );
            return false;
        }
        // MOD-8/UX-6: confirmar antes de mandar la anulación al datáfono. La
        // «X» de la línea y el botón «Reverse» del núcleo pasan por aquí.
        const confirmed = await ask(this.pos.dialog, {
            title: _t("Anular pago"),
            body: _t(
                "El datáfono anulará este cobro y el POS registrará una línea " +
                    "negativa en el pedido. ¿Anular?"
            ),
            confirmLabel: _t("Anular"),
            cancelLabel: _t("Volver"),
        });
        if (!confirmed) {
            return false;
        }
        // C-2: configuración fresca del datáfono antes de salir la trama
        // (esta ruta no pasa por sendPaymentRequest).
        await this._refreshTerminalConfig();
        // The anulación of an approved payment can be matched: the terminal
        // returns its own reference (43) in the answer, and we stored it.
        // MOD-3: la hora se guarda para la conciliación guiada, por si la
        // respuesta nunca llega.
        this._pendingAnulationAt = Date.now();
        const reversed = await this._withWaiting(_t(MSG17.waitAnulation), () =>
            this._send(TRANSACTION.CANCEL, positions, {
                [ANSWER.REFERENCE]: positions[ANSWER.REFERENCE],
            })
        );
        if (reversed?.code === CODE_APPROVED) {
            const review = this._addAnulationLine(line, reversed.values);
            this._notifyApproved();
            if (review) {
                await this._alertAndWait(review.title, review.body);
            }
            return true;
        }
        if (reversed?.notSent) {
            this._alert(reversed.title, reversed.body);
            return false;
        }
        // 03, or an anulación that left the browser without a definitive answer
        // (timeout, unreadable answer, 99): the terminal may have reversed the
        // money, so the cashier consults F1 and reconciles (MOD-3) instead of
        // being left with an unexplained state.
        if (
            reversed?.code === CODE_NO_FINAL_ANSWER ||
            reversed?.unknownOutcome ||
            (!reversed && this._lastSendFailure?.sent)
        ) {
            return reconcileAnulationPending(this.pos, line, this);
        }
        if (!reversed) {
            this._alert(_t(MSG17.connection[0]), _t(MSG17.connection[1]));
            return false;
        }
        this._alert(reversed.title, reversed.body);
        return false;
    }

    /**
     * The compensating negative payment line an anulación leaves behind.
     *
     * It is created directly on the order (not through the core's
     * `addPaymentline`) so it carries no electronic `payment_status`: a plain
     * payment line, exactly like the Odoo 17 module registered it, and it is
     * what `_create_payment_moves` turns into the reversal entry at session
     * close. The amount is the *approved* charge with the opposite sign so the
     * order nets to zero.
     *
     * A-5 / MOD-4: with the DX4000, position 40 of the anulación answer *does*
     * include the tip (certified pruebas 18-19: a 10000 + 1597 + 1000 sale is
     * reversed with 40 = 11000), so it matches the original line and the order
     * nets to zero. When it differs from the line, the terminal's amount is
     * the one booked — it is what the acquirer actually reversed — and a
     * review alert asks the cashier to check the order.
     *
     * The references copied from the cancelled line are what ties it to the
     * sale for audit; `credibanco_anulation_of` is the marker the delete guard
     * uses to keep it from being removed without the terminal's reversal.
     *
     * @returns {Object|null} review alert when the terminal reversed an amount
     *   different from the line, null when they match.
     */
    _addAnulationLine(originalLine, answerValues) {
        const order = originalLine.pos_order_id;
        const anulation = this.pos.models["pos.payment"].create({
            pos_order_id: order,
            payment_method_id: this.payment_method_id,
        });
        const originalAmount = Math.abs(originalLine.getAmount());
        let amount = originalAmount;
        let review = null;
        const terminalAmount = answerValues ? getChargedAmount(answerValues) : null;
        if (terminalAmount !== null && Math.round(terminalAmount) !== Math.round(originalAmount)) {
            amount = Math.abs(terminalAmount);
            review = {
                title: _t("Monto de anulación distinto"),
                body: _t(
                    "El datáfono anuló %s y la venta original era %s. Revise el " +
                        "pedido y avise al administrador.",
                    this._money(terminalAmount),
                    this._money(originalAmount)
                ),
            };
        }
        anulation.setAmount(-amount);
        anulation.credibanco_cash_register = originalLine.credibanco_cash_register;
        anulation.credibanco_number_transaction = originalLine.credibanco_number_transaction;
        anulation.credibanco_operator = originalLine.credibanco_operator;
        anulation.credibanco_anulation_of = originalLine.uuid;
        // Ya anulada: sin «Reverse» del núcleo (la X tampoco se ofrece).
        originalLine.can_be_reversed = false;
        if (answerValues) {
            anulation.credibanco_response = JSON.stringify(withoutCardData(answerValues));
        }
        const approval = originalLine.credibanco_approval_number || "";
        anulation.credibanco_approval_number = approval
            ? `Anul. de ${approval}`
            : _t("Anulación");
        anulation.setReceiptInfo(`\n${_t("Anulación de una venta Credibanco")}\n`);
        // Odoo 17: voucher = posición 1 de la respuesta de la anulación.
        this._setVoucher(anulation, answerValues?.[ANSWER.AUTHORIZATION_CODE]);
        return review;
    }

    // ------------------------------------------------------------------
    // Sale
    // ------------------------------------------------------------------

    async _runSale(line, fields, references) {
        // The sale is marked pending *before* the packet can leave, and the mark
        // only goes away with a definitive answer (approved, or refused by the
        // terminal) or when nothing was sent. From then on the outcome is unknown
        // until the terminal says otherwise: a reload during the wait, a timeout,
        // an unreadable answer or a 99 must leave the sale for the guided
        // reconciliation, never let the next press of the button start a second
        // charge.
        const positions = this._positions(references);
        // M-1: el monto enviado queda con la pendiente; la conciliación compara
        // contra él, no contra la línea.
        positions.amount = line.getAmount();
        line.credibanco_pending_sale = JSON.stringify(positions);
        // MOD-3/C-2: la pendiente también en el servidor, antes de que el
        // paquete salga: una recarga u otra pestaña deben ver el datáfono
        // ocupado. Sin conexión no se frena el cobro: sendPaymentRequest ya
        // revisó las pendientes de esta pestaña y la línea local la marca. Un
        // error del servidor sí lo frena (A1).
        const registered = await setMethodPending(
            this.pos,
            this.paymentMethod,
            positions,
            line.getAmount(),
            line.pos_order_id?.uuid
        );
        if (registered.archived) {
            // I-2: el datáfono se archivó entre la consulta y el registro (o
            // la pestaña tenía la configuración vieja): no se envía nada.
            line.credibanco_pending_sale = "";
            this._applyTerminalConfig(registered.archived);
            const problem = this._configProblem();
            if (problem) {
                this._alert(problem.title, problem.body);
            }
            return false;
        }
        if (registered.blocked) {
            // R-13: otra pestaña registró una venta de otro pedido en este
            // datáfono entre la consulta y el registro. No se envía nada.
            line.credibanco_pending_sale = "";
            await this._resolveRemotePending(registered.blocked);
            return false;
        }
        if (registered.failed) {
            line.credibanco_pending_sale = "";
            this._alertPendingUnknown();
            return false;
        }
        this._pendingSentAt = registered.pendingAt;
        if (registered.pendingAt) {
            // 19.0.1.2.1: la línea sabe que su venta quedó en el servidor. Solo
            // así la recuperación puede afirmar, si el servidor ya no la tiene,
            // que se liberó o se recuperó en otro pedido (no registrarla dos
            // veces). No viaja al datáfono: las tramas se arman por posición.
            positions.registered = true;
            line.credibanco_pending_sale = JSON.stringify(positions);
        }

        // The answer of a sale carries 42 (and, with the v1 bridge, 53) back
        // (functionsFields.ini: OUTPUT_FIELDS_01), so the response can be matched
        // to this request, and an approval must match (see `_matchPositions`).
        const result = await this._withWaiting(this._waitSaleMessage(fields), () =>
            this._send(TRANSACTION.SALE, fields, this._matchPositions(references), {
                identifyApproval: true,
            })
        );

        if (result?.notSent || (!result && !this._lastSendFailure?.sent)) {
            // Nothing reached the terminal: no sale to reconcile.
            line.credibanco_pending_sale = "";
            await this._clearMethodPending(line.pos_order_id?.uuid);
            if (result) {
                this._alert(result.title, result.body);
            } else {
                // The socket never opened (Odoo 17 message).
                this._alert(_t(MSG17.connection[0]), _t(MSG17.connection[1]));
            }
            return false;
        }

        if (!result || result.unknownOutcome) {
            // Sent, but no definitive answer: the exact sale stays pending and
            // is recovered from the terminal (if enabled) or reconciled by the
            // cashier against F1 Consulta (MOD-3), never retried blind.
            return this._resolveUncertainSale(line);
        }

        if (result.code === CODE_APPROVED) {
            line.credibanco_pending_sale = "";
            await this._clearMethodPending(line.pos_order_id?.uuid);
            this._applyApprovedSale(line, result.values);
            this._notifyApproved();
            return true;
        }

        if (result.code === CODE_NO_FINAL_ANSWER) {
            // "03": the transaction is still running on the terminal. The
            // outcome is decided at the device, not by a protocol function.
            return this._resolveUncertainSale(line);
        }

        if (result.code === CODE_TERMINAL_TIMEOUT) {
            // "13": the terminal itself gave up waiting, so the outcome of the
            // sale is unknown (A-1: resultado incierto, no un rechazo). The
            // mark stays and the guided reconciliation decides.
            return this._resolveUncertainSale(line);
        }

        if (isDefinitiveRejection(result.code)) {
            // A-1: 02, 05, 06, 09-12 y 15. El datáfono respondió y no hubo
            // cobro, así que la venta no ocurrió y la marca se limpia.
            line.credibanco_pending_sale = "";
            await this._clearMethodPending(line.pos_order_id?.uuid);
            this._alert(result.title, result.body);
            return false;
        }

        // A-1: cualquier otro código (desconocido o vacío) es resultado
        // incierto, no un rechazo. La conciliación guiada (MOD-3) decide; el
        // aviso no puede afirmar que se rechazó, o el cajero cobraría dos veces.
        return this._resolveUncertainSale(line);
    }

    /**
     * Venta enviada sin respuesta definitiva. Con «Recuperación automática»
     * encendida en el datáfono se pide primero la última transacción al datáfono
     * (función 00); si no confirma el cobro, o con la opción apagada, se abre
     * la conciliación guiada (MOD-3). La recuperación nunca reemplaza a la
     * conciliación: solo la evita cuando el datáfono responde en firme.
     */
    async _resolveUncertainSale(line) {
        if (this._terminalConfig().autoRecovery) {
            const values = await this._autoRecoverSale(line);
            if (values) {
                return applyRecoveredSale(this.pos, line, this, values);
            }
        }
        return reconcileSalePending(this.pos, line, this);
    }

    /**
     * Un solo intento de la función 00. Devuelve los valores de la respuesta
     * solo si es una aprobación de ESTA venta: código 00, el monto cobrado (40)
     * igual al enviado y, si la respuesta los trae, la misma caja (42) y la
     * misma transacción (53). Cualquier otra cosa devuelve null y la venta
     * sigue pendiente para la conciliación guiada: un rechazo de la
     * recuperación no prueba que la venta no se cobró.
     */
    async _autoRecoverSale(line) {
        const pending = this._readPendingSale(line) || {};
        const sentAmount = Number(pending.amount ?? line.getAmount());
        const expect = this._matchPositions({
            cashRegister: { value: pending[ANSWER.TERMINAL_ID] },
            numberTransaction: { value: pending[ANSWER.TRANSACTION_NUMBER] },
        });
        // C-2: configuración fresca antes de preguntarle al datáfono.
        await this._refreshTerminalConfig();
        const result = await this._withWaiting(_t(MSG17.waitRecover), () =>
            this._send(TRANSACTION.RECOVER, {}, expect)
        );
        if (result?.code !== CODE_APPROVED || !result.values) {
            return null;
        }
        const charged = getChargedAmount(result.values);
        if (charged === null || Math.round(charged) !== Math.round(sentAmount)) {
            return null;
        }
        if (!answerMatches(expect, result.values)) {
            return null;
        }
        return result.values;
    }

    _applyApprovedSale(line, values) {
        const charged = getChargedAmount(values);
        if (charged !== null) {
            // The terminal is the authority: the line takes position 40 of the
            // approved answer, exactly as Odoo 17 did (see getChargedAmount).
            line.setAmount(charged);
        }
        const approval = values[ANSWER.AUTHORIZATION_CODE];
        line.credibanco_approval_number = approval ? String(approval) : "";
        line.transaction_id = values[ANSWER.TRANSACTION_ID]
            ? String(values[ANSWER.TRANSACTION_ID])
            : line.transaction_id;
        // MOD-4: la franquicia viaja en la 49 de la venta aprobada. Se guarda
        // en la línea (y el servidor la replica al materializar la respuesta)
        // porque el guardado de anulación de BRE-B la lee aquí, antes del sync.
        const franchise = values[ANSWER.FRANCHISE];
        if (franchise) {
            line.credibanco_franchise = String(franchise).trim();
        }
        line.credibanco_response = JSON.stringify(withoutCardData(values));
        // MOD-8/A-6: el recibo de la caja imprime el bloque del voucher que la
        // venta aprobada trae en la respuesta (OUTPUT_FIELDS_01 del puente).
        const receipt = this._voucherText(values);
        if (receipt) {
            line.setReceiptInfo(`\n${receipt}\n`);
        }
        // Odoo 17: `lastPaymentLine.voucher = respuesta[1]` (pos_voucher_num lo
        // muestra como número de autorización en la línea).
        this._setVoucher(line, approval);
    }

    /**
     * MOD-8/A-6: bloque del voucher en el recibo, con los campos de la venta
     * aprobada. Solo se imprimen los que viajan con valor.
     */
    /**
     * Tipo de cuenta (50) para el recibo: los dos códigos de la especificación
     * TEF 1.15 se muestran con su nombre; cualquier otro, tal como llega.
     */
    _accountType(raw) {
        const code = String(raw ?? "").trim().toUpperCase();
        const names = { CR: _t("Crédito"), DB: _t("Débito") };
        return names[code] ? `${names[code]} (${code})` : code;
    }

    _voucherText(values) {
        // Los montos de la respuesta llegan con 12 dígitos y ceros a la
        // izquierda («000000011000»): en el recibo van como pesos, no como
        // la trama.
        const monto = (raw) => {
            const text = String(raw ?? "").trim();
            const number = Number(text);
            return text !== "" && Number.isFinite(number) ? this._money(number) : text;
        };
        const rows = [
            [_t("Aprob."), values[ANSWER.AUTHORIZATION_CODE]],
            [_t("Recibo"), values[ANSWER.REFERENCE]],
            [_t("RRN"), values[ANSWER.RRN]],
            [_t("Terminal"), values[ANSWER.TERMINAL_NUMBER]],
            [_t("Comercio"), values[ANSWER.MERCHANT]],
            [_t("Dirección"), values[ANSWER.ADDRESS]],
            [_t("Franquicia"), values[ANSWER.FRANCHISE]],
            [_t("Tipo de cuenta"), this._accountType(values[ANSWER.ACCOUNT_TYPE])],
            [_t("Últimos 4"), values[ANSWER.LAST_DIGITS]],
            [_t("Cuotas"), values[ANSWER.INSTALLMENTS]],
            [_t("Fecha"), values[ANSWER.DATE]],
            [_t("Hora"), values[ANSWER.TIME]],
            [_t("TOTAL"), monto(values[ANSWER.TOTAL])],
            [_t("IVA"), monto(values[ANSWER.IVA])],
        ];
        return rows
            .filter(([, value]) => String(value ?? "").trim() !== "")
            .map(([label, value]) => `${label}: ${String(value).trim()}`)
            .join("\n");
    }

    _setVoucher(line, value) {
        if (value && this.pos.models["pos.payment"].fields?.voucher_num) {
            line.voucher_num = String(value);
        }
    }

    // ------------------------------------------------------------------
    // Transport
    // ------------------------------------------------------------------

    /**
     * @param {Object} expect  positions -> values sent that identify *this*
     * request in its answer (see `answerMatches`). The bridge broadcasts every
     * answer to all connected browsers, so a second register on the same bridge
     * could otherwise apply a stranger's answer as its own. Only operations whose
     * answer really returns the identifying positions are matched.
     * @param {Object} [options]
     * @param {Boolean} [options.identifyApproval] an approval must carry a
     * matching reference, not just lack a contradicting one.
     * @returns {Promise<Object|null>} the parsed answer with the message to show;
     *   `notSent` when the configuration did not allow sending anything;
     *   `unknownOutcome` when the packet left but the answer says nothing about
     *   the transaction (unreadable, or 99); null when the request failed
     *   (`_lastSendFailure.sent` tells whether the packet left).
     */
    async _send(type, fields, expect = null, { identifyApproval = false } = {}) {
        this._lastSendFailure = null;
        // M-3: un datáfono archivado no recibe ventas nuevas, pero la
        // anulación, la cancelación y la recuperación de cobros ya hechos
        // siguen saliendo: archivarlo no puede dejar un cobro sin salida.
        const problem = this._configProblem({ newSale: type === TRANSACTION.SALE });
        if (problem) {
            return { code: "", notSent: true, ...problem };
        }
        const config = this._terminalConfig();
        const packet = buildPacket(type, fields, config.name);
        if (!packet) {
            return null;
        }
        let raw;
        try {
            raw = await this.api.send(packet, {
                ip_host: config.host,
                port: config.port,
                timeout: config.timeout,
                expect,
                identifyApproval,
            });
        } catch (error) {
            this._lastSendFailure = { sent: Boolean(error?.sent) };
            // Diagnosis at the store (browser console), without card data.
            console.warn("Credibanco: el datáfono no respondió a esta transacción", {
                terminal: config.name,
                puente: `${config.host}:${config.port}`,
                motivo: error?.message,
                tramaEnviada: Boolean(error?.sent),
                segundos: Math.round((error?.elapsed || 0) / 1000),
                respuestasDeOtraTransaccion: error?.ignored || 0,
            });
            return null;
        }
        const parsed = parseAnswer(raw);
        if (!parsed) {
            // Sin el contenido: una respuesta del puente puede traer datos de
            // la tarjeta (BIN, últimos dígitos). El largo basta para el
            // diagnóstico; el detalle queda en el log del puente.
            console.warn("Credibanco: respuesta ilegible del puente", {
                terminal: config.name,
                largo: String(raw ?? "").length,
            });
            // Texts of Odoo 17 (origin/main payment_screen.js,
            // processPayWithTerminal): JSON.parse failing (the v1 bridge answers
            // "" when its TEF client printed no "Response:" line) ended in the
            // connection message, a readable answer without a code in "Error en
            // la trama.". Neither tells what happened to the transaction.
            return isJson(raw)
                ? {
                      code: "",
                      unknownOutcome: true,
                      title: _t("Error en la trama."),
                      body: _t("Los datos de la respuesta son diferentes a los esperados."),
                  }
                : {
                      code: "",
                      unknownOutcome: true,
                      title: _t(MSG17.connection[0]),
                      body: _t(MSG17.connection[1]),
                  };
        }
        if (parsed.code === CODE_APPROVED || parsed.code === CODE_NO_FINAL_ANSWER) {
            return parsed;
        }
        if (parsed.code === CODE_BRIDGE_UNKNOWN) {
            return { ...parsed, ...getResponseMessage(parsed.code), unknownOutcome: true };
        }
        return { ...parsed, ...getResponseMessage(parsed.code) };
    }

    // ------------------------------------------------------------------
    // Message fields
    // ------------------------------------------------------------------

    async _prepareFields(line) {
        const order = line.pos_order_id;
        const amount = line.getAmount();
        if (!amount || amount <= 0) {
            return { ok: false, title: _t(MSG17.totalValue[0]), body: _t(MSG17.totalValue[1]) };
        }

        const references = await this._buildReferences(line, order);
        if (!references.ok) {
            return references;
        }

        const taxes = await this._taxAmounts(order, amount);
        if (!taxes.ok) {
            return taxes;
        }

        // El datáfono cobra 40 (TOTAL) + 81 (PROPINA). Contrato de Odoo 17
        // (origin/main payment_screen.js, getValueToPay): 40 + 81 = monto de la
        // línea, siempre; la propina se prorratea por la fracción del pedido que
        // cubre este cobro (`propina × monto / total del pedido`) y el TOTAL es
        // el monto menos esa parte. Así un pago parcial nunca arrastra la propina
        // entera (C1 / POS-API-CREDIBANCO-INT-0003): cada cobro lleva su parte y
        // el que cubre el pedido completo lleva la propina completa. En Odoo 19
        // la propina es una línea del pedido, así que `priceIncl` ya la incluye.
        const tip = this._tipShare(order.getTip() || 0, amount, order.priceIncl || 0);
        const total = amount - tip;
        const fields = {
            total: protocolAmount(_t("total"), total, FIELD_LIMITS.total),
            iva: protocolAmount(_t("IVA"), taxes.vat, FIELD_LIMITS.iva),
            iac: protocolAmount(_t("IAC"), taxes.iac, FIELD_LIMITS.iac),
            tip: protocolAmount(_t("propina"), tip, FIELD_LIMITS.tip),
            cashier: references.operator,
            cashRegister: references.cashRegister,
            numberTransaction: references.numberTransaction,
            // El DX4000 pide el 80 (INPUT_FIELDS_01 = 40,41,80,42,53,81,82,
            // 83,84) y viaja en 0, igual que la 84 (trama certificada:
            // `…,0,0,` + LRC).
            fieldFiller80: protocolField(_t("relleno 80"), "0", FIELD_LIMITS.filler),
            // Odoo 17 enviaba "0" en la 84 (trama certificada:
            // `…,<cajero>,0,` + LRC). Un vacío cambia la trama
            // (POS-API-CREDIBANCO-INT-0004).
            fieldFiller84: protocolField(_t("relleno 84"), "0", FIELD_LIMITS.filler),
        };

        const overflow = Object.values(fields).filter((field) => field.overflow);
        if (overflow.length) {
            // Odoo 17: mensaje genérico al cajero, detalle en la consola.
            console.error(
                "Credibanco: error en la cantidad de dígitos:",
                overflow.map((field) => `${field.label}: ${field.value} (${field.value.length}/${field.digits})`)
            );
            return { ok: false, title: _t(MSG17.digits[0]), body: _t(MSG17.digits[1]) };
        }

        const charged = total + tip;
        if (taxes.vat >= charged || taxes.iac >= charged || tip >= charged) {
            return {
                ok: false,
                title: _t(MSG17.inconsistent[0]),
                body: _t(MSG17.inconsistent[1]),
            };
        }

        return { ok: true, fields, references };
    }

    /**
     * Share of the order tip that travels in position 81 for a charge of
     * `amount` on an order of `orderTotal` (tip included).
     *
     * A charge that covers the whole order (or more) carries the whole tip; a
     * partial one carries its proportion, rounded to whole pesos as Odoo 17 did
     * (`toFixed(0)`). The share is clamped to [0, tip] and never exceeds the
     * charge, so `40 = amount - share` can not go negative.
     */
    _tipShare(tip, amount, orderTotal) {
        if (!(tip > 0) || !(amount > 0)) {
            return 0;
        }
        if (!(orderTotal > 0) || amount >= orderTotal - 1) {
            return Math.min(tip, amount);
        }
        const share = Math.round((tip * amount) / orderTotal);
        return Math.max(0, Math.min(share, tip, amount));
    }

    /**
     * Positions 42, 53 and 83: what identifies this sale at the terminal.
     *
     * 42 is the cash register, composed exactly as the Odoo 17 integration
     * composed it (protocol: alphanumeric, up to 10 characters): the session id
     * concatenated with the cashier id, no separator.  Credibanco's
     * certification of this integration is built on that serialisation, so the
     * composition is kept; the difference against 17 is on the *error* side --
     * a composition that does not fit is refused instead of silently truncated
     * or reported as a bare "IT" popup, because a shortened cash register could
     * be echoed back against somebody else's sale.
     * 53 is composed exactly as Odoo 17 did (origin/main payment_screen.js,
     * getValueToPay): session id + order number + position of this payment line
     * (1-based), with no separator (decisión de 2026-11-23). In 19 the
     * order only gets its server `sequence_number` when it is synced, so the
     * browser-side order number is the device counter of `pos_reference` (the
     * last part, without the zero padding), cut to the digits that fit (see
     * `_orderNumber`: 17's number restarted every session, 19's never does).
     * 83 is the cashier's first name, as in Odoo 17, cut to the 12 characters
     * of the protocol (R-19): unlike 42 and 53 it is never matched, so a cut
     * name can not be confused with another sale, and it never blocks a charge.
     */
    async _buildReferences(line, order) {
        const failed = (title, body) => ({ ok: false, title, body });
        const sessionId = this.pos.session?.id;
        const cashier = this.pos.getCashier();
        if (!sessionId) {
            return failed(
                _t("Sesión no disponible"),
                _t(
                    "El punto de venta no ha terminado de cargar la sesión, así " +
                        "que no puede componer el número de caja. Recargue la " +
                        "página del POS e intente de nuevo."
                )
            );
        }
        if (!cashier || !cashier.id) {
            return failed(
                _t("Falta el cajero"),
                _t("Inicie sesión con un empleado antes de cobrar con el datáfono.")
            );
        }
        const composedRegister = cashRegisterRepresentation(sessionId, cashier.id);
        const lineNumber = String(
            (order.payment_ids || []).indexOf(line) + 1 || order.payment_ids.length + 1
        );
        const orderNumber = this._orderNumber(
            order,
            FIELD_LIMITS.numberTransaction - String(sessionId).length - lineNumber.length
        );
        // 83: recortado a 12, nunca bloquea el cobro (ver cashierCode).
        const operator = cashierCode(cashier.name);
        return {
            ok: true,
            // An overflow of 42 or 53 is reported with the Odoo 17 digits
            // message by _prepareFields: they are never sent truncated.
            cashRegister: protocolField(
                _t("número de caja (42)"),
                composedRegister.value,
                FIELD_LIMITS.cashRegister
            ),
            numberTransaction: protocolField(
                _t("número de transacción (53)"),
                `${sessionId}${orderNumber}${lineNumber}`,
                FIELD_LIMITS.numberTransaction
            ),
            operator: protocolField(_t("cajero (83)"), operator, FIELD_LIMITS.operator),
        };
    }

    /**
     * Number of the order for position 53, as Odoo 17's local
     * `sequence_number`: the device counter of `pos_reference`
     * ("261-1-000003" -> "3"); the server `sequence_number` if there is no
     * reference.
     *
     * Odoo 17's number restarted with every session; the device counter of 19
     * does not (it lives in the browser and keeps growing across sessions).
     * After 9 999 orders on one browser, `session + order + line` no longer
     * fits the 10 characters of position 53 and every card payment of that
     * register is refused with the digits error. So only the last `room` digits
     * are kept: below that size it is exactly the counter (the value 17 and 19
     * sent so far). Like 17, it is not guaranteed unique: each device has its
     * own counter, and 19 hands out again the numbers of orders deleted before
     * being synchronised (`DeviceIdentifierSequence.saveUnusedNumber`).
     *
     * @param {Object} order
     * @param {Number} room digits left for the order number in position 53
     */
    _orderNumber(order, room = FIELD_LIMITS.numberTransaction) {
        const last = String(order.pos_reference || "").split("-").pop();
        const counter = parseInt(last, 10);
        const number =
            Number.isFinite(counter) && counter > 0 ? counter : Number(order.sequence_number) || 0;
        return String(room > 0 ? number % 10 ** room : number);
    }

    /**
     * Hook of PaymentInterface for a closing payment screen. Odoo 19 declares
     * it but does not call it today; if it does, dropping the socket keeps a
     * late answer from being applied.
     */
    close() {
        this.api.abort();
    }

    /**
     * What was sent is recorded before asking the terminal, so a payment whose
     * answer never arrives can still be cancelled or reconciled exactly.
     */
    _storeReferences(line, references) {
        line.credibanco_cash_register = references.cashRegister.value;
        line.credibanco_number_transaction = references.numberTransaction.value;
        line.credibanco_operator = references.operator.value;
    }

    /**
     * Terminal name, bridge host and port (with Odoo 17's fallbacks for an
     * empty host or port, DEFAULTS17), the answer timeout, the automatic
     * recovery flag and whether the terminal is archived.
     *
     * 19.0.1.2.0: los valores frescos leídos del servidor (`_freshConfig`,
     * que trae `credibanco_get_pending`) mandan sobre los del método cargado
     * con la sesión: así un cambio hecho con la caja abierta se aplica en el
     * siguiente cobro (C-2). Un valor fresco vacío también manda (un nombre
     * borrado debe seguir viéndose como vacío).
     */
    _terminalConfig() {
        const method = this.paymentMethod;
        const fresh = this._freshConfig || {};
        const text = (value) => (value ? String(value).trim() : "");
        const pick = (freshKey, methodField) =>
            fresh[freshKey] !== undefined && fresh[freshKey] !== null
                ? fresh[freshKey]
                : method[methodField];
        return {
            name: text(pick("name", "pos_payment_terminal_name")),
            host: text(pick("host", "pos_ip_host")) || DEFAULTS17.host,
            port: text(pick("port", "pos_websocket_port")) || DEFAULTS17.port,
            timeout: pick("timeout", "credibanco_timeout"),
            autoRecovery: Boolean(pick("auto_recovery", "credibanco_auto_recovery")),
            active: fresh.active !== undefined && fresh.active !== null
                ? Boolean(fresh.active)
                : true,
        };
    }

    /**
     * C-2: la configuración del datáfono que trajo el servidor (si trajo una)
     * se guarda para todos los envíos de esta pestaña.
     */
    _applyTerminalConfig(terminal) {
        if (terminal && typeof terminal === "object") {
            this._freshConfig = terminal;
        }
    }

    /**
     * C-2: releer la configuración del datáfono del servidor. La usan las
     * rutas que no pasan por sendPaymentRequest (cancelación, anulación,
     * recuperación); si el servidor no responde, se sigue con la que había.
     */
    async _refreshTerminalConfig() {
        if (!this.paymentMethod?.id) {
            return;
        }
        const { terminal } = await readMethodPending(this.pos, this.paymentMethod);
        if (terminal) {
            this._applyTerminalConfig(terminal);
        }
    }

    /**
     * Por qué este método no puede llegar a su datáfono, o null. Sin nombre
     * de terminal (vacío a propósito en una base neutralizada, o nunca
     * configurado) no sale nada. Un datáfono archivado (su `active`) solo
     * rechaza ventas nuevas (`newSale`): la anulación, la cancelación y la
     * recuperación de lo ya cobrado siguen permitidas (M-3).
     */
    _configProblem({ newSale = true } = {}) {
        const config = this._terminalConfig();
        if (newSale && config.active === false) {
            return {
                title: _t("Datáfono archivado"),
                body: _t(
                    "El datáfono «%s» está archivado, así que no se envió nada " +
                        "al equipo. Reactívelo en Punto de venta › Configuración › " +
                        "Datáfonos Credibanco y vuelva a intentar el cobro.",
                    config.name || this.paymentMethod.name
                ),
            };
        }
        if (config.name) {
            return null;
        }
        return {
            title: _t("Falta el nombre de la terminal"),
            body: _t(
                "El datáfono «%s» no tiene el nombre de la terminal Credibanco, " +
                    "así que no se envió nada al datáfono. Configúrelo en Punto de " +
                    "venta › Configuración › Datáfonos Credibanco (debe coincidir con " +
                    "el tcpIp.ini del puente) y vuelva a intentar el cobro: no hace " +
                    "falta cerrar la caja.",
                config.name || this.paymentMethod.name
            ),
        };
    }

    /**
     * M-8: el método no tiene datáfono asignado (``credibanco_terminal_key``
     * 0, cargado con la sesión: asignarlo exige la caja cerrada). Si la clave
     * no vino en los datos de la sesión no se presume nada.
     */
    _unassignedProblem() {
        const key = this.paymentMethod?.credibanco_terminal_key;
        if (key === undefined || key === null || key) {
            return null;
        }
        return {
            title: _t("Falta configurar el datáfono del método"),
            body: _t(
                "El método «%s» no tiene un datáfono Credibanco asignado, así " +
                    "que no se envió nada. Asígnelo en Punto de venta › " +
                    "Configuración › Métodos de pago (con la caja cerrada) o cobre " +
                    "con otro medio.",
                this.paymentMethod.name
            ),
        };
    }

    /**
     * MOD-3: la pendiente del servidor se limpia junto con la de la línea.
     * Devuelve false si el servidor no confirmó (la limpieza local quedó sin
     * efecto remoto y el bloqueo C-2 sigue hasta que alguien la resuelva).
     */
    async _clearMethodPending(orderUuid = null) {
        const cleared = await clearMethodPending(this.pos, this.paymentMethod, orderUuid);
        if (cleared) {
            this._pendingSentAt = null;
        }
        return cleared;
    }

    /**
     * A1: el servidor respondió con un error al consultar o registrar la
     * venta pendiente. Sin saber si el datáfono está libre no se cobra.
     */
    _alertPendingUnknown() {
        this._alert(
            _t("No se pudo verificar el datáfono"),
            _t(
                "El servidor no pudo confirmar si este datáfono tiene una venta " +
                    "pendiente, así que no se envió el cobro. Intente de nuevo en " +
                    "unos segundos; si persiste, cobre por otro medio y avise a IT."
            )
        );
    }

    /**
     * C-2: hay una venta pendiente en este datáfono que no es de esta línea.
     * Se bloquea el cobro y se indica qué pedido la tiene.
     *
     * R-7: si su pedido está en esta caja con la línea pendiente, se concilia
     * en él: liberar a ciegas podía perder una venta aprobada y cobrarla de
     * nuevo. Solo se ofrece liberarla desde aquí cuando ya pasó el timeout del
     * terminal y su pedido NO está en esta caja (otro equipo, pedido borrado o
     * sesión anterior) o está aquí sin ninguna línea pendiente. Quien libera
     * confirma que verificó F1 Consulta y queda en el log del servidor.
     *
     * A2: si el pedido ya está validado, la pendiente es un resto de una
     * limpieza que no llegó al servidor (un pedido validado no tiene cobros en
     * curso) y se libera sin preguntar.
     *
     * Devuelve true si el datáfono quedó libre y el cobro puede seguir.
     */
    async _resolveRemotePending(pending) {
        const timeout = (Number(this._terminalConfig().timeout) || 160) + 30;
        const atMs = pending.at
            ? Date.parse(`${String(pending.at).replace(" ", "T")}Z`)
            : NaN;
        // Sin hora conocida se asume fresca: no se ofrece liberar a ciegas.
        const age = Number.isFinite(atMs) ? (Date.now() - atMs) / 1000 : 0;
        const order = pending.order_uuid
            ? this.pos.models["pos.order"].find(
                  (candidate) => candidate.uuid === pending.order_uuid
              )
            : null;
        if (order?.finalized) {
            return await this._clearMethodPending(order.uuid);
        }
        const hasPendingLine = Boolean(
            order?.payment_ids.some(
                (candidate) =>
                    candidate.payment_method_id?.id === this.paymentMethod.id &&
                    candidate.credibanco_pending_sale
            )
        );
        const lines = [
            pending.amount === undefined
                ? _t("Hay una venta pendiente en este datáfono.")
                : _t(
                      "Hay una venta pendiente en este datáfono (monto: %s).",
                      this._money(pending.amount || 0)
                  ),
        ];
        // Un pedido sin guardar se llama «/»: se muestra como lo nombra la caja
        // (mesa, venta directa o número de seguimiento).
        const orderName = order?.getName?.() || (order?.name !== "/" && order?.name);
        if (orderName) {
            lines.push(_t("Pedido: %s", orderName));
        }
        lines.push(
            hasPendingLine
                ? _t(
                      "No se envían cobros nuevos a este datáfono hasta recuperarla. " +
                          "Vaya a ese pedido y pulse «Recuperar venta»."
                  )
                : age > timeout
                  ? _t("No se envían cobros nuevos a este datáfono hasta recuperarla.")
                  : _t(
                        "No se envían cobros nuevos a este datáfono hasta recuperarla. " +
                            "Puede seguir en curso: espere a que termine o intente de " +
                            "nuevo en unos minutos."
                    )
        );
        const body = lines.join("\n");
        if (!hasPendingLine && age > timeout) {
            const where = order
                ? _t("El pedido de esta venta ya no tiene el pago pendiente")
                : _t("El pedido de esta venta no está en esta caja");
            const release = await ask(this.pos.dialog, {
                title: _t("Venta pendiente en el datáfono"),
                body:
                    `${body}\n\n` +
                    _t(
                        "%s y la venta lleva %s minutos sin respuesta. Pulse F1 " +
                            "Consulta en el datáfono: si la venta aparece APROBADA, no " +
                            "la libere; cierre este aviso y use «Recuperar venta» en " +
                            "«Tipo de pago» para registrarla en este pedido. Si no " +
                            "aparece, libérela.",
                        where,
                        Math.round(age / 60)
                    ),
                confirmLabel: _t("Verifiqué F1: liberar"),
                cancelLabel: _t("Cerrar"),
            });
            if (!release) {
                return false;
            }
            return await clearMethodPending(
                this.pos,
                this.paymentMethod,
                null,
                currentCashierName(this.pos)
            );
        }
        this._alert(_t("Venta pendiente en el datáfono"), body);
        return false;
    }

    /**
     * Positions a sale answer is matched on: the cash register (42) and the
     * transaction number (53), the two values that identify the sale.  The
     * cashier (83) is sent and stored but never matched: it is a first name,
     * and the terminal may echo it zero-padded or with its accents changed,
     * which made the POS discard genuine answers (see `answerMatches`).
     */
    _matchPositions(references) {
        return {
            [ANSWER.TERMINAL_ID]: references.cashRegister.value,
            [ANSWER.TRANSACTION_NUMBER]: references.numberTransaction.value,
        };
    }

    /**
     * The exact request positions of a sale, so a retry/cancel can echo them.
     */
    _positions(references) {
        return {
            [ANSWER.TERMINAL_ID]: references.cashRegister.value,
            [ANSWER.TRANSACTION_NUMBER]: references.numberTransaction.value,
            [ANSWER.CASHIER]: references.operator.value,
        };
    }

    /**
     * Positions needed to cancel or reconcile, read back from the payment
     * itself.
     *
     * 42/53/83 come from what was sent (persisted fields, falling back to the
     * pending sale stored at send time).  43 and the trailing fields come from the
     * terminal's answer, because that reference is the device's own.
     */
    _sentPositions(line) {
        const answer = this._readAnswer(line) || {};
        const pending = this._readPendingSale(line) || {};
        const cashRegister = line.credibanco_cash_register || pending[ANSWER.TERMINAL_ID];
        const numberTransaction =
            line.credibanco_number_transaction || pending[ANSWER.TRANSACTION_NUMBER];
        if (!cashRegister || !numberTransaction) {
            return null;
        }
        const positions = {
            [ANSWER.TERMINAL_ID]: cashRegister,
            [ANSWER.TRANSACTION_NUMBER]: numberTransaction,
            [ANSWER.CASHIER]: line.credibanco_operator || pending[ANSWER.CASHIER] || "",
        };
        for (const position of [ANSWER.REFERENCE, "87", "88", ANSWER.TOTAL, ANSWER.VAT_REFUND_BASE]) {
            const value = answer[position] ?? pending[position];
            if (value !== undefined && value !== null && value !== "") {
                positions[position] = value;
            }
        }
        return positions;
    }

    /**
     * IVA and IAC of the amount being charged.
     *
     * Which tax is which is decided by the server (`get_credibanco_tax_map`,
     * matching the tax *group*, so no tax id is hardcoded and a translated group
     * name cannot change the result).  This method only knows *where* Odoo 19
     * keeps the per-line amounts, and hands the arithmetic to the pure
     * `taxBreakdown` helper.
     *
     * Each entry of a line's `taxes_data` carries the tax record itself under
     * `tax` (see `account_tax._get_tax_details`), not an id field: reading a key
     * that does not exist classifies nothing, and the whole order then looks like
     * one unknown tax.
     *
     * When the order does carry positive taxes but none of them is classified, the
     * payment is refused and says which groups it saw: sending zeroes in 41/82
     * would print a receipt that disagrees with what the bank is told.
     */
    async _taxAmounts(order, amount) {
        const taxMap = await this._getTaxMap();
        const perLineTaxes = [];

        for (const orderLine of order.lines) {
            const details = orderLine.prices?.taxes_data;
            if (!Array.isArray(details)) {
                return {
                    ok: false,
                    title: _t("No se pueden determinar los impuestos"),
                    body: _t(
                        "El calculo de impuestos del pedido no devolvio los datos " +
                            "esperados. Avise a IT antes de cobrar con el datafono."
                    ),
                };
            }
            perLineTaxes.push(
                details.map((entry) => ({
                    taxId: entry?.tax?.id ?? entry?.tax_id ?? entry?.id,
                    amount: Number(entry?.tax_amount_currency ?? entry?.tax_amount ?? 0),
                }))
            );
        }

        const breakdown = taxBreakdown(taxMap, perLineTaxes);
        if (!breakdown.classified && breakdown.other > 0) {
            return {
                ok: false,
                title: _t("Impuestos no reconocidos"),
                body: _t(
                    "El pedido tiene impuestos por %s en grupos que el datáfono no " +
                        "sabe reportar (%s). Solo se reconocen los grupos cuyo nombre " +
                        "empieza por IVA, INC o Impoconsumo. Avise a IT.",
                    this.env.utils.formatCurrency(breakdown.other),
                    this._groupLabels(perLineTaxes)
                ),
            };
        }

        const total = order.priceIncl || 0;
        const factor = total ? amount / total : 1;
        return {
            ok: true,
            vat: Math.round(breakdown.vat * factor),
            iac: Math.round(breakdown.iac * factor),
        };
    }

    /**
     * Tax group names behind a set of amounts, for the error message only.
     *
     * Displayed translated on purpose: it is read by a human who is being asked to
     * fix a chart, and the classification itself never depends on it.
     */
    _groupLabels(perLineTaxes) {
        const taxes = this.pos.models["account.tax"];
        const names = new Set();
        for (const lineTaxes of perLineTaxes) {
            for (const entry of lineTaxes) {
                if (!(entry.amount > 0) || entry.taxId === undefined) {
                    continue;
                }
                const group_name = taxes.get(entry.taxId)?.tax_group_id?.name;
                names.add(group_name || _t("(sin grupo)"));
            }
        }
        return [...names].join(", ") || _t("ninguno");
    }

    async _getTaxMap() {
        if (!this.taxMap) {
            this.taxMap = await this.pos.data.call(
                "pos.payment.method",
                "get_credibanco_tax_map",
                [[this.paymentMethod.id]]
            );
        }
        return this.taxMap || {};
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    _getLine(uuid) {
        return this.pos.models["pos.payment"].getBy("uuid", uuid);
    }

    _readAnswer(line) {
        return this._readJson(line.credibanco_response);
    }

    _readPendingSale(line) {
        return this._readJson(line.credibanco_pending_sale);
    }

    _readJson(text) {
        return readJson(text);
    }

    /**
     * MOD-4: un pago BRE-B no se anula por datáfono. La franquicia vive en la
     * línea (materializada desde la 49); si la línea es anterior al campo, se
     * lee de la respuesta cruda guardada, porque la 49 ya viajaba en la venta.
     */
    _isBreB(line) {
        if (!line) {
            return false;
        }
        const franchise =
            line.credibanco_franchise || this._readAnswer(line)?.[ANSWER.FRANCHISE] || "";
        return String(franchise).replace(/\s+/g, "").toUpperCase() === "BRE-B";
    }

    _money(value) {
        return formatMoney(value);
    }

    /**
     * El monto es el de la línea: lo eligió el cajero en «Tipo de pago»
     * (payment_screen.js) o quedó de un intento anterior. Se valida el rango
     * antes de cada envío: debe estar entre 0 y el saldo.
     */
    _validateAmount(line) {
        const order = line.pos_order_id;
        // The line being sent is not `done` yet, so it is not in amountPaid:
        // remainingDue is the balance before this charge, like 17's get_due().
        const due = order.currency.round(order.remainingDue);
        const amount = line.getAmount();
        if (!(due > 0) || !(amount > 0)) {
            this._alert(_t(MSG17.totalValue[0]), _t(MSG17.totalValue[1]));
            return false;
        }
        if (amount > due) {
            this._alert(_t(MSG17.partialValue[0]), _t(MSG17.partialValue[1]));
            return false;
        }
        return true;
    }

    /**
     * Odoo 17 (processPayWithTerminal): aviso al cajero y pantalla bloqueada
     * mientras se espera al datáfono. Además impide borrar la línea o salir de la
     * pantalla con la transacción en curso.
     *
     * MOD-6: el aviso muestra la cuenta regresiva del timeout, para que el
     * cajero vea cuánto falta antes de que el navegador se rinda. La
     * notificación del núcleo no tiene API de actualización (solo `add`), así
     * que el número se actualiza directamente en el nodo que renderiza `t-out`.
     */
    async _withWaiting(message, operation) {
        const services = this.env.services;
        const seconds = Number(this._terminalConfig().timeout) || 160;
        const token = `cb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const body =
            `${escapeHtml(message).replace(/\n/g, "<br/>")}<br/>` +
            `${_t("Tiempo restante")}: <b data-credibanco-waiting="${token}">${seconds}</b> s`;
        // R-8: la notificación del núcleo pinta el mensaje con `t-out`; un
        // string plano se escaparía y el cajero vería las etiquetas. El texto
        // ya está escapado arriba, así que es seguro marcarlo como HTML.
        const closeNotification = services.notification?.add(markup(body), {
            type: "info",
            sticky: true,
        });
        const countdown = setInterval(() => {
            const node = document.querySelector(`[data-credibanco-waiting="${token}"]`);
            if (node) {
                node.textContent = String(Math.max(0, Number(node.textContent) - 1));
            }
        }, 1000);
        services.ui?.block();
        try {
            return await operation();
        } finally {
            clearInterval(countdown);
            services.ui?.unblock();
            if (typeof closeNotification === "function") {
                closeNotification();
            }
        }
    }

    _alertAndWait(title, body) {
        return new Promise((resolve) => {
            this.pos.dialog.add(AlertDialog, { title, body }, { onClose: () => resolve() });
        });
    }

    /**
     * Valores que viajan al datáfono, uno por renglón: los mismos del resumen
     * que el cajero confirma y del aviso de espera.
     */
    _summaryLines(fields) {
        const total = Number(fields.total.value) || 0;
        const tip = Number(fields.tip.value) || 0;
        return [
            `${_t("TOTAL")}: ${this._money(total)}`,
            `${_t("IVA")}: ${this._money(fields.iva.value)}`,
            `${_t("IAC")}: ${this._money(fields.iac.value)}`,
            `${_t("PROPINA")}: ${this._money(tip)}`,
            `${_t("A COBRAR EN EL DATÁFONO")}: ${this._money(total + tip)}`,
        ];
    }

    /**
     * Resumen de lo que se envía, exigido por la certificación (Odoo 17:
     * «Valores de la transacción»). Cancelar no envía nada y deja la línea
     * para reintentar o eliminar.
     */
    async _confirmSummary(fields) {
        const answer = await makeAwaitable(this.pos.dialog, TextListPopup, {
            title: _t("Valores de la transacción"),
            body: _t("Confirme los valores antes de enviarlos al datáfono:"),
            list: this._summaryLines(fields),
            confirmText: _t("Enviar al datáfono"),
            cancelText: _t("Cancelar"),
        });
        return Boolean(answer?.confirmed);
    }

    /**
     * El aviso de espera repite los valores enviados, uno por renglón, junto
     * con la cuenta regresiva.
     */
    _waitSaleMessage(fields) {
        return [_t(MSG17.waitSale), "", ...this._summaryLines(fields)].join("\n");
    }

    /**
     * MOD-8/UX-3: «Transacción aprobada» como notificación, sin un diálogo que
     * exija el OK del cajero. Las respuestas de revisión (BRE-B, monto
     * distinto, sin original) siguen en diálogo.
     */
    _notifyApproved() {
        this.env.services.notification?.add(_t(MSG17.approved[1]), {
            type: "success",
            title: _t(MSG17.approved[0]),
        });
    }

    _alert(title, body) {
        return this.pos.dialog.add(AlertDialog, { title, body });
    }
}

register_payment_method("credibanco", PaymentCredibanco);
