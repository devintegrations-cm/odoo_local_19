import importlib.util
from unittest.mock import patch

from odoo.exceptions import AccessError, UserError, ValidationError
from odoo.tests.common import TransactionCase, tagged
from odoo.tools.misc import file_path


@tagged("post_install", "-at_install")
class TestCredibancoTerminal(TransactionCase):
    """El datáfono como modelo propio (19.0.1.2.0).

    El núcleo prohíbe escribir un ``pos.payment.method`` con sesiones abiertas
    (``_is_write_forbidden``), que es justamente cuando hay que corregir el
    host o el nombre del datáfono. Por eso la configuración vive en
    ``pos.credibanco.terminal``: aquí se cubre que ese modelo se edita con la
    caja abierta, valida lo que el método ya no lleva, respeta ACL y regla de
    compañía, y que los RPC de venta pendiente trabajan por datáfono (crédito y
    débito comparten equipo). La migración 19.0.1.2.0 se prueba al final.
    """

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.company = cls.env.company
        cls.bank_journal = cls.env["account.journal"].create({
            "name": "Bank Datáfono",
            "type": "bank",
            "code": "BNCD",
            "company_id": cls.company.id,
        })
        cls.terminal = cls.env["pos.credibanco.terminal"].create({
            "name": "Datáfono Test",
            "terminal_name": "dataf001",
            "host": "192.168.1.50",
            "port": "8080",
        })
        cls.payment_method = cls.env["pos.payment.method"].create({
            "name": "Credibanco Datáfono",
            "journal_id": cls.bank_journal.id,
            "use_payment_terminal": "credibanco",
            "credibanco_terminal_id": cls.terminal.id,
        })
        cls.config = cls.env["pos.config"].create({
            "name": "Test POS Datáfono",
            "module_pos_restaurant": False,
            "journal_id": cls.bank_journal.id,
            "payment_method_ids": [(6, 0, [cls.payment_method.id])],
        })
        cls.pos_user = cls.env["res.users"].create({
            "name": "Cajero Datáfono",
            "login": "cajero_datfono",
            "group_ids": [(6, 0, [
                cls.env.ref("base.group_user").id,
                cls.env.ref("point_of_sale.group_pos_user").id,
            ])],
        })

    def _open_session(self):
        session = self.env["pos.session"].create({"config_id": self.config.id})
        session.action_pos_session_open()
        return session

    # ------------------------------------------------------------------
    # Validaciones: lo que el método ya no valida (viven en el datáfono)
    # ------------------------------------------------------------------

    def test_terminal_name_must_fit_the_protocol(self):
        """MOD-8/M-2: sin guion bajo (el puente usa _ como delimitador) y
        hasta 12 caracteres."""
        with self.assertRaises(ValidationError):
            self.terminal.terminal_name = "data_f001"
        with self.assertRaises(ValidationError):
            self.terminal.terminal_name = "dataf0000000001"
        self.terminal.terminal_name = "dataf0000000"

    def test_timeout_below_the_bridge_is_refused(self):
        """MOD-6/M-10: el navegador tiene que ser el último en rendirse."""
        with self.assertRaises(ValidationError):
            self.terminal.timeout = 159
        # R-14: el puente puede tardar 60 + 90 s; el mínimo es eso más margen.
        self.terminal.timeout = 160

    def test_bridge_address_is_required(self):
        """Sin host o puerto el navegador no sabe a dónde conectarse.

        No son ``required`` en la columna (la migración inserta por SQL y un
        datáfono neutralizado queda sin nombre), pero la validación los exige
        al escribir.
        """
        with self.assertRaises(ValidationError):
            self.terminal.host = False
        with self.assertRaises(ValidationError):
            self.terminal.port = False
        self.terminal.host = "192.168.1.50"
        self.terminal.port = "8080"

    # ------------------------------------------------------------------
    # C-2: editable con la caja abierta, la asignación en el método no
    # ------------------------------------------------------------------

    def test_terminal_can_be_edited_with_an_open_session(self):
        """El motivo de existir del modelo: corregir el datáfono mientras se
        cobra, y que el método lo lea como related."""
        session = self._open_session()
        self.assertTrue(self.payment_method.open_session_ids)

        self.terminal.write({
            "host": "192.168.1.99",
            "timeout": 180,
            "auto_recovery": True,
            "terminal_name": "dataf002",
        })

        self.assertTrue(session)
        self.assertTrue(self.payment_method.open_session_ids)
        self.payment_method.invalidate_recordset([
            "pos_ip_host",
            "pos_payment_terminal_name",
            "credibanco_timeout",
            "credibanco_auto_recovery",
        ])
        self.assertEqual(self.payment_method.pos_ip_host, "192.168.1.99")
        self.assertEqual(self.payment_method.pos_payment_terminal_name, "dataf002")
        self.assertEqual(self.payment_method.credibanco_timeout, 180)
        self.assertTrue(self.payment_method.credibanco_auto_recovery)

    def test_method_assignment_is_blocked_with_an_open_session(self):
        """El núcleo sigue bloqueando el método con sesión abierta: la
        asignación del datáfono se hace antes de abrir caja (o en la
        configuración, sin sesión)."""
        self._open_session()
        other = self.env["pos.credibanco.terminal"].create({
            "name": "Datáfono Otro",
            "terminal_name": "dataf009",
            "host": "192.168.1.60",
            "port": "8080",
        })
        with self.assertRaises(UserError):
            self.payment_method.credibanco_terminal_id = other
        # El related también está protegido: hay que escribir en el datáfono.
        with self.assertRaises(UserError):
            self.payment_method.credibanco_timeout = 180

    # ------------------------------------------------------------------
    # ACL y regla de compañía
    # ------------------------------------------------------------------

    def test_pos_users_can_read_but_not_write_the_terminal(self):
        """ACL 1,0,0,0: el cajero lee la configuración, no la cambia."""
        terminal = self.terminal.with_user(self.pos_user)
        self.assertEqual(terminal.host, "192.168.1.50")
        self.assertEqual(terminal.terminal_name, "dataf001")
        with self.assertRaises(AccessError):
            terminal.write({"host": "10.0.0.9"})

    def test_terminals_of_another_company_are_not_visible(self):
        """Regla company_ids: un datáfono no aparece en la caja de otra
        compañía."""
        company_b = self.env["res.company"].create({
            "name": "Compañía Datáfono B",
        })
        user_b = self.env["res.users"].create({
            "name": "Cajero Compañía B",
            "login": "cajero_datfono_b",
            "company_id": company_b.id,
            "company_ids": [(6, 0, [company_b.id])],
            "group_ids": [(6, 0, [
                self.env.ref("base.group_user").id,
                self.env.ref("point_of_sale.group_pos_user").id,
            ])],
        })
        Terminal = self.env["pos.credibanco.terminal"]

        visible = Terminal.with_user(user_b).search([])
        self.assertNotIn(self.terminal, visible)

        other = Terminal.sudo().create({
            "name": "Datáfono B",
            "terminal_name": "datafb01",
            "host": "192.168.2.50",
            "port": "8080",
            "company_id": company_b.id,
        })
        self.assertIn(other, Terminal.with_user(user_b).search([]))

    # ------------------------------------------------------------------
    # RPC: la configuración vigente que la interfaz aplica
    # ------------------------------------------------------------------

    def test_get_pending_returns_the_terminal_config(self):
        """C-2: antes de cada cobro la RPC devuelve la config del datáfono;
        un cambio hecho con la caja abierta llega sin recargar la sesión."""
        self._open_session()
        result = self.payment_method.with_user(
            self.pos_user
        ).credibanco_get_pending()

        self.assertNotIn("sale", result)
        self.assertEqual(result["terminal"], {
            "id": self.terminal.id,
            "active": True,
            "name": "dataf001",
            "host": "192.168.1.50",
            "port": "8080",
            "timeout": 160,
            "auto_recovery": False,
        })

        self.terminal.write({
            "host": "10.20.30.40",
            "timeout": 180,
            "auto_recovery": True,
        })
        result = self.payment_method.with_user(
            self.pos_user
        ).credibanco_get_pending()
        self.assertEqual(result["terminal"]["host"], "10.20.30.40")
        self.assertEqual(result["terminal"]["timeout"], 180)
        self.assertTrue(result["terminal"]["auto_recovery"])

        # Un datáfono archivado se anuncia archivado: la interfaz se niega a
        # cobrar en vez de conectarse a un equipo fuera de servicio.
        self.terminal.active = False
        result = self.payment_method.with_user(
            self.pos_user
        ).credibanco_get_pending()
        self.assertFalse(result["terminal"]["active"])

    # ------------------------------------------------------------------
    # Venta pendiente por datáfono: dos métodos comparten el equipo
    # ------------------------------------------------------------------

    def test_pending_is_shared_by_methods_of_the_same_terminal(self):
        """Crédito y débito de una caja pueden cobrar con el mismo datáfono:
        la pendiente es del equipo, no del método."""
        method_b = self.env["pos.payment.method"].create({
            "name": "Credibanco Débito",
            "journal_id": self.bank_journal.id,
            "use_payment_terminal": "credibanco",
            "credibanco_terminal_id": self.terminal.id,
        })
        self.assertEqual(
            set(self.terminal.payment_method_ids.ids),
            {self.payment_method.id, method_b.id},
        )
        a = self.payment_method.with_user(self.pos_user)
        b = method_b.with_user(self.pos_user)
        positions = '{"42": "dataf001", "53": "1001"}'

        registered = a.credibanco_set_pending(positions, 1500, "uuid-a")
        self.assertTrue(registered["ok"])

        # El otro método ve la venta del datáfono: está ocupado para ambos.
        seen = b.credibanco_get_pending()
        self.assertEqual(seen["sale"], positions)
        self.assertEqual(seen["terminal"]["id"], self.terminal.id)
        # 19.0.1.2.1: «Recuperar venta» usa el método con que se envió, aunque
        # el cajero toque el otro método del mismo datáfono.
        self.assertEqual(seen["payment_method_id"], self.payment_method.id)
        self.assertEqual(
            seen["payment_method_name"], self.payment_method.display_name
        )
        busy = b.credibanco_set_pending("{}", 100, "uuid-b")
        self.assertFalse(busy["ok"])
        self.assertEqual(busy["pending"]["order_uuid"], "uuid-a")

        # La fila es del método que cobró, pero vive sobre el datáfono.
        pending = self.env["pos.credibanco.pending"].sudo().search([])
        self.assertEqual(pending.payment_method_id, self.payment_method)
        self.assertEqual(pending.terminal_id, self.terminal)

        # El que la registró la libera: el equipo queda libre para el otro.
        a.credibanco_clear_pending("uuid-a")
        self.assertNotIn("sale", b.credibanco_get_pending())
        self.assertTrue(b.credibanco_set_pending("{}", 100, "uuid-b")["ok"])
        self.assertEqual(
            a.credibanco_get_pending()["order_uuid"], "uuid-b"
        )

    def test_archived_terminal_refuses_new_sales(self):
        """I-2: un datáfono archivado no recibe ventas nuevas aunque la pestaña
        tenga la configuración vieja en caché; la regla vive en el servidor."""
        self._open_session()
        method = self.payment_method.with_user(self.pos_user)
        self.terminal.active = False

        result = method.credibanco_set_pending("{}", 1000, "uuid-archivado")

        self.assertFalse(result["ok"])
        self.assertTrue(result["archived"])
        self.assertFalse(result["terminal"]["active"])
        self.assertFalse(
            self.env["pos.credibanco.pending"].search(
                [("terminal_id", "=", self.terminal.id)]
            )
        )
        # Reactivado, vuelve a cobrar sin cerrar la caja.
        self.terminal.active = True
        self.assertTrue(
            method.credibanco_set_pending("{}", 1000, "uuid-archivado")["ok"]
        )

    def test_archived_terminal_still_clears_its_pending_sale(self):
        """M-3: archivar el datáfono no deja una venta pendiente sin salida:
        la conciliación y la anulación de lo ya cobrado siguen permitidas."""
        method = self.payment_method.with_user(self.pos_user)
        method.credibanco_set_pending("{}", 1000, "uuid-a")
        self.terminal.active = False

        self.assertEqual(method.credibanco_get_pending()["order_uuid"], "uuid-a")
        method.credibanco_clear_pending("uuid-a")
        self.assertNotIn("sale", method.credibanco_get_pending())

    def test_concurrent_sale_from_the_other_method_is_refused(self):
        """R-13 por datáfono: crédito y débito registran al mismo tiempo en el
        mismo equipo. El UNIQUE(terminal_id) deja entrar a uno y el otro
        recibe «ocupado», nunca un error.

        La carrera se simula ocultando la fila del primero (como la vería la
        otra transacción antes del commit): dos cursores reales no sirven en
        un TransactionCase, porque el segundo no ve lo que el primero no
        confirmó y el test no puede hacer commit.
        """
        method_b = self.env["pos.payment.method"].create({
            "name": "Credibanco Débito",
            "journal_id": self.bank_journal.id,
            "use_payment_terminal": "credibanco",
            "credibanco_terminal_id": self.terminal.id,
        })
        self.payment_method.credibanco_set_pending("{}", 1000, "uuid-a")
        Pending = type(self.env["pos.credibanco.pending"])
        with patch.object(Pending, "search", lambda self, *a, **k: self.browse()):
            result = method_b.credibanco_set_pending("{}", 2000, "uuid-b")

        self.assertEqual(result, {"ok": False, "pending": {}})
        pending = self.env["pos.credibanco.pending"].search(
            [("terminal_id", "=", self.terminal.id)]
        )
        self.assertEqual(pending.order_uuid, "uuid-a")

    def test_pending_terminal_is_not_null_in_the_database(self):
        """M-1: ``terminal_id`` es required y la columna queda NOT NULL."""
        self.env.cr.execute(
            """
            SELECT is_nullable FROM information_schema.columns
             WHERE table_name = 'pos_credibanco_pending'
               AND column_name = 'terminal_id'
            """
        )
        self.assertEqual(self.env.cr.fetchone()[0], "NO")

    # ------------------------------------------------------------------
    # Migración 19.0.1.2.0: enlaza métodos, deduplica pendientes, idempotente
    # ------------------------------------------------------------------

    def _load_migration(self, version_dir, module_name):
        spec = importlib.util.spec_from_file_location(
            module_name,
            file_path(
                f"pos_api_credibanco/migrations/{version_dir}/post-migration.py"
            ),
        )
        migration = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(migration)
        return migration

    def _add_legacy_columns(self):
        """Las columnas viejas existen en bases que subieron de 1.1.1; en una
        instalación limpia (o en este test) se recrean y el rollback las
        quita."""
        for column, declaration in (
            ("pos_payment_terminal_name", "varchar"),
            ("pos_ip_host", "varchar"),
            ("pos_websocket_port", "varchar"),
            ("credibanco_timeout", "integer"),
            ("credibanco_auto_recovery", "boolean"),
        ):
            self.env.cr.execute(
                f"ALTER TABLE pos_payment_method "
                f"ADD COLUMN IF NOT EXISTS {column} {declaration}"
            )
        self.env.cr.execute(
            "ALTER TABLE pos_credibanco_pending ALTER COLUMN terminal_id "
            "DROP NOT NULL"
        )
        self.env.cr.execute(
            """
            SELECT 1 FROM pg_constraint
             WHERE conname = 'pos_credibanco_pending_payment_method_unique'
            """
        )
        if not self.env.cr.fetchone():
            self.env.cr.execute(
                "ALTER TABLE pos_credibanco_pending "
                "ADD CONSTRAINT pos_credibanco_pending_payment_method_unique "
                "UNIQUE(payment_method_id)"
            )

    def _legacy_method(self, name, terminal_name, host, port, timeout,
                       auto_recovery=False, temp_terminal=None):
        """Un método como estaba en 1.1.1: lo crea el ORM (pide datáfono) y
        luego se le ponen las columnas viejas y se desengancha, que es el
        estado del que parte la migración."""
        method = self.env["pos.payment.method"].create({
            "name": name,
            "journal_id": self.bank_journal.id,
            "use_payment_terminal": "credibanco",
            "credibanco_terminal_id": temp_terminal.id,
        })
        self.env.cr.execute(
            """
            UPDATE pos_payment_method
               SET credibanco_terminal_id = NULL,
                   pos_payment_terminal_name = %s,
                   pos_ip_host = %s,
                   pos_websocket_port = %s,
                   credibanco_timeout = %s,
                   credibanco_auto_recovery = %s
             WHERE id = %s
            """,
            (terminal_name, host, port, timeout, auto_recovery, method.id),
        )
        return method

    def _insert_pending(self, method, positions, sent_at, order_uuid):
        self.env.cr.execute(
            """
            INSERT INTO pos_credibanco_pending
                   (payment_method_id, terminal_id, positions, amount,
                    order_uuid, sent_at, create_uid, write_uid,
                    create_date, write_date)
             VALUES (%s, NULL, %s, 100, %s, %s, 1, 1, now(), now())
            """,
            (method.id, positions, order_uuid, sent_at),
        )

    def _method_terminal(self, method):
        self.env.cr.execute(
            "SELECT credibanco_terminal_id FROM pos_payment_method "
            "WHERE id = %s",
            (method.id,),
        )
        return self.env.cr.fetchone()[0]

    def _migration_terminal_count(self):
        self.env.cr.execute(
            "SELECT count(*) FROM pos_credibanco_terminal "
            "WHERE note LIKE 'Migrado de los métodos:%'"
        )
        return self.env.cr.fetchone()[0]

    def _pos_config(self, name, methods):
        """Una caja con estos métodos (la relación se escribe por SQL: los
        métodos ya están desenganchados, como antes de la migración)."""
        pos_config = self.env["pos.config"].create({
            "name": name,
            "module_pos_restaurant": False,
            "journal_id": self.bank_journal.id,
        })
        self.env.cr.execute(
            "DELETE FROM pos_config_pos_payment_method_rel "
            "WHERE pos_config_id = %s",
            (pos_config.id,),
        )
        for method in methods:
            self.env.cr.execute(
                """
                INSERT INTO pos_config_pos_payment_method_rel
                       (pos_config_id, pos_payment_method_id)
                VALUES (%s, %s)
                """,
                (pos_config.id, method.id),
            )
        return pos_config

    def test_migration_links_methods_and_backfills_pendings(self):
        """Toma el estado 1.1.1 (columnas viejas, pendientes sin datáfono,
        UNIQUE por método) y lo deja en 19.0.1.2.0: un datáfono por caja y
        nombre de terminal, métodos enlazados y una pendiente por datáfono.
        Se puede re-ejecutar."""
        cr = self.env.cr
        self._add_legacy_columns()
        migration = self._load_migration(
            "19.0.1.2.0", "credibanco_post_migration_19_0_1_2_0"
        )

        temp = self.env["pos.credibanco.terminal"].create({
            "name": "Temporal de migración",
            "host": "127.0.0.1",
            "port": "8080",
        })
        # Casos (plan, punto 8):
        #  - Caja A: dataf001 en crédito y débito con la misma dirección ->
        #    un datáfono (la espera mayor manda: 200; recuperación apagada
        #    porque solo uno la tenía).
        #  - Caja B: dataf002 y un método sin nombre de terminal -> cada uno
        #    con su datáfono (sin nombre no hay con qué emparejarlo).
        #  - Caja C: dataf003 con host y puerto distintos (STG Zona G: 8081 y
        #    8080) -> un datáfono con la configuración del que está en 8080,
        #    y un aviso con lo descartado.
        #  - Caja D: otra tienda que también llama dataf001 a su datáfono ->
        #    NO se fusiona con la caja A (es otro equipo, otro puente).
        #  - dataf005 en ninguna caja -> solo.
        #  - La fixture (m0, dataf004) en su caja -> solo.
        m0 = self.payment_method  # la fixture: se desengancha con su config
        m1 = self._legacy_method(
            "Migra Débito", "dataf001", "192.168.1.50", "8080", 150,
            temp_terminal=temp,
        )
        m2 = self._legacy_method(
            "Migra Crédito", "dataf001", "192.168.1.50", "8080", 200,
            auto_recovery=True, temp_terminal=temp,
        )
        m3 = self._legacy_method(
            "Migra dataf002", "dataf002", "192.168.1.60", "8081", 120,
            temp_terminal=temp,
        )
        m4 = self._legacy_method(
            "Credibanco Solo", None, "192.168.1.70", "8080", 150,
            temp_terminal=temp,
        )
        m5 = self._legacy_method(
            "Migra dataf003 Crédito", "dataf003", "localhost", "8081", 150,
            temp_terminal=temp,
        )
        m6 = self._legacy_method(
            "Migra dataf003 Débito", "DATAF003 ", "LocalHost", "8080", 150,
            temp_terminal=temp,
        )
        m7 = self._legacy_method(
            "Otra tienda dataf001", "dataf001", "192.168.1.50", "8080", 160,
            temp_terminal=temp,
        )
        m8 = self._legacy_method(
            "Sin caja dataf005", "dataf005", "localhost", "8080", 160,
            temp_terminal=temp,
        )
        cr.execute(
            """
            UPDATE pos_payment_method
               SET credibanco_terminal_id = NULL,
                   pos_payment_terminal_name = 'dataf004',
                   pos_ip_host = '192.168.1.90',
                   pos_websocket_port = '8080',
                   credibanco_timeout = NULL,
                   credibanco_auto_recovery = NULL
             WHERE id = %s
            """,
            (m0.id,),
        )
        self._pos_config("Caja A", [m1, m2])
        self._pos_config("Caja B", [m3, m4])
        self._pos_config("Caja C", [m5, m6])
        self._pos_config("Caja D", [m7])
        # Una pendiente de un método que ya no es Credibanco: no se puede
        # conciliar y se borra con aviso.
        plain = self.env["pos.payment.method"].create({
            "name": "Banco sin terminal",
            "journal_id": self.bank_journal.id,
        })
        self._insert_pending(
            plain, "{}", "2026-12-01 09:00:00", "uuid-plain"
        )
        # Dos pendientes de métodos que terminan en el MISMO datáfono: gana
        # la más reciente (es la que el POS espera); la otra se borra con
        # aviso.
        self._insert_pending(
            m1, '{"sale": "vieja"}', "2026-12-01 10:00:00", "uuid-vieja"
        )
        self._insert_pending(
            m2, '{"sale": "nueva"}', "2026-12-01 12:00:00", "uuid-nueva"
        )

        with self.assertLogs(
            "credibanco_post_migration_19_0_1_2_0", level="WARNING"
        ) as captured:
            migration.migrate(cr, "19.0.1.1.1")
        warnings = "\n".join(captured.output)
        self.assertIn("host/puerto distintos", warnings)
        self.assertIn("8081 (método %s)" % m5.id, warnings)
        self.assertIn("uuid-plain", warnings)
        self.assertIn("uuid-vieja", warnings)

        # 1) Todo método Credibanco queda con datáfono.
        cr.execute(
            """
            SELECT count(*) FROM pos_payment_method
             WHERE use_payment_terminal = 'credibanco'
               AND credibanco_terminal_id IS NULL
            """
        )
        self.assertEqual(cr.fetchone()[0], 0)

        # 2) Un datáfono por caja y nombre de terminal.
        t0, t1, t2, t3, t4, t5, t6, t7, t8 = (
            self._method_terminal(m)
            for m in (m0, m1, m2, m3, m4, m5, m6, m7, m8)
        )
        self.assertEqual(t1, t2, "crédito y débito de la caja A: un datáfono")
        self.assertEqual(t5, t6, "caja C: un datáfono aunque difiera el puerto")
        self.assertNotEqual(t1, t7, "mismo nombre en otra tienda: separados")
        self.assertNotEqual(t3, t4, "sin nombre de terminal: datáfono propio")
        self.assertEqual(
            len({t0, t1, t3, t4, t5, t7, t8}), 7,
            "el resto de los métodos no se fusionan entre sí",
        )
        self.assertEqual(self._migration_terminal_count(), 7)

        # 3) Valores migrados del grupo dataf001 (espera mayor, recuperación
        #    solo si todos la tenían, nombre por la terminal) y de los sueltos.
        cr.execute(
            """
            SELECT terminal_name, host, port, timeout, auto_recovery,
                   company_id, active, name
              FROM pos_credibanco_terminal WHERE id = %s
            """,
            (t1,),
        )
        self.assertEqual(
            cr.fetchone(),
            ("dataf001", "192.168.1.50", "8080", 200, False,
             self.company.id, True, "Datáfono dataf001"),
        )
        # Caja C: manda el método que ya está en 8080.
        cr.execute(
            "SELECT terminal_name, host, port FROM pos_credibanco_terminal "
            "WHERE id = %s",
            (t5,),
        )
        self.assertEqual(cr.fetchone(), ("DATAF003", "LocalHost", "8080"))
        cr.execute("SELECT name FROM pos_credibanco_terminal WHERE id = %s", (t3,))
        self.assertEqual(
            cr.fetchone()[0], "Migra dataf002",
            "un solo método: el datáfono lleva el nombre del método",
        )
        cr.execute(
            """
            SELECT terminal_name, host, port, timeout
              FROM pos_credibanco_terminal WHERE id = %s
            """,
            (t3,),
        )
        self.assertEqual(cr.fetchone(), ("dataf002", "192.168.1.60", "8081", 160))
        cr.execute(
            "SELECT terminal_name, name, timeout FROM pos_credibanco_terminal "
            "WHERE id = %s",
            (t4,),
        )
        # Sin nombre de terminal: el datáfono toma el nombre del método y la
        # espera sube al mínimo del puente.
        self.assertEqual(cr.fetchone(), (None, "Credibanco Solo", 160))

        # 4) Pendientes: una por datáfono (gana la más reciente), la del
        #    método sin terminal se borra y ninguna queda sin datáfono (el
        #    NOT NULL lo pone Odoo después, en finalize_constraints).
        cr.execute(
            """
            SELECT order_uuid, terminal_id, payment_method_id
              FROM pos_credibanco_pending
            """
        )
        rows = cr.fetchall()
        self.assertEqual(len(rows), 1, "una venta pendiente por datáfono")
        self.assertEqual(rows[0][0], "uuid-nueva")
        self.assertEqual(rows[0][1], t1)
        self.assertEqual(rows[0][2], m2.id)

        # 5) El UNIQUE por método ya no existe; el por datáfono sigue.
        cr.execute(
            """
            SELECT conname FROM pg_constraint
             WHERE conname IN (
                'pos_credibanco_pending_payment_method_unique',
                'pos_credibanco_pending_terminal_unique'
             )
            """
        )
        constraints = {row[0] for row in cr.fetchall()}
        self.assertNotIn(
            "pos_credibanco_pending_payment_method_unique", constraints
        )
        self.assertIn("pos_credibanco_pending_terminal_unique", constraints)

        # 6) Re-ejecutar no duplica nada (los métodos ya están enlazados y las
        #    pendientes ya tienen datáfono).
        migration.migrate(cr, "19.0.1.1.1")
        self.assertEqual(self._migration_terminal_count(), 7)
        cr.execute("SELECT count(*) FROM pos_credibanco_pending")
        self.assertEqual(cr.fetchone()[0], 1)
        cr.execute(
            """
            SELECT count(*) FROM pos_payment_method
             WHERE use_payment_terminal = 'credibanco'
               AND credibanco_terminal_id IS NULL
            """
        )
        self.assertEqual(cr.fetchone()[0], 0)
