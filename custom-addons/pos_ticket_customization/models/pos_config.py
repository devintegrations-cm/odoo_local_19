from odoo import _, api, fields, models
from odoo.exceptions import ValidationError

# Rango admitido para el tamaño del encabezado y del pie, en % del tamaño de letra
# normal del ticket. Por debajo del 50 % la térmica ya no imprime un texto legible;
# por encima del 150 % una línea normal del pie deja de caber en 58 mm.
RECEIPT_TEXT_SIZE_MIN = 50
RECEIPT_TEXT_SIZE_MAX = 150


class PosConfig(models.Model):
    _inherit = 'pos.config'

    custom_receipt_block_ids = fields.One2many(
        'pos.receipt.custom.block',
        'config_id',
        string='Bloques del ticket',
        copy=True,
        help='Bloques de información adicional que se imprimen en el ticket de este punto de venta.',
    )

    # Tamaño del encabezado y del pie configurables del ticket (`receipt_header` /
    # `receipt_footer` del core). El ticket impreso se rasteriza con
    # `.pos-receipt-print` a 30 px de letra, así que un pie largo ocupa medio
    # rollo; con estos campos se reduce sin tocar el resto del ticket. 100 y sin
    # compactar = idéntico al core. Llegan al POS sin más: `pos.config` no define
    # `_load_pos_data_fields` y el mixin carga entonces todos sus campos.
    ptc_receipt_header_size = fields.Integer(
        string='Tamaño del encabezado (%)',
        default=100,
        help='Tamaño del texto del encabezado del ticket, en % del tamaño de letra normal del ticket (entre 50 y 150).',
    )
    ptc_receipt_footer_size = fields.Integer(
        string='Tamaño del pie de página (%)',
        default=100,
        help='Tamaño del texto del pie de página del ticket, en % del tamaño de letra normal del ticket (entre 50 y 150).',
    )
    ptc_receipt_compact_text = fields.Boolean(
        string='Interlineado compacto',
        default=False,
        help='Reduce el espacio entre líneas del encabezado y del pie de página para que ocupen menos papel.',
    )

    @api.constrains('ptc_receipt_header_size', 'ptc_receipt_footer_size')
    def _check_ptc_receipt_text_size(self):
        for config in self:
            for size, label in (
                (config.ptc_receipt_header_size, _('del encabezado')),
                (config.ptc_receipt_footer_size, _('del pie de página')),
            ):
                if not RECEIPT_TEXT_SIZE_MIN <= size <= RECEIPT_TEXT_SIZE_MAX:
                    raise ValidationError(_(
                        'El tamaño %(part)s del ticket debe estar entre %(min)s %% y %(max)s %% '
                        '(100 %% = tamaño normal).',
                        part=label, min=RECEIPT_TEXT_SIZE_MIN, max=RECEIPT_TEXT_SIZE_MAX,
                    ))

    def action_open_custom_receipt_blocks(self):
        """Abre la lista de bloques del punto de venta actual.

        Se usa desde Ajustes → Punto de Venta, donde no editamos el One2many
        directamente (los One2many `related` en `res.config.settings` son frágiles
        al guardar); en su lugar navegamos al modelo hijo ya filtrado.
        """
        self.ensure_one()
        return {
            'type': 'ir.actions.act_window',
            'name': _('Ticket – Información adicional: %s', self.name),
            'res_model': 'pos.receipt.custom.block',
            'view_mode': 'list,form',
            'domain': [('config_id', '=', self.id)],
            'context': {
                'default_config_id': self.id,
                'active_test': False,
            },
        }
