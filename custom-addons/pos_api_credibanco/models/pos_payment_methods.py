import logging

import psycopg2

from odoo import api, fields, models, _
from odoo.exceptions import AccessError, UserError, ValidationError


CREDIBANCO_TERMINAL = "credibanco"
POS_USER_GROUP = "point_of_sale.group_pos_user"
_logger = logging.getLogger(__name__)
# MOD-8/M-2: el nombre del datáfono viaja como prefijo de cada trama y debe
# ser igual al de tcpIp.ini del puente (nombres como "dataf001"). El puente usa
# el guion bajo como delimitador, así que no se admite; el largo se limita a
# 12 caracteres.
TERMINAL_NAME_MAX = 12


class PosPaymentMethod(models.Model):
    _inherit = "pos.payment.method"

    def _get_payment_terminal_selection(self):
        return super()._get_payment_terminal_selection() + [
            (CREDIBANCO_TERMINAL, _("Credibanco"))
        ]

    pos_payment_terminal_name = fields.Char(
        string="Payment terminal name",
        help="Name the terminal expects as the prefix of every message, e.g. "
             f"dataf001. Maximum {TERMINAL_NAME_MAX} characters, without "
             "underscore (_): the bridge uses it as a delimiter.",
    )
    pos_ip_host = fields.Char(
        string="Ip host POS",
        help="Host of the WebSocket bridge of the terminal, as seen by the "
             "cashier's browser. The browser connects to it directly. It is "
             "the bridge's address, not the terminal's: give it a fixed IP "
             "or a DHCP reservation so the browser always finds it.",
    )
    pos_websocket_port = fields.Char(
        string="Payment terminal port",
        default="8080",
    )
    # The cash register number (message position 42) is *not* configured here.
    # Credibanco's certification of this integration is built on the value the
    # Odoo 17 module sent: the POS session id concatenated with the cashier id
    # (`sessionId + cashierId`), computed by the interface at charge time.  A
    # manual field was a migration deviation from that serialisation, so it was
    # removed; the number the terminal really received is still stored per payment
    # in pos.payment.credibanco_cash_register so anulación and recovery echo it.
    # Odoo 17 waited for the terminal without any limit. The bridge itself can
    # take SHORT_TIMEOUT (60 s, the device's first message) plus LONG_TIMEOUT
    # (90 s, the customer at the device) plus starting its TEF client: the
    # browser has to outlive that (MOD-6 / M-10), or a sale the terminal is
    # still processing is given up as "unknown" while the customer is being
    # charged. 150 s of bridge plus 10 s of margin = 160 s. (What the TEF
    # really measures is question 7 for Credibanco.)
    CREDIBANCO_TIMEOUT_DEFAULT = 160
    # R-14: the bridge itself may take 60 + 90 s, so the floor is that plus margin.
    CREDIBANCO_TIMEOUT_MIN = 160

    credibanco_timeout = fields.Integer(
        string="Terminal Timeout (s)",
        default=CREDIBANCO_TIMEOUT_DEFAULT,
        help="Seconds to wait for the terminal's answer. It must outlive the "
             "terminal bridge's own timeouts (tef.ini: SHORT_TIMEOUT = 60 s for "
             "the device's first message plus LONG_TIMEOUT = 90 s for the "
             "customer), so the first one to give up is the device and the "
             "cashier sees its error instead of a browser-side one. Without a "
             "bound at all, a silent terminal would freeze the register.",
    )
    # Recuperación automática: apagada hasta que Credibanco confirme que el
    # datáfono responde la función 00 por TCP/IP (el DX4000 responde «03» sin
    # datos, pruebas 9 y 12 del 2026-12-10). Encendida, solo se intenta antes de
    # la conciliación guiada, nunca en su lugar.
    credibanco_auto_recovery = fields.Boolean(
        string="Automatic recovery (function 00)",
        default=False,
        help="When a sale gets no definitive answer, first ask the terminal for "
             "its last transaction (function 00) and register it if the answer "
             "is an approval with the same cash register and amount. Any other "
             "answer opens the guided reconciliation, as with this option off. "
             "Turn it on only after Credibanco confirms that the terminal "
             "answers the recovery over TCP/IP (the bridge maps its answer "
             "from functionsFields.ini since image dic_2026).",
    )

    @api.constrains("credibanco_timeout")
    def _check_credibanco_timeout(self):
        """MOD-6: the browser must always be the last one to give up."""
        for method in self:
            if method.credibanco_timeout and method.credibanco_timeout < self.CREDIBANCO_TIMEOUT_MIN:
                raise ValidationError(_(
                    "Terminal Timeout (s) must be at least %s seconds: the "
                    "browser has to wait longer than the terminal bridge "
                    "(tef.ini: SHORT_TIMEOUT = 60 s plus LONG_TIMEOUT = 90 s), "
                    "otherwise a sale the terminal is still processing would "
                    "be left without an answer.",
                    self.CREDIBANCO_TIMEOUT_MIN,
                ))

    # MOD-3 / C-2: la venta sin respuesta final de este datáfono vive en
    # pos.credibanco.pending (un registro por método), no en el método: el
    # núcleo prohíbe escribir un método de pago con una sesión abierta
    # (`_is_write_forbidden`), que es justamente cuando se cobra.
    credibanco_pending_ids = fields.One2many(
        "pos.credibanco.pending",
        "payment_method_id",
        string="Venta pendiente en el datáfono",
        readonly=True,
    )

    # Message positions of the terminal protocol, classified by the tax GROUP
    # instead of by tax id: the ids of a chart of accounts are meaningless in
    # another company or after a re-installation, and the hardcoded 9/10/61 of
    # the Odoo 17 module silently became a withholding tax in a different chart.
    # Colombia: IVA -> 41, and the restaurant "IAC" -> 82.  The IAC of Odoo 17
    # was tax id 61, "Impoconsumo 8%", whose group in production is named
    # "Impoconsumo" (not "INC ..."): it is on ~84% of the Credibanco orders, so
    # both names are IAC (POS-API-CREDIBANCO-INT-0007).  Withholdings (R ICA…,
    # R IVA…) start with "R ", so the prefix test leaves them out, and their
    # negative amounts must never reach the terminal.  Matched with
    # ``str.startswith`` on the upper-cased group name.
    VAT_GROUP_PREFIX = ("IVA",)
    IAC_GROUP_PREFIX = ("INC", "IMPOCONSUMO")

    def get_credibanco_tax_map(self):
        """``{tax_id: 'vat' | 'iac'}`` for the terminal message of this method.

        Exposed to the interface as one call per POS session: the browser knows
        the amounts of every order but must not guess which tax is IVA or INC
        from a translated display name.  Names are read with the language
        disabled so the classification does not depend on the cashier's locale.

        Taxes that belong to neither group (and every withholding) are absent
        from the map, and the interface refuses to build a message with an
        unclassified tax rather than sending zeroes to the acquirer.
        """
        self.ensure_one()
        if not self.env.user.has_group(POS_USER_GROUP):
            raise AccessError(_(
                "You don't have the access rights to get the Credibanco tax map."
            ))

        taxes = self.env["account.tax"].with_context(lang=False).search([
            ("type_tax_use", "=", "sale"),
            ("company_id", "in", [self.company_id.id, False]),
        ])
        tax_map = {}
        for tax in taxes:
            if tax.amount < 0 or tax.has_negative_factor:
                continue
            group_name = (tax.tax_group_id.name or "").strip().upper()
            if group_name.startswith(self.VAT_GROUP_PREFIX):
                tax_map[tax.id] = "vat"
            elif group_name.startswith(self.IAC_GROUP_PREFIX):
                tax_map[tax.id] = "iac"
        return tax_map

    @api.model
    def _load_pos_data_fields(self, config):
        """Expose the terminal settings to the Point of Sale interface.

        Odoo 19 replaced ``pos.session._loader_params_*`` by this hook, declared
        on the model owning the fields. Overriding the old one does not fail: the
        fields are simply never loaded and the interface ends up without host,
        port or terminal name, so no WebSocket is ever opened.
        """
        result = super()._load_pos_data_fields(config)
        for field in (
            "pos_payment_terminal_name",
            "pos_ip_host",
            "pos_websocket_port",
            "credibanco_timeout",
            "credibanco_auto_recovery",
        ):
            if field not in result:
                result.append(field)
        return result

    @api.model_create_multi
    def create(self, vals_list):
        for vals in vals_list:
            self._normalize_credibanco_vals(vals)
        return super().create(vals_list)

    def write(self, vals):
        self._normalize_credibanco_vals(vals)
        return super().write(vals)

    def _normalize_credibanco_vals(self, vals):
        """Selecting the Credibanco terminal implies the terminal integration.

        ``use_payment_terminal`` is only editable when ``payment_method_type`` is
        ``terminal`` (``_compute_hide_use_payment_terminal``), so asking the
        operator to set both would be busywork and a source of half-configured
        methods.
        """
        if vals.get("use_payment_terminal") == CREDIBANCO_TERMINAL:
            vals["payment_method_type"] = "terminal"

    @api.constrains(
        "use_payment_terminal",
        "payment_method_type",
        "journal_id",
        "pos_payment_terminal_name",
        "pos_ip_host",
        "pos_websocket_port",
    )
    def _check_credibanco_terminal_settings(self):
        for method in self.filtered(
            lambda pm: pm.use_payment_terminal == CREDIBANCO_TERMINAL
        ):
            missing = [
                label
                for field, label in (
                    ("pos_payment_terminal_name", _("el nombre de la terminal")),
                    ("pos_ip_host", _("el host del puente")),
                    ("pos_websocket_port", _("el puerto")),
                )
                if not method[field]
            ]
            if missing:
                raise ValidationError(_(
                    "La terminal Credibanco está incompleta: falta %s.",
                    ", ".join(missing),
                ))
            # MOD-8/M-2: el datáfono usa el nombre como prefijo de cada trama.
            # Se revalida al editar cualquier parámetro de la terminal.
            name = method.pos_payment_terminal_name
            if "_" in name or len(name) > TERMINAL_NAME_MAX:
                raise ValidationError(_(
                    "El nombre de la terminal debe tener máximo %(max)s "
                    "caracteres y no contener guion bajo (_).",
                    max=TERMINAL_NAME_MAX,
                ))
            if method.type == "cash":
                raise ValidationError(_(
                    "Un método de datáfono Credibanco no puede ser el método de "
                    "efectivo."
                ))

    # ------------------------------------------------------------------
    # MOD-3 / C-2: venta pendiente en el datáfono (estado por terminal)
    # ------------------------------------------------------------------

    def _credibanco_check_pending_access(self):
        """Common guard of the pending-sale RPCs: POS user, Credibanco terminal."""
        self.ensure_one()
        if not self.env.user.has_group(POS_USER_GROUP):
            raise AccessError(_(
                "You don't have the access rights to manage the Credibanco "
                "pending sale."
            ))
        if self.use_payment_terminal != CREDIBANCO_TERMINAL:
            raise UserError(_(
                "Only a Credibanco terminal method can manage a pending sale."
            ))

    def credibanco_set_pending(self, positions, amount, order_uuid):
        """Register the sale this terminal is waiting a definitive answer for.

        Called by the interface *before* the packet leaves, so a reload or a
        second tab still knows the terminal is busy (C-2). The pending row is
        locked while it is checked: two tabs that both read "free" can not
        both register a sale (R-13). A pending sale of *another* order is
        refused; one of the same order is replaced (a retried send).

        Returns ``{"ok": True, "pending_at": ...}`` or ``{"ok": False,
        "pending": {...}}`` with the sale that keeps the terminal busy. A
        concurrent registration is also refused, never raised: the interface
        treats a server error as "do not send", and two tabs racing for the
        same terminal must end with one sale on it, not with an error.
        """
        self._credibanco_check_pending_access()
        Pending = self.env["pos.credibanco.pending"].sudo()
        current = Pending.search([("payment_method_id", "=", self.id)], limit=1)
        if current:
            # SKIP LOCKED: another transaction holding the row is registering
            # or clearing a sale on this terminal right now.
            if not current.try_lock_for_update():
                return {"ok": False, "pending": {}}
            if current.order_uuid and current.order_uuid != (order_uuid or ""):
                return {"ok": False, "pending": current._credibanco_as_dict()}
            current.unlink()
        try:
            with self.env.cr.savepoint():
                pending = Pending.create({
                    "payment_method_id": self.id,
                    "positions": positions or "{}",
                    "amount": float(amount or 0.0),
                    "order_uuid": order_uuid or False,
                })
        except psycopg2.errors.UniqueViolation:
            # Another tab created the row first (UNIQUE(payment_method_id)).
            # Its row is not visible in this snapshot, so it is not described.
            return {"ok": False, "pending": {}}
        return {"ok": True, "pending_at": pending.sent_at}

    def credibanco_clear_pending(self, order_uuid=None, cashier=None):
        """The terminal gave a definitive answer, or the sale was reconciled.

        With ``order_uuid`` only that order's pending sale is cleared, so a tab
        that finishes late never frees a sale another tab registered since.
        Without it, a cashier is releasing a stale pending sale of an order
        that is not in their register (R-7): that is logged with who did it,
        because the sale may have been approved on the terminal.
        """
        self._credibanco_check_pending_access()
        domain = [("payment_method_id", "=", self.id)]
        if order_uuid:
            domain.append(("order_uuid", "=", order_uuid))
        pendings = self.env["pos.credibanco.pending"].sudo().search(domain)
        if pendings and not order_uuid:
            for pending in pendings:
                _logger.warning(
                    "Credibanco: venta pendiente liberada sin conciliar en %s "
                    "(pedido %s, monto %s, enviada %s) por el usuario %s, "
                    "cajero %s",
                    self.display_name,
                    pending.order_uuid,
                    pending.amount,
                    pending.sent_at,
                    self.env.user.login,
                    cashier or "-",
                )
        pendings.unlink()
        return True

    def credibanco_get_pending(self):
        """Fresh pending state, read before every new charge (C-2)."""
        self._credibanco_check_pending_access()
        pending = self.env["pos.credibanco.pending"].sudo().search(
            [("payment_method_id", "=", self.id)], limit=1
        )
        return pending._credibanco_as_dict() if pending else False
