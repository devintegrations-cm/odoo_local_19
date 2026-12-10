/** @odoo-module */

import { _t } from "@web/core/l10n/translation";
import { PaymentInterface } from "@point_of_sale/app/utils/payment/payment_interface";
import { register_payment_method } from "@point_of_sale/app/services/pos_store";
import { AlertDialog } from "@web/core/confirmation_dialog/confirmation_dialog";
import { ask, makeAwaitable } from "@point_of_sale/app/utils/make_awaitable_dialog";
import { CredibancoTransport } from "@pos_api_credibanco/app/utils/payment/credibanco_transport";
import {
    ANSWER,
    CODE_APPROVED,
    CODE_BRIDGE_UNKNOWN,
    CODE_DECLINED,
    CODE_NO_FINAL_ANSWER,
    CODE_TERMINAL_TIMEOUT,
    TRANSACTION,
    FIELD_LIMITS,
    buildPacket,
    cashRegisterRepresentation,
    getChargedAmount,
    getResponseMessage,
    parseAnswer,
    protocolAmount,
    protocolField,
    taxBreakdown,
} from "@pos_api_credibanco/app/utils/payment/credibanco_protocol";
import { TextListPopup } from "@pos_api_credibanco/app/components/popups/text_list_popup/text_list_popup";
import { SelectionPopup } from "@point_of_sale/app/components/popups/selection_popup/selection_popup";
import { TextInputPopup } from "@point_of_sale/app/components/popups/text_input_popup/text_input_popup";

// Batch size and timeout are protocol/infra decisions, documented in the
// README: the bridge itself gives up at 90 s (tef.ini), so waiting longer than
// that only hides the real error.
const MAX_RECOVERY_ATTEMPTS = 3;

/**
 * Textos de Odoo 17 (origin/main payment_screen.js), pedidos por Credibanco: se
 * conservan tal cual, incluida la ortografía, porque son los que conocen las
 * tiendas y los que vio Credibanco.
 */
