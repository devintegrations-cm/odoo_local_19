from odoo.exceptions import ValidationError
from odoo.tests.common import TransactionCase, tagged

from ..models.pos_receipt_custom_block import POS_LOADED_FIELDS, QR_TYPES


@tagged('post_install', '-at_install')
class TestReceiptSize(TransactionCase):
    """Tamaños relativos del ticket: encabezado y pie por caja, y QR y texto de
    los bloques en %. Con los valores por defecto el ticket debe salir igual que
    antes de existir estos campos."""

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.config = cls.env['pos.config'].create({'name': 'Tienda tamaños'})
        cls.block_model = cls.env['pos.receipt.custom.block']

    def _block(self, **values):
        values.setdefault('config_id', self.config.id)
        return self.block_model.create(values)

    # ------------------------------------------------------ encabezado y pie

    def test_config_defaults_keep_the_core_receipt(self):
        self.assertEqual(self.config.ptc_receipt_header_size, 100)
        self.assertEqual(self.config.ptc_receipt_footer_size, 100)
        self.assertFalse(self.config.ptc_receipt_compact_text)

    def test_config_size_bounds(self):
        self.config.write({'ptc_receipt_header_size': 50, 'ptc_receipt_footer_size': 150})
        for field in ('ptc_receipt_header_size', 'ptc_receipt_footer_size'):
            for value in (49, 151, 0):
                with self.subTest(field=field, value=value), self.assertRaises(ValidationError):
                    self.config.write({field: value})

    def test_settings_write_to_the_config(self):
        # `create` ya vuelca los `pos_*` en la caja elegida (core 19).
        self.env['res.config.settings'].create({
            'pos_config_id': self.config.id,
            'pos_ptc_receipt_header_size': 80,
            'pos_ptc_receipt_footer_size': 70,
            'pos_ptc_receipt_compact_text': True,
        })
        self.assertEqual(self.config.ptc_receipt_header_size, 80)
        self.assertEqual(self.config.ptc_receipt_footer_size, 70)
        self.assertTrue(self.config.ptc_receipt_compact_text)

    def test_settings_reject_out_of_range_on_create(self):
        """En 19 `res.config.settings.create` ya escribe los `pos_*` en la caja,
        así que la constraint salta al crear."""
        for field in ('pos_ptc_receipt_header_size', 'pos_ptc_receipt_footer_size'):
            with self.subTest(field=field), self.assertRaises(ValidationError):
                self.env['res.config.settings'].create({
                    'pos_config_id': self.config.id,
                    field: 200,
                })

    def test_config_fields_reach_the_pos(self):
        """`pos.config` carga todos sus campos (no define `_load_pos_data_fields`)."""
        rows = self.env['pos.config']._load_pos_data_read(self.config, self.config)
        for field in ('ptc_receipt_header_size', 'ptc_receipt_footer_size', 'ptc_receipt_compact_text'):
            self.assertIn(field, rows[0])

    # ------------------------------------------------------------------ bloques

    def test_block_defaults(self):
        block = self._block(block_type='url_qr', content='https://x.co')
        self.assertEqual(block.qr_size_percent, 30)
        self.assertEqual(block.text_size_percent, 100)

    def test_qr_size_bounds_only_for_qr(self):
        for block_type in QR_TYPES:
            for value in (14, 101):
                with self.subTest(block_type=block_type, value=value), self.assertRaises(ValidationError):
                    self._block(
                        block_type=block_type, content='x', wa_number='573001234567',
                        wifi_ssid='red', vcard_name='Libertario', qr_size_percent=value,
                    )
        self._block(block_type='url_qr', content='https://x.co', qr_size_percent=15)
        self._block(block_type='url_qr', content='https://x.co', qr_size_percent=100)
        # Fuera de los QR el campo no se usa: no se valida.
        self._block(block_type='barcode', content='ORD-1', qr_size_percent=0)

    def test_qr_ignores_pixel_size(self):
        """Los QR ya no usan `barcode_width`/`barcode_height`: no se validan."""
        block = self._block(
            block_type='url_qr', content='https://x.co', barcode_width=0, barcode_height=99999,
        )
        self.assertTrue(block.exists())

    def test_barcode_still_validates_pixels(self):
        with self.assertRaises(ValidationError):
            self._block(block_type='barcode', content='ORD-1', barcode_width=0)

    def test_text_size_bounds(self):
        self._block(block_type='text', content='x', text_size_percent=50)
        self._block(block_type='text', content='x', text_size_percent=150)
        for value in (49, 151):
            with self.subTest(value=value), self.assertRaises(ValidationError):
                self._block(block_type='text', content='x', text_size_percent=value)

    def test_new_fields_reach_the_pos(self):
        loaded = self.block_model._load_pos_data_fields(self.config)
        self.assertIn('qr_size_percent', loaded)
        self.assertIn('text_size_percent', loaded)
        self.assertEqual(loaded, POS_LOADED_FIELDS)

    # -------------------------------------------------------------------- vistas

    def test_config_form_no_longer_has_the_blocks(self):
        """La sección salió del formulario de pos.config (popup rápido del tablero)."""
        arch = self.env['pos.config'].get_view(
            self.env.ref('point_of_sale.pos_config_view_form').id, 'form'
        )['arch']
        self.assertNotIn('custom_receipt_block_ids', arch)

    def test_settings_show_the_size_fields(self):
        arch = self.env['res.config.settings'].get_view(view_type='form')['arch']
        for field in (
            'pos_ptc_receipt_header_size',
            'pos_ptc_receipt_footer_size',
            'pos_ptc_receipt_compact_text',
            'pos_custom_receipt_block_count',
        ):
            self.assertIn(field, arch)
