==================
POS API Credibanco
==================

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

Cobra con el **datáfono Credibanco DX4000** desde la pantalla de pago del Punto de Venta, con el
protocolo **TEF 1.26 por TCP/IP** certificado por Credibanco (IMPLEMTEF-39420). El cajero toca el
método Credibanco, elige pago total o parcial, confirma el resumen de valores y el cliente paga en
el datáfono con tarjeta, QR o BRE-B. Si el datáfono aprueba, la línea queda pagada con el monto que
cobró, el número de aprobación, la franquicia y el desglose de la respuesta.

El navegador de la caja no habla con el datáfono directamente: lo hace a través de un **puente
WebSocket** (contenedor ``websocket-api-credibanco``) que corre en el PC de la caja. El puente lleva
el cliente TEF de Credibanco, que escucha en el puerto ``8013``; el datáfono se conecta a ese puerto
cuando empieza la operación.

El módulo está diseñado para que **ningún cobro quede en un estado dudoso**:

- **Venta pendiente en el servidor.** Antes de enviar la trama, la venta queda registrada como
  pendiente en Odoo. Solo una respuesta definitiva la libera: aprobada, o rechazada por el datáfono
  (02, 05, 06, 09 a 12, 15). Mientras exista, ese datáfono no acepta otro cobro, el pedido no se
  puede borrar y la caja no se puede cerrar.
- **Recuperación guiada.** Si la respuesta no es definitiva (03, 13, 99, código desconocido,
  respuesta ilegible, conexión cortada o tiempo agotado), el POS pide consultar la venta en el
  datáfono con **F1 Consulta** y registrar lo que muestra. Cada recuperación manual queda sellada en
  el servidor con quién, cuándo, qué cajero y qué nota.
- **Recuperación automática (función 00)**, opcional y apagada por defecto. Encendida, el POS pide
  primero la última transacción al datáfono y solo la registra si coincide en monto, caja y
  transacción; si no, abre la misma recuperación guiada.
- **Anulación** de un pago aprobado antes de validar el pedido (F6 Anulación en el datáfono), que
  queda como una **línea de pago negativa**. Los pagos BRE-B no se pueden anular.
- **Trazabilidad**: cada pago guarda la respuesta completa del datáfono, la franquicia y los datos
  enviados (caja, transacción y cajero) para poder anularlo o recuperarlo.

Se integra con el marco de terminales de pago de Odoo 19 (``use_payment_terminal = 'credibanco'``),
que es el que evita dos pagos electrónicos a la vez y maneja los estados de la línea.

**Table of contents**

.. contents::
   :local:

Installation
============

Dependencias
------------

- ``point_of_sale`` (Odoo Community). No hay dependencias de Python adicionales.
- ``pos_voucher_num`` es **opcional**: si está instalado, el número de aprobación se copia también a
  su campo ``voucher_num``.
- **Puente WebSocket** ``websocket-api-credibanco`` (repositorio ``api_credibanco``, imagen
  ``soportedevlibertario/api_credibanco`` con una versión fija, p. ej. ``dic_2026``, nunca ``latest``),
  con el cliente TEF 1.26 de Credibanco. Uno por caja, en el PC de la caja. Publica el WebSocket en
  el puerto ``8080`` (ruta ``/ws``) y el cliente TEF escucha al datáfono en el puerto TCP ``8013``. Odoo no
  lo instala ni lo arranca.
- **Datáfono Credibanco DX4000** en la red local de la tienda, con conexión a internet.

Pasos de instalación
--------------------

- **Guía paso a paso**: ``INSTALACION.md`` del repositorio ``api_credibanco`` (red, Docker,
  ``tcpIp.ini``, datáfono, Odoo, prueba de aceptación y problemas frecuentes). Lo que sigue es el
  resumen.
- **PC de la caja**: IP fija o reserva DHCP. Instalar Docker y levantar el puente con su
  ``stack.yml``: el ``8013`` queda abierto en la red local para el datáfono y el ``8080`` solo en
  ``127.0.0.1`` (con ``PUENTE_WS_IP=0.0.0.0`` si el POS se abre desde otro equipo).
- **``tcpIp.ini`` del puente** (de cada tienda, en la carpeta del PC junto a ``stack.yml``, que lo monta
  en el contenedor; no va en la imagen): ``IP_DATAF_<IP del datáfono> = <nombre>`` y
  ``PORT_<nombre> = 8013``. El cliente TEF reconoce cada datáfono por su IP de origen: si cambia, se
  corrige el archivo y se reinicia el puente.
- **Datáfono**: IP fija o reserva DHCP. En el menú técnico, opción 3: *IP host caja* = IP del PC de
  la caja y puerto ``8013``.
- **Regla**: un puente por caja y un datáfono por puente.
- **Odoo**: instalar o actualizar el módulo, configurar el método de pago y el punto de venta (ver
  *Configuración*) y **volver a entrar al POS** para que cargue los archivos y datos nuevos.

Migración
---------

- **Desde Odoo 17** (``migrations/19.0.1.0.0/pre-migration.py``): los métodos con la casilla
  ``enable_pos_credibanco`` pasan a ``use_payment_terminal = 'credibanco'`` e *Integración = Terminal*.
  Solo toca los que no tenían otra terminal; se puede ejecutar más de una vez. Nombre, host y puerto
  conservan su nombre técnico; un método migrado sin esos datos no se puede guardar hasta
  completarlos. El renombre ``vaucher_num`` → ``voucher_num`` lo hace ``pos_voucher_num``.
- **19.0.1.0.5** (``post-migration.py``): espera de respuesta de 120 s o menos → 150 s.
- **19.0.1.1.0** (``post-migration.py``): espera de respuesta por debajo de 160 s → 160 s; un valor
  mayor elegido a mano se respeta. El modelo ``pos.credibanco.pending`` y los campos de conciliación
  y franquicia se crean vacíos.
