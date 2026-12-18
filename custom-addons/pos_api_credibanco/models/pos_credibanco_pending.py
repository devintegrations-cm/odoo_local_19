# Copyright 2026 Libertario Coffee Roasters
# License LGPL-3 (https://www.gnu.org/licenses/lgpl-3.0.html)
from odoo import fields, models


class PosCredibancoPending(models.Model):
    """Venta enviada a un datáfono sin respuesta definitiva (MOD-3 / C-2).

    Un registro por datáfono Credibanco (19.0.1.2.0): crédito y débito pueden
    compartir equipo, y mientras el datáfono esté ocupado no entra ningún
    cobro de ninguno de los dos. Mientras exista, el POS no envía cobros
    nuevos a ese datáfono, de ningún pedido ni pestaña, hasta que la venta se
    concilie. Sin conexión con el servidor, la marca ``credibanco_pending_sale``
    de las líneas de la pestaña cumple ese papel; un error del servidor
    también bloquea el envío.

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
        help="Método con el que se cobró. La venta pendiente se busca por "
             "datáfono: puede venir de otro método que use el mismo equipo.",
    )
    terminal_id = fields.Many2one(
        "pos.credibanco.terminal",
        string="Datáfono",
        # En un upgrade con pendientes viejas, el NOT NULL falla al crear la
        # columna y Odoo lo reintenta en finalize_constraints, después de la
        # post-migración 19.0.1.2.0 que rellena las filas.
        required=True,
        ondelete="restrict",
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

    # Una venta pendiente por datáfono: mientras el equipo esté ocupado, ningún
    # método que lo use puede enviar (R-13: dos pestañas no registran a la vez).
    _terminal_unique = models.Constraint(
        "UNIQUE(terminal_id)",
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
            # 19.0.1.2.1: «Recuperar venta» registra el pago con el método con
            # que se envió (crédito o débito, lo que va a la DIAN), aunque el
            # cajero toque el otro método del mismo datáfono.
            "payment_method_id": self.payment_method_id.id or False,
            "payment_method_name": self.payment_method_id.display_name or "",
        }
