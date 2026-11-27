==============================
POS - Configuración de comanda
==============================

..
   !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!
   !! Generado a partir de los fragmentos de readme/      !!
   !! Los cambios se sobrescriben: editar readme/*.md     !!
   !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!

.. |badge1| image:: https://img.shields.io/badge/maturity-Beta-yellow.png
    :target: https://odoo-community.org/page/development-status
    :alt: Beta
.. |badge2| image:: https://img.shields.io/badge/licence-LGPL--3-blue.png
    :target: http://www.gnu.org/licenses/lgpl-3.0-standalone.html
    :alt: License: LGPL-3

|badge1| |badge2|

Ajusta, **por punto de venta**, la comanda que el POS imprime en las impresoras de preparación
(cocina, barra). Es la plantilla ``point_of_sale.OrderChangeReceipt``, la misma que heredan
``pos_restaurant`` y ``pos_self_order``.

En Odoo 19 la comanda trae unos 96 px en blanco arriba (``pt-5 mt-5``) y 48 px abajo (``pb-5``) que en
Odoo 17 no existían y desperdician papel térmico. Además, en español (``es_419``) Odoo imprime
«Ordenar», «Por:» y «(DUPLICAR)». El módulo:

- **Quita ese espaciado** y lo deja configurable (0 a 100 px arriba y abajo; 0 por defecto).
- Permite **ocultar la línea del empleado** («Atendido por: …»).
- Permite **ocultar el número de pedido** («Pedido # N»). La referencia grande, que en restaurante
  lleva el **piso y la mesa**, se imprime siempre.
- Imprime las **etiquetas en español**: *Pedido*, *Atendido por:*, *NOTA INTERNA*,
  *NOTA DEL CLIENTE*, *(DUPLICADO !)*. Desmarcado, vuelve el texto de Odoo con su traducción.
- En restaurante, la referencia de la mesa sale **«Terraza - 5»** en lugar de «Terraza - T 5»:
se quita la «T» y el número se sigue imprimiendo grande. Las mesas combinadas salen «1 & 2»,
y los pedidos sin mesa (venta directa, autoservicio) no cambian.

Al ocultar el empleado o el número de pedido, el piso y la mesa siguen impresos:

.. figure:: ../static/description/03_comanda_opciones.png
   :alt: Comanda real con «Mostrar número de pedido» y «Mostrar empleado» desmarcados

   Comanda real con «Mostrar número de pedido» y «Mostrar empleado» desmarcados

Con **Etiquetas en español** desmarcado vuelve el texto de Odoo en el idioma del usuario:

.. figure:: ../static/description/04_comanda_etiquetas_core.png
   :alt: Comanda real con «Etiquetas en español» desmarcado

   Comanda real con «Etiquetas en español» desmarcado

El espacio superior e inferior se suma al papel impreso, sin cambiar el contenido:

.. figure:: ../static/description/05_comanda_espaciado.png
   :alt: Mismo pedido con espacio 0/0 y con 30/30 px

   Mismo pedido con espacio 0/0 y con 30/30 px

Known issues / Roadmap
======================

- «Guest: N» (comensales, de ``pos_restaurant``) es texto fijo en inglés del core y no se traduce;
  el módulo no lo toca.
- La comanda solo de notas no lleva la marca de duplicado al reimprimirse: así lo hace el core.
- El nombre del pedido (campo *Nombre* de *Órdenes*, búsqueda del selector) y el marcador
  ``{order_name}`` de ``pos_ticket_customization`` siguen saliendo «T 5»: vienen de ``getName()`` y el
  módulo no lo cambia.

Credits
=======

Authors
-------

- Miguel Bolivar
- Libertario Coffee

Contributors
------------

- Miguel Bolivar
- Desarrollo Libertario \<<regionalit@libertariocoffee.com>\>
