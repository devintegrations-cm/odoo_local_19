/** @odoo-module */

import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { AlertDialog } from "@web/core/confirmation_dialog/confirmation_dialog";
import { PaymentScreen } from "@point_of_sale/app/screens/payment_screen/payment_screen";
import { ask, makeAwaitable } from "@point_of_sale/app/utils/make_awaitable_dialog";
import { SelectionPopup } from "@point_of_sale/app/components/popups/selection_popup/selection_popup";
import { NumberPopup } from "@point_of_sale/app/components/popups/number_popup/number_popup";
import { formatCurrency } from "@web/core/currency";
import OrderPaymentValidation from "@point_of_sale/app/utils/order_payment_validation";
import { isCredibancoVoidable } from "@pos_api_credibanco/app/screens/payment_screen/payment_lines/payment_lines";
import { recoverSalePending } from "@pos_api_credibanco/app/utils/payment/credibanco_reconcile";

// Statuses in which the core itself sends the protocol cancellation on delete.
const TERMINAL_BUSY_STATUSES = ["waiting", "waitingCard", "timeout", "waitingCancel"];

// «Tipo de pago» → «Recuperar venta»: no es un monto, es otra acción.
const RECOVER = "recover";

/**
 * A Credibanco line whose sale never got a final answer: the terminal may have
 * approved it, so it must be reconciled before the order moves on.
 */
function isPendingCredibancoLine(line) {
    return Boolean(
        line.payment_method_id.use_payment_terminal === "credibanco" &&
            line.credibanco_pending_sale &&
            !line.isDone()
    );
}

/**
 * Credibanco on the payment screen: the anulación guard.
 *
 * - A sale without a final answer opens the guided recovery (MOD-3) from its
 *   «Recuperar venta» button, or at boot for a sale left pending by a reload;
 *   the order itself cannot be validated while one is pending.
 * - «Tipo de pago» › «Recuperar venta» (19.0.1.2.1) brings to this order a
 *   pending sale whose own order is gone (`recoverSalePending`).
 * - Anulación guard: cancelling a Credibanco payment registers a compensating
 *   negative line (the Odoo 17 way, kept for the bank statement and accounting).
 *   That line has no electronic status, so the core would otherwise show its
 *   delete button; deleting it would undo the reversal in Odoo while the acquirer
 *   keeps the cancellation. It is refused here.
 */
