import { patch } from "@web/core/utils/patch";
import { PaymentScreenPaymentLines } from "@point_of_sale/app/screens/payment_screen/payment_lines/payment_lines";
import { _t } from "@web/core/l10n/translation";

export function isCredibancoVoidable(line) {
    if (
        line.payment_method_id.use_payment_terminal !== "credibanco" ||
        line.payment_status !== "done" ||
        line.credibanco_anulation_of ||
        !(line.getAmount() > 0)
    ) {
        return false;
    }
    const order = line.pos_order_id;
    return !(order?.payment_ids || []).some((p) => p.credibanco_anulation_of === line.uuid);
}

patch(PaymentScreenPaymentLines.prototype, {
    getSendButtonLabel(line) {
        if (line.payment_method_id.use_payment_terminal === 'credibanco') {
            // The button opens the guided recovery instead of charging while
            // a sale is pending (see PaymentCredibanco.sendPaymentRequest).
            // «Recuperar», no «Conciliar»: en contabilidad conciliar es otra
            // cosa (19.0.1.2.1).
            if (line.credibanco_pending_sale) {
                return _t("Recuperar venta");
            }
            return _t("Enviar a Datafono");
        }
        return _t("Send");
    },

    /**
     * Pago Credibanco aprobado que todavía se puede anular desde la X (Odoo 17):
     * no es una línea de anulación ni tiene ya su anulación registrada.
     */
    isCredibancoVoidable(line) {
        return isCredibancoVoidable(line);
    },
});

