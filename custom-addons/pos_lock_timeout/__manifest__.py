{
    'name': 'POS - Tiempo de bloqueo',
    'version': '19.0.1.0.0',
    'category': 'Sales/Point of Sale',
    'summary': 'Configura, por punto de venta, cuántos minutos de inactividad esperan antes de bloquear el POS y pedir el PIN.',
    'author': 'Miguel Bolivar, Libertario Coffee',
    'website': 'https://libertariocoffee.com',
    'license': 'LGPL-3',
    'depends': ['point_of_sale'],
    'data': [
        'data/ir_config_parameter.xml',
        'views/res_config_settings_views.xml',
    ],
    'assets': {
        'point_of_sale._assets_pos': [
            'pos_lock_timeout/static/src/app/services/pos_store.js',
        ],
    },
    'installable': True,
    'application': False,
    'auto_install': False,
}
