# Copyright 2026 Libertario Coffee Roasters
# License LGPL-3 (https://www.gnu.org/licenses/lgpl-3.0.html)
from odoo import fields, models


class PosCredibancoPending(models.Model):
    """Venta enviada a un datáfono sin respuesta definitiva (MOD-3 / C-2).

    Un registro por método de pago Credibanco (un método = un datáfono). Mientras
    exista, el POS no envía cobros nuevos a ese datáfono, de ningún pedido ni
    pestaña, hasta que la venta se concilie. Sin conexión con el servidor, la
    marca ``credibanco_pending_sale`` de las líneas de la pestaña cumple ese
    papel; un error del servidor también bloquea el envío.

    Vive en su propio modelo porque el núcleo prohíbe escribir un
    ``pos.payment.method`` con una sesión abierta (``_is_write_forbidden``),
    que es justamente cuando se cobra. Solo lo escriben los RPC de
    ``pos.payment.method`` (``credibanco_set_pending`` / ``_clear_pending``),
    con ``sudo``: el usuario del POS solo puede leerlo.
    """

    _name = "pos.credibanco.pending"
    _description = "Credibanco: venta pendiente en el datáfono"
    _order = "sent_at desc, id desc"

    payment_method_id = fields.Many2one(
        "pos.payment.method",
        string="Método de pago",
        required=True,
        ondelete="cascade",
        index=True,
    )
    positions = fields.Char(
        string="Posiciones enviadas",
        required=True,
        help="Protocol positions of the sale (42, 53, 83) as a JSON object.",
    )
    amount = fields.Float(string="Monto")
    order_uuid = fields.Char(string="UUID del pedido", index=True)
    sent_at = fields.Datetime(
        string="Enviada el",
        default=fields.Datetime.now,
        required=True,
        help="Server-side UTC time of the send: the guided reconciliation "
             "shows it as «hora del envío».",
    )
    user_id = fields.Many2one(
        "res.users",
        string="Usuario",
        default=lambda self: self.env.user,
        readonly=True,
    )

    _payment_method_unique = models.Constraint(
        "UNIQUE(payment_method_id)",
        "A Credibanco terminal can only have one pending sale.",
    )

    def _credibanco_as_dict(self):
        """Shape the interface reads (``credibanco_reconcile.js``)."""
        self.ensure_one()
        return {
            "sale": self.positions,
            "amount": self.amount,
            "order_uuid": self.order_uuid or "",
            "at": self.sent_at,
        }
