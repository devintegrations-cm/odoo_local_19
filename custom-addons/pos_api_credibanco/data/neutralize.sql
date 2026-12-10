-- A neutralized database (Odoo.sh staging or development, `odoo-bin neutralize`) must never
-- charge on a real terminal. Without a terminal name the POS sends nothing
-- (credibanco_terminal.js, _configProblem), and a host that can never resolve (RFC 2606)
-- also keeps the browser away from the bridge.
UPDATE pos_payment_method
   SET pos_payment_terminal_name = NULL,
       pos_ip_host = 'neutralizado.invalid'
 WHERE use_payment_terminal = 'credibanco';