- **19.0.1.2.0** (``post-migration.py``): crea los **datáfonos** (``pos.credibanco.terminal``) con la
  configuración de los métodos Credibanco y enlaza cada método con el suyo. El datáfono es el
  equipo de **una caja**: los métodos de la misma caja con el mismo nombre de terminal (crédito y
  débito) quedan en un solo datáfono; cajas distintas nunca se fusionan, aunque repitan el nombre.
  Si los métodos de un grupo difieren en host o puerto, el datáfono toma la configuración del que
  está en ``8080`` (si ninguno o varios, la del de menor id) y el log avisa lo descartado. Un método
  sin nombre de terminal (neutralizado) o sin caja tiene su propio datáfono. La espera queda en
  160 s como mínimo y la recuperación automática encendida solo si todos los métodos del grupo la
  tenían. La venta pendiente pasa a ser una por datáfono: las que sobran o son de métodos que ya no
  son Credibanco se borran con un aviso en el log por cada una (revisar F1 Consulta). Se puede
  ejecutar más de una vez. Las columnas viejas del método quedan en la base sin uso, como
  respaldo.

Configuration
=============

Datáfono
--------

Cada datáfono físico es un registro en *Punto de venta › Configuración › Datáfonos Credibanco*. Se
puede editar **con la caja abierta**: el cambio se aplica en el siguiente cobro, sin cerrar la
sesión ni recargar el POS. Cada cambio queda en el historial del datáfono, con quién y cuándo.

.. figure:: ../static/description/10_datafono.png
   :alt: Datáfono Credibanco: conexión editable con la caja abierta e historial de cambios

   Datáfono Credibanco: conexión editable con la caja abierta e historial de cambios

1. **Nombre**: descriptivo, para reconocer el equipo (p. ej. «Zona G · Caja 1»).
2. **Nombre de la terminal**: el nombre que el puente asocia a la IP del datáfono en ``tcpIp.ini``
   (``IP_DATAF_<IP del datáfono> = <nombre>``). Máximo 12 caracteres y sin «_». Vacío, el POS no envía
   nada: la neutralización de staging lo vacía a propósito para que una base de pruebas no llegue a
   un datáfono real.
3. **Host del puente**: IP o nombre del PC donde corre el puente, tal como lo ve el navegador de la
   caja (``localhost`` si el POS se abre en el mismo PC). Esa IP debe ser fija o tener una reserva DHCP.
   **Puerto**: el del WebSocket del puente, ``8080``.
4. **Espera de respuesta (s)**: ``160`` por defecto, mínimo ``160``. Debe cubrir lo que el cliente TEF
   puede esperar al datáfono (``SHORT_TIMEOUT`` + ``LONG_TIMEOUT`` de ``tef.ini``) para que el primero en
   rendirse sea el datáfono y el cajero vea su respuesta.
   **Recuperación automática (función 00)**: dejarla **apagada** hasta que Credibanco confirme que
   el DX4000 responde la recuperación por TCP/IP. En las pruebas respondió ``03`` sin datos.
5. **Activo**: archivar un datáfono que se retira. Un datáfono archivado no recibe **ventas
   nuevas** (lo rechaza el servidor, aunque la caja tenga la configuración vieja en memoria) y el
   POS lo dice. La anulación, la cancelación y la recuperación de cobros ya hechos en ese datáfono
   siguen permitidas, para que archivarlo no deje un cobro sin salida.

Solo los responsables del POS editan datáfonos; los cajeros no.

Método de pago
--------------

Ir a *Punto de venta › Configuración › Métodos de pago* y abrir el método que cobra con el datáfono.
El método no se puede editar con una sesión de caja abierta (regla del núcleo de Odoo): elegir el
datáfono con las sesiones cerradas. Lo demás se corrige después en el datáfono, con la caja abierta.

.. figure:: ../static/description/01_metodo_pago.png
   :alt: Método de pago: el datáfono que usa y sus datos en solo lectura

   Método de pago: el datáfono que usa y sus datos en solo lectura

1. **Integración** = *Terminal* e **Integrar con** = *Credibanco*. *Integrar con* solo aparece con
   un diario de banco. Al elegir Credibanco aparece el bloque **Datáfono Credibanco**.
2. **Datáfono**: el equipo con el que cobra el método. Crédito y débito de una caja pueden usar el
   **mismo** datáfono; en ese caso comparten la venta pendiente: mientras una venta espera respuesta,
   el equipo no acepta otra de ninguno de los dos métodos.
3. Debajo se ven, en solo lectura, el nombre de la terminal, el host, el puerto, la espera y la
   recuperación del datáfono elegido.

Además: el **Diario** debe ser de banco y el método debe estar en los **Puntos de venta** que lo usan.

Punto de venta
--------------

En *Punto de venta › Configuración › Ajustes*, elegir el punto de venta y **apagar «Validar órdenes
de forma automática»**. Así el pedido no se valida solo después del cobro y el cajero puede anular
un pago aprobado desde la línea y cobrar por otro medio antes de pulsar *Validar*.

.. figure:: ../static/description/02_validar_automatica.png
   :alt: Ajustes del punto de venta: validación automática apagada

   Ajustes del punto de venta: validación automática apagada

Voucher en el recibo
--------------------

En *Punto de venta › Configuración › Ajustes*, sección **Facturas y recibos**, la casilla **Voucher
Credibanco en el recibo** (apagada por defecto) imprime debajo de cada pago con tarjeta los datos
del voucher: franquicia, últimos 4, aprobación, recibo, RRN, fecha y, en crédito, las cuotas.
Apagada, el recibo conserva el tipo de pago (*Tarjeta crédito*, *Tarjeta débito*) y el monto, y el
voucher se entrega impreso por el datáfono o por SMS; activarla en las tiendas que lo quieran en
el recibo. Como todos los
ajustes del POS, se aplica al abrir la siguiente sesión de caja.

.. figure:: ../static/description/09_voucher_recibo.png
   :alt: Ajustes del punto de venta: voucher Credibanco en el recibo

   Ajustes del punto de venta: voucher Credibanco en el recibo

Lo que no se configura
----------------------

- **Número de caja** (posición 42): se compone al cobrar como *id de la sesión* + *id del cajero*,
  igual que en la integración certificada de Odoo 17. Si pasa de 10 caracteres el cobro se rechaza
  con un mensaje; nunca se recorta.
