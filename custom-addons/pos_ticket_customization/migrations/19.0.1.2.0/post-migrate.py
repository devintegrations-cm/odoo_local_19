"""Obliga a las cajas a recargar del servidor los datos que cambiaron en esta versión.

El POS de Odoo 19 guarda los registros en la IndexedDB del navegador. Al cargar
del servidor solo pide los modificados después de su última carga
(`pos.load.mixin._server_date_to_domain`, filtro `write_date >`), salvo que
`pos.config.last_data_change` sea posterior a esa carga: entonces vacía la
IndexedDB y lo pide todo (`data_service.js`, `loadInitialData`). Es el mecanismo
que usa el propio core para invalidar la caché cuando cambia algo de la caja.

Los valores nuevos de esta versión (`ptc_receipt_*` en `pos.config`,
`qr_size_percent` y `text_size_percent` en los bloques) se escriben por SQL en el
pre-migrate o los rellena el ORM al crear la columna, y ninguno de los dos toca
`write_date`: sin este paso, una caja con datos ya guardados seguiría con la
copia vieja (los campos llegan como `null` y el POS usa sus valores por defecto,
no los migrados).

Se actualizan solo `last_data_change` y `write_date`: no cambia ningún dato
visible. Repetirlo solo provoca otra recarga completa de cada caja.
"""
import logging

_logger = logging.getLogger(__name__)


def migrate(cr, version):
    if not version:
        return

    cr.execute("UPDATE pos_config SET last_data_change = (now() AT TIME ZONE 'UTC')")
    _logger.info(
        "pos_ticket_customization 19.0.1.2.0: %s puntos de venta recargarán sus datos "
        "en el POS (last_data_change).",
        cr.rowcount,
    )

    # Respaldo para la carga incremental, por si una caja no pasa por la
    # recarga completa: los bloques vuelven a viajar porque su `write_date`
    # es posterior a la última carga.
    cr.execute("SELECT to_regclass('pos_receipt_custom_block')")
    if cr.fetchone()[0]:
        cr.execute("UPDATE pos_receipt_custom_block SET write_date = (now() AT TIME ZONE 'UTC')")
        _logger.info(
            "pos_ticket_customization 19.0.1.2.0: %s bloques marcados para recarga en el POS.",
            cr.rowcount,
        )
