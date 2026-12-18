import json

from odoo import api, fields, models, _
from odoo.exceptions import AccessError, UserError

from .pos_payment_credibanco import (
    APPROVAL_CODE_POSITION,
    FRANCHISE_POSITION,
    TRANSACTION_ID_POSITION,
    redact_card_data,
)


class PosPayment(models.Model):
    _inherit = "pos.payment"

    credibanco_extra_info = fields.One2many(
        "pos.payment.credibanco",
        "payment_order_id",
        string="Información Terminal de pago",
        readonly=True,
    )
    credibanco_approval_number = fields.Char(
        string="Número de aprobación",
        copy=False,
        index=True,
        help="Approval code returned by the Credibanco terminal. Stored here "
             "because it is the number the cashier is asked for when calling the "
             "acquirer.",
    )
    credibanco_pending_sale = fields.Char(
        string="Venta pendiente en el datáfono",
        copy=False,
        help="Protocol positions (42, 53, 83) and amount of the sale that was "
             "sent without a confirmed answer, as a JSON object. The guided "
             "reconciliation and the cancellation read it as it was sent: "
             "recomputing the references from the session could point the "
             "terminal at somebody else's transaction.",
    )
    credibanco_cash_register = fields.Char(
        string="Cajera enviada (42)",
        copy=False,
        readonly=True,
        help="Exact value sent to the terminal in message position 42. Kept "
             "because the cancellation must echo what was sent, not a value "
             "derived again from the session and the cashier.",
    )
    credibanco_number_transaction = fields.Char(
        string="Transacción enviada (53)",
        copy=False,
        readonly=True,
        help="Exact transaction number sent in message position 53. It must be "
             "unique per order and per payment, and it is never truncated.",
    )
    credibanco_operator = fields.Char(
        string="Operador enviado (83)",
        copy=False,
        readonly=True,
        help="Cashier representation actually sent in message position 83. The "
             "employee keeps its full name in hr.employee; only this wire "
             "representation is limited to the protocol length.",
    )
    credibanco_response = fields.Char(
        string="Respuesta del datáfono",
        copy=False,
        help="Raw answer of the terminal, as a JSON object of protocol positions. "
             "Kept for auditability: it is also what feeds the readable breakdown.",
    )
    credibanco_anulation_of = fields.Char(
        string="Anulación de (línea anulada)",
        copy=False,
        readonly=True,
        help="uuid of the payment line this one annuls.  Odoo 17 registered an "
             "anulación as a negative payment line so accounting and the "
             "acquirer settlement see the sale and its reversal as two "
             "movements.  Odoo 19's native reversal would leave the sale's "
             "amount at 0 (nothing to reconcile), so the anulación is "
             "represented as a compensating negative line.  This field is "
             "the marker that blocks the line from being deleted: the "
             "terminal already reversed the money, and removing the line "
             "would undo the accounting while the bank keeps the reversal.",
    )
    credibanco_franchise = fields.Char(
        string="Franquicia",
        copy=False,
        help="Card franchise reported by the terminal in message position 49 "
             "(Visa, Mastercard, BRE-B...). The interface stores it on "
             "approval and the answer materialisation mirrors it here; BRE-B "
             "payments must never be sent an anulación.",
    )
    # MOD-3: auditoría de la conciliación guiada. El desenlace de un pago
    # incierto se establece desde el datáfono (terminal) o desde el formulario
    # de conciliación (manual). Quién y cuándo solo los escribe
    # credibanco_stamp_reconciliation: create/write descartan esos campos si
    # llegan en la sincronización del pedido (R-11), porque pos.payment carga
    # todos sus campos al POS y `readonly` solo protege la interfaz.
    credibanco_reconciliation = fields.Selection(
        [
            ("terminal", "Datáfono"),
            ("manual", "Recuperación manual"),
        ],
        # 19.0.1.2.1: «Recuperación», no «Conciliación»: en contabilidad
        # conciliar es cuadrar banco contra libros. Solo cambian etiquetas; los
        # nombres técnicos y los valores guardados siguen iguales.
        string="Origen del resultado",
        # Sin default (M-5): un default llenaría la columna en todos los pagos
        # existentes al actualizar, efectivo incluido. Se pone «terminal» solo
        # cuando se registra una respuesta del datáfono.
        copy=False,
        help="Cómo quedó establecido el resultado del pago: la respuesta del "
             "datáfono, o la recuperación guiada (F1 Consulta) tras un "
             "resultado incierto.",
    )
    credibanco_reconciled_by = fields.Many2one(
        "res.users",
        string="Recuperada por",
        readonly=True,
        copy=False,
    )
    credibanco_reconciled_at = fields.Datetime(
        string="Recuperada el",
        readonly=True,
        copy=False,
    )
    credibanco_reconciliation_note = fields.Char(
        string="Nota de recuperación",
        copy=False,
        help="Opción elegida en la recuperación guiada.",
    )
    credibanco_reconciled_cashier = fields.Char(
        string="Cajero responsable",
        readonly=True,
        copy=False,
        help="Cashier logged in the register when the outcome was recorded: "
             "the pos_hr employee or, without pos_hr, the register user.",
    )

    @api.model_create_multi
    def create(self, vals_list):
        """Materialise the terminal answer when a payment arrives with one.

        The interface writes the answer on the local payment line, and Odoo 19
        synchronises it as plain field values with the order: there is no
        ``export_as_JSON`` hook to override anymore, and unknown keys in the
        payload would be rejected.  Turning the raw answer into readable rows
        therefore happens here, once, for every path that creates a payment.
        """
        vals_list = [
            self._credibanco_redact(self._credibanco_strip_audit(vals))
            for vals in vals_list
        ]
        payments = super().create(vals_list)
        for payment, vals in zip(payments, vals_list):
            if vals.get("credibanco_response"):
                payment._credibanco_process_response(vals["credibanco_response"])
        return payments

    def write(self, vals):
        """Same materialisation when the answer reaches a payment already saved.

        Odoo 17 created the payment line only after the terminal approved, so
        the answer always arrived with the creation. In 19 the line exists
        before the charge, and a restaurant order (or a retried line) is
        synchronised while the line is still pending: the approval then
        arrives as a write and, without this, the payment kept the raw answer
        but no breakdown and no voucher number. Rows added by hand (wizard) are
        never duplicated: only a payment without rows is materialised.
        """
        vals = self._credibanco_redact(self._credibanco_strip_audit(vals))
        result = super().write(vals)
        if vals.get("credibanco_response"):
            for payment in self.filtered(lambda p: not p.credibanco_extra_info):
                payment._credibanco_process_response(vals["credibanco_response"])
        return result

    def _credibanco_process_response(self, raw_response):
        """Parse the stored answer into breakdown rows and mirror the approval."""
        self.ensure_one()
        try:
            answer = json.loads(raw_response)
        except (TypeError, ValueError):
            # A malformed answer must not lose the payment: keep the raw value
            # and let a manager complete the information from the form view.
            return False

        if not isinstance(answer, dict):
            return False

        rows = self.env["pos.payment.credibanco"]._rows_from_answer(answer)
        values = {"credibanco_extra_info": rows}
        if not self.credibanco_reconciliation:
            values["credibanco_reconciliation"] = "terminal"

        approval = answer.get(APPROVAL_CODE_POSITION)
        if approval and not self.credibanco_approval_number:
            values["credibanco_approval_number"] = str(approval)

        # Derived from the stored answer rather than trusted from the browser:
        # the acquirer reference is what support needs later, and a value that
        # only lived in the interface would be lost on a failed sync.
        transaction = answer.get(TRANSACTION_ID_POSITION)
        if transaction and not self.transaction_id:
            values["transaction_id"] = str(transaction)

        # Same for the franchise: BRE-B has to be known server-side, because
        # the anulación guard reads it from payments loaded in another tab.
        franchise = answer.get(FRANCHISE_POSITION)
        if franchise and not self.credibanco_franchise:
            values["credibanco_franchise"] = str(franchise).strip()

        # pos_voucher_num shows the approval number in accounting views. It is an
        # optional module, so the field is only written when it exists: the link
        # between both modules is the value, not a dependency in the manifest.
        if approval and "voucher_num" in self._fields and not self.voucher_num:
            values["voucher_num"] = str(approval)

        # M-7: group_pos_user is read-only on pos.payment.credibanco, so the
        # rows are written by code with sudo() — the values come from the
        # parsed terminal answer, never straight from the RPC payload.
        self.sudo().with_context(credibanco_stamp=True).write(values)
        return True

    # Who and when only come from credibanco_stamp_reconciliation (R-11).
    _CREDIBANCO_AUDIT_FIELDS = (
        "credibanco_reconciled_by",
        "credibanco_reconciled_at",
        "credibanco_reconciled_cashier",
    )

    def _credibanco_redact(self, vals):
        """Never store the card BIN (75) or expiry date (76) of the answer.

        Done here and not only in the register: a register with the previous
        JavaScript still cached, or any other client, synchronises the answer
        through these same create/write calls.
        """
        if vals.get("credibanco_response"):
            vals = dict(vals, credibanco_response=redact_card_data(vals["credibanco_response"]))
        return vals

    def _credibanco_strip_audit(self, vals):
        """Drop the audit values a synchronised order must not set (R-11).

        The origin can only arrive from the register as ``manual`` (the guided
        reconciliation marks the line, R-10): a sync can never turn a manual
        reconciliation back into ``terminal`` or clear it.
        """
        if self.env.context.get("credibanco_stamp"):
            return vals
        vals = {k: v for k, v in vals.items() if k not in self._CREDIBANCO_AUDIT_FIELDS}
        if vals.get("credibanco_reconciliation", "manual") != "manual":
            vals.pop("credibanco_reconciliation")
        return vals

    def credibanco_stamp_reconciliation(self, note, manual=False, cashier=None):
        """Record who reconciled these payments and why (MOD-3).

        ``reconciled_by``/``reconciled_at`` are set here from the session user
        and the server clock. ``cashier`` is the name of the cashier logged
        in the register (pos_hr employees share the session user, so
        ``env.user`` alone does not say who it was).

        Only payments of an open session can be stamped (R-12): a closed
        session is accounting already, not a sale still being reconciled.
        """
        if not self.env.user.has_group("point_of_sale.group_pos_user"):
            raise AccessError(_(
                "You don't have the access rights to reconcile Credibanco "
                "payments."
            ))
        for payment in self:
            if payment.payment_method_id.use_payment_terminal != "credibanco":
                raise UserError(_(
                    "Only Credibanco payments can be reconciled here."
                ))
            if payment.session_id.state == "closed":
                raise UserError(_(
                    "Payments of a closed session can not be reconciled from "
                    "the register."
                ))
            values = {
                "credibanco_reconciled_by": self.env.user.id,
                "credibanco_reconciled_at": fields.Datetime.now(),
                "credibanco_reconciled_cashier": (cashier or self.env.user.name)[:64],
                "credibanco_reconciliation_note": note or False,
            }
            if manual:
                values["credibanco_reconciliation"] = "manual"
            elif not payment.credibanco_reconciliation:
                values["credibanco_reconciliation"] = "terminal"
            payment.sudo().with_context(credibanco_stamp=True).write(values)
        return True

    def open_credibanco_extra_info_wizard(self):
        self.ensure_one()
        return {
            "type": "ir.actions.act_window",
            "name": "Agregar Información Manual",
            "res_model": "credibanco.extra.info.wizard",
            "view_mode": "form",
            "view_id": self.env.ref("pos_api_credibanco.view_credibanco_extra_info_wizard").id,
            "target": "new",
            "context": {"default_payment_order_id": self.id},
        }
