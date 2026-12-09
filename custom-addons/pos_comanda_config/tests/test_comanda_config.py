from odoo.exceptions import ValidationError
from odoo.tests.common import TransactionCase, tagged


@tagged('post_install', '-at_install')
class TestComandaConfig(TransactionCase):

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.config = cls.env['pos.config'].create({'name': 'Tienda comanda'})

    def test_defaults_compactos_en_espanol(self):
        """Los defaults replican la comanda compacta en español de Odoo 17."""
        self.assertEqual(self.config.comanda_padding_top, 0)
        self.assertEqual(self.config.comanda_padding_bottom, 0)
        self.assertTrue(self.config.comanda_show_employee)
        self.assertTrue(self.config.comanda_show_reference)
        self.assertTrue(self.config.comanda_spanish_labels)

    def test_espaciado_configurable(self):
        """El espaciado se puede ajustar dentro del rango admitido."""
        self.config.write({
            'comanda_padding_top': 20,
            'comanda_padding_bottom': 10,
        })
        self.assertEqual(self.config.comanda_padding_top, 20)
        self.assertEqual(self.config.comanda_padding_bottom, 10)

    def test_espaciado_fuera_de_rango(self):
        """El espaciado se acota a 0-100 px: valores extremos o negativos no pasan."""
        with self.assertRaises(ValidationError):
            self.config.comanda_padding_top = 101
        with self.assertRaises(ValidationError):
            self.config.comanda_padding_bottom = -1

    def test_ajustes_escriben_en_la_caja(self):
        """Ajustes › Preparación edita la configuración de la caja elegida.

        Los campos son related editables: escribir en Ajustes escribe en la caja
        en el acto, sin pasar por `execute()`.
        """
        settings = self.env['res.config.settings'].create({
            'pos_config_id': self.config.id,
        })
        self.assertEqual(settings.pos_comanda_padding_top, 0)
        self.assertTrue(settings.pos_comanda_spanish_labels)
        settings.write({
            'pos_comanda_padding_top': 15,
            'pos_comanda_padding_bottom': 5,
            'pos_comanda_show_employee': False,
            'pos_comanda_show_reference': False,
            'pos_comanda_spanish_labels': False,
        })
        self.assertEqual(self.config.comanda_padding_top, 15)
        self.assertEqual(self.config.comanda_padding_bottom, 5)
        self.assertFalse(self.config.comanda_show_employee)
        self.assertFalse(self.config.comanda_show_reference)
        self.assertFalse(self.config.comanda_spanish_labels)

    def test_ajustes_respetan_el_rango(self):
        """El límite de 0-100 px también aplica cuando se guarda desde Ajustes.

        En 19, `res.config.settings.create` ya escribe los campos `pos_*` en la
        caja (point_of_sale/models/res_config_settings.py), así que el error
        sale al crear, no al ejecutar.
        """
        with self.assertRaises(ValidationError):
            self.env['res.config.settings'].create({
                'pos_config_id': self.config.id,
                'pos_comanda_padding_top': 150,
            })

    def test_formulario_de_caja_sin_seccion(self):
        """La sección ya no está en el formulario de pos.config (popup rápido)."""
        arch = self.env['pos.config'].get_view(
            self.env.ref('point_of_sale.pos_config_view_form').id, 'form'
        )['arch']
        self.assertNotIn('comanda_padding_top', arch)
        settings_arch = self.env['res.config.settings'].get_view(view_type='form')['arch']
        self.assertIn('pos_comanda_padding_top', settings_arch)
