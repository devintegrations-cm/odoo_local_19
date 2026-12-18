# Copyright 2026 Libertario Coffee Roasters
# License LGPL-3 (https://www.gnu.org/licenses/lgpl-3.0.html)
import logging

_logger = logging.getLogger(__name__)

# Minimum answer timeout of the browser (pos_payment_methods.py,
# CREDIBANCO_TIMEOUT_MIN, MOD-6 / M-10 / R-14): the bridge may take
# 60 + 90 s (tef.ini dic_2026: SHORT_TIMEOUT for the device's first message
# + LONG_TIMEOUT for the customer), and the browser has to outlive it.
NEW_MINIMUM = 160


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
    """Raise the answer timeout of the Credibanco methods to the new minimum.

    ``credibanco_timeout`` defaulted to 150 s (19.0.1.0.5), which is exactly
    what the bridge may take: the browser and the TEF would give up together
    and a sale the terminal was still processing became an unknown outcome.
    Every value below the new minimum is raised, not only the old default:
    the constraint only checks a value when it is written again, so one left
    below would stay invalid. A longer timeout set on purpose is kept.
    """
    if not version:
        return
    # Base que llegó sin la columna (la 19.0.1.0.5 no corrió): nada que subir.
    if not _column_exists(cr, "pos_payment_method", "credibanco_timeout"):
        _logger.warning(
            "pos_api_credibanco 19.0.1.1.0 post-migration: falta "
            "pos_payment_method.credibanco_timeout; se omite."
        )
        return
    cr.execute(
        """
        UPDATE pos_payment_method
           SET credibanco_timeout = %s
         WHERE use_payment_terminal = 'credibanco'
           AND (credibanco_timeout IS NULL OR credibanco_timeout < %s)
        """,
        (NEW_MINIMUM, NEW_MINIMUM),
    )
    _logger.info(
        "pos_api_credibanco 19.0.1.1.0 post-migration: answer timeout < %s s -> %s s on %s method(s)",
        NEW_MINIMUM,
        NEW_MINIMUM,
        cr.rowcount,
    )
