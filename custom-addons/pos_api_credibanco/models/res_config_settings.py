from odoo import fields, models


class ResConfigSettings(models.TransientModel):
    _inherit = "res.config.settings"

    pos_credibanco_receipt_voucher = fields.Boolean(
        related="pos_config_id.credibanco_receipt_voucher",
        readonly=False,
    )
