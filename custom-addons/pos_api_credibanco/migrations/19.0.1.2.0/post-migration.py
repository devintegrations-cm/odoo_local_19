# Copyright 2026 Libertario Coffee Roasters
# License LGPL-3 (https://www.gnu.org/licenses/lgpl-3.0.html)
"""19.0.1.2.0 — el datáfono pasa a ser modelo propio (pos.credibanco.terminal).

Toma la configuración de los métodos Credibanco existentes (las columnas
viejas de pos.payment.method), crea un datáfono por configuración distinta,
enlaza cada método con el suyo, deduplica las ventas pendientes por datáfono
y rellena ``terminal_id``. Un datáfono es el equipo de una caja: crédito y
débito de la misma caja con el mismo nombre de terminal comparten datáfono;
cajas distintas nunca se fusionan, aunque repitan nombre.

Idempotente: solo toca métodos que aún no tienen datáfono
(``credibanco_terminal_id IS NULL``), así que se puede re-ejecutar.

Nota sobre la neutralización (desviación deliberada del plan): aquí NO se
desconectan los datáfonos en bases neutralizadas. La migración copia lo que
encuentra: si la base se neutralizó antes del upgrade, las columnas viejas ya
vienen sin nombre y con host neutralizado.invalid y así se copian; si se
neutraliza después, data/neutralize.sql actúa sobre la tabla nueva (y está
escrito para funcionar en cualquiera de los dos órdenes). Re-neutralizar aquí
borraría la reconfiguración a mano que se hace en staging para probar (STG
2026-12-16: Zona G con datafzg en localhost) y rompería la comparación de la
verificación 12.1 del plan.
"""
import logging

_logger = logging.getLogger(__name__)

