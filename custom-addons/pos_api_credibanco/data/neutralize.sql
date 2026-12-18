-- A neutralized database (Odoo.sh staging or development, `odoo-bin neutralize`) must never
-- charge on a real terminal. Without a terminal name the POS sends nothing
-- (credibanco_terminal.js, _configProblem), and a host that can never resolve (RFC 2606)
-- also keeps the browser away from the bridge.
--
-- 19.0.1.2.0: la configuración vive en pos_credibanco_terminal. Odoo.sh puede neutralizar
-- con el código nuevo una copia de producción que todavía no se actualizó (sin la tabla
-- nueva) o una ya migrada (con las columnas viejas huérfanas): se neutraliza lo que exista,
-- en cualquiera de los dos órdenes, y nunca falla por una tabla o columna ausente.
DO $$
BEGIN
    IF to_regclass('pos_credibanco_terminal') IS NOT NULL THEN
        UPDATE pos_credibanco_terminal
           SET terminal_name = NULL,
               host = 'neutralizado.invalid';
    END IF;
    IF EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_name = 'pos_payment_method' AND column_name = 'pos_ip_host'
    ) THEN
        UPDATE pos_payment_method
           SET pos_payment_terminal_name = NULL,
               pos_ip_host = 'neutralizado.invalid'
         WHERE use_payment_terminal = 'credibanco';
    END IF;
END $$;