- **Número de transacción** (posición 53): *sesión* + *número del pedido* + *posición de la línea
  de pago*, acotado a los últimos 10 caracteres.
- **Cajero** (posición 83): el primer nombre del cajero conectado, recortado a 12 caracteres.
- **Impuestos**: se clasifican por el nombre de su **grupo**. Los que empiezan por ``IVA`` van a la
  posición 41 y los que empiezan por ``INC`` o ``Impoconsumo`` (el IAC) a la 82. Si el pedido tiene
  impuestos pero ninguno es de esos grupos, el cobro se rechaza con el nombre de los grupos.
- **Propina**: se toma del producto de propina del punto de venta y viaja en la posición 81.
- **Campo 80** (base de devolución de IVA): va siempre en ``0``, como pide la especificación 1.26.

Los cambios del **datáfono** se aplican en el siguiente cobro. Los del **método de pago** y los
**ajustes del punto de venta** se ven después de volver a entrar a la sesión.

Usage
=====

Cobro con el datáfono
---------------------

En la pantalla de pago, tocar el método Credibanco y elegir el **tipo de pago**:

- **Pago total**: cobra el saldo del pedido.
- **Pago parcial**: pide el monto. No acepta 0 ni más que el saldo; un parcial igual al saldo es
  un pago total.

.. figure:: ../static/description/03_tipo_de_pago.png
   :alt: Tipo de pago: total por el saldo o parcial

   Tipo de pago: total por el saldo o parcial

Antes de enviar, el POS muestra **Valores de la transacción** (TOTAL, IVA, IAC, PROPINA y A COBRAR
EN EL DATÁFONO), como exige la certificación. **Enviar al datáfono** manda la trama; **Cancelar** no
envía nada y deja la línea con el botón **Enviar a Datafono** para reintentar o eliminarla.

.. figure:: ../static/description/04_valores_transaccion.png
   :alt: Resumen de valores antes de enviar al datáfono

   Resumen de valores antes de enviar al datáfono

Mientras el cliente paga, la pantalla queda bloqueada y el aviso muestra los valores enviados y la
**cuenta regresiva** hasta la espera configurada. En el datáfono: botón verde, y el cliente paga con
tarjeta o escaneando el QR.

.. figure:: ../static/description/05_espera.png
   :alt: Aviso de espera con la cuenta regresiva

   Aviso de espera con la cuenta regresiva

Según la respuesta:

- **Aprobada (00)**: la línea queda pagada con el monto que cobró el datáfono (posición 40), el
  número de aprobación y la franquicia. Una notificación confirma la aprobación. El pedido se valida
  con *Validar* (la validación automática está apagada, ver *Configuración*).
- **Rechazo definitivo** (02, 05, 06, 09 a 12, 15): se muestra el motivo, la línea queda en
  *Transacción cancelada* y se puede reenviar o eliminar. No queda venta pendiente.
- **Sin respuesta final** (03, 13, 99, código desconocido, respuesta ilegible, conexión cortada o
  tiempo agotado): la venta **puede estar aprobada** en el datáfono. Se abre la recuperación guiada.

**Propina**: si el pedido tiene propina, viaja aparte en la posición 81 y el TOTAL (40) es el monto
de la línea menos esa propina, así que el datáfono cobra exactamente el monto de la línea. En un
pago parcial la propina se prorratea por la parte del pedido que cubre el cobro.

Recuperar una venta sin respuesta
---------------------------------

En el POS se habla de **recuperar** la venta, no de conciliarla: en contabilidad conciliar es
cuadrar el banco contra los libros, que es otra cosa.

Cuando una venta queda sin respuesta final, el diálogo muestra el monto, la caja (42), la
transacción (53) y la hora del envío. En el datáfono, pulsar **F1 Consulta** y elegir lo que
muestra:

.. figure:: ../static/description/06_conciliacion.png
   :alt: Recuperación guiada: lo que muestra F1 Consulta

   Recuperación guiada: lo que muestra F1 Consulta

- **La compra aparece APROBADA**: digitar la **autorización** (6 letras o números), el **recibo**
  (hasta 6 dígitos) y el **monto** tal como los muestra el datáfono. El monto debe coincidir con el
  enviado. La línea queda pagada con origen *Recuperación manual*.
- **No aparece, o aparece rechazada**: pide confirmar y deja la línea para reintentar el cobro.
- **Aparece una ANULACIÓN u otra operación**: no cambia nada; la venta sigue pendiente y hay que
  avisar a IT.
- **Cerrar**: deja la venta pendiente. La línea muestra **Recuperar venta** para retomarla.

.. figure:: ../static/description/07_conciliacion_aprobada.png
   :alt: Recuperación de una compra aprobada

   Recuperación de una compra aprobada

Mientras la venta esté pendiente:

- Ese datáfono no acepta otro cobro, tampoco desde otra pestaña ni otro pedido («Venta pendiente en
  el datáfono»). Si el pedido de la pendiente ya no está en esa caja y pasó la espera, el aviso
  indica consultar F1: si aparece aprobada se registra con **Recuperar venta** (ver abajo); si no
  aparece, **Verifiqué F1: liberar**. Cada liberación queda en el log del servidor.
- No se puede validar el pedido, borrarlo ni cerrar la caja.
- Eliminar la línea pide **Verifiqué que no fue aprobada: eliminar**, y libera la pendiente.
- Si el POS se recarga, la recuperación se vuelve a abrir sola al arrancar.

Con la **Recuperación automática (función 00)** encendida en el datáfono, el POS intenta primero un
solo pedido de la última transacción. La registra con origen *Datáfono* y la nota «Recuperada
del datáfono (función 00)» solo si responde 00 con el mismo monto y, si vienen, la misma caja y
transacción. Con cualquier otra respuesta abre la recuperación guiada.

Recuperar una venta cuyo pedido se perdió
~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~

Si el POS se apagó con una venta en el aire y su pedido no volvió (se abrió en otro equipo, se
limpió el navegador o se eliminó el pedido), la venta sigue registrada en el servidor como
pendiente del datáfono. Para llevarla al pedido del cliente:

