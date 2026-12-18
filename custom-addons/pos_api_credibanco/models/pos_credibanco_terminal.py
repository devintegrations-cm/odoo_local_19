# Copyright 2026 Libertario Coffee Roasters
# License LGPL-3 (https://www.gnu.org/licenses/lgpl-3.0.html)
from odoo import api, fields, models, _
from odoo.exceptions import ValidationError

from .pos_payment_methods import (
    CREDIBANCO_TIMEOUT_DEFAULT,
    CREDIBANCO_TIMEOUT_MIN,
    TERMINAL_NAME_MAX,
)


class PosCredibancoTerminal(models.Model):
    """Datáfono Credibanco: su configuración, editable con la caja abierta.

    El método de pago lo referencia con ``credibanco_terminal_id``. Este modelo
    existe porque el núcleo prohíbe escribir un ``pos.payment.method`` con
    sesiones abiertas (``_is_write_forbidden``), que es justamente cuando hay
    que corregir el host o el nombre del datáfono. Este modelo no tiene esa
    restricción, y el POS aplica el cambio en el siguiente cobro: la RPC
    ``credibanco_get_pending`` devuelve la configuración vigente antes de cada
    envío (C-2).
    """

    _name = "pos.credibanco.terminal"
    _description = "Datáfono Credibanco"
    _inherit = ["mail.thread"]
    _order = "company_id, name"

    name = fields.Char(
        string="Nombre",
        required=True,
        tracking=True,
        help="Nombre descriptivo del equipo, p. ej. «Zona G · Caja 1».",
    )
    terminal_name = fields.Char(
        string="Nombre de la terminal",
        tracking=True,
        help="Nombre que el datáfono espera como prefijo de cada mensaje, p. "
             f"ej. dataf001. Máximo {TERMINAL_NAME_MAX} caracteres y sin guion "
             "bajo (_): el puente lo usa como separador. Debe coincidir con el "
             "tcpIp.ini del puente.",
    )
    host = fields.Char(
        string="Host del puente",
        tracking=True,
        help="Host del puente WebSocket del datáfono, visto desde el "
             "navegador de la caja, que se conecta directamente a él. Es la "
             "dirección del puente, no la del datáfono; con el puente en el "
             "mismo PC de la caja es localhost.",
    )
    port = fields.Char(
        string="Puerto",
        default="8080",
        tracking=True,
        help="Puerto del puente WebSocket del datáfono (8080 por defecto).",
    )
    # Odoo 17 waited for the terminal without any limit. The bridge itself can
    # take SHORT_TIMEOUT (60 s, the device's first message) plus LONG_TIMEOUT
    # (90 s, the customer at the device) plus starting its TEF client: the
    # browser has to outlive that (MOD-6 / M-10), or a sale the terminal is
    # still processing is given up as "unknown" while the customer is being
    # charged. 150 s of bridge plus 10 s of margin = 160 s. (What the TEF
    # really measures is question 7 for Credibanco.)
    timeout = fields.Integer(
        string="Espera de respuesta (s)",
        default=CREDIBANCO_TIMEOUT_DEFAULT,
        tracking=True,
        help="Segundos que el navegador espera la respuesta del datáfono. "
             "Debe superar las esperas del propio puente (tef.ini: "
             "SHORT_TIMEOUT = 60 s para el primer mensaje del equipo más "
             "LONG_TIMEOUT = 90 s para el cliente), para que el primero en "
             "rendirse sea el datáfono y la caja vea su error. Mínimo 160 s.",
    )
    # Recuperación automática: apagada hasta que Credibanco confirme que el
    # datáfono responde la función 00 por TCP/IP (el DX4000 responde «03» sin
    # datos, pruebas 9 y 12 del 2026-12-10). Encendida, solo se intenta antes de
    # la conciliación guiada, nunca en su lugar.
    auto_recovery = fields.Boolean(
        string="Recuperación automática (función 00)",
        default=False,
        tracking=True,
        help="Cuando una venta no recibe respuesta definitiva, primero se le "
             "pide al datáfono su última transacción (función 00) y se registra "
             "si es una aprobación con la misma caja y el mismo monto. "
             "Cualquier otra respuesta abre la recuperación guiada, igual que "
             "con la opción apagada. Encenderla solo cuando Credibanco confirme "
             "que el datáfono responde la recuperación por TCP/IP.",
    )
    company_id = fields.Many2one(
        "res.company",
        string="Compañía",
        required=True,
        default=lambda self: self.env.company,
    )
    active = fields.Boolean(string="Activo", default=True, tracking=True)
    note = fields.Text(
        string="Notas",
        help="Ubicación, serial u observaciones del equipo.",
    )
    payment_method_ids = fields.One2many(
        "pos.payment.method",
        "credibanco_terminal_id",
        string="Métodos de pago",
        readonly=True,
        help="Métodos de pago que cobran con este datáfono. Crédito y débito "
             "de una caja pueden compartir el mismo equipo.",
    )

    # ------------------------------------------------------------------
    # Validaciones (las que tenía el método, ahora sobre el datáfono)
    # ------------------------------------------------------------------

    @api.constrains("terminal_name")
    def _check_terminal_name(self):
        """MOD-8/M-2: el nombre viaja como prefijo de cada trama y el puente
        usa el guion bajo como delimitador."""
        for terminal in self:
            name = terminal.terminal_name
            if name and ("_" in name or len(name) > TERMINAL_NAME_MAX):
                raise ValidationError(_(
                    "El nombre de la terminal debe tener máximo %(max)s "
                    "caracteres y no contener guion bajo (_).",
                    max=TERMINAL_NAME_MAX,
                ))

    @api.constrains("host", "port")
    def _check_bridge_address(self):
        """Sin host o puerto el navegador no sabe a dónde conectarse.

        No son ``required`` en la columna: la migración inserta por SQL y un
        datáfono neutralizado debe poder quedar sin nombre de terminal (el POS
        ya se niega a cobrar sin él, `_configProblem`).
        """
        for terminal in self:
            missing = [
                label
                for field, label in (
                    ("host", _("el host del puente")),
                    ("port", _("el puerto")),
                )
                if not terminal[field]
            ]
            if missing:
                raise ValidationError(_(
                    "La terminal Credibanco está incompleta: falta %s.",
                    ", ".join(missing),
                ))

    @api.constrains("timeout")
    def _check_timeout(self):
        """MOD-6/M-10/R-14: el navegador tiene que ser el último en rendirse."""
        for terminal in self:
            if terminal.timeout and terminal.timeout < CREDIBANCO_TIMEOUT_MIN:
                raise ValidationError(_(
                    "La espera de respuesta debe ser de al menos %s segundos: "
                    "el navegador tiene que esperar más que el puente del "
                    "datáfono (tef.ini: SHORT_TIMEOUT = 60 s más LONG_TIMEOUT "
                    "= 90 s); si no, una venta que el datáfono sigue "
                    "procesando quedaría sin respuesta.",
                    CREDIBANCO_TIMEOUT_MIN,
                ))

    # ------------------------------------------------------------------
    # Configuración que el POS aplica en el siguiente cobro
    # ------------------------------------------------------------------

    def _credibanco_pos_config(self):
        """Settings the interface applies on the next charge (C-2).

        Returned by ``credibanco_get_pending`` before every send, so a change
        made with the register open reaches the terminal without reloading.
        """
        self.ensure_one()
        return {
            "id": self.id,
            "active": self.active,
            "name": self.terminal_name or "",
            "host": self.host or "",
            "port": self.port or "",
            "timeout": self.timeout,
            "auto_recovery": self.auto_recovery,
        }
