/** @odoo-module */

import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { ConfirmationDialog } from "@web/core/confirmation_dialog/confirmation_dialog";
import { ClosePosPopup } from "@point_of_sale/app/components/popups/closing_popup/closing_popup";

/**
 * Quita el botón "Cancelar órdenes" del aviso de órdenes abiertas al cerrar caja.
 *
 * En Odoo 19 ese botón (ClosePosPopup.handleClosingError) cancela de una vez
 * todas las órdenes sin finalizar y reintenta el cierre. Llama directo a
 * `pos.deleteOrders`, sin pasar por `beforeDeleteOrder`, así que se saltaba la
 * lista de empleados autorizados de este módulo. Se oculta para todos: una
 * orden que de verdad sobra la elimina el líder desde la pantalla de Órdenes,
 * viendo cuál es. Solo queda "Revisar órdenes".
 *
 * El diálogo no dibuja el botón secundario cuando no recibe `cancel`
 * (`t-if="props.cancel"` en web/core/confirmation_dialog).
 *
 * Las respuestas de pos_closing_validation (`cash_validation`) tienen su propio
 * diálogo, sin cancelación de órdenes: se delegan a super para que el orden de
 * carga de los dos parches no importe.
 */
patch(ClosePosPopup.prototype, {
    async handleClosingError(response) {
        if (response.cash_validation) {
            return super.handleClosingError(...arguments);
        }

        this.dialog.add(ConfirmationDialog, {
            title: response.title || _t("Error"),
            body: response.message,
            confirmLabel: _t("Review Orders"),
            confirm: () => {
                if (!response.redirect) {
                    this.props.close();
                    this.pos.navigate("TicketScreen");
                }
            },
            dismiss: async () => {},
        });

        if (response.redirect) {
            this.pos.router.close();
        }
    },
});
