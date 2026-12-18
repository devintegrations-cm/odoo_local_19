# Copyright 2026 Libertario Coffee Roasters
# License LGPL-3 (https://www.gnu.org/licenses/lgpl-3.0.html)
import logging

_logger = logging.getLogger(__name__)

# What the bridge may take before answering (tef.ini: SHORT_TIMEOUT 30 s for the
# device's first message + LONG_TIMEOUT 90 s for the customer), and the new default.
BRIDGE_WORST_CASE = 30 + 90
NEW_DEFAULT = 150


def _column_exists(cr, table, column):
    cr.execute(
        """
        SELECT 1
          FROM information_schema.columns
         WHERE table_name = %s
           AND column_name = %s
        """,
        (table, column),
    )
    return bool(cr.fetchone())


def migrate(cr, version):
    """Raise the answer timeout of the Credibanco methods below the bridge's own.

    ``credibanco_timeout`` was born in 19.0.1.0.0 with a default of 100 s, so
    every method migrated from Odoo 17 got that value without anybody choosing
    it. Any value not above what the bridge may take (30 s + 90 s) lets the POS
    give up first and leave as "pending" a sale the terminal is still
    processing, so it is a misconfiguration whoever set it; a longer timeout
    chosen on purpose is kept.
    """
    if not version:
        return
    # Base que llegó sin la columna (la 19.0.1.0.0 no corrió): nada que subir.
    if not _column_exists(cr, "pos_payment_method", "credibanco_timeout"):
        _logger.warning(
            "pos_api_credibanco 19.0.1.0.5 post-migration: falta "
            "pos_payment_method.credibanco_timeout; se omite."
        )
        return
    cr.execute(
        """
        UPDATE pos_payment_method
           SET credibanco_timeout = %s
         WHERE use_payment_terminal = 'credibanco'
           AND (credibanco_timeout IS NULL OR credibanco_timeout <= %s)
        """,
        (NEW_DEFAULT, BRIDGE_WORST_CASE),
    )
    _logger.info(
        "pos_api_credibanco 19.0.1.0.5 post-migration: answer timeout <= %s s -> %s s on %s method(s)",
        BRIDGE_WORST_CASE,
        NEW_DEFAULT,
        cr.rowcount,
    )