const MSG17 = {
    approved: ["Transacción aprobada.", "Transacción realizada exitosamente."],
    recovered: ["Transacción recuperada.", "Transacción realizada exitosamente."],
    cancelled: ["Cancelada.", "Se cancelo la transacción del pago."],
    connection: ["Error en la petición al datafono.", "Revisar la conexión con el WebSocket."],
    noFinalAnswer: [
        "Transacción sin respuesta final de Datafono.",
        "Click al boton de recuperar y en el datafono seguir la siguiente secuencia: TECLA 3 -> TECLA 9.",
    ],
    stillPending: ["La recuperación sigue pendiente.", "Intente de nuevo."],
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
    waitSale: "Oprima el boton verde en el datafono y siga las instrucciones para completar el pago.",
    waitAnulation: "Por favor siga la siguiente secuencia en el dafatono TECLA 6 -> CLAVE 3141",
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

// Resultado desconocido de una venta ya enviada: lo único seguro es recuperarla.
const RECOVER_HINT =
    "La venta pudo quedar aprobada en el datáfono: use «Recuperar venta» antes de " +
    "cobrar de nuevo, para no cobrar dos veces.";

function isJson(raw) {
    try {
        JSON.parse(raw);
        return true;
    } catch {
        return false;
    }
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
 * 2. Cancellation and recovery echo what was *sent*, read back from the payment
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

        // A previous sale of this line never got a final answer and may have been
        // approved on the terminal. The core leaves the line in `retry`, so this
        // same button is what the cashier presses next: sending a new sale here
        // would charge the customer twice. Recover the pending one instead; a new
        // sale is only possible once the terminal gives a definitive answer.
        if (line.credibanco_pending_sale) {
            return this.recoverPendingPayment(line);
        }

        // Before asking the cashier for anything: without a terminal name the
        // bridge can not route the packet (see DEFAULTS17).
        const problem = this._configProblem();
        if (problem) {
            this._alert(problem.title, problem.body);
            return false;
        }

        // Odoo 17: «Tipo de pago» (Pago Total / Pago Parcial) antes de calcular
        // los valores. Fija el monto de la línea.
        if (!(await this._chooseAmount(line))) {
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

        // The references are stored before contacting the device: if the answer
        // never arrives, cancellation and recovery still echo this exact sale.
        this._storeReferences(line, prepared.references);

        const confirmed = await this._confirmAmounts(prepared.fields);
        if (!confirmed) {
            this._alert(_t(MSG17.cancelled[0]), _t(MSG17.cancelled[1]));
            return false;
        }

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
        // No expectation here: the answer of an anulación (OUTPUT_FIELDS_02)
        // carries the terminal reference (43), which a sale that never answered
        // does not have yet.
        const cancelled = await this._send(TRANSACTION.CANCEL, positions);
        if (cancelled?.code === CODE_APPROVED) {
            line.credibanco_pending_sale = "";
            return true;
        }
        this._alert(
            _t("No se pudo cancelar la transacción"),
            _t(
                "El datáfono no confirmó la cancelación. No cancele ni cobre de " +
                    "nuevo: use «Recuperar» antes de continuar, o la venta puede " +
                    "quedar registrada en el terminal sin pago en Odoo."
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
     * «Reverse» del núcleo). Flujo de 17: aviso «TECLA 6 -> CLAVE 3141» con la
     * pantalla bloqueada, trama 02 y, si se aprueba, la línea negativa y el
     * diálogo «Transacción aprobada.». Con 03 se recupera, igual que una venta.
     *
     * @returns {Promise<Boolean>} true si la anulación quedó aprobada.
     */
    async sendAnulation(line) {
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
        // The anulación of an approved payment can be matched: the terminal
        // returns its own reference (43) in the answer, and we stored it.
        const reversed = await this._withWaiting(_t(MSG17.waitAnulation), () =>
            this._send(TRANSACTION.CANCEL, positions, {
                [ANSWER.REFERENCE]: positions[ANSWER.REFERENCE],
            })
        );
        if (reversed?.code === CODE_APPROVED) {
            this._addAnulationLine(line, reversed.values);
            await this._alertAndWait(_t(MSG17.approved[0]), _t(MSG17.approved[1]));
            return true;
        }
        if (reversed?.notSent) {
            this._alert(reversed.title, reversed.body);
            return false;
        }
        // 03, or an anulación that left the browser without a definitive answer
        // (timeout, unreadable answer, 99): the terminal may have reversed the
        // money, so it is recovered like a sale instead of being forgotten.
        if (
            reversed?.code === CODE_NO_FINAL_ANSWER ||
            reversed?.unknownOutcome ||
            (!reversed && this._lastSendFailure?.sent)
        ) {
            return this._runRecover(line, positions, {
                pendingMarker: false,
                waitMessage: _t(MSG17.waitAnulation),
                onApproved: (values) => this._addAnulationLine(line, values),
            });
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
     * order nets to zero; Odoo 17 read position 40 of the anulación answer,
     * which left a tip (81) uncancelled and broke the netting.
     *
     * The references copied from the cancelled line are what ties it to the
     * sale for audit; `credibanco_anulation_of` is the marker the delete guard
     * uses to keep it from being removed without the terminal's reversal.
     */
    _addAnulationLine(originalLine, answerValues) {
        const order = originalLine.pos_order_id;
        const anulation = this.pos.models["pos.payment"].create({
            pos_order_id: order,
            payment_method_id: this.payment_method_id,
        });
        anulation.setAmount(-Math.abs(originalLine.getAmount()));
        anulation.credibanco_cash_register = originalLine.credibanco_cash_register;
        anulation.credibanco_number_transaction = originalLine.credibanco_number_transaction;
        anulation.credibanco_operator = originalLine.credibanco_operator;
        anulation.credibanco_anulation_of = originalLine.uuid;
        // Ya anulada: sin «Reverse» del núcleo (la X tampoco se ofrece).
        originalLine.can_be_reversed = false;
        if (answerValues) {
            anulation.credibanco_response = JSON.stringify(answerValues);
        }
        const approval = originalLine.credibanco_approval_number || "";
        anulation.credibanco_approval_number = approval
            ? `Anul. de ${approval}`
            : _t("Anulación");
        anulation.setReceiptInfo(`\n${_t("Anulación de una venta Credibanco")}\n`);
        // Odoo 17: voucher = posición 1 de la respuesta de la anulación.
        this._setVoucher(anulation, answerValues?.[ANSWER.AUTHORIZATION_CODE]);
        return anulation;
    }

    /**
     * Recovery of a sale the terminal never answered (code "03" or a reload).
     */
    async recoverPendingPayment(line) {
        const positions = line && this._sentPositions(line);
        if (!positions) {
            this._alert(
                _t("No hay datos para recuperar"),
                _t(
                    "Este pago no guardó la venta enviada al datáfono. Verifique en " +
                        "el terminal si la compra llegó a aprobarse."
                )
            );
            return false;
        }
        return this._runRecover(line, positions);
    }

    // ------------------------------------------------------------------
    // Sale
    // ------------------------------------------------------------------

    async _runSale(line, fields, references) {
        // The sale is marked pending *before* the packet can leave, and the mark
        // only goes away with a definitive answer (approved, or refused by the
        // terminal) or when nothing was sent. From then on the outcome is unknown
        // until the terminal says otherwise: a reload during the wait, a timeout,
        // an unreadable answer or a 99 must leave the sale recoverable, never let
        // the next press of the button start a second charge.
        const positions = this._positions(references, fields);
        line.credibanco_pending_sale = JSON.stringify(positions);

        // The answer of a sale carries 42 (and, with the v1 bridge, 53) back
        // (functionsFields.ini: OUTPUT_FIELDS_01), so the response can be matched
        // to this request, and an approval must match (see `_matchPositions`).
        const result = await this._withWaiting(_t(MSG17.waitSale), () =>
            this._send(TRANSACTION.SALE, fields, this._matchPositions(references), {
                identifyApproval: true,
            })
        );

        if (result?.notSent || (!result && !this._lastSendFailure?.sent)) {
            // Nothing reached the terminal: no sale to recover.
            line.credibanco_pending_sale = "";
            if (result) {
                this._alert(result.title, result.body);
            } else {
                // The socket never opened (Odoo 17 message).
                this._alert(_t(MSG17.connection[0]), _t(MSG17.connection[1]));
            }
            return false;
        }

        if (!result || result.unknownOutcome) {
            // Sent, but no definitive answer: keep the exact sale recoverable
            // instead of letting the cashier retry blind and charge twice.
            const title = result ? result.title : _t(MSG17.connection[0]);
            const body = result ? result.body : _t(MSG17.connection[1]);
            this._alert(title, `${body}\n\n${_t(RECOVER_HINT)}`);
            return false;
        }

        if (result.code === CODE_APPROVED) {
            line.credibanco_pending_sale = "";
            this._applyApprovedSale(line, result.values);
            await this._alertAndWait(_t(MSG17.approved[0]), _t(MSG17.approved[1]));
            return true;
        }

        if (result.code === CODE_NO_FINAL_ANSWER) {
            return this._runRecover(line, positions);
        }

        if (result.code === CODE_TERMINAL_TIMEOUT) {
            // "13": the terminal itself gave up waiting, so the outcome of the sale
            // is unknown. The mark stays: the next press of the same button
            // recovers instead of charging again, and the order can not be
            // validated while it is pending.
            this._alert(result.title, result.body);
            return false;
        }

        // A refusal of the terminal or of its bridge (02, 05, 06, 09-12, or an
        // unmapped code shown as a decline, as in 17): the sale did not happen.
        line.credibanco_pending_sale = "";
        this._alert(result.title, result.body);
        return false;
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
        line.credibanco_response = JSON.stringify(values);
        if (approval) {
            line.setReceiptInfo(`\n${_t("Aprob.")}: ${approval}\n`);
        }
        // Odoo 17: `lastPaymentLine.voucher = respuesta[1]` (pos_voucher_num lo
        // muestra como número de autorización en la línea).
        this._setVoucher(line, approval);
    }

    _setVoucher(line, value) {
        if (value && this.pos.models["pos.payment"].fields?.voucher_num) {
            line.voucher_num = String(value);
        }
    }

    /**
     * Recuperación (código 03 o venta sin respuesta). Textos de Odoo 17; la
     * mecánica es la de 19 (decisión del usuario, 2026-11-23): «Más tarde» y
     * hasta MAX_RECOVERY_ATTEMPTS intentos.
     *
     * @param {Object} options
     *   pendingMarker: la línea guarda la venta pendiente (venta: sí; anulación: no)
     *   waitMessage:   aviso mientras se espera al datáfono
     *   onApproved:    qué hacer con la respuesta 00 (por defecto, aplicar la venta)
     */
    async _runRecover(line, positions, options = {}) {
        const {
            pendingMarker = true,
            waitMessage = _t(MSG17.waitSale),
            onApproved = (values) => this._applyApprovedSale(line, values),
        } = options;
        for (let attempt = 0; attempt < MAX_RECOVERY_ATTEMPTS; attempt++) {
            const wantsRecovery = await ask(this.pos.dialog, {
                title: _t(MSG17.noFinalAnswer[0]),
                body: _t(MSG17.noFinalAnswer[1]),
                confirmLabel: _t("Recuperar"),
                cancelLabel: _t("Más tarde"),
            });
            if (!wantsRecovery) {
                return false;
            }
            // OUTPUT_FIELDS_00 returns neither 42 nor 53, so a recovery answer
            // cannot be matched by the request; it is accepted as-is.
            const recovered = await this._withWaiting(waitMessage, () =>
                this._send(TRANSACTION.RECOVER, positions)
            );
            if (recovered?.code === CODE_APPROVED) {
                if (pendingMarker) {
                    line.credibanco_pending_sale = "";
                }
                onApproved(recovered.values);
                await this._alertAndWait(_t(MSG17.recovered[0]), _t(MSG17.recovered[1]));
                return true;
            }
            if (recovered?.code === CODE_DECLINED) {
                // The terminal says the transaction was declined: settled.
                if (pendingMarker) {
                    line.credibanco_pending_sale = "";
                }
                this._alert(recovered.title, recovered.body);
                return false;
            }
            if (recovered?.notSent) {
                this._alert(recovered.title, recovered.body);
                return false;
            }
            // Anything else says nothing about the transaction: no answer, an
            // unreadable one, "still pending" (03, 13) or an error of the bridge
            // or the device (05, 06, 09-12, 99, unmapped). Odoo 17 kept asking
            // until the terminal approved; here the attempt counts and the sale
            // stays recoverable (releasing it would let the next press charge
            // the customer again).
            if (!recovered) {
                await this._alertAndWait(_t(MSG17.connection[0]), _t(MSG17.connection[1]));
            } else if (
                recovered.code === CODE_NO_FINAL_ANSWER ||
                recovered.code === CODE_TERMINAL_TIMEOUT
            ) {
                await this._alertAndWait(_t(MSG17.stillPending[0]), _t(MSG17.stillPending[1]));
            } else {
                await this._alertAndWait(recovered.title, recovered.body);
            }
        }
        this._alert(
            _t("La recuperación sigue pendiente"),
            _t(
                "Consulte el estado en el datáfono y avise a un responsable antes " +
                    "de repetir el cobro."
            )
        );
        return false;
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
        const problem = this._configProblem();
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
            console.warn("Credibanco: respuesta ilegible del puente", {
                terminal: config.name,
                respuesta: String(raw ?? "").slice(0, 120),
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

        const references = await this._buildReferences(line, order, amount);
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
     * (1-based), with no separator (decisión del usuario, 2026-11-23). In 19 the
     * order only gets its server `sequence_number` when it is synced, so the
     * browser-side order number is the device counter of `pos_reference` (the
     * last part, without the zero padding), cut to the digits that fit (see
     * `_orderNumber`: 17's number restarted every session, 19's never does).
     * 83 is the cashier's first name, as in Odoo 17; longer than the 12
     * characters of the protocol is an error (17), not a silent truncation.
     */
    async _buildReferences(line, order, amount) {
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
        const operator = String(cashier.name || "").trim().split(/\s+/)[0] || "";
        return {
            ok: true,
            charge: amount,
            // The overflow of any of these three is reported with the Odoo 17
            // digits message by _prepareFields: never sent truncated.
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
     * Called by the core when the payment screen closes: drop the socket so a late
     * answer cannot be applied.
     */
    close() {
        this.api.abort();
    }

    /**
     * What was sent is recorded before asking the terminal, so a payment whose
     * answer never arrives can still be cancelled or recovered exactly.
     */
    _storeReferences(line, references) {
        line.credibanco_cash_register = references.cashRegister.value;
        line.credibanco_number_transaction = references.numberTransaction.value;
        line.credibanco_operator = references.operator.value;
    }

    /**
     * Terminal name, bridge host and port (with Odoo 17's fallbacks for an
     * empty host or port, DEFAULTS17), and the answer timeout.
     */
    _terminalConfig() {
        const method = this.paymentMethod;
        const text = (value) => (value ? String(value).trim() : "");
        return {
            name: text(method.pos_payment_terminal_name),
            host: text(method.pos_ip_host) || DEFAULTS17.host,
            port: text(method.pos_websocket_port) || DEFAULTS17.port,
            timeout: method.credibanco_timeout,
        };
    }

    /**
     * Why this method can not reach its terminal, or null. A method without a
     * terminal name (left empty on purpose in a neutralized database, or never
     * filled in) must not send anything.
     */
    _configProblem() {
        if (this._terminalConfig().name) {
            return null;
        }
        return {
            title: _t("Falta el nombre de la terminal"),
            body: _t(
                "El método de pago «%s» no tiene el nombre de la terminal Credibanco, " +
                    "así que no se envió nada al datáfono. Configúrelo en Punto de " +
                    "venta › Configuración › Credibanco Settings (debe coincidir con " +
                    "el tcpIp.ini del puente) y vuelva a entrar a la caja.",
                this.paymentMethod.name
            ),
        };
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
    _positions(references, fields) {
        return {
            [ANSWER.TERMINAL_ID]: references.cashRegister.value,
            [ANSWER.TRANSACTION_NUMBER]: references.numberTransaction.value,
            [ANSWER.CASHIER]: references.operator.value,
        };
    }

    /**
     * Positions needed to cancel or recover, read back from the payment itself.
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
        for (const position of [ANSWER.REFERENCE, "87", "88", ANSWER.TOTAL, ANSWER.NET_PURCHASE]) {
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

    _isDebug() {
        return Boolean(window.odoo?.debug);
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
        if (!text) {
            return null;
        }
        try {
            const parsed = JSON.parse(text);
            return parsed && typeof parsed === "object" ? parsed : null;
        } catch (error) {
            return null;
        }
    }

    /**
     * Odoo 17: «Tipo de pago» → Pago Total (el saldo) o Pago Parcial (monto
     * digitado, mayor que 0 y menor que el saldo). Deja el monto en la línea.
     */
    async _chooseAmount(line) {
        const order = line.pos_order_id;
        // The line being sent is not `done` yet, so it is not in amountPaid:
        // remainingDue is the balance before this charge, like 17's get_due().
        const due = order.currency.round(order.remainingDue);
        if (!(due > 0)) {
            this._alert(_t(MSG17.totalValue[0]), _t(MSG17.totalValue[1]));
            return false;
        }
        const type = await makeAwaitable(this.pos.dialog, SelectionPopup, {
            title: _t("Tipo de pago"),
            list: [
                { id: 1, label: _t("Pago Total"), isSelected: false, item: 1 },
                { id: 2, label: _t("Pago Parcial"), isSelected: false, item: 2 },
            ],
        });
        if (!type) {
            return false;
        }
        if (type === 1) {
            line.setAmount(due);
            return true;
        }
        const typed = await makeAwaitable(this.pos.dialog, TextInputPopup, {
            title: _t("Pago Parcial"),
            // 17 lo mostraba como cuerpo; TextInputPopup de 19 no tiene cuerpo.
            placeholder: _t(
                "Por favor ingrese el monto parcial de la orden de compra sin comas, ni puntos."
            ),
        });
        const partial = /^\s*\d+\s*$/.test(typed ?? "") ? parseInt(typed, 10) : NaN;
        if (!(partial > 0) || partial >= due) {
            this._alert(_t(MSG17.partialValue[0]), _t(MSG17.partialValue[1]));
            return false;
        }
        line.setAmount(partial);
        return true;
    }

    /**
     * Odoo 17 (processPayWithTerminal): aviso al cajero y pantalla bloqueada
     * mientras se espera al datáfono. Además impide borrar la línea o salir de la
     * pantalla con la transacción en curso.
     */
    async _withWaiting(message, operation) {
        const services = this.env.services;
        const closeNotification = services.notification?.add(message, {
            type: "info",
            sticky: true,
        });
        services.ui?.block();
        try {
            return await operation();
        } finally {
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

    async _confirmAmounts(fields) {
        // Odoo 17: pesos colombianos sin decimales.
        const money = (value) =>
            new Intl.NumberFormat("es-CO", {
                style: "currency",
                currency: "COP",
                minimumFractionDigits: 0,
                maximumFractionDigits: 0,
            }).format(Number(value) || 0);
        const response = await makeAwaitable(this.pos.dialog, TextListPopup, {
            title: _t("Valores de la transacción"),
            body: _t("Confirme los valores antes de proceder con el pago:"),
            list: [
                `${_t("TOTAL")}: ${money(fields.total.value)}`,
                `${_t("IVA")}: ${money(fields.iva.value)}`,
                `${_t("IAC")}: ${money(fields.iac.value)}`,
                `${_t("PROPINA")}: ${money(fields.tip.value)}`,
            ],
            confirmText: _t("Continuar"),
            cancelText: _t("Cancelar"),
        });
        return Boolean(response?.confirmed);
    }

    _alert(title, body) {
        return this.pos.dialog.add(AlertDialog, { title, body });
    }
}

register_payment_method("credibanco", PaymentCredibanco);
