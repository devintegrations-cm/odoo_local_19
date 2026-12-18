import json
from unittest.mock import patch

from odoo.exceptions import AccessError, UserError, ValidationError
from odoo.tests.common import TransactionCase, tagged


@tagged("post_install", "-at_install")
class TestPosApiCredibanco(TransactionCase):
    """Terminal configuration, the fields the interface needs, and the answer.

    The wire protocol itself is exercised against a terminal (real or simulated);
    what is covered here is everything around it: the method must be
    configurable and refuse to be half-configured, the settings must reach the
    interface, and a payment carrying a terminal answer must end up readable and
    auditable in the database.
    """

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.company = cls.env.company
        cls.cash_journal = cls.env["account.journal"].create({
            "name": "Cash Credibanco Test",
            "type": "cash",
            "code": "CCRD",
            "company_id": cls.company.id,
        })
        cls.bank_journal = cls.env["account.journal"].create({
            "name": "Bank Credibanco Test",
            "type": "bank",
            "code": "BNCB",
            "company_id": cls.company.id,
        })
        cls.payment_method = cls.env["pos.payment.method"].create(
            cls._method_vals()
        )
        cls.config = cls.env["pos.config"].create({
            "name": "Test POS Credibanco",
            "module_pos_restaurant": False,
            "journal_id": cls.cash_journal.id,
            "payment_method_ids": [(6, 0, [cls.payment_method.id])],
        })

    @classmethod
    def _terminal_vals(cls, **overrides):
        vals = {
            "name": "Datáfono Test",
            "terminal_name": "dataf001",
            "host": "192.168.1.50",
            "port": "8080",
        }
        vals.update(overrides)
        return vals

    @classmethod
    def _method_vals(cls, **overrides):
        # 19.0.1.2.0: la configuración vive en el datáfono; el método solo lo
        # referencia (C-2: editable con la caja abierta).
        if "credibanco_terminal_id" not in overrides:
            overrides["credibanco_terminal_id"] = cls.env[
                "pos.credibanco.terminal"
            ].create(cls._terminal_vals()).id
        vals = {
            "name": "Credibanco Test",
            "journal_id": cls.bank_journal.id,
            "use_payment_terminal": "credibanco",
        }
        vals.update(overrides)
        return vals

    def _payment(self, **vals):
        """A payment on a real order: pos.payment requires an order in Odoo 19."""
        session = self.env["pos.session"].create({"config_id": self.config.id})
        session.action_pos_session_open()
        amount = vals.pop("amount", 1000.0)
        order = self.env["pos.order"].create({
            "session_id": session.id,
            "user_id": self.env.uid,
            "amount_tax": 0.0,
            "amount_total": amount,
            "amount_paid": 0.0,
            "amount_return": 0.0,
            "payment_ids": [(0, 0, dict(
                {"amount": amount, "payment_method_id": self.payment_method.id},
                **vals,
            ))],
        })
        return order.payment_ids

    def _answer(self, **overrides):
        """A terminal answer as the interface stores it: position -> value."""
        values = {
            "0": "00",
            "1": "A12345",
            "2": "TX999",
            "40": "25000",
            "41": "3991",
            "42": "dataf001",
            "53": "1001",
            "81": "2000",
            "82": "2500",
            "83": "Osmar",
        }
        values.update(overrides)
        return values

    # ------------------------------------------------------------------
    # Method configuration
    # ------------------------------------------------------------------

    def test_credibanco_is_offered_as_a_terminal(self):
        selection = self.env["pos.payment.method"]._get_payment_terminal_selection()

        self.assertIn("credibanco", [key for key, _label in selection])

    def test_terminal_choice_forces_the_terminal_integration(self):
        """use_payment_terminal is only editable with payment_method_type=terminal."""
        self.assertEqual(self.payment_method.payment_method_type, "terminal")

        method = self.env["pos.payment.method"].create(
            self._method_vals(
                name="Credibanco Cambiado",
                use_payment_terminal=False,
            )
        )
        method.write({"use_payment_terminal": "credibanco"})

        self.assertEqual(method.payment_method_type, "terminal")

    def test_credibanco_method_requires_a_terminal(self):
        """19.0.1.2.0: un método Credibanco sin datáfono queda incompleto.

        El nombre, host, puerto, espera y recuperación se validan en el
        datáfono (pos.credibanco.terminal), donde se editan con la caja
        abierta; en el método solo queda exigir el equipo.
        """
        with self.assertRaises(ValidationError):
            self.env["pos.payment.method"].create({
                "name": "Credibanco Sin Datáfono",
                "journal_id": self.bank_journal.id,
                "use_payment_terminal": "credibanco",
            })

    def test_cash_method_cannot_be_a_terminal(self):
        with self.assertRaises(ValidationError):
            self.env["pos.payment.method"].create(
                self._method_vals(type="cash", journal_id=self.cash_journal.id)
            )

    def test_timeout_has_a_bounded_default(self):
        """Without a bound, a silent terminal would freeze the register.

        El valor vive en el datáfono; el método lo lee como related.
        """
        self.assertGreater(self.payment_method.credibanco_timeout, 0)
        self.assertLessEqual(self.payment_method.credibanco_timeout, 300)

    def test_pos_users_cannot_write_the_terminal_settings(self):
        """ACL 1,0,0,0: el navegador solo lee la configuración del método.

        Además protege el related: sin este control, escribir
        credibanco_timeout desde el método llegaría al datáfono.
        """
        pos_user = self.env["res.users"].create({
            "name": "Cajero Credibanco",
            "login": "cajero_credibanco",
            "group_ids": [(6, 0, [
                self.env.ref("base.group_user").id,
                self.env.ref("point_of_sale.group_pos_user").id,
            ])],
        })
        with self.assertRaises(AccessError):
            self.payment_method.with_user(pos_user).credibanco_timeout = 170

    # ------------------------------------------------------------------
    # What the interface loads
    # ------------------------------------------------------------------

    TERMINAL_FIELDS = (
        "pos_payment_terminal_name",
        "pos_ip_host",
        "pos_websocket_port",
        "credibanco_timeout",
        "credibanco_auto_recovery",
        # 19.0.1.2.0: el id del datáfono para cruzar las pendientes entre
        # métodos que comparten el mismo equipo.
        "credibanco_terminal_key",
    )
    # MOD-3 / R-2: la pendiente vive en pos.credibanco.pending y se consulta
    # por RPC antes de cada cobro; no viaja con el método.

    def test_terminal_fields_are_loaded_for_the_pos(self):
        fields = self.payment_method._load_pos_data_fields(self.config)

        for field in self.TERMINAL_FIELDS:
            self.assertIn(field, fields)

    def test_receipt_voucher_is_off_by_default_and_reaches_the_pos(self):
        """Ajustes › Facturas y recibos: apagado por defecto el recibo solo
        muestra el tipo de tarjeta y el monto; se enciende por punto de venta."""
        config = self.env["pos.config"].create({"name": "Caja voucher"})
        self.assertFalse(config.credibanco_receipt_voucher)

        settings = self.env["res.config.settings"].create({"pos_config_id": config.id})
        settings.pos_credibanco_receipt_voucher = True
        settings.execute()
        self.assertTrue(config.credibanco_receipt_voucher)

        fields = self.env["pos.config"]._load_pos_data_fields(config)
        self.assertTrue(not fields or "credibanco_receipt_voucher" in fields)

    def test_auto_recovery_is_off_by_default(self):
        """Hasta que Credibanco confirme la función 00, la venta incierta va a la
        conciliación guiada."""
        self.assertFalse(self.payment_method.credibanco_auto_recovery)

    def test_loading_twice_does_not_duplicate_fields(self):
        first = self.payment_method._load_pos_data_fields(self.config)
        second = self.payment_method._load_pos_data_fields(self.config)

        for field in self.TERMINAL_FIELDS:
            self.assertEqual(first.count(field), 1)
            self.assertEqual(second.count(field), 1)

    def test_core_fields_survive_the_extension(self):
        fields = self.payment_method._load_pos_data_fields(self.config)

        for field in ("name", "is_cash_count", "use_payment_terminal", "type"):
            self.assertIn(field, fields)

    # ------------------------------------------------------------------
    # The terminal answer becomes data
    # ------------------------------------------------------------------

    def test_answer_is_materialized_as_readable_rows(self):
        payment = self._payment(credibanco_response=json.dumps(self._answer()), amount=27000.0)

        values = {
            row.credibancoField: row.credibancoValue
            for row in payment.credibanco_extra_info
        }

        self.assertTrue(values, "the answer must become readable rows")
        self.assertEqual(values.get("Código de autorización"), "A12345")
        self.assertEqual(values.get("Identificador Transacción"), "TX999")
        self.assertEqual(payment.credibanco_approval_number, "A12345")
        self.assertEqual(payment.transaction_id, "TX999")

    def test_rows_are_ordered_by_protocol_position(self):
        payment = self._payment(credibanco_response=json.dumps(self._answer()))

        sequences = payment.credibanco_extra_info.mapped("sequence")

        self.assertEqual(sequences, sorted(sequences))

    def test_unknown_positions_are_skipped_without_losing_the_payment(self):
        answer = self._answer(**{"699": "valor no documentado"})

        payment = self._payment(credibanco_response=json.dumps(answer))

        self.assertTrue(payment.exists())
        self.assertNotIn(
            "valor no documentado",
            payment.credibanco_extra_info.mapped("credibancoValue"),
        )

    def test_malformed_answer_does_not_break_the_sync(self):
        """A payment must never be lost because its terminal answer is junk."""
        payment = self._payment(credibanco_response="{no es json")

        self.assertTrue(payment.exists())
        self.assertFalse(payment.credibanco_extra_info)
        self.assertFalse(payment.credibanco_approval_number)

    def test_payment_without_answer_creates_no_rows(self):
        payment = self._payment()

        self.assertFalse(payment.credibanco_extra_info)

    def test_answer_arriving_on_a_saved_payment_is_materialized(self):
        """Restaurant order or retried line: the line was synchronised while
        pending, so the approval arrives as a write. Odoo 17 created the line
        only after the approval and always had the breakdown."""
        payment = self._payment(amount=27000.0, credibanco_pending_sale="{}")
        self.assertFalse(payment.credibanco_extra_info)

        payment.write({
            "credibanco_pending_sale": False,
            "credibanco_response": json.dumps(self._answer()),
        })

        values = {
            row.credibancoField: row.credibancoValue
            for row in payment.credibanco_extra_info
        }
        self.assertEqual(values.get("Código de autorización"), "A12345")
        self.assertEqual(payment.credibanco_approval_number, "A12345")
        self.assertEqual(payment.transaction_id, "TX999")
        if "voucher_num" in payment._fields:
            self.assertEqual(payment.voucher_num, "A12345")

    def test_a_second_answer_does_not_duplicate_the_breakdown(self):
        payment = self._payment(credibanco_response=json.dumps(self._answer()))
        rows = len(payment.credibanco_extra_info)

        payment.write({"credibanco_response": json.dumps(self._answer(**{"1": "B99999"}))})

        self.assertEqual(len(payment.credibanco_extra_info), rows)
        self.assertEqual(payment.credibanco_approval_number, "A12345")

    def test_manual_rows_are_not_overwritten_by_a_late_answer(self):
        payment = self._payment()
        self.env["credibanco.extra.info.wizard"].create({
            "payment_order_id": payment.id,
            "credibancoExtraField": "Código de autorización",
            "credibancoExtraValue": "M777",
        }).action_confirm()

        payment.write({"credibanco_response": json.dumps(self._answer())})

        self.assertEqual(payment.credibanco_extra_info.mapped("credibancoValue"), ["M777"])

    def test_card_bin_and_expiry_are_never_stored(self):
        """Credibanco checklist IMP318-FT007, module 3: at most the last 4
        digits (54). BIN (75) and expiry date (76) leave neither the raw
        answer nor the breakdown."""
        answer = self._answer(**{"54": "4242", "75": "411111", "76": "2912"})

        payment = self._payment(credibanco_response=json.dumps(answer))

        stored = json.loads(payment.credibanco_response)
        self.assertNotIn("75", stored)
        self.assertNotIn("76", stored)
        self.assertEqual(stored.get("54"), "4242")
        values = payment.credibanco_extra_info.mapped("credibancoValue")
        self.assertNotIn("411111", values)
        self.assertNotIn("2912", values)
        self.assertIn("4242", values)

    def test_card_data_is_dropped_when_the_answer_arrives_as_a_write(self):
        payment = self._payment(credibanco_pending_sale="{}")

        payment.write({
            "credibanco_response": json.dumps(self._answer(**{"75": "411111", "76": "2912"})),
        })

        self.assertNotIn("411111", payment.credibanco_response)
        self.assertNotIn("2912", payment.credibanco_response)
        self.assertNotIn("411111", payment.credibanco_extra_info.mapped("credibancoValue"))

    def test_card_data_is_dropped_from_a_malformed_answer(self):
        payment = self._payment(credibanco_response='{"0":"00","75":"411111","76":"2912"')

        self.assertTrue(payment.exists())
        self.assertNotIn("411111", payment.credibanco_response)
        self.assertNotIn("2912", payment.credibanco_response)

    # ------------------------------------------------------------------
    # Manual completion ("Agregar información")
    # ------------------------------------------------------------------

    def test_extra_info_wizard_offers_the_terminal_concepts(self):
        """Regression: the callable selection took no argument and the wizard
        could not be opened (TypeError when the form asked for its fields)."""
        selection = self.env["credibanco.extra.info.wizard"].fields_get(
            ["credibancoExtraField"]
        )["credibancoExtraField"]["selection"]

        self.assertIn(("Código de autorización", "Código de autorización"), selection)
        offered = {label for label, _name in selection}
        self.assertNotIn("BIN de la Tarjeta", offered)
        self.assertNotIn("Fecha de vencimiento de la tarjeta", offered)

    def test_extra_info_wizard_adds_a_row_to_the_payment(self):
        payment = self._payment()

        wizard = self.env["credibanco.extra.info.wizard"].create({
            "payment_order_id": payment.id,
            "credibancoExtraField": "Código de autorización",
            "credibancoExtraValue": "M777",
        })
        wizard.action_confirm()

        values = {
            row.credibancoField: row.credibancoValue
            for row in payment.credibanco_extra_info
        }
        self.assertEqual(values.get("Código de autorización"), "M777")

    def test_pending_sale_is_stored_on_the_line(self):
        """The interface keeps the unreconciled sale on the line, for after a reload."""
        payment = self._payment(credibanco_pending_sale=json.dumps(self._answer()))

        self.assertEqual(json.loads(payment.credibanco_pending_sale)["40"], "25000")

    # ------------------------------------------------------------------
    # MOD-3 / C-2: la venta pendiente por terminal (pos.credibanco.pending)
    # ------------------------------------------------------------------

    def test_pending_round_trip_through_the_rpc(self):
        positions = "01,1000,0,0,CAJA01,TRX001,0,0,PRUEBAS,0,0C"
        result = self.payment_method.credibanco_set_pending(
            positions, 1000, "order-uuid-1"
        )
        self.assertTrue(result["ok"])
        self.assertTrue(result["pending_at"])

        pending = self.payment_method.credibanco_get_pending()
        self.assertEqual(pending["sale"], positions)
        self.assertEqual(pending["amount"], 1000)
        self.assertEqual(pending["order_uuid"], "order-uuid-1")
        self.assertTrue(pending["at"])

        self.payment_method.credibanco_clear_pending()
        # Sin venta pendiente el resultado sigue trayendo la configuración del
        # datáfono (C-2), que la interfaz aplica en el siguiente cobro.
        self.assertNotIn("sale", self.payment_method.credibanco_get_pending())
        self.assertFalse(
            self.env["pos.credibanco.pending"].search(
                [("payment_method_id", "=", self.payment_method.id)]
            )
        )

    def test_pending_works_with_an_open_session(self):
        """R-2: el caso real. El núcleo prohíbe escribir un método de pago con
        una sesión abierta, así que la pendiente no puede vivir en el método."""
        session = self.env["pos.session"].create({"config_id": self.config.id})
        session.action_pos_session_open()
        self.assertTrue(self.payment_method.open_session_ids)

        result = self.payment_method.credibanco_set_pending("{}", 500, "uuid-open")
        self.assertTrue(result["ok"])
        self.assertEqual(
            self.payment_method.credibanco_get_pending()["order_uuid"], "uuid-open"
        )
        self.payment_method.credibanco_clear_pending("uuid-open")
        self.assertNotIn("sale", self.payment_method.credibanco_get_pending())

    def test_pending_of_another_order_blocks_the_terminal(self):
        """R-13: una segunda pestaña no puede pisar la pendiente de otro pedido."""
        self.payment_method.credibanco_set_pending("{}", 1000, "uuid-a")
        result = self.payment_method.credibanco_set_pending("{}", 2000, "uuid-b")

        self.assertFalse(result["ok"])
        self.assertEqual(result["pending"]["order_uuid"], "uuid-a")
        self.assertEqual(self.payment_method.credibanco_get_pending()["amount"], 1000)

    def test_pending_of_the_same_order_is_replaced(self):
        """Un reenvío del mismo pedido reemplaza su propia pendiente."""
        self.payment_method.credibanco_set_pending("{}", 1000, "uuid-a")
        result = self.payment_method.credibanco_set_pending("{}", 1500, "uuid-a")

        self.assertTrue(result["ok"])
        self.assertEqual(
            self.env["pos.credibanco.pending"].search_count(
                [("payment_method_id", "=", self.payment_method.id)]
            ),
            1,
        )
        self.assertEqual(self.payment_method.credibanco_get_pending()["amount"], 1500)

    def test_pending_registered_concurrently_is_refused_not_raised(self):
        """A1/R-13: si otra pestaña crea la pendiente al mismo tiempo, el UNIQUE
        la rechaza y el RPC responde «ocupado» en vez de un error que el POS
        tomaría como «no se sabe»."""
        self.payment_method.credibanco_set_pending("{}", 1000, "uuid-a")
        Pending = type(self.env["pos.credibanco.pending"])
        # La fila de la otra pestaña no es visible en esta transacción.
        with patch.object(Pending, "search", lambda self, *a, **k: self.browse()):
            result = self.payment_method.credibanco_set_pending("{}", 2000, "uuid-b")

        self.assertEqual(result, {"ok": False, "pending": {}})
        self.assertEqual(self.payment_method.credibanco_get_pending()["amount"], 1000)

    def test_pending_locked_by_another_transaction_is_refused(self):
        """A1: con la fila bloqueada por otra transacción no se espera ni se
        lanza un error: se responde «ocupado»."""
        self.payment_method.credibanco_set_pending("{}", 1000, "uuid-a")
        Pending = type(self.env["pos.credibanco.pending"])
        with patch.object(
            Pending, "try_lock_for_update", lambda self, **k: self.browse()
        ):
            result = self.payment_method.credibanco_set_pending("{}", 1500, "uuid-a")

        self.assertEqual(result, {"ok": False, "pending": {}})
        self.assertEqual(self.payment_method.credibanco_get_pending()["amount"], 1000)

    def test_clear_with_an_order_only_frees_that_order(self):
        """Una pestaña que termina tarde no libera la pendiente de otro pedido."""
        self.payment_method.credibanco_set_pending("{}", 1000, "uuid-a")
        self.payment_method.credibanco_clear_pending("uuid-b")

        self.assertEqual(
            self.payment_method.credibanco_get_pending()["order_uuid"], "uuid-a"
        )

    def test_pos_users_can_not_write_the_pending_directly(self):
        """El usuario del POS solo lee la pendiente: la escriben los RPC."""
        pos_user = self.env["res.users"].create({
            "name": "Cajero Directo",
            "login": "cajero_directo",
            "group_ids": [(6, 0, [
                self.env.ref("base.group_user").id,
                self.env.ref("point_of_sale.group_pos_user").id,
            ])],
        })
        with self.assertRaises(AccessError):
            self.env["pos.credibanco.pending"].with_user(pos_user).create({
                "payment_method_id": self.payment_method.id,
                "positions": "{}",
            })
        result = self.payment_method.with_user(pos_user).credibanco_set_pending(
            "{}", 1, "uuid-rpc"
        )
        self.assertTrue(result["ok"])

    def test_pending_is_guarded_for_users_without_the_pos_group(self):
        office = self.env["res.users"].create({
            "name": "Oficina Sin POS",
            "login": "oficina_sin_pos",
            "group_ids": [(6, 0, [self.env.ref("base.group_user").id])],
        })
        with self.assertRaises(AccessError):
            self.payment_method.with_user(office).credibanco_set_pending(
                "01,1,0,0,C,T,0,0,P,0,0C", 1, "u"
            )

    def test_pending_is_refused_on_a_method_without_the_terminal(self):
        plain = self.env["pos.payment.method"].create({
            "name": "Sin terminal Pendiente",
            "journal_id": self.bank_journal.id,
        })
        pos_user = self.env["res.users"].create({
            "name": "Cajero Pendiente",
            "login": "cajero_pendiente",
            "group_ids": [(6, 0, [
                self.env.ref("base.group_user").id,
                self.env.ref("point_of_sale.group_pos_user").id,
            ])],
        })
        with self.assertRaises(UserError):
            plain.with_user(pos_user).credibanco_set_pending(
                "01,1,0,0,C,T,0,0,P,0,0C", 1, "u"
            )

    # ------------------------------------------------------------------
    # MOD-3: auditoría de la conciliación
    # ------------------------------------------------------------------

    def test_stamp_reconciliation_records_the_user_and_the_note(self):
        payment = self._payment()
        payment.credibanco_stamp_reconciliation(
            "Venta encontrada en F1 Consulta", manual=True
        )

        self.assertEqual(payment.credibanco_reconciliation, "manual")
        self.assertEqual(payment.credibanco_reconciled_by, self.env.user)
        self.assertTrue(payment.credibanco_reconciled_at)
        self.assertEqual(
            payment.credibanco_reconciliation_note,
            "Venta encontrada en F1 Consulta",
        )

    def test_stamp_records_the_cashier_who_confirmed(self):
        """R-9: con pos_hr los empleados comparten el usuario de la sesión; el
        responsable es el cajero conectado en la caja."""
        payment = self._payment()
        payment.credibanco_stamp_reconciliation(
            "La compra aparece APROBADA", manual=True, cashier="Ana Cajera"
        )
        self.assertEqual(payment.credibanco_reconciled_cashier, "Ana Cajera")

    def test_stamp_is_refused_on_a_closed_session(self):
        """R-12: un pago de una sesión cerrada ya es contabilidad."""
        payment = self._payment()
        payment.session_id.state = "closed"
        with self.assertRaises(UserError):
            payment.credibanco_stamp_reconciliation("nota", manual=True)

    def test_audit_fields_are_not_taken_from_the_order_sync(self):
        """R-11: quién y cuándo solo los pone el sello del servidor."""
        payment = self._payment(
            credibanco_reconciled_by=self.env.ref("base.user_root").id,
            credibanco_reconciled_cashier="Inventado",
        )
        self.assertFalse(payment.credibanco_reconciled_by)
        self.assertFalse(payment.credibanco_reconciled_cashier)
        payment.write({"credibanco_reconciled_cashier": "Otro"})
        self.assertFalse(payment.credibanco_reconciled_cashier)

    def test_stamp_without_manual_keeps_the_terminal_origin(self):
        payment = self._payment()
        payment.credibanco_stamp_reconciliation("")

        self.assertEqual(payment.credibanco_reconciliation, "terminal")
        self.assertFalse(payment.credibanco_reconciliation_note)

    def test_reconciliation_origin_is_not_set_on_other_payments(self):
        """M-5: sin default, un pago sin respuesta del datáfono queda vacío."""
        payment = self._payment()
        self.assertFalse(payment.credibanco_reconciliation)

    def test_terminal_answer_sets_the_terminal_origin(self):
        payment = self._payment()
        payment.write({"credibanco_response": json.dumps({"0": "00", "1": "123456"})})
        self.assertEqual(payment.credibanco_reconciliation, "terminal")

    def test_sync_can_not_downgrade_a_manual_reconciliation(self):
        """B-7: la sincronización del pedido solo puede marcar «manual»."""
        payment = self._payment()
        payment.credibanco_stamp_reconciliation("nota", manual=True)
        payment.write({"credibanco_reconciliation": "terminal"})
        self.assertEqual(payment.credibanco_reconciliation, "manual")
        payment.write({"credibanco_reconciliation": False})
        self.assertEqual(payment.credibanco_reconciliation, "manual")

    def test_stamp_is_refused_for_users_without_the_pos_group(self):
        payment = self._payment()
        office = self.env["res.users"].create({
            "name": "Oficina Sin POS 2",
            "login": "oficina_sin_pos_2",
            "group_ids": [(6, 0, [self.env.ref("base.group_user").id])],
        })
        with self.assertRaises(AccessError):
            payment.with_user(office).credibanco_stamp_reconciliation("nota")

    def test_stamp_is_refused_for_a_non_credibanco_payment(self):
        plain = self.env["pos.payment.method"].create({
            "name": "Sin terminal Conciliacion",
            "journal_id": self.bank_journal.id,
        })
        self.config.payment_method_ids = [(4, plain.id)]
        payment = self._payment(payment_method_id=plain.id)
        with self.assertRaises(UserError):
            payment.credibanco_stamp_reconciliation("nota")

    # ------------------------------------------------------------------
    # Cash register number (position 42)
    # ------------------------------------------------------------------

    def test_cash_register_is_not_a_configurable_field_of_the_method(self):
        """Odoo 17 composed the 42 from the session and the cashier ids.

        Credibanco certified that serialisation, so the migration must not let
        the operator write a different value: the field was removed on purpose,
        and the payment-side copy stays only as the *what was sent* audit.
        """
        self.assertNotIn(
            "credibanco_cash_register", self.env["pos.payment.method"]._fields
        )

    def test_cash_register_is_still_stored_on_the_payment(self):
        """The exact 42 that went on the wire is what anulación/recovery echo."""
        self.assertIn(
            "credibanco_cash_register", self.env["pos.payment"]._fields
        )

    def test_timeout_outlives_the_bridge_own_limit(self):
        """tef.ini: SHORT_TIMEOUT 60 s (device's first message) + LONG_TIMEOUT
        90 s (customer). The POS must not give up first: with 100 s it left as
        "pending" a sale the terminal was still processing."""
        self.assertGreater(self.payment_method.credibanco_timeout, 60 + 90)

    def _old_column(self, method, column):
        """Valor de una columna vieja de pos_payment_method (huérfana).

        Desde 19.0.1.2.0, credibanco_timeout es related al datáfono: lo que
        estas migraciones escriben es la columna antigua, que ya no lee nadie
        por ORM, así que se verifica por SQL.
        """
        self.env.cr.execute(
            f"SELECT {column} FROM pos_payment_method WHERE id = %s",
            (method.id,),
        )
        return self.env.cr.fetchone()[0]

    def test_migration_raises_timeouts_shorter_than_the_bridge(self):
        import importlib.util

        from odoo.tools.misc import file_path

        spec = importlib.util.spec_from_file_location(
            "credibanco_post_migration_19_0_1_0_5",
            file_path("pos_api_credibanco/migrations/19.0.1.0.5/post-migration.py"),
        )
        migration = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(migration)

        old_default = self.payment_method
        too_short = self.env["pos.payment.method"].create(
            self._method_vals(name="Credibanco Corto")
        )
        longer = self.env["pos.payment.method"].create(
            self._method_vals(name="Credibanco Largo")
        )
        not_credibanco = self.env["pos.payment.method"].create({
            "name": "Banco sin terminal",
            "journal_id": self.bank_journal.id,
        })
        for method, seconds in (
            (old_default, 100),
            (too_short, 75),
            (longer, 200),
            (not_credibanco, 100),
        ):
            self.env.cr.execute(
                "UPDATE pos_payment_method SET credibanco_timeout = %s WHERE id = %s",
                (seconds, method.id),
            )

        migration.migrate(self.env.cr, "19.0.1.0.4")

        self.assertEqual(self._old_column(old_default, "credibanco_timeout"), 150)
        self.assertEqual(
            self._old_column(too_short, "credibanco_timeout"),
            150,
            "shorter than the bridge: raised",
        )
        self.assertEqual(
            self._old_column(longer, "credibanco_timeout"),
            200,
            "a longer value set on purpose is kept",
        )
        self.assertEqual(
            self._old_column(not_credibanco, "credibanco_timeout"),
            100,
            "only Credibanco terminals",
        )

    def test_migration_19_0_1_1_0_raises_timeouts_to_the_new_default(self):
        """MOD-6/M-10: lo que quedó en 150 (o menos) sube a 160; lo mayor se
        conserva y los no-Credibanco no se tocan."""
        import importlib.util

        from odoo.tools.misc import file_path

        spec = importlib.util.spec_from_file_location(
            "credibanco_post_migration_19_0_1_1_0",
            file_path("pos_api_credibanco/migrations/19.0.1.1.0/post-migration.py"),
        )
        migration = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(migration)

        old_default = self.payment_method
        too_short = self.env["pos.payment.method"].create(
            self._method_vals(name="Credibanco Corto 160")
        )
        longer = self.env["pos.payment.method"].create(
            self._method_vals(name="Credibanco Largo 160")
        )
        not_set = self.env["pos.payment.method"].create(
            self._method_vals(name="Credibanco Sin Espera")
        )
        not_credibanco = self.env["pos.payment.method"].create({
            "name": "Banco sin terminal 160",
            "journal_id": self.bank_journal.id,
        })
        for method, seconds in (
            (old_default, 150),
            (too_short, 120),
            (longer, 200),
            (not_set, None),
            (not_credibanco, 100),
        ):
            self.env.cr.execute(
                "UPDATE pos_payment_method SET credibanco_timeout = %s WHERE id = %s",
                (seconds, method.id),
            )

        migration.migrate(self.env.cr, "19.0.1.0.5")

        self.assertEqual(self._old_column(old_default, "credibanco_timeout"), 160)
        self.assertEqual(
            self._old_column(too_short, "credibanco_timeout"),
            160,
            "shorter than the bridge: raised",
        )
        self.assertEqual(
            self._old_column(longer, "credibanco_timeout"),
            200,
            "a longer value set on purpose is kept",
        )
        self.assertEqual(
            self._old_column(not_set, "credibanco_timeout"),
            160,
            "NULL is a leftover too",
        )
        self.assertEqual(
            self._old_column(not_credibanco, "credibanco_timeout"),
            100,
            "only Credibanco terminals",
        )

    def test_neutralized_database_can_not_reach_a_terminal(self):
        """Odoo.sh staging and `odoo-bin neutralize` run data/neutralize.sql: no
        terminal name (the POS then sends nothing) and a host that never resolves.

        Desde 19.0.1.2.0 la neutralización apunta a pos.credibanco.terminal
        (neutralize.sql); el método los lee como related.
        """
        from odoo.modules.neutralize import get_neutralization_queries

        queries = list(get_neutralization_queries(["pos_api_credibanco"]))
        self.assertTrue(queries, "the module must ship data/neutralize.sql")
        for query in queries:
            self.env.cr.execute(query)
        terminal = self.payment_method.credibanco_terminal_id
        terminal.invalidate_recordset(["terminal_name", "host"])
        self.payment_method.invalidate_recordset(
            ["pos_payment_terminal_name", "pos_ip_host"]
        )

        self.assertFalse(self.payment_method.pos_payment_terminal_name)
        self.assertEqual(self.payment_method.pos_ip_host, "neutralizado.invalid")

    # ------------------------------------------------------------------
    # What the payment keeps about the message it sent
    # ------------------------------------------------------------------

    WIRE_REFERENCE_FIELDS = (
        "credibanco_cash_register",
        "credibanco_number_transaction",
        "credibanco_operator",
    )

    def test_wire_references_are_text_and_survive_verbatim(self):
        """Stored as text so leading zeros and length are preserved exactly."""
        payment = self._payment(
            amount=27000.0,
            credibanco_cash_register="012905",
            credibanco_number_transaction="0001241",
            credibanco_operator="Jose",
        )

        for field in self.WIRE_REFERENCE_FIELDS:
            meta = self.env["pos.payment"]._fields[field]
            self.assertEqual(meta.type, "char", field)
            self.assertEqual(
                payment[field],
                {"credibanco_cash_register": "012905",
                 "credibanco_number_transaction": "0001241",
                 "credibanco_operator": "Jose"}[field],
                "%s must not be coerced to a number" % field,
            )

    def test_wire_references_are_not_copied(self):
        """A duplicated payment must not answer for another transaction."""
        payment = self._payment(
            amount=27000.0,
            credibanco_cash_register="12905",
            credibanco_number_transaction="1241",
            credibanco_operator="Jose",
        )

        clone = payment.copy()

        for field in self.WIRE_REFERENCE_FIELDS:
            self.assertFalse(clone[field], field)

    def test_approval_is_not_copied_when_the_payment_is_recreated(self):
        """copy=False everywhere: a duplicated payment must not fake an approval."""
        payment = self._payment(credibanco_response=json.dumps(self._answer()))

        clone = payment.copy()

        self.assertFalse(clone.credibanco_approval_number)
        self.assertFalse(clone.credibanco_extra_info)

    # ------------------------------------------------------------------
    # Anulación: the compensating negative line (Odoo 17 accounting parity)
    # ------------------------------------------------------------------

    def test_anulation_leaves_a_sale_and_a_reversal_that_net_to_zero(self):
        """The interface registers an anulación as a negative payment line.

        This is the invariant the whole reversal design protects: the approved
        sale keeps its +X (nothing is zeroed), and a -X line cancels it, so
        ``amount_paid`` nets to zero while *both* movements stay present for
        accounting and the acquirer settlement.  The core's native reversal would
        leave a single 0-valued record instead, which `_create_payment_moves`
        skips (nothing to post and nothing to reconcile).
        """
        session = self.env["pos.session"].create({"config_id": self.config.id})
        session.action_pos_session_open()
        amount = 25000.0
        sale = self.env["pos.order"].create({
            "session_id": session.id,
            "user_id": self.env.uid,
            "amount_tax": 0.0,
            "amount_total": amount,
            "amount_paid": amount,
            "amount_return": 0.0,
            "payment_ids": [(0, 0, {
                "amount": amount,
                "payment_method_id": self.payment_method.id,
                "credibanco_cash_register": "012905",
                "credibanco_number_transaction": "000042",
                "credibanco_response": json.dumps(self._answer()),
            })],
        })
        approved = sale.payment_ids
        self.assertTrue(approved.credibanco_approval_number, "the sale is approved")

        # What the browser adds after a successful protocol anulación: a plain
        # negative payment line on the same order (add_payment recomputes
        # amount_paid, exactly like the order sync does).
        sale.add_payment({
            "pos_order_id": sale.id,
            "payment_method_id": self.payment_method.id,
            "amount": -amount,
            "credibanco_cash_register": approved.credibanco_cash_register,
            "credibanco_number_transaction": approved.credibanco_number_transaction,
            "credibanco_anulation_of": approved.uuid,
        })
        reversal = sale.payment_ids - approved

        self.assertEqual(sale.amount_paid, 0.0, "the pair must net to zero")
        self.assertEqual(approved.amount, amount, "the sale amount is not touched")
        self.assertEqual(reversal.amount, -amount)
        self.assertEqual(reversal.credibanco_anulation_of, approved.uuid)
        # The reversal is a plain payment line (no electronic status), so it
        # reaches the ledger instead of being skipped.
        self.assertFalse(reversal.payment_status)

    def test_anulation_marker_is_never_copied(self):
        """A copied reversal must not claim to annul the same (or any) sale."""
        session = self.env["pos.session"].create({"config_id": self.config.id})
        session.action_pos_session_open()
        sale = self.env["pos.order"].create({
            "session_id": session.id,
            "user_id": self.env.uid,
            "amount_tax": 0.0,
            "amount_total": 1000.0,
            "amount_paid": 1000.0,
            "amount_return": 0.0,
            "payment_ids": [(0, 0, {
                "amount": 1000.0,
                "payment_method_id": self.payment_method.id,
            })],
        })
        approved = sale.payment_ids
        sale.add_payment({
            "pos_order_id": sale.id,
            "payment_method_id": self.payment_method.id,
            "amount": -1000.0,
            "credibanco_anulation_of": approved.uuid,
        })
        reversal = sale.payment_ids - approved

        self.assertFalse(reversal.copy().credibanco_anulation_of)