patch(PaymentScreen.prototype, {
    /**
     * M-1: el monto de una línea con venta pendiente es el que ya se envió al
     * datáfono; cambiarlo desde el teclado haría que la conciliación compare
     * contra otro valor. Vaciar el teclado (borrar la línea) sigue pasando por
     * el núcleo, que llega a la guarda de `deletePaymentLine`.
     */
    updateSelectedPaymentline(amount = false) {
        const line = this.selectedPaymentLine;
        const deleting = amount === false && this.numberBuffer.get() === null;
        if (line && isPendingCredibancoLine(line) && !deleting) {
            return;
        }
        return super.updateSelectedPaymentline(...arguments);
    },

    /**
     * Flujo de cobro de Odoo 17, el que conocen las cajas: al tocar el método
     * Credibanco se elige «Pago total» o «Pago parcial» (con el monto, que no
     * puede superar el saldo), se crea la línea con ese monto y se envía de
     * una vez. Antes de que salga la trama, el terminal muestra el resumen de
     * los valores (exigido por la certificación) y el cajero confirma con
     * «Enviar al datáfono» (`PaymentCredibanco._confirmSummary`).
     *
     * La orden no se valida sola si la caja tiene desactivado «Validar orden
     * automáticamente» (Ajustes del POS, `auto_validate_terminal_payment`):
     * así el cobro aprobado se puede anular desde la línea antes de validar.
     *
     * 19.0.1.2.1: la tercera opción, «Recuperar venta», no envía nada al
     * datáfono: registra en este pedido una venta ya enviada cuyo pedido se
     * perdió, con lo que muestra F1 Consulta.
     */
    async addNewPaymentLine(paymentMethod) {
        if (
            paymentMethod?.use_payment_terminal !== "credibanco" ||
            this.isRefundOrder ||
            this.pos.paymentTerminalInProgress
        ) {
            // El núcleo ya avisa «There is already an electronic payment in
            // progress» cuando hay un cobro en curso.
            return super.addNewPaymentLine(...arguments);
        }
        const order = this.currentOrder;
        const due = order.currency.round(order.remainingDue);
        if (!(due > 0)) {
            this.dialog.add(AlertDialog, {
                title: _t("Error con el valor total."),
                body: _t("El pedido no tiene saldo pendiente por cobrar."),
            });
            return false;
        }
        const amount = await this._askCredibancoAmount(order, due);
        if (amount === null) {
            return false;
        }
        if (amount === RECOVER) {
            return await this._recoverCredibancoSale(order, paymentMethod);
        }
        const added = await super.addNewPaymentLine(paymentMethod);
        const line = this.paymentLines.at(-1);
        if (!added || !line || line.payment_method_id !== paymentMethod) {
            return added;
        }
        line.setAmount(amount);
        this.numberBuffer.set(String(amount));
        await this.sendPaymentRequest(line);
        return true;
    },

    /**
     * «Recuperar venta»: la línea la crea el núcleo con el método con que se
     * envió la venta (puede ser el otro método del mismo datáfono) y nunca se
     * envía al datáfono; `recoverSalePending` la deja aprobada.
     */
    async _recoverCredibancoSale(order, paymentMethod) {
        return await recoverSalePending(this.pos, order, paymentMethod, async (method, amount) => {
            const added = await super.addNewPaymentLine(method);
            const line = this.paymentLines.at(-1);
            if (!added || !line || line.payment_method_id !== method) {
                return null;
            }
            line.setAmount(amount);
            this.numberBuffer.set(String(amount));
            return line;
        });
    },

    /**
     * «Tipo de pago»: total (el saldo), parcial (monto digitado, mayor que 0
     * y no mayor que el saldo; igual al saldo es un pago total) o recuperar
     * una venta ya enviada al datáfono.
     *
     * @returns {Promise<Number|String|null>} monto a cobrar, `RECOVER`, o null
     *   si se canceló
     */
    async _askCredibancoAmount(order, due) {
        const money = (value) => formatCurrency(value, order.currency.id);
        const kind = await makeAwaitable(this.dialog, SelectionPopup, {
            title: _t("Tipo de pago"),
            list: [
                { id: 1, label: _t("Pago total (%s)", money(due)), item: "total" },
                { id: 2, label: _t("Pago parcial"), item: "partial" },
                { id: 3, label: _t("Recuperar venta"), item: RECOVER },
            ],
        });
        if (kind === "total") {
            return due;
        }
        if (kind === RECOVER) {
            return RECOVER;
        }
        if (kind !== "partial") {
            return null;
        }
        while (true) {
            const typed = await makeAwaitable(this.dialog, NumberPopup, {
                title: _t("Monto del pago parcial"),
                subtitle: _t("Saldo pendiente: %s", money(due)),
                confirmButtonLabel: _t("Continuar"),
            });
            if (typed === undefined || typed === null || typed === "") {
                return null;
            }
            const amount = order.currency.round(parseFloat(String(typed).replace(",", ".")));
            if (amount > 0 && amount <= due) {
                return amount;
            }
            // AlertDialog no acepta `getPayload`: se espera su cierre.
            await new Promise((resolve) =>
                this.dialog.add(
                    AlertDialog,
                    {
                        title: _t("Monto no válido"),
                        body: _t(
                            "El pago parcial debe ser mayor que 0 y no puede " +
                                "superar el saldo pendiente (%s).",
                            money(due)
                        ),
                    },
                    { onClose: resolve }
                )
            );
        }
    },

    deletePaymentLine(uuid) {
        const line = this.paymentLines.find((line) => line.uuid === uuid);
        if (line && isCredibancoVoidable(line)) {
            // Odoo 17: borrar un pago Credibanco aprobado = anularlo en el
            // datáfono (F6 Anulación en el DX4000) y registrar la línea negativa.
            return line.payment_method_id.payment_terminal?.sendAnulation(line);
        }
        if (line && line.credibanco_anulation_of) {
            this.dialog.add(AlertDialog, {
                title: _t("No puede eliminar la anulación"),
                body: _t(
                    "Esta línea compensa una anulación ya registrada en el " +
                        "datáfono. Eliminarla dejaría la venta pagada en Odoo " +
                        "mientras el adquirente mantiene la devolución. Registre " +
                        "la corrección con el datáfono o avise a IT."
                ),
            });
            return;
        }
        if (
            line &&
            isPendingCredibancoLine(line) &&
            !TERMINAL_BUSY_STATUSES.includes(line.getPaymentStatus())
        ) {
            return this._deletePendingCredibancoLine(line, arguments);
        }
        return super.deletePaymentLine(...arguments);
    },

    /**
     * Deleting a line with a pending sale drops the only record of a charge that
     * may be approved on the terminal. It is only allowed after the cashier
     * states that the terminal shows the sale was NOT approved.
     */
    async _deletePendingCredibancoLine(line, args) {
        const confirmed = await ask(this.dialog, {
            title: _t("Venta pendiente en el datáfono"),
            body: _t(
                "Este pago tiene una venta sin respuesta final: puede estar " +
                    "aprobada en el terminal. Use «Recuperar venta» para conocer " +
                    "su estado.\n\n" +
                    "Elimínelo solo si ya verificó en el datáfono (F1 Consulta) " +
                    "que la venta NO fue aprobada."
            ),
            confirmLabel: _t("Verifiqué que no fue aprobada: eliminar"),
            cancelLabel: _t("Volver"),
        });
        if (!confirmed) {
            return;
        }
        // A2: la pendiente del servidor se libera con la línea. Si quedara, el
        // datáfono seguiría bloqueado para toda la caja con un pedido que ya
        // no tiene botón «Recuperar venta». Sin servidor queda allá y se
        // resuelve en el siguiente cobro (`_resolveRemotePending`).
        const orderUuid = line.pos_order_id?.uuid;
        line.credibanco_pending_sale = "";
        await line.payment_method_id.payment_terminal?._clearMethodPending(orderUuid);
        return super.deletePaymentLine(...args);
    },

    // No hay override de sendPaymentRequest: si el pago cubre el pedido, el
    // núcleo valida solo según la configuración de la caja
    // (auto_validate_terminal_payment, «Validar orden automáticamente»).

    async sendForceDone(line) {
        if (line.payment_method_id.use_payment_terminal === "credibanco") {
            // Forzar el pago lo daría por cobrado sin respuesta del datáfono:
            // el POS y el datáfono quedarían con estados distintos.
            this.dialog.add(AlertDialog, {
                title: _t("No se puede forzar el pago"),
                body: _t(
                    "Use «Recuperar venta» en esa línea para sincronizar el estado " +
                        "del pago con el datáfono."
                ),
            });
            return;
        }
        return super.sendForceDone(line);
    },
});

/**
 * The core validation silently removes every payment line that is not `done`.
 * For a Credibanco line with a pending sale that would erase a charge that may
 * be approved on the terminal (e.g. the cashier completes the order in cash), so
 * the order cannot be validated until the sale is reconciled or discarded.
 */
patch(OrderPaymentValidation.prototype, {
    async askBeforeValidation() {
        if (this.order.payment_ids.some(isPendingCredibancoLine)) {
            this.pos.dialog.add(AlertDialog, {
                title: _t("Venta pendiente en el datáfono"),
                body: _t(
                    "Hay un pago Credibanco sin respuesta final. Use «Recuperar " +
                        "venta» en esa línea antes de validar el pedido, para no " +
                        "cobrar dos veces ni dejar un cobro sin registrar."
                ),
            });
            return false;
        }
        return super.askBeforeValidation(...arguments);
    },
});
