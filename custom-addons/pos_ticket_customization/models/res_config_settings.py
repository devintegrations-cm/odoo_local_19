from odoo import api, fields, models


class ResConfigSettings(models.TransientModel):
    _inherit = 'res.config.settings'

    # Solo lectura: la edición real ocurre en la lista que abre la acción
    # `action_open_pos_custom_receipt_blocks` (o en el menú global de bloques).
    # Un One2many `related` editable
    # en `res.config.settings` es frágil al guardar, por eso aquí solo informamos.
    pos_custom_receipt_block_count = fields.Integer(
        string='Bloques configurados',
        compute='_compute_pos_custom_receipt_block_count',
    )

    @api.depends('pos_config_id')
    def _compute_pos_custom_receipt_block_count(self):
        for settings in self:
            settings.pos_custom_receipt_block_count = self.env['pos.receipt.custom.block'].search_count(
                [('config_id', '=', settings.pos_config_id.id)]
            ) if settings.pos_config_id else 0

    # Mismo patrón que los `pos_*` del core: related editables al punto de venta
    # elegido en Ajustes. El valor vive en pos.config (y de ahí llega al POS).
    pos_ptc_receipt_header_size = fields.Integer(
        related='pos_config_id.ptc_receipt_header_size',
        readonly=False,
    )
    pos_ptc_receipt_footer_size = fields.Integer(
        related='pos_config_id.ptc_receipt_footer_size',
        readonly=False,
    )
    pos_ptc_receipt_compact_text = fields.Boolean(
        related='pos_config_id.ptc_receipt_compact_text',
        readonly=False,
    )

    def action_open_pos_custom_receipt_blocks(self):
        self.ensure_one()
        return self.pos_config_id.action_open_custom_receipt_blocks()