1. Armar el pedido y tocar el método Credibanco. En **Tipo de pago** elegir **Recuperar venta**.
   No se envía nada al datáfono.
2. El diálogo muestra la venta pendiente: monto, método con que se envió, caja (42), transacción
   (53) y hora. En el datáfono, pulsar **F1 Consulta**.
3. **La compra aparece APROBADA**: digitar autorización, recibo y monto. El pago queda en este
   pedido con el **método con que se envió** (crédito o débito, lo que va a la DIAN), el voucher y
   la nota «Recuperada en otro pedido (F1 Consulta)»; el datáfono queda libre.
   **No aparece**: el datáfono queda libre y se cobra normalmente.

El POS no deja recuperar si el datáfono no tiene una venta pendiente (no se registra un pago con
tarjeta sin prueba de que salió al datáfono), si la venta es tan reciente que puede seguir en curso,
si su pedido sigue en la caja con el pago pendiente (se recupera allá, con **Recuperar venta** en
la línea), o si el monto supera el saldo del pedido. Y una venta ya recuperada o liberada no se
puede registrar otra vez como aprobada desde su pedido viejo, si este reaparece.

Anular un pago aprobado
-----------------------

Antes de validar el pedido, la **X** de una línea Credibanco aprobada (o *Revertir*) pide
confirmación y envía la anulación con los datos guardados de esa venta. En el datáfono: **F6
Anulación**, clave del datáfono y la tarjeta del cliente o el QR con la misma app con la que pagó.
Si el datáfono aprueba, se agrega una **línea negativa** por el mismo monto y el pedido vuelve a
tener saldo pendiente: se cobra por otro medio o se cancela. La línea de anulación no se puede
borrar.

Los pagos **BRE-B** no se pueden anular desde el POS: el adquirente rechaza la anulación. Si la
anulación queda sin respuesta final, se recupera igual que una venta, comparando autorización y
recibo con los del pago original.

Información del pago en el backend
----------------------------------

En *Punto de venta › Órdenes › Pagos*, la ficha de un pago Credibanco muestra el número de
aprobación, la franquicia y el desglose de la respuesta del datáfono, y el grupo **Recuperación de
venta**: el **Origen del resultado**, *Datáfono* (su respuesta) o *Recuperación manual* (F1
Consulta), quién la recuperó, el cajero responsable, cuándo y la nota. El filtro **Recuperadas
manualmente** de la lista de pagos sirve para
revisarlos. Un responsable del POS puede agregar un concepto al desglose con **Agregar
información**.

Del número de la tarjeta solo se guardan los **últimos 4 dígitos**. El BIN y la fecha de vencimiento
que trae la respuesta no se guardan en el pago ni en el desglose (checklist de Credibanco).

Recibo del pedido
-----------------

Un pago Credibanco aparece en el recibo con el tipo de pago que entiende el cliente, según el tipo de
cuenta que devuelve el datáfono: **Tarjeta crédito**, **Tarjeta débito**, **Transferencia BRE-B** o,
sin ese dato, **Pago con tarjeta**; no con el nombre interno del método. Una anulación dice, por
ejemplo, «Anulación tarjeta débito».

Si el punto de venta lo tiene activado (ver *Configuración*), debajo del pago y antes del pie va el
voucher en letra pequeña y en dos columnas, solo con lo que sirve para un reclamo: franquicia,
últimos 4, aprobación, recibo, RRN, fecha y hora y, en crédito, las cuotas. No se imprimen el código
ni la dirección del comercio, la terminal ni el IVA del pago (ya está en la factura). Un pago
recuperado a mano muestra la aprobación y el recibo digitados.

.. figure:: ../static/description/08_pago_conciliado.png
   :alt: Ficha del pago: respuesta del datáfono y recuperación

   Ficha del pago: respuesta del datáfono y recuperación

Si un datáfono falla con la caja abierta
----------------------------------------

Si cambió la IP del PC del puente, el puerto o el nombre de la terminal, no hace falta cerrar la
caja: un responsable abre *Punto de venta › Configuración › Datáfonos Credibanco*, corrige el
datáfono y guarda. El **siguiente cobro** (o anulación) ya sale con el dato nuevo, sin recargar el
POS. Un cobro que ya estaba esperando respuesta termina con la configuración con la que salió.

Si lo que cambió fue la IP del **datáfono**, se corrige en el ``tcpIp.ini`` del puente y se reinicia
el puente (``docker compose restart``); tampoco obliga a cerrar la caja.

Solución de problemas
---------------------

- **«Error en la petición al datafono» en todos los cobros.** El navegador no llega al puente.
  Revisar que el puente esté corriendo, que *Host del puente* y *Puerto* del datáfono apunten a ese
  PC y que el *Nombre de la terminal* exista en su ``tcpIp.ini``. Se corrige en *Datáfonos Credibanco*
  sin cerrar la caja. El POS usa siempre ``ws://``: si se abre por
  https, el navegador de la caja debe permitir contenido inseguro hacia el puente.
- **El datáfono nunca toma la venta y responde 05.** El datáfono no llega al puente: revisar en su
  menú técnico (opción 3) la *IP host caja* (la del PC) y el puerto ``8013``, y que la IP del datáfono
  coincida con la de ``tcpIp.ini``.
- **«Falta el nombre de la terminal».** El datáfono del método no tiene *Nombre de la terminal*; el
  POS no envió nada. Completarlo en *Datáfonos Credibanco* y volver a cobrar, con la caja abierta. En
  staging es lo esperado: la neutralización lo vacía.
- **«Datáfono archivado».** El datáfono del método está archivado: no recibe ventas nuevas, pero
  sí anulaciones de lo ya cobrado. Reactivarlo en *Datáfonos Credibanco* (filtro *Archivados*) o
  asignar otro al método con la caja cerrada.
- **«Falta configurar el datáfono del método».** El método no tiene datáfono asignado; el POS no
  envió nada. Asignarlo en el método de pago con la caja cerrada o cobrar con otro medio.
