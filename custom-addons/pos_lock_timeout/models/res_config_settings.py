from odoo import fields, models


class ResConfigSettings(models.TransientModel):
    _inherit = 'res.config.settings'

    # Mismo patrón que los `pos_*` del core: related al punto de venta elegido
    # arriba en Ajustes, así que el valor queda por caja.
    pos_lock_timeout = fields.Integer(
        related='pos_config_id.pos_lock_timeout',
        readonly=False,
    )
