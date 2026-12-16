from odoo import fields, models


class PosConfig(models.Model):
    _inherit = "pos.config"

    credibanco_receipt_voucher = fields.Boolean(
        string="Voucher Credibanco en el recibo",
        default=False,
        help="Print the Credibanco voucher details (franchise, last 4 digits, "
             "approval, receipt number, RRN, date) under each card payment of "
             "the receipt. Turn it off when the store hands the voucher printed "
             "by the terminal or sent by text message: the receipt then keeps "
             "only the payment type (credit or debit card) and its amount.",
    )