# pos.payment.method.pos_websocket_port nació en «8080» (Odoo 17 / 19.0.1.0.0).
DEFAULT_PORT = "8080"
# CREDIBANCO_TIMEOUT_MIN de pos_payment_methods.py (MOD-6 / M-10 / R-14): la
# espera del navegador siempre tiene que superar la del propio puente.
MIN_TIMEOUT = 160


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
    if not version:
        return

    # Guardas (duda 1): bases que llegaron sin las columnas intermedias no
    # deben romper la migración; se usan los defaults del nuevo modelo.
    has_timeout = _column_exists(cr, "pos_payment_method", "credibanco_timeout")
    has_auto_recovery = _column_exists(
        cr, "pos_payment_method", "credibanco_auto_recovery"
    )
    if not has_timeout:
        _logger.warning(
            "pos_api_credibanco 19.0.1.2.0: falta pos_payment_method."
            "credibanco_timeout; los datáfonos toman la espera mínima (%s s).",
            MIN_TIMEOUT,
        )
    if not has_auto_recovery:
        # Camino normal de STG y producción (19.0.1.0.5 -> 19.0.1.2.0): la
        # recuperación automática nació en 19.0.1.1.0 como columna del método y
        # en 19.0.1.2.0 ya es un related, así que esa columna nunca se crea.
        _logger.info(
            "pos_api_credibanco 19.0.1.2.0: la base viene de antes de 19.0.1.1.0 "
            "(sin recuperación automática); los datáfonos quedan con ella apagada."
        )
    timeout_expr = "pm.credibanco_timeout" if has_timeout else "NULL"
    auto_recovery_expr = (
        "pm.credibanco_auto_recovery" if has_auto_recovery else "FALSE"
    )

    # El UNIQUE por método de la versión anterior ya no aplica (ahora es por
    # datáfono): Odoo no baja los constraints que se quitan del modelo, así que
    # se elimina explícitamente. Si el nombre viejo no existiera, no hace nada.
    cr.execute(
        """
        ALTER TABLE pos_credibanco_pending
         DROP CONSTRAINT IF EXISTS pos_credibanco_pending_payment_method_unique
        """
    )

    cr.execute(
        f"""
        SELECT pm.id AS method_id,
               pm.company_id,
               COALESCE(NULLIF(pm.name->>'es_CO', ''), pm.name->>'en_US') AS label,
               NULLIF(trim(pm.pos_payment_terminal_name), '') AS terminal_name,
               NULLIF(trim(pm.pos_ip_host), '') AS host,
               COALESCE(NULLIF(trim(pm.pos_websocket_port), ''), %s) AS port,
               {timeout_expr} AS timeout,
               {auto_recovery_expr} AS auto_recovery,
               pm.active
          FROM pos_payment_method pm
         WHERE pm.use_payment_terminal = 'credibanco'
           AND pm.credibanco_terminal_id IS NULL
        """,
        (DEFAULT_PORT,),
    )
    methods = cr.dictfetchall()
    if not methods:
        _logger.info(
            "pos_api_credibanco 19.0.1.2.0 post-migration: sin métodos Credibanco "
            "pendientes de enlazar."
        )
        _backfill_pendings(cr)
        return

    bad_company = [m["method_id"] for m in methods if not m["company_id"]]
    if bad_company:
        raise Exception(
            "pos_api_credibanco 19.0.1.2.0: los métodos Credibanco %s no tienen "
            "compañía; no se puede crear su datáfono." % bad_company
        )

    # Cajas de cada método: el datáfono es el equipo de UNA caja (su PC y su
    # puente en 127.0.0.1:8080). Dos tiendas pueden usar el mismo nombre de
    # terminal sin ser el mismo equipo, así que el nombre solo agrupa dentro
    # de la misma caja.
    cr.execute(
        """
        SELECT pos_payment_method_id, array_agg(pos_config_id ORDER BY pos_config_id)
          FROM pos_config_pos_payment_method_rel
         WHERE pos_payment_method_id = ANY(%s)
         GROUP BY pos_payment_method_id
        """,
        ([m["method_id"] for m in methods],),
    )
    configs_by_method = {method_id: tuple(ids) for method_id, ids in cr.fetchall()}

    # Un datáfono por (compañía, nombre de terminal, cajas). Un método en
    # varias cajas usa el conjunto completo como parte de la clave. Sin nombre
    # de terminal (neutralizado o sin configurar) o sin caja, el método queda
    # solo: no hay con qué emparejarlo de forma segura.
    groups = {}
    for m in methods:
        pos_configs = configs_by_method.get(m["method_id"])
        if m["terminal_name"] and pos_configs:
            key = (m["company_id"], m["terminal_name"].lower(), pos_configs)
        else:
            key = ("solo", m["method_id"])
        groups.setdefault(key, []).append(m)

    linked = 0
    created = 0
    merged = 0
    for key, rows in groups.items():
        company_id = rows[0]["company_id"]
        source = _pick_source(rows)
        terminal_name = source["terminal_name"]
        label = rows[0]["label"] or "método %s" % rows[0]["method_id"]
        # Un solo método: el datáfono lleva su nombre (lo que se ve hoy en la
        # caja). Varios: el equipo es uno y se nombra por la terminal.
        display_name = (
            "Datáfono %s" % terminal_name if len(rows) > 1 else label
        )
        timeout = max(
            max((r["timeout"] or 0) for r in rows), MIN_TIMEOUT
        )
        # Solo encendida si todos los métodos del grupo la tenían: la
        # recuperación automática se activa a propósito, no por arrastre.
        auto_recovery = all(r["auto_recovery"] for r in rows)
        active = any(r["active"] for r in rows)
        method_ids = sorted(r["method_id"] for r in rows)
        note = "Migrado de los métodos: %s." % ", ".join(
            "%s (%s)" % (r["method_id"], r["label"] or "sin nombre") for r in rows
        )
        cr.execute(
            """
            INSERT INTO pos_credibanco_terminal
                   (name, terminal_name, host, port, timeout, auto_recovery,
                    company_id, active, note,
                    create_uid, write_uid, create_date, write_date)
             VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s,
                     1, 1, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')
            RETURNING id
            """,
            (
                display_name,
                terminal_name,
                source["host"],
                source["port"],
                timeout,
                auto_recovery,
                company_id,
                active,
                note,
            ),
        )
        terminal_id = cr.fetchone()[0]
        cr.execute(
            """
            UPDATE pos_payment_method
               SET credibanco_terminal_id = %s,
                   write_uid = 1,
                   write_date = now() AT TIME ZONE 'UTC'
             WHERE id = ANY(%s)
            """,
            (terminal_id, method_ids),
        )
        created += 1
        linked += cr.rowcount
        if len(rows) > 1:
            merged += 1

    cr.execute(
        """
        SELECT count(*)
          FROM pos_payment_method
         WHERE use_payment_terminal = 'credibanco'
           AND credibanco_terminal_id IS NULL
        """
    )
    remaining = cr.fetchone()[0]
    if remaining:
        raise Exception(
            "pos_api_credibanco 19.0.1.2.0: %s método(s) Credibanco quedaron sin "
            "datáfono tras la migración." % remaining
        )

    _logger.info(
        "pos_api_credibanco 19.0.1.2.0 post-migration: %s método(s) -> %s "
        "datáfono(s) (%s grupo(s) fusionados).",
        linked,
        created,
        merged,
    )
    _backfill_pendings(cr)


