/** @odoo-module */

import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { AlertDialog } from "@web/core/confirmation_dialog/confirmation_dialog";
import { PosStore } from "@point_of_sale/app/services/pos_store";
import { hasUnresolvedCredibancoPayment } from "@pos_api_credibanco/app/utils/payment/credibanco_integrity";
import { reconcileSalePending } from "@pos_api_credibanco/app/utils/payment/credibanco_reconcile";

patch(PosStore.prototype, {
    /**
     * MOD-5.1: un pedido con un pago Credibanco aprobado o pendiente no se
     * borra. El dinero ya se movió (o pudo moverse): borrar el pedido dejaría
     * la venta sin asiento y sin la única pista para conciliarla. La X de la
     * línea sigue siendo la forma correcta de deshacer el cobro.
     */
    async _onBeforeDeleteOrder(order) {
        if (hasUnresolvedCredibancoPayment(order)) {
            this.dialog.add(AlertDialog, {
                title: _t("No se puede borrar el pedido"),
                body: _t(
                    "Este pedido tiene un pago con datáfono. Anule el pago antes de borrar el pedido"
                ),
            });
            return false;
        }
        return await super._onBeforeDeleteOrder(order);
    },

    /**
     * MOD-5.3: al cargar el POS, una línea Credibanco que quedó en `waiting`
     * sin venta pendiente nunca salió (o se perdió la referencia): pasa a
     * `retry`, el estado del núcleo para «transacción cancelada», donde el
     * botón vuelve a ofrecer cobrar.
     *
     * Las que tienen `credibanco_pending_sale` se dejan como están: esas
     * abren la conciliación guiada (MOD-3), que se dispara sin esperar abajo.
     */
    async afterProcessServerData() {
        const result = await super.afterProcessServerData(...arguments);
        const stale = this.models["pos.payment"].filter(
            (payment) =>
                payment.payment_method_id?.use_payment_terminal === "credibanco" &&
                payment.payment_status === "waiting"
        );
        for (const payment of stale) {
            if (payment.credibanco_pending_sale) {
                // MOD-3: la conciliación de esta línea se dispara más abajo.
                continue;
            }
            payment.payment_status = "retry";
        }
        // MOD-3: la conciliación no puede esperar aquí (setup() awaita este
        // método y un diálogo abierto dentro bloquearía el arranque), así que
        // se dispara sin esperar; cada línea abre su diálogo en orden.
        void this._reconcilePendingCredibancoPayments();
        return result;
    },

    /**
     * MOD-3: concilia, una por una, las líneas Credibanco que quedaron con
     * venta pendiente en el datáfono. Un diálogo por línea, en orden; una
     * línea que no pueda abrir el suyo no frena a las demás.
     */
    async _reconcilePendingCredibancoPayments() {
        const pending = this.models["pos.payment"].filter(
            (payment) =>
                payment.payment_method_id?.use_payment_terminal === "credibanco" &&
                payment.credibanco_pending_sale
        );
        for (const payment of pending) {
            try {
                await reconcileSalePending(
                    this,
                    payment,
                    payment.payment_method_id.payment_terminal
                );
            } catch (error) {
                console.warn(
                    "Credibanco: no se pudo abrir la conciliación de una línea pendiente",
                    error
                );
            }
        }
    },
});
