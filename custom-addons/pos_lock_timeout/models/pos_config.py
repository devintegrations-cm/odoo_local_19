import logging

from odoo import _, api, fields, models
from odoo.exceptions import ValidationError

_logger = logging.getLogger(__name__)

# Rango admitido, en minutos: de 1 minuto a 2 horas (el bloqueo es una
# medida de seguridad del POS).
LOCK_TIMEOUT_MIN = 1
LOCK_TIMEOUT_MAX = 120

# Parámetro del sistema (modo desarrollador) con los minutos que trae Odoo para
# el bloqueo. El POS reconoce el paso de bloqueo del core por ese tiempo,
# porque Odoo no le pone nombre. Si una actualización lo cambia, se ajusta aquí
# sin tocar código.
CORE_LOCK_PARAM = 'pos_lock_timeout.core_lock_minutes'
CORE_LOCK_DEFAULT_MINUTES = 5


class PosConfig(models.Model):
    _inherit = 'pos.config'

    # Viaja al frontend sin declarar nada: pos.config no define
    # `_load_pos_data_fields`, el mixin pasa `[]` y `read([])` lee todos los
    # campos (mismo camino que pos_comanda_config y pos_dian_client).
    #
    # Al instalar, el ORM crea la columna y la llena con el default en todas
    # las cajas existentes: todas quedan en 15 minutos sin script.
    pos_lock_timeout = fields.Integer(
        string='Tiempo de bloqueo (minutos)',
        default=15,
        required=True,
        help='Minutos sin tocar la pantalla antes de que el POS se bloquee y '
             'pida de nuevo el PIN del cajero. Odoo trae 5 minutos fijos.',
    )

    @api.constrains('pos_lock_timeout')
    def _check_pos_lock_timeout(self):
        for config in self:
            if not LOCK_TIMEOUT_MIN <= config.pos_lock_timeout <= LOCK_TIMEOUT_MAX:
                raise ValidationError(_(
                    'El tiempo de bloqueo del POS debe estar entre %(min)s y %(max)s minutos.',
                    min=LOCK_TIMEOUT_MIN, max=LOCK_TIMEOUT_MAX,
                ))

    @api.model
    def _get_pos_lock_core_timeout(self):
        """Tiempo del paso de bloqueo del core, en milisegundos.

        Si el parámetro falta o no es un entero positivo se usan los 5
        minutos de Odoo 19 y se deja aviso en el log.
        """
        value = self.env['ir.config_parameter'].sudo().get_param(CORE_LOCK_PARAM)
        try:
            minutes = int(value)
        except (TypeError, ValueError):
            minutes = 0
        if minutes < 1:
            if value:
                _logger.warning(
                    'pos_lock_timeout: el parámetro %s=%r no es un número de minutos válido; '
                    'se usan %s minutos.', CORE_LOCK_PARAM, value, CORE_LOCK_DEFAULT_MINUTES,
                )
            minutes = CORE_LOCK_DEFAULT_MINUTES
        return minutes * 60000

    def _load_pos_data_read(self, records, config):
        # Mismo patrón que el core con `_base_url` y `_server_version`: claves
        # con `_` que llegan a `this.config` en el POS sin ser campos.
        read_records = super()._load_pos_data_read(records, config)
        if read_records:
            core_timeout = self._get_pos_lock_core_timeout()
            for record in read_records:
                record['_pos_lock_core_timeout'] = core_timeout
        return read_records