def _pick_source(rows):
    """Configuración del datáfono de un grupo (crédito y débito de una caja).

    En una caja hay un solo puente y escucha en 8080 (producción, 2026-12-17:
    todas las tiendas en localhost:8080, crédito y débito idénticos). Si los
    métodos del grupo difieren, manda el que ya apunta a 8080; si ninguno o
    varios, el de menor id. Lo descartado queda en el log para revisarlo.
    """
    on_default = [r for r in rows if r["port"] == DEFAULT_PORT]
    candidates = on_default or rows
    source = min(candidates, key=lambda r: r["method_id"])
    discarded = [
        r
        for r in rows
        if ((r["host"] or "").lower(), r["port"])
        != ((source["host"] or "").lower(), source["port"])
    ]
    if discarded:
        _logger.warning(
            "pos_api_credibanco 19.0.1.2.0: los métodos %s de la caja comparten "
            "la terminal %r con host/puerto distintos; el datáfono toma "
            "%s:%s del método %s y descarta %s.",
            sorted(r["method_id"] for r in rows),
            source["terminal_name"],
            source["host"],
            source["port"],
            source["method_id"],
            ", ".join(
                "%s:%s (método %s)" % (r["host"], r["port"], r["method_id"])
                for r in discarded
            ),
        )
    return source


def _backfill_pendings(cr):
    """Una venta pendiente por datáfono: dedupe y backfill de ``terminal_id``.

    Se ejecuta también cuando no hay métodos que enlazar, para que una
    re-ejecución siga dejando la tabla consistente. El NOT NULL de
    ``terminal_id`` no se pone aquí: el campo es ``required`` y Odoo lo aplica
    en ``finalize_constraints``, después de todas las post-migraciones (si al
    crear la columna había filas viejas, el primer intento falla en silencio y
    queda en cola).
    """
    # 1) Filas muertas: pendientes de métodos que ya no son Credibanco no se
    #    pueden conciliar (los RPC exigen use_payment_terminal = 'credibanco').
    cr.execute(
        """
        DELETE FROM pos_credibanco_pending p
         USING pos_payment_method pm
         WHERE pm.id = p.payment_method_id
           AND pm.use_payment_terminal IS DISTINCT FROM 'credibanco'
        RETURNING p.id, p.payment_method_id, p.order_uuid, p.amount, p.sent_at
        """
    )
    orphans = cr.fetchall()
    for row in orphans:
        _logger.warning(
            "pos_api_credibanco 19.0.1.2.0: venta pendiente %s eliminada: su "
            "método %s ya no es Credibanco (pedido %s, monto %s, enviada %s). "
            "Revise en el datáfono (F1 Consulta) si quedó aprobada.",
            *row,
        )

    # 2) Dedupe: mientras el datáfono esté ocupado no entra ningún cobro, así
    #    que solo puede haber una fila por terminal. Se queda la más reciente
    #    (sent_at, id), que es la que el POS está esperando.
    cr.execute(
        """
        WITH ranked AS (
            SELECT p.id,
                   row_number() OVER (
                       PARTITION BY COALESCE(
                           p.terminal_id,
                           pm.credibanco_terminal_id
                       )
                       ORDER BY p.sent_at DESC, p.id DESC
                   ) AS rn
              FROM pos_credibanco_pending p
              LEFT JOIN pos_payment_method pm
                     ON pm.id = p.payment_method_id
        )
        DELETE FROM pos_credibanco_pending p
         USING ranked r
         WHERE p.id = r.id
           AND r.rn > 1
        RETURNING p.id, p.payment_method_id, p.order_uuid, p.amount, p.sent_at
        """
    )
    duplicates = cr.fetchall()
    for row in duplicates:
        _logger.warning(
            "pos_api_credibanco 19.0.1.2.0: venta pendiente %s eliminada por "
            "duplicada en el mismo datáfono (método %s, pedido %s, monto %s, "
            "enviada %s); queda la más reciente. Revise en el datáfono "
            "(F1 Consulta) si quedó aprobada.",
            *row,
        )

    # 3) Backfill: cada pendiente queda sobre el datáfono de su método.
    cr.execute(
        """
        UPDATE pos_credibanco_pending p
           SET terminal_id = pm.credibanco_terminal_id
          FROM pos_payment_method pm
         WHERE p.terminal_id IS NULL
           AND pm.id = p.payment_method_id
           AND pm.credibanco_terminal_id IS NOT NULL
        """
    )
    backfilled = cr.rowcount

    cr.execute(
        """
        SELECT count(*), count(*) FILTER (WHERE terminal_id IS NULL)
          FROM pos_credibanco_pending
        """
    )
    total, missing = cr.fetchone()
    if missing:
        # No debería pasar: el paso 1 quita las de métodos no Credibanco y
        # migrate() aborta si algún método Credibanco queda sin datáfono.
        _logger.critical(
            "pos_api_credibanco 19.0.1.2.0: %s venta(s) pendiente(s) quedaron "
            "sin datáfono; Odoo no podrá poner NOT NULL en terminal_id.",
            missing,
        )
    _logger.info(
        "pos_api_credibanco 19.0.1.2.0 post-migration: pendientes -> %s fila(s) "
        "(%s huérfana(s) eliminada(s), %s duplicada(s), %s rellenada(s), "
        "%s sin datáfono).",
        total,
        len(orphans),
        len(duplicates),
        backfilled,
        missing,
    )
