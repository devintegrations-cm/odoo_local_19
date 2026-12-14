/** @odoo-module */

/**
 * Pagos Credibanco que todavía no están resuelto en un pedido (MOD-5).
 *
 * Dos casos, los que el informe de certificación manda no borrar ni cerrar
 * caja con ellos:
 *
 *   - `done`: el datáfono aprobó y el dinero ya se movió. Borrar el pedido
 *     dejaría la venta sin su asiento y el banco con el cobro.
 *   - `credibanco_pending_sale`: la venta se envió y nunca llegó una respuesta
 *     definitiva. Pudo quedar aprobada; borrar el pedido pierde la única
 *     pista para conciliarla.
 *
 * Un `done` con su anulación registrada tampoco bloquea (R-6).
 *
 * `waiting` sin pendiente no bloquea: MOD-5.3 lo pasa a `retry` al cargar (el
 * datáfono nunca recibió la trama, o se perdió la referencia), y `retry` es
 * «transacción cancelada» en el núcleo, sin cobro.
 *
 * @param {Object} order
 * @returns {Boolean}
 */
export function hasUnresolvedCredibancoPayment(order) {
    const payments = order.payment_ids || [];
    // R-6: un cobro aprobado que ya tiene su anulación registrada (línea
    // negativa con `credibanco_anulation_of`) está resuelto: el datáfono
    // devolvió el dinero y el pedido queda en cero.
    const annulled = new Set(
        payments.map((payment) => payment.credibanco_anulation_of).filter(Boolean)
    );
    return payments.some(
        (payment) =>
            payment.payment_method_id?.use_payment_terminal === "credibanco" &&
            ((payment.payment_status === "done" && !annulled.has(payment.uuid)) ||
                Boolean(payment.credibanco_pending_sale))
    );
}