@tagged("post_install", "-at_install")
class TestCredibancoTaxMap(TransactionCase):
    """Which tax becomes which position of the terminal message.

    The Odoo 17 module hardcoded tax ids (9, 10 as IVA and 61 as IAC).  Ids mean
    nothing in another chart: in this very database, 61 is a *negative*
    withholding (R ICA 0.414%), so a literal port of 17 would have sent a
    negative amount in the IAC position.  The classification is therefore done on
    the server, from the tax *group* name, and read with the language disabled so
    a translated group name cannot change the result.
    """

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.company = cls.env.company
        cls.journal = cls.env["account.journal"].create({
            "name": "Bank Credibanco Tax Map",
            "type": "bank",
            "code": "BNCM",
            "company_id": cls.company.id,
        })
        cls.method = cls.env["pos.payment.method"].create({
            "name": "Credibanco Tax Map",
            "journal_id": cls.journal.id,
            "use_payment_terminal": "credibanco",
            "credibanco_terminal_id": cls.env["pos.credibanco.terminal"]
            .create({
                "name": "Datáfono Tax Map",
                "terminal_name": "dataf001",
                "host": "127.0.0.1",
                "port": "8080",
            })
            .id,
        })
        cls.tax_group = cls.env["account.tax.group"]
        cls.iva_group = cls.tax_group.create({"name": "IVA TEST 18%"})
        cls.inc_group = cls.tax_group.create({"name": "INC TEST 7%"})
        cls.rica_group = cls.tax_group.create({"name": "R ICA TEST 0.5%"})
        cls.cree_group = cls.tax_group.create({"name": "CREE TEST"})
        # Production name of the group of tax 61 ("Impoconsumo 8%"), the IAC
        # that Odoo 17 sent in position 82.
        cls.impoconsumo_group = cls.tax_group.create({"name": "Impoconsumo"})
        cls.iva_tax = cls._tax("18% IVA TEST", cls.iva_group, 18)
        cls.inc_tax = cls._tax("7% INC TEST", cls.inc_group, 7)
        cls.rica_tax = cls._tax("0.5% RteICA TEST", cls.rica_group, -0.5)
        cls.cree_tax = cls._tax("4% CREE TEST", cls.cree_group, 4)
        cls.negative_iva_tax = cls._tax("-18% IVA TEST", cls.iva_group, -18)
        cls.impoconsumo_tax = cls._tax("Impoconsumo 8% TEST", cls.impoconsumo_group, 8)

    @classmethod
    def _tax(cls, name, group, amount, type_tax_use="sale", company=None):
        target = company or cls.company
        # A company without a chart has no fiscal country yet; the tax itself
        # still needs one, and the classification must not depend on it.
        country = target.account_fiscal_country_id or cls.company.account_fiscal_country_id
        return cls.env["account.tax"].create({
            "name": name,
            "type_tax_use": type_tax_use,
            "amount_type": "percent",
            "amount": amount,
            "tax_group_id": group.id,
            "company_id": target.id,
            # Odoo 19 keeps the country of a tax explicit (chart of accounts).
            "country_id": country.id,
        })

    def test_iva_and_inc_are_classified(self):
        tax_map = self.method.get_credibanco_tax_map()

        self.assertEqual(tax_map[self.iva_tax.id], "vat")
        self.assertEqual(tax_map[self.inc_tax.id], "iac")

    def test_impoconsumo_group_is_iac_as_in_17(self):
        """Odoo 17 sent tax 61 (group "Impoconsumo") in position 82."""
        tax_map = self.method.get_credibanco_tax_map()

        self.assertEqual(tax_map[self.impoconsumo_tax.id], "iac")

    def test_withholdings_and_unrelated_groups_never_travel(self):
        tax_map = self.method.get_credibanco_tax_map()

        for tax in (self.rica_tax, self.cree_tax, self.negative_iva_tax):
            self.assertNotIn(tax.id, tax_map, tax.name)

    def test_a_withholding_is_not_iva_even_when_its_group_says_iva(self):
        """The negative -18% lives in an IVA group and must stay out."""
        self.assertTrue(self.negative_iva_tax.tax_group_id.name.startswith("IVA"))
        self.assertNotIn(self.negative_iva_tax.id, self.method.get_credibanco_tax_map())

    def test_classification_is_language_independent(self):
        """The POS user's language must not change what the terminal is told.

        The group name is translated with a direct write: assigning it through
        ``with_context(lang=...)`` on a freshly created record replaces the
        stored value instead of adding a translation, which would make this test
        prove nothing.
        """
        # env.lang rejects an inactive language, and a fresh test database only
        # ships en_US enabled (es_419 is active in the working database because
        # of the localization, not on a new one).
        self.env["res.lang"]._activate_lang("es_419")
        self.env.cr.execute(
            "UPDATE account_tax_group SET name = %s::jsonb WHERE id = %s",
            (
                '{"en_US": "IVA TEST 18%", "es_419": "Impuesto nacional 18%"}',
                self.iva_group.id,
            ),
        )
        self.env.invalidate_all()

        # Sanity check of the fixture: the two languages really do differ.
        self.assertEqual(
            self.iva_group.with_context(lang="es_419").name, "Impuesto nacional 18%"
        )

        tax_map = self.method.with_context(lang="es_419").get_credibanco_tax_map()

        self.assertEqual(tax_map[self.iva_tax.id], "vat")

    def test_only_sale_taxes_of_the_company_are_considered(self):
        other_company = self.env["res.company"].create({
            "name": "Otra Compania Credibanco",
        })
        purchase_tax = self._tax(
            "19% COMPRA TEST", self.iva_group, 19, type_tax_use="purchase"
        )
        foreign_tax = self._tax(
            "18% IVA OTRA CIA", self.iva_group, 18, company=other_company
        )

        tax_map = self.method.get_credibanco_tax_map()

        self.assertNotIn(purchase_tax.id, tax_map)
        self.assertNotIn(foreign_tax.id, tax_map)

    def test_the_map_is_guarded_for_pos_users(self):
        office_user = self.env["res.users"].create({
            "name": "Office Worker Credibanco",
            "login": "office_credibanco",
            "group_ids": [(6, 0, [self.env.ref("base.group_user").id])],
        })

        with self.assertRaises(AccessError):
            self.method.with_user(office_user).get_credibanco_tax_map()

    def test_the_map_can_no_longer_be_configured_per_method(self):
        """Detection is automatic: no tax must be picked by an operator."""
        for field in ("credibanco_vat_tax_ids", "credibanco_iac_tax_ids"):
            self.assertNotIn(field, self.env["pos.payment.method"]._fields)
