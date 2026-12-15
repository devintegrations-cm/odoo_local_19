import json
import re

from odoo import fields, models, tools

# Positions in the terminal answer that the flow depends on.
APPROVAL_CODE_POSITION = "1"
TRANSACTION_ID_POSITION = "2"
FRANCHISE_POSITION = "49"

# Card data the terminal answers with that the store must not keep: BIN (75)
# and expiry date (76). The Credibanco checklist (IMP318-FT007, module 3) allows
# at most the last 4 digits (54) for a future claim. They are dropped from the
# stored answer and never become breakdown rows or wizard concepts.
CARD_DATA_POSITIONS = frozenset({"75", "76"})

_CARD_DATA_RE = re.compile(r'\s*"(?:75|76)"\s*:\s*(?:"[^"]*"|[^,}]*)\s*,?')


def redact_card_data(raw_response):
    """Return the terminal answer without the card data positions.

    A JSON object is rewritten without those keys. Anything else (a malformed
    answer is still stored, see ``_credibanco_process_response``) is cleaned
    textually so the data does not survive just because the JSON is broken.
    """
    if not raw_response or not isinstance(raw_response, str):
        return raw_response
    try:
        answer = json.loads(raw_response)
    except ValueError:
        answer = None
    if isinstance(answer, dict):
        if not CARD_DATA_POSITIONS.intersection(answer):
            return raw_response
        return json.dumps(
            {k: v for k, v in answer.items() if str(k) not in CARD_DATA_POSITIONS},
            ensure_ascii=False,
        )
    return _CARD_DATA_RE.sub("", raw_response)

_DATA_FILE = "pos_api_credibanco/static/data/fields_credibanco.json"
_FIELD_LABELS = None


def _load_field_labels():
    """Position -> label of every field the terminal can answer with.

    Cached per process on purpose: the file ships with the code, so it only
    changes on upgrade (which restarts the workers).
    """
    global _FIELD_LABELS
    if _FIELD_LABELS is None:
        # Binary on purpose: json decodes UTF-8 itself, while file_open has no
        # encoding argument and would otherwise depend on the worker's locale.
        with tools.file_open(_DATA_FILE, "rb") as handle:
            labels = json.load(handle)
        _FIELD_LABELS = {
            position: label
            for position, label in labels.items()
            if position not in CARD_DATA_POSITIONS
        }
    return _FIELD_LABELS


class PosPaymentCredibanco(models.Model):
    _name = "pos.payment.credibanco"
    _description = "Información extra de pago brindada por el datafono"
    _order = "sequence, id"

    payment_order_id = fields.Many2one(
        "pos.payment",
        string="Pago",
        required=True,
        ondelete="cascade",
    )
    sequence = fields.Integer(default=100)
    credibancoField = fields.Char(string="Concepto")
    credibancoValue = fields.Char(string="Valor")

    def _field_labels(self):
        return _load_field_labels()

    def _rows_from_answer(self, answer):
        """Build the readable breakdown rows out of a terminal answer.

        ``answer`` maps protocol positions to values. Positions without a
        documented label are skipped on purpose: the terminal answers with a
        variable set of fields, and an undocumented position must not break the
        payment synchronisation.
        """
        labels = self._field_labels()
        rows = []
        for position in answer:
            label = labels.get(str(position))
            if not label or str(position) in CARD_DATA_POSITIONS:
                continue
            sequence = int(position) if str(position).isdigit() else 100
            value = answer[position]
            rows.append((0, 0, {
                "credibancoField": label,
                "credibancoValue": "" if value is None else str(value),
                "sequence": sequence,
            }))
        return rows