- **«Venta pendiente en el datáfono».** Hay una venta sin respuesta en ese datáfono. Recuperarla
  desde su pedido con *Recuperar venta*; si su pedido ya no está, con *Tipo de pago › Recuperar
  venta* en el pedido del cliente.
- **«El número de caja excede el protocolo».** La sesión y el cajero forman un número de más de 10
  caracteres. No se puede cobrar con el datáfono en esa sesión; avisar a IT.
- **«Impuestos no reconocidos».** Algún producto tiene impuestos de un grupo que no empieza por
  ``IVA``, ``INC`` ni ``Impoconsumo``. Corregir el grupo del impuesto en contabilidad.
- **«Falta el cajero» o «Sesión no disponible».** Iniciar sesión con un empleado o recargar el POS.
- **«No se puede cerrar la caja».** Hay pedidos sin validar con pagos de datáfono: validarlos o
  anular los pagos.
- La consola del navegador (F12) indica las respuestas descartadas («respuesta de otra transacción
  ignorada», con lo esperado y lo recibido en 42/53) sin datos de la tarjeta.

Known issues / Roadmap
======================

Limitaciones conocidas
----------------------

- **Recuperación automática (función 00) sin habilitar.** El DX4000 respondió ``03`` sin datos a la
  recuperación por TCP/IP. El check queda apagado hasta que Credibanco confirme si el DX4000 la
  responde y con qué campos. El puente ya arma la respuesta con ``OUTPUT_FIELDS_00`` de
  ``functionsFields.ini`` (imagen ``dic_2026``); con una versión anterior del puente, la respuesta de la
  función 00 llega con las posiciones corridas.
- **Anular solo antes de validar.** La anulación se hace desde la pantalla de pago, antes de pulsar
  *Validar*. Los reembolsos no pasan por el datáfono (el monto a pagar sería ≤ 0). Mejora futura:
  anular desde *Reembolso* enviando la anulación del pago original, el mismo día y antes del cierre
  del datáfono.
- **BRE-B no se anula.** El adquirente rechaza la anulación de un pago BRE-B (``02`` / ``XX``), así que
  el POS no la envía.
- **BRE-B en el ambiente de pruebas.** El 11-12-2026 todas las compras BRE-B del ambiente de pruebas
  fueron rechazadas por el autorizador, con el campo 80 en 0, en el total o en la compra neta. Está
  consultado con Credibanco; el módulo sigue enviando el 80 en 0 como pide la especificación.
- **Recarga con un pedido abierto.** Una conciliación ya se reenvía al servidor con el pedido, así
  que no reaparece al recargar. Quedan sin reproducir dos casos vistos con el servidor de Odoo
  detenido: un pedido de mesa creado sin conexión que no apareció tras recargar, y una línea
  Credibanco que desapareció después de conciliar «No aparece». En ninguno se cobró en el datáfono.
- **``sendPaymentCancel``** armaría una anulación sin referencia del datáfono. Solo la llama el núcleo
  y con la pantalla bloqueada durante la espera no hay forma de llegar a ella; queda por decidir si
  se bloquea.
- **``ws://`` siempre, como en 17.** El puente no tiene TLS. Si el POS se abre por https, el navegador
  de la tienda debe permitir ``ws://`` hacia el PC de la caja.
- **Puente sin autenticación.** Desde la imagen ``dic_2026`` el ``8080`` se publica solo en
  ``127.0.0.1``; si el POS se abre desde otro equipo (``PUENTE_WS_IP=0.0.0.0``) queda abierto en la red
  local sin autenticación.
- **Un puente por caja.** El puente reenvía cada respuesta a todas las conexiones abiertas; el POS
  descarta las que no coinciden en caja (42) y transacción (53), pero dos cajas sobre el mismo
  puente pueden obligarse a conciliar.
- **Impuestos mixtos.** Si el pedido tiene al menos un impuesto IVA, INC o Impoconsumo, los de otros
  grupos no se informan y el cobro sigue, como en 17.
- **Interfaz.** Algunos títulos del método de pago siguen en inglés. Los mensajes del POS están en
  español en el código, sin traducción.
- **Columnas viejas del método.** Tras la migración a 19.0.1.2.0, ``pos_payment_terminal_name``,
  ``pos_ip_host``, ``pos_websocket_port`` y ``credibanco_timeout`` quedan en la tabla
  ``pos_payment_method`` sin uso, como respaldo. Borrarlas en una versión posterior.
- **Nombre de terminal repetido.** No hay restricción de unicidad por compañía: en staging hay dos
  datáfonos ``datafzg`` (crédito en 8081, débito en 8080) que la migración deja separados. Unirlos a
  mano y, con los datos limpios, evaluar la restricción.

Componentes
-----------

- ``models/pos_credibanco_terminal.py``: el datáfono (``pos.credibanco.terminal``): nombre de la
  terminal, host, puerto, espera, recuperación automática, validaciones e historial. Editable con
  la caja abierta.
- ``models/pos_payment_methods.py``: terminal ``credibanco`` en la selección del núcleo, datáfono del
  método y sus campos ``related``, carga al POS, mapa de impuestos por grupo y RPC de la venta
  pendiente (``credibanco_set_pending``, ``credibanco_clear_pending``, ``credibanco_get_pending``, que
  también devuelve la configuración vigente del datáfono).
- ``models/pos_credibanco_pending.py``: venta pendiente (``pos.credibanco.pending``, una por
  datáfono). La escriben los RPC con ``sudo`` y bloqueo de fila; el POS solo la lee.
- ``models/pos_payment.py``: campos ``credibanco_*`` del pago (aprobación, franquicia, respuesta, venta
  pendiente, 42/53/83 enviados, anulación, conciliación) y el sello
  ``credibanco_stamp_reconciliation``.
- ``models/pos_payment_credibanco.py`` y ``static/data/fields_credibanco.json``: desglose de la
  respuesta y etiquetas de cada posición.
