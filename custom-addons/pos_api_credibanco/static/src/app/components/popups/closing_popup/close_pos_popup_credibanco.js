/** @odoo-module */

import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { AlertDialog } from "@web/core/confirmation_dialog/confirmation_dialog";
import { ClosePosPopup } from "@point_of_sale/app/components/popups/closing_popup/closing_popup";
import { hasUnresolvedCredibancoPayment } from "@pos_api_credibanco/app/utils/payment/credibanco_integrity";

patch(ClosePosPopup.prototype, {
    /**
     * MOD-5.2: no se cierra la caja con pedidos sin validar que tengan un
     * pago Credibanco aprobado o pendiente. Es el mismo bloqueo que
     * `_onBeforeDeleteOrder`, pero en el cierre: cerrar con esos pedidos
     * abiertos dejaría el cobro sin validar y sin poder conciliarlo desde el
     * datáfono. Cubre también la «Cancel Orders» del popup de error de
     * cierre, que borra los pedidos y cierra en la misma llamada.
     */
    async closeSession() {
        const blocked = this.pos.models["pos.order"].some(
            (order) => !order.finalized && hasUnresolvedCredibancoPayment(order)
        );
        if (blocked) {
            this.dialog.add(AlertDialog, {
                title: _t("No se puede cerrar la caja"),
                body: _t(
                    "Hay pedidos sin validar con pagos de datáfono. Valide esos " +
                        "pedidos o anule los pagos antes de cerrar la caja."
                ),
            });
            return;
        }
        return await super.closeSession(...arguments);
    },
});
