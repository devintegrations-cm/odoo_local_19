{
    'name': 'POS API Credibanco',
    'version': '19.0.1.2.1',
    'summary': 'Integration of the payment terminal with the Credibanco API in the POS.',
    'description': '''
Credibanco Payment Terminal Integration
=======================================

Payment processing against a Credibanco terminal attached to the point of
sale:

* Card payment through the terminal over WebSocket.
* Transaction cancellation (registered as a compensating movement).
* Guided reconciliation for transactions left without a final response.
* Extra terminal information stored per payment, and manual completion by a
  POS manager.
''',
    'author': "Miguel Bolivar, Libertario Coffee Roasters",
    'website': "https://www.libertariocoffee.com",
    'category': 'Sales/Point of Sale',
    'depends': ['point_of_sale', 'mail'],
    'data': [
        'security/ir.model.access.csv',
        'security/pos_credibanco_terminal_security.xml',
        'views/pos_credibanco_terminal_views.xml',
        'views/pos_payment_method_credibanco_views.xml',
        'views/pos_payment_views_credibanco.xml',
        'views/pos_settings_credibanco.xml',
        'views/res_config_settings_views.xml',
        'wizard/credibanco_extra_info_wizard.xml',
    ],
    'images': [
        'static/description/01_metodo_pago.png',
        'static/description/02_validar_automatica.png',
        'static/description/03_tipo_de_pago.png',
        'static/description/04_valores_transaccion.png',
        'static/description/05_espera.png',
        'static/description/06_conciliacion.png',
        'static/description/07_conciliacion_aprobada.png',
        'static/description/08_pago_conciliado.png',
        'static/description/09_voucher_recibo.png',
        'static/description/10_datafono.png',
    ],
    'assets': {
        'point_of_sale._assets_pos': [
            # El cargador de módulos de Odoo resuelve los imports entre estos
            # archivos, así que el orden no es obligatorio: va de las utilidades
            # del protocolo a las pantallas, para leerlo en ese sentido.
            'pos_api_credibanco/static/src/app/utils/payment/credibanco_protocol.js',
            'pos_api_credibanco/static/src/app/utils/payment/credibanco_transport.js',
            'pos_api_credibanco/static/src/app/utils/payment/credibanco_integrity.js',
            'pos_api_credibanco/static/src/app/utils/payment/credibanco_reconcile.js',
            'pos_api_credibanco/static/src/app/screens/payment_screen/payment_lines/**',
            'pos_api_credibanco/static/src/app/components/popups/text_list_popup/text_list_popup.js',
            'pos_api_credibanco/static/src/app/components/popups/text_list_popup/text_list_popup.xml',
            'pos_api_credibanco/static/src/app/components/popups/credibanco_reconcile_popup/credibanco_reconcile_popup.js',
            'pos_api_credibanco/static/src/app/components/popups/credibanco_reconcile_popup/credibanco_reconcile_popup.xml',
            'pos_api_credibanco/static/src/app/utils/payment/credibanco_terminal.js',
            'pos_api_credibanco/static/src/app/screens/payment_screen/payment_screen.js',
            'pos_api_credibanco/static/src/app/services/pos_store_credibanco.js',
            'pos_api_credibanco/static/src/app/screens/receipt_screen/order_receipt_credibanco.js',
            'pos_api_credibanco/static/src/app/screens/receipt_screen/order_receipt_credibanco.xml',
            'pos_api_credibanco/static/src/app/components/popups/closing_popup/close_pos_popup_credibanco.js',
            'pos_api_credibanco/static/src/css/notification_override.css',
            'pos_api_credibanco/static/src/css/text_list_popup.css',
            'pos_api_credibanco/static/src/css/order_receipt_credibanco.css',
        ],
        # Hoot: se ejecutan desde /web/tests en el navegador. El código del
        # módulo ya entra por point_of_sale._assets_pos (via assets_prod del
        # setup); acá solo va la suite.
        'web.assets_unit_tests': [
            'pos_api_credibanco/static/tests/**/*',
        ],
    },
    'license': 'LGPL-3',
    'installable': True,
    'application': False,
}