- ``wizard/``: *Agregar información*, solo para responsables del POS.
- ``views/``: datáfono (lista, formulario e historial), bloque del método de pago, menú *Datáfonos
  Credibanco*, grupos «Información del
  datáfono» y «Recuperación de venta» del pago, columna de franquicia y filtro «Recuperadas manualmente».
- ``static/src/app/utils/payment/credibanco_protocol.js``: tramas 01/02/00, LRC, lectura de
  respuestas, lista de rechazos definitivos, ``answerMatches`` y mensajes por código. Sin
  dependencias de Odoo.
- ``static/src/app/utils/payment/credibanco_transport.js``: WebSocket con espera, una petición a la
  vez y correlación de respuestas.
- ``static/src/app/utils/payment/credibanco_terminal.js``: la terminal (``PaymentInterface``): venta,
  resumen, aviso de espera, anulación con línea negativa, bloqueo por venta pendiente y recuperación
  automática.
- ``static/src/app/utils/payment/credibanco_reconcile.js`` y
  ``components/popups/credibanco_reconcile_popup/``: conciliación guiada de ventas y anulaciones.
- ``static/src/app/utils/payment/credibanco_integrity.js``: qué pedido tiene un pago Credibanco sin
  resolver.
- ``static/src/app/services/pos_store_credibanco.js``: impide borrar esos pedidos y abre la
  conciliación al arrancar el POS.
- ``static/src/app/components/popups/closing_popup/``: impide cerrar la caja con esos pedidos.
- ``static/src/app/screens/payment_screen/``: tipo de pago, bloqueos de borrado y de *Forzar
  terminación*, y botones *Enviar a Datafono* / *Recuperar venta*.
- ``migrations/``: 19.0.1.0.0 (desde 17), 19.0.1.0.5 y 19.0.1.1.0 (espera de respuesta) y
  19.0.1.2.0 (datáfonos).
- ``data/neutralize.sql``: en una base neutralizada, datáfonos sin nombre de terminal y con un host que
  no resuelve (también las columnas viejas si la base aún no migró).
- ``tools/credibanco_fake_terminal.py``: simulador de datáfono para desarrollo (`--outcome approved |
  rejected | no-answer | pending | recover | bre-b | unknown-code | empty-answer | bad-lrc`,
  ``--selftest``). Odoo no lo carga.
- ``doc/historial_17/``: notas de la migración 16 → 17.

Notas para mantenimiento
------------------------

- **La trama es la certificada.** Venta ``01,40,41,80,42,53,81,82,83,84``, anulación
  ``02,42,43,53,83,0,0`` y recuperación ``00,``, con LRC en hexadecimal en mayúscula. No reordenar ni
  rellenar campos: el puente los ajusta a su longitud (``fields.ini``) y un valor que no cabe se
  rechaza con mensaje.
- **La venta pendiente solo se libera con una respuesta definitiva** (00 o la lista blanca 02, 05,
  06, 09–12, 15). Toda otra respuesta va a la conciliación. No liberar con respuestas que no dicen
  nada de la venta: es lo que permitía cobrar dos veces.
- **La conciliación siempre sincroniza el pedido** (``stampReconciliation`` → ``syncAllOrders``): al
  recargar, Odoo 19 reemplaza los pedidos ya sincronizados por la copia del servidor, y un cambio
  que solo vive en el navegador se pierde.
- **``answerMatches``** es la única regla para aceptar o descartar una respuesta. No comparar el
  cajero (83).
- **``sendPaymentReversal`` devuelve ``false`` a propósito**: con ``true`` el núcleo dejaría la línea en 0
  con estado *reversed*; con ``false`` queda el ``+X`` original y la línea ``-X`` de la anulación.
- **Overrides a vigilar** en cada actualización del núcleo: ``PaymentScreen.addNewPaymentLine``,
  ``deletePaymentLine``, ``sendForceDone``, ``PosStore._onBeforeDeleteOrder``,
  ``afterProcessServerData``, ``ClosePosPopup.closeSession`` y la plantilla
  ``point_of_sale.PaymentScreenPaymentLines``.
- **Tests.** ``tests/test_pos_payment_method.py`` (configuración, venta pendiente con sesión abierta,
  sello de conciliación, migración, neutralización, impuestos),
  ``tests/test_credibanco_terminal.py`` (datáfono, edición con la caja abierta, venta pendiente por
  datáfono, migración 19.0.1.2.0) —78 pruebas en total— y 86 pruebas Hoot en
  ``static/tests/unit/`` (tramas reales byte a byte, conciliación, terminal, recarga):
  ``/web/tests?filter=pos_api_credibanco``.

Changelog
=========

19.0.1.2.1
----------

- **Recuperar venta desde «Tipo de pago».** Una venta que quedó en el aire cuando el POS se apagó y
  cuyo pedido no volvió (otro equipo, navegador limpio, pedido eliminado) se registra en el pedido
  del cliente con F1 Consulta, con el método con que se envió (crédito o débito). Exige una venta
  pendiente en el servidor, que no esté en curso, que su pedido no siga en la caja con el pago
  pendiente y que el monto no supere el saldo. Antes el POS solo decía «avise al administrador».
- **Una venta liberada o recuperada no se registra dos veces.** La recuperación desde el pedido
  viejo, si este reaparece, ya no acepta «APROBADA» cuando el servidor confirma que esa venta se
  liberó o se recuperó en otro pedido.
- **«Recuperar», no «Conciliar»**, en el POS y en el backend: en contabilidad conciliar significa
  otra cosa. Botón *Recuperar venta*; en el pago, *Origen del resultado* (*Datáfono* o
  *Recuperación manual*), *Recuperada por/el*, *Nota de recuperación* y filtro *Recuperadas
  manualmente*. Solo cambian etiquetas: campos y valores guardados siguen iguales, sin migración.
- El aviso de venta pendiente ya no dice «espere unos minutos» cuando la venta lleva más que la
  espera del datáfono.

19.0.1.2.0
----------

