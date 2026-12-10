"""19.0.1.2.0: el tamaño de los QR pasa de píxeles a % del ancho del ticket.

Hasta 19.0.1.1.x un QR se dimensionaba con `barcode_width` en px; desde esta
versión usa `qr_size_percent`. Para que ningún ticket cambie de tamaño al
actualizar, el porcentaje de cada bloque existente se calcula a partir de su
ancho actual: el ticket se rasteriza a 512 px, así que `barcode_width / 5`
(150 px -> 30 %) da prácticamente el mismo tamaño impreso una vez descontado el
padding del recibo. Se acota a 15-100, el rango que admite la constraint.

Se hace en pre-migrate y no en post-migrate a propósito: si la columna no existe
cuando el ORM carga el modelo, el ORM la crea y la rellena con el default (30)
para todas las filas, y ya no hay forma de distinguir un bloque de 150 px de uno
de 250 px que pasó a 30 por el default. Creando la columna antes, el ORM la
encuentra hecha y no toca los valores.

Idempotente: solo rellena filas con NULL, así que correrlo dos veces no cambia
nada.
"""
import logging

_logger = logging.getLogger(__name__)

QR_TYPES = ('url_qr', 'qr_text', 'review_qr', 'whatsapp_qr', 'wifi_qr', 'vcard_qr', 'payment_qr')


def _count(cr, query, params=None):
    cr.execute(query, params)
    return cr.fetchone()[0]


def migrate(cr, version):
    if not version:
        return

    cr.execute("SELECT to_regclass('pos_receipt_custom_block')")
    if not cr.fetchone()[0]:
        return

    total = _count(cr, "SELECT count(*) FROM pos_receipt_custom_block")
    qr_total = _count(
        cr, "SELECT count(*) FROM pos_receipt_custom_block WHERE block_type IN %s", (QR_TYPES,)
    )
    _logger.info(
        "pos_ticket_customization 19.0.1.2.0: %s bloques, %s de tipo QR antes de migrar.",
        total, qr_total,
    )

    cr.execute("ALTER TABLE pos_receipt_custom_block ADD COLUMN IF NOT EXISTS qr_size_percent integer")
    cr.execute("ALTER TABLE pos_receipt_custom_block ADD COLUMN IF NOT EXISTS text_size_percent integer")

    cr.execute(
        """
        UPDATE pos_receipt_custom_block
           SET qr_size_percent = CASE
                   WHEN block_type IN %s AND COALESCE(barcode_width, 0) > 0
                       THEN LEAST(100, GREATEST(15, ROUND(barcode_width / 5.0)))::integer
                   ELSE 30
               END
         WHERE qr_size_percent IS NULL
        """,
        (QR_TYPES,),
    )
    _logger.info(
        "pos_ticket_customization 19.0.1.2.0: qr_size_percent rellenado en %s bloques.", cr.rowcount
    )

    cr.execute("UPDATE pos_receipt_custom_block SET text_size_percent = 100 WHERE text_size_percent IS NULL")
    _logger.info(
        "pos_ticket_customization 19.0.1.2.0: text_size_percent rellenado en %s bloques.", cr.rowcount
    )

    cr.execute(
        """
        SELECT qr_size_percent, count(*)
          FROM pos_receipt_custom_block
         WHERE block_type IN %s
         GROUP BY qr_size_percent
         ORDER BY qr_size_percent
        """,
        (QR_TYPES,),
    )
    _logger.info(
        "pos_ticket_customization 19.0.1.2.0: QR por porcentaje después de migrar: %s",
        cr.fetchall(),
    )
    sin_valor = _count(
        cr,
        "SELECT count(*) FROM pos_receipt_custom_block "
        "WHERE qr_size_percent IS NULL OR text_size_percent IS NULL",
    )
    _logger.info(
        "pos_ticket_customization 19.0.1.2.0: %s bloques en total, %s sin valor tras migrar.",
        total, sin_valor,
    )
