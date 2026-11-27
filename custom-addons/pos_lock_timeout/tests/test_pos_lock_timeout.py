from odoo.exceptions import ValidationError
from odoo.tests.common import TransactionCase, tagged


@tagged('post_install', '-at_install')
class TestPosLockTimeout(TransactionCase):

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.config = cls.env['pos.config'].create({'name': 'Tienda bloqueo'})

    def test_default_15_minutos(self):
        """Una caja nueva queda con 15 minutos."""
        self.assertEqual(self.config.pos_lock_timeout, 15)

    def test_cajas_existentes_con_valor(self):
        """Al instalar, todas las cajas quedan con un tiempo válido."""
        configs = self.env['pos.config'].search([])
        self.assertTrue(configs)
        for config in configs:
            self.assertGreaterEqual(config.pos_lock_timeout, 1)

    def test_configurable_por_caja(self):
        """Cada caja guarda su propio tiempo."""
        otra = self.env['pos.config'].create({'name': 'Otra tienda'})
        self.config.pos_lock_timeout = 30
        self.assertEqual(self.config.pos_lock_timeout, 30)
        self.assertEqual(otra.pos_lock_timeout, 15)

    def test_desde_ajustes(self):
        """El campo de Ajustes escribe en la caja seleccionada."""
        settings = self.env['res.config.settings'].create({'pos_config_id': self.config.id})
        settings.pos_lock_timeout = 45
        settings.execute()
        self.assertEqual(self.config.pos_lock_timeout, 45)

    def test_fuera_de_rango(self):
        """No se aceptan 0, negativos ni más de 2 horas."""
        for valor in (0, -5, 121):
            with self.assertRaises(ValidationError):
                self.config.pos_lock_timeout = valor

    def test_tiempo_del_core_por_defecto(self):
        """El parámetro viene en 5 minutos, los de Odoo 19."""
        self.assertEqual(
            self.env['ir.config_parameter'].get_param('pos_lock_timeout.core_lock_minutes'), '5')
        self.assertEqual(self.config._get_pos_lock_core_timeout(), 300000)

    def test_tiempo_del_core_configurable(self):
        """Si Odoo cambia su tiempo, se ajusta con el parámetro y llega al POS."""
        self.env['ir.config_parameter'].set_param('pos_lock_timeout.core_lock_minutes', '10')
        self.assertEqual(self.config._get_pos_lock_core_timeout(), 600000)
        records = self.config._load_pos_data_read(self.config, self.config)
        self.assertEqual(records[0]['_pos_lock_core_timeout'], 600000)

    def test_tiempo_del_core_invalido(self):
        """Un valor inválido o vacío no rompe el POS: vuelve a 5 minutos."""
        for valor in ('abc', '0', '-3', ''):
            self.env['ir.config_parameter'].set_param('pos_lock_timeout.core_lock_minutes', valor)
            self.assertEqual(self.config._get_pos_lock_core_timeout(), 300000)