- **Datáfono como registro propio** (*Punto de venta › Configuración › Datáfonos Credibanco*):
  nombre de la terminal, host y puerto del puente, espera y recuperación automática. Se edita **con
  la caja abierta** y el POS lo aplica en el siguiente cobro, anulación o recuperación, sin recargar:
  el núcleo no deja editar un método de pago con sesiones abiertas, y un datáfono que fallaba
  obligaba a cerrar la caja. Cambios con historial (quién y cuándo).
- El método de pago elige su **Datáfono**; los cinco campos de antes quedan en solo lectura con los
  mismos nombres técnicos (lo que carga el POS no cambia).
- **Crédito y débito pueden compartir datáfono.** La venta pendiente es **una por datáfono**, no por
  método: una venta por débito sin respuesta bloquea también el crédito del mismo equipo, en el
  servidor y en la pestaña sin conexión.
- Un datáfono archivado no recibe ventas nuevas (lo rechaza el servidor) y el POS lo informa; la
  anulación, la cancelación y la recuperación de cobros ya hechos siguen permitidas.
- Un método sin datáfono asignado avisa «Falta configurar el datáfono del método» en lugar de «No
  se pudo verificar el datáfono».
- Migración: un datáfono por caja y nombre de terminal a partir de los métodos existentes; cajas
  distintas no se fusionan aunque repitan nombre, y ante puertos distintos en la misma caja manda
  ``8080`` (ver *Instalación › Migración*). Las ventas pendientes que se descartan quedan en el log
  una por una. Neutralización sobre la tabla nueva, válida antes y después de migrar.

19.0.1.1.1
----------

Ajustes pedidos por el checklist de certificación de Credibanco (IMP318-FT007, módulo 3).

- **Datos de la tarjeta**: el pago ya no guarda el BIN (75) ni la fecha de vencimiento (76) de la
  respuesta del datáfono, ni en la respuesta guardada ni en el desglose; se conservan los últimos 4
  (54). Lo hace el servidor al crear o actualizar el pago (cubre una caja con el JavaScript anterior)
  y también la línea del POS. Los pagos anteriores no se modifican.
- **Etiqueta del 76**: «Fecha de vencimiento de la tarjeta» (decía «Hora de la transacción»).
- **Recibo**: el pago Credibanco se titula por el **tipo de cuenta** (50): *Tarjeta crédito*,
  *Tarjeta débito* o *Transferencia BRE-B*, en lugar del nombre interno del método. El voucher sale
  debajo de su línea y antes del pie, en dos columnas y letra pequeña, solo con franquicia, últimos 4,
  aprobación, recibo, RRN, fecha y, en crédito, cuotas. Antes era texto plano centrado después del
  pie, con comercio, dirección, terminal e IVA.
- **Ajuste nuevo** *Voucher Credibanco en el recibo* (Ajustes › Facturas y recibos, por punto de
  venta, apagado por defecto) para las tiendas que entregan el voucher del datáfono o por SMS.

19.0.1.1.0
----------

Recertificación con Credibanco para el datáfono **DX4000** (TEF 1.26 por TCP/IP, IMPLEMTEF-39420),
probada con el equipo real el 10 y 11-12-2026.

- **Trama 1.26**: venta con el campo 80 en 0, anulación con los campos 87/88 en ``0``, LRC en
  mayúscula. Lista blanca de rechazos definitivos (02, 05, 06, 09–12, 15); todo lo demás es
  incierto.
- **Venta pendiente en el servidor** (``pos.credibanco.pending``): se registra antes de enviar,
  bloquea un segundo cobro en el mismo datáfono (también desde otra pestaña o sin servidor), el
  borrado del pedido y el cierre de caja.
- **Conciliación guiada con F1 Consulta** en lugar de la recuperación con la función 00, que el
  DX4000 no responde con datos. Sello en el servidor de quién, cuándo, qué cajero y qué nota.
- **Recuperación automática (función 00)** opcional, apagada por defecto, con la conciliación
  guiada como respaldo.
- **Recarga del POS**: la conciliación se reenvía al servidor con el pedido; antes reaparecía porque
  Odoo 19 reemplaza los pedidos sincronizados por la copia del servidor.
- **Flujo de caja de la certificación**: tipo de pago total/parcial, resumen «Valores de la
  transacción», aviso de espera con los valores y cuenta regresiva, aprobación como notificación,
  confirmación antes de anular, textos del DX4000 (F6 Anulación sin la clave en pantalla).
- **BRE-B**: franquicia guardada en el pago; la anulación de un pago BRE-B se bloquea.
- **Espera** de 160 s por defecto y mínimo 160 s; la migración sube los valores menores.
- Nombre de terminal de máximo 12 caracteres sin «_»; cajero (83) recortado a 12; «Host del
  puente» en lugar de «Host del datáfono».
- Se eliminó la reserva de números de transacción por método (código sin uso).
- Pruebas Hoot del JS del POS y simulador con los escenarios del DX4000.

19.0.1.0.5
----------

Specialized no registra aprobaciones del datáfono desde el pase a 19 (25-11-2026) mientras Zona G sí.
La causa exacta en la tienda está por confirmar (``auditoria/stg19/credibanco_prod19.sh``), pero la
revisión 17 → 19 encontró que 19 agregó pasos que podían descartar en silencio una respuesta real del
datáfono, dejar una venta en un estado que permitía cobrar dos veces o romper el cobro con el tiempo.
17 tomaba el primer mensaje del puente como respuesta y no tenía estos pasos.

- **Correlación de respuestas.** Se descarta una respuesta cuya caja (**42**) o transacción (**53**)
  (en la anulación, el recibo **43**) contradice la solicitud, y una **aprobación** de venta que no
  trae ninguna de las dos igual (la recuperación o anulación aprobada de otra caja en un puente
  compartido ya no se toma como propia). Espacios, ceros a la izquierda y posiciones vacías no son
  diferencia. Ya no se compara el **cajero (83)**: es un nombre y el datáfono puede devolverlo con las
  tildes cambiadas o en mayúsculas (o con ceros, si el ``fields.ini`` del puente lo declara numérico).
