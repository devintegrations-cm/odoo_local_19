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
# Odoo 17 esperaba el datáfono sin límite. El puente puede tardar
# SHORT_TIMEOUT (60 s, primer mensaje del equipo) más LONG_TIMEOUT (90 s, el
# cliente en el datáfono) más arrancar su cliente TEF: el navegador tiene que
# sobrevivir a eso (MOD-6 / M-10), o una venta que el datáfono sigue
# procesando queda sin respuesta mientras se cobra al cliente. 150 s de puente
# más 10 s de margen = 160 s.
CREDIBANCO_TIMEOUT_DEFAULT = 160
# R-14: el puente mismo puede tardar 60 + 90 s, así que el piso es eso más margen.
CREDIBANCO_TIMEOUT_MIN = 160


class PosPaymentMethod(models.Model):
    _inherit = "pos.payment.method"

    def _get_payment_terminal_selection(self):
        return super()._get_payment_terminal_selection() + [
            (CREDIBANCO_TERMINAL, _("Credibanco"))
        ]

    # MOD-3 / C-2: la venta sin respuesta final de este datáfono vive en
    # pos.credibanco.pending (un registro por datáfono), no en el método: el
    # núcleo prohíbe escribir un método de pago con una sesión abierta
    # (`_is_write_forbidden`), que es justamente cuando se cobra.
    credibanco_terminal_id = fields.Many2one(
        "pos.credibanco.terminal",
        string="Datáfono Credibanco",
        ondelete="restrict",
        check_company=True,
        index="btree_not_null",
        help="Equipo físico al que cobra este método. Crédito y débito de una "
             "caja pueden compartir datáfono. Para cambiar host, puerto o "
             "nombre con la caja abierta, edite el datáfono.",
    )
    credibanco_terminal_key = fields.Integer(
        compute="_compute_credibanco_terminal_key",
        string="Datáfono (id)",
        help="Id del datáfono para la interfaz del POS: busca las ventas "
             "pendientes de cualquier método que use el mismo equipo.",
    )
    # Los cinco parámetros viajan con el datáfono (C-2: editable con la caja
    # abierta); aquí quedan como related para no romper lecturas existentes ni
    # el JSON que carga el POS (``_load_pos_data_fields``).
    pos_payment_terminal_name = fields.Char(
        related="credibanco_terminal_id.terminal_name",
        readonly=True,
        string="Payment terminal name",
        help="Name the terminal expects as the prefix of every message, e.g. "
             f"dataf001. Maximum {TERMINAL_NAME_MAX} characters, without "
             "underscore (_): the bridge uses it as a delimiter.",
    )
    pos_ip_host = fields.Char(
        related="credibanco_terminal_id.host",
        readonly=True,
        string="Ip host POS",
        help="Host of the WebSocket bridge of the terminal, as seen by the "
             "cashier's browser. The browser connects to it directly. It is "
             "the bridge's address, not the terminal's: give it a fixed IP "
             "or a DHCP reservation so the browser always finds it.",
    )
    pos_websocket_port = fields.Char(
        related="credibanco_terminal_id.port",
        readonly=True,
        string="Payment terminal port",
    )
    # The cash register number (message position 42) is *not* configured here.
    # Credibanco's certification of this integration is built on the value the
    # Odoo 17 module sent: the POS session id concatenated with the cashier id
    # (`sessionId + cashierId`), computed by the interface at charge time.  A
    # manual field was a migration deviation from that serialisation, so it was
    # removed; the number the terminal really received is still stored per payment
    # in pos.payment.credibanco_cash_register so anulación and recovery echo it.
    credibanco_timeout = fields.Integer(
        related="credibanco_terminal_id.timeout",
        readonly=True,
        string="Espera de respuesta (s)",
        help="Seconds to wait for the terminal's answer. It must outlive the "
             "terminal bridge's own timeouts (tef.ini: SHORT_TIMEOUT = 60 s for "
             "the device's first message plus LONG_TIMEOUT = 90 s for the "
             "customer), so the first one to give up is the device and the "
             "cashier sees its error instead of a browser-side one. Without a "
             "bound at all, a silent terminal would freeze the register.",
    )
    credibanco_auto_recovery = fields.Boolean(
        related="credibanco_terminal_id.auto_recovery",
        readonly=True,
        string="Automatic recovery (function 00)",
        help="When a sale gets no definitive answer, first ask the terminal for "
             "its last transaction (function 00) and register it if the answer "
             "is an approval with the same cash register and amount. Any other "
             "answer opens the guided recovery, as with this option off. "
             "Turn it on only after Credibanco confirms that the terminal "
             "answers the recovery over TCP/IP (the bridge maps its answer "
             "from functionsFields.ini since image dic_2026).",
    )

    @api.depends("credibanco_terminal_id")
    def _compute_credibanco_terminal_key(self):
        for method in self:
            method.credibanco_terminal_key = method.credibanco_terminal_id.id or 0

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
            "credibanco_terminal_key",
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
        "credibanco_terminal_id",
    )
    def _check_credibanco_terminal(self):
        """Un método Credibanco necesita datáfono (C-2) y no puede ser efectivo.

        El nombre, host, puerto, espera y recuperación se validan ahora en el
        datáfono (``pos.credibanco.terminal``), que es donde se editan con la
        caja abierta.
        """
        for method in self.filtered(
            lambda pm: pm.use_payment_terminal == CREDIBANCO_TERMINAL
        ):
            if not method.credibanco_terminal_id:
                raise ValidationError(_(
                    "Elija el datáfono Credibanco del método «%s».",
                    method.name,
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
        if not self.credibanco_terminal_id:
            raise UserError(_(
                "This method has no Credibanco terminal: its pending sale can "
                "not be managed."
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

        Un datáfono archivado no recibe ventas nuevas: se responde
        ``{"ok": False, "archived": True, "terminal": {...}}`` y la interfaz
        muestra «Datáfono archivado» sin enviar nada. La regla vive aquí y no
        solo en la interfaz: una pestaña con la configuración vieja en caché
        también pasa por este RPC antes de cada venta. Anulación, cancelación
        y recuperación de cobros ya hechos no pasan por aquí y siguen
        permitidas.
        """
        self._credibanco_check_pending_access()
        terminal = self.credibanco_terminal_id
        if not terminal.active:
            return {
                "ok": False,
                "archived": True,
                "terminal": terminal._credibanco_pos_config(),
            }
        Pending = self.env["pos.credibanco.pending"].sudo()
        # Una venta pendiente por datáfono (no por método): crédito y débito
        # comparten equipo, y mientras el datáfono esté ocupado no entra ningún
        # cobro de ninguno de los dos.
        current = Pending.search(
            [("terminal_id", "=", self.credibanco_terminal_id.id)], limit=1
        )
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
                    "terminal_id": self.credibanco_terminal_id.id,
                    "positions": positions or "{}",
                    "amount": float(amount or 0.0),
                    "order_uuid": order_uuid or False,
                })
        except psycopg2.errors.UniqueViolation:
            # Another tab created the row first (UNIQUE(terminal_id)).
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
        # Por datáfono: libera la venta de cualquiera de los métodos que usan
        # el mismo equipo (la registró el que cobró).
        domain = [("terminal_id", "=", self.credibanco_terminal_id.id)]
        if order_uuid:
            domain.append(("order_uuid", "=", order_uuid))
        pendings = self.env["pos.credibanco.pending"].sudo().search(domain)
        if pendings and not order_uuid:
            for pending in pendings:
                _logger.warning(
                    "Credibanco: venta pendiente liberada sin conciliar en %s "
                    "(pedido %s, monto %s, enviada %s) por el usuario %s, "
                    "cajero %s",
                    self.credibanco_terminal_id.display_name,
                    pending.order_uuid,
                    pending.amount,
                    pending.sent_at,
                    self.env.user.login,
                    cashier or "-",
                )
        pendings.unlink()
        return True

    def credibanco_get_pending(self):
        """Fresh pending state + terminal settings, read before every new charge.

        C-2: además de la venta pendiente (una por datáfono), devuelve la
        configuración vigente del datáfono, que la interfaz aplica al siguiente
        cobro: un cambio hecho con la caja abierta llega al equipo sin
        recargar la sesión.
        """
        self._credibanco_check_pending_access()
        terminal = self.credibanco_terminal_id
        pending = self.env["pos.credibanco.pending"].sudo().search(
            [("terminal_id", "=", terminal.id)], limit=1
        )
        result = pending._credibanco_as_dict() if pending else {}
        result["terminal"] = (
            terminal._credibanco_pos_config() if terminal else False
        )
        return result
