from odoo import fields, models


class ResConfigSettings(models.TransientModel):
    _inherit = 'res.config.settings'

    # Mismo patrón que los `pos_*` del core: related al punto de venta elegido
    # arriba en Ajustes, así que cada caja conserva su propia configuración. Los
    # valores siguen viviendo en pos.config (y de ahí llegan al POS); Ajustes
    # solo los muestra y los escribe.
    pos_comanda_padding_top = fields.Integer(
        related='pos_config_id.comanda_padding_top',
        readonly=False,
    )
    pos_comanda_padding_bottom = fields.Integer(
        related='pos_config_id.comanda_padding_bottom',
        readonly=False,
    )
    pos_comanda_show_employee = fields.Boolean(
        related='pos_config_id.comanda_show_employee',
        readonly=False,
    )
    pos_comanda_show_reference = fields.Boolean(
        related='pos_config_id.comanda_show_reference',
        readonly=False,
    )
    pos_comanda_spanish_labels = fields.Boolean(
        related='pos_config_id.comanda_spanish_labels',
        readonly=False,
    )