- **La venta queda pendiente desde antes de enviarla** y solo se libera con una respuesta
  definitiva: aprobada, rechazada por el datáfono o su puente (02, 05, 06, 09–12), o si la trama no
  salió. Una recarga de la página a mitad del cobro, la falta de respuesta, una respuesta ilegible
  (el v1 manda ``""`` cuando su cliente TEF no imprime ``Response:``) o el código 99 (lo mismo en el v2)
  dejan la venta en «Recuperar venta», con el aviso de 17 al instante («Error en la petición al
  datafono.») en vez de esperar al vencimiento.
- **La recuperación solo cierra la venta con 00 (aprobada) o 02 (rechazada).** Cualquier otra
  respuesta cuenta como intento y la deja recuperable; antes un error del puente la liberaba y el
  siguiente clic cobraba de nuevo. Como en 17, que solo salía de la recuperación con una aprobación.
- **Recuperación al abrir la pantalla de pago:** la venta recuperada queda ``done``. Antes quedaba en
  ``retry``: el núcleo la quitaba al validar y el botón volvía a cobrar.
- **Anulación sin respuesta definitiva** (sin respuesta, ilegible, 99): se ofrece recuperarla en vez
  de olvidarla.
- **Host y puerto por defecto de 17** (``localhost``, ``8080``) si el método los tiene vacíos. El
  **nombre de la terminal no tiene valor por defecto** (17 usaba ``dataf001``): vacío, el POS avisa
  «Falta el nombre de la terminal» y no envía nada, porque la higiene de staging y la neutralización
  lo vacían para que una base de pruebas no llegue a un datáfono real. Nuevo ``data/neutralize.sql``
  (Odoo.sh lo aplica a staging): sin nombre y con un host que no resuelve.
- **Espera de respuesta 150 s** (antes 100 s): el puente puede tardar ``SHORT_TIMEOUT`` (30 s) +
  ``LONG_TIMEOUT`` (90 s) + el arranque de su cliente TEF. La migración sube a 150 s los métodos con
  120 s o menos; un valor mayor elegido a mano se respeta.
- **Número de transacción (53) acotado a 10 caracteres.** El contador de pedidos del navegador en
  19 no se reinicia por sesión (en 17 sí): con más de 9.999 pedidos en un equipo, `sesión + pedido +
  línea` pasaba de 10 caracteres y todo cobro se rechazaba por dígitos. Se conservan los últimos
  dígitos del contador; por debajo de ese tamaño el valor es el mismo de antes.
- **Desglose y voucher también cuando la respuesta llega por ``write``** (pedido de restaurante o
  línea reintentada ya sincronizada). No duplica filas ni pisa las agregadas a mano.
- Diagnóstico en la consola del navegador (sin datos de tarjeta): respuestas de otra transacción
  ignoradas (esperado y recibido en 42/53), respuestas ilegibles y segundos esperados cuando el
  datáfono no contesta.

19.0.1.0.4
----------

- Un cobro Credibanco aprobado ya no valida la orden solo aunque la caja tenga *Validar órdenes de
  forma automática*: el cajero pulsa «Validar», como en 17 (visto con datáfono real en staging, Zona G).
  Deja además la oportunidad de anular desde la pantalla de pago.

19.0.1.0.3
----------

Paridad con los flujos y avisos de 17 (producción, ``origin/main``), pedidos por Credibanco:

- **Tipo de pago:** «Pago Total» / «Pago Parcial»; el parcial se digita y debe ser mayor que 0 y
  menor que el saldo («Error parametrizando los datos de pago.»).
- **Avisos durante la transacción** con la pantalla bloqueada: «Oprima el boton verde en el
  datafono…» en la venta y «… TECLA 6 -> CLAVE 3141» en la anulación.
- **Diálogos de resultado de 17:** «Transacción aprobada.», «Transacción recuperada.», «Cancelada.»,
  «Error en la petición al datafono.», y los textos de rechazo por código (02, 05, 06, 99, genérico).
- **Anulación con la X** de la línea aprobada (además de *Reverse*); una anulación con 03 se
  recupera como una venta. La venta anulada ya no ofrece X ni *Reverse*.
- **Número de transacción (53)** como en 17: sesión + pedido + línea. **Cajero (83)** de más de 12
  caracteres es error, como en 17. Errores de dígitos e impuestos con los textos de 17.
- **Número de autorización** (posición 1) en la línea de pago (``voucher_num``), como en 17.
- **``ws://`` siempre**, como en 17 (antes ``wss://`` con el POS en https).
- Sin conexión con el puente no queda venta pendiente; si la trama salió y no hubo respuesta, sí.

19.0.1.0.2
----------

- Corregido: **Agregar información** en la ficha del pago no abría y mostraba «¡Vaya! Ocurrió un
  error» (``TypeError: _field_options() takes 0 positional arguments but 1 was given``). En la
  migración, la lista de conceptos del asistente pasó de calcularse una vez al cargar el módulo
  (``selection=cargar_opciones()``) a una función (``selection=_field_options``). Odoo 19 llama a esa
  función pasándole el modelo como argumento, y la función no lo aceptaba. Ahora recibe el modelo y
  lo ignora. Sin este arreglo no hay forma de completar a mano el desglose de un voucher, cosa que
  en 17 sí se podía (evidencia CRE4 de QA en staging). No cambia el cobro con el datáfono.
- Tests de regresión: el asistente ofrece los conceptos del datáfono y agrega la fila al pago.

19.0.1.0.1
----------

- Propina prorrateada en pagos parciales: posición 40 + 81 = monto de la línea, como en 17.
- La posición 84 vuelve a ``0`` (trama certificada de 17).
- Monto aprobado = posición 40; la 80 es *Compra Neta*, no propina.
- Código 13 (tiempo agotado del datáfono) deja la venta pendiente de recuperar en vez de permitir
  otro cobro.
- El grupo *Impoconsumo* (impuesto 61, el IAC de 17) se clasifica como IAC.

19.0.1.0.0
----------

- Migración a Odoo 19.

Credits
=======

Authors
-------

- Miguel Bolivar
- Libertario Coffee Roasters

Contributors
------------

- Libertario Coffee Roasters
- danilosantoslibertario (desarrollo original en Odoo 16/17)
