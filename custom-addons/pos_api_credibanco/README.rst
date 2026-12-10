==================
POS API Credibanco
==================

..
   !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!
   !! Generado por .claude/scripts/gen_readme.py          !!
   !! Los cambios se sobrescriben: editar readme/*.md     !!
   !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!

.. |badge1| image:: https://img.shields.io/badge/maturity-Beta-yellow.png
    :target: https://odoo-community.org/page/development-status
    :alt: Beta
.. |badge2| image:: https://img.shields.io/badge/licence-LGPL--3-blue.png
    :target: http://www.gnu.org/licenses/lgpl-3.0-standalone.html
    :alt: License: LGPL-3

|badge1| |badge2|

Cobra con el **datáfono Credibanco** desde la pantalla de pago del Punto de Venta. El cajero agrega
el método de pago Credibanco, revisa el monto y pulsa **Enviar a Datafono**: el POS arma la trama
del protocolo Credibanco (total, IVA, IAC, propina, caja, número de transacción y cajero), la envía
al datáfono y, si el cliente aprueba, deja la línea pagada con el monto que realmente cobró el
terminal y su número de aprobación.

El navegador de la caja no habla con el datáfono directamente: lo hace a través de un **servicio
puente WebSocket** que corre en el equipo de la caja (contenedor ``websocket-api-credibanco``), y ese
puente habla por TCP/IP con el datáfono.

Además del cobro, el módulo cubre lo que pasa cuando algo sale mal:

- **Venta sin respuesta**: si el datáfono no contesta o devuelve "sin respuesta final", la venta
  queda marcada como pendiente y el POS obliga a **recuperarla** antes de cobrar de nuevo, para no
  cobrar dos veces.
- **Anulación**: un pago aprobado se puede anular desde la misma pantalla de pago; la anulación se
  registra como una **línea de pago negativa**, igual que en Odoo 17.
- **Trazabilidad**: cada pago guarda la respuesta completa del datáfono y la muestra en la ficha
  del pago como un desglose legible (franquicia, recibo, terminal, cuotas...).

Se integra con el marco de terminales de pago del núcleo de Odoo 19
(``use_payment_terminal = 'credibanco'``), que es el que evita dos pagos electrónicos a la vez y
maneja los estados de la línea.

**Table of contents**

.. contents::
   :local:

Installation
============

Dependencias
------------

- ``point_of_sale`` (Odoo Community). No hay dependencias de Python adicionales.
- ``pos_voucher_num`` es **opcional**: si está instalado, el número de aprobación se copia también a
  su campo ``voucher_num``. En Odoo 17 era una dependencia obligatoria; en 19 la integración es por
  valor y este módulo se instala sin él.
- **Servicio puente WebSocket** ``websocket-api-credibanco`` (imagen Docker
  ``soportedevlibertario/api_credibanco``), instalado en el equipo de cada caja. Expone el WebSocket
  en el puerto ``8080`` (ruta ``/ws``) y escucha al datáfono en el puerto TCP ``8013``. Su código y su
  guía de instalación están en ``api_credibanco-main/`` dentro de este módulo; Odoo no lo instala ni
  lo arranca.
- **Datáfono Credibanco** en la misma red que la caja, configurado desde su menú técnico con la IP y
  el puerto del equipo de la caja. La integración se desarrolló con un Ingenico Lane/3000.

Pasos de instalación
--------------------

- En el equipo de la caja: instalar Docker y levantar el puente con el ``stack.yml`` de
  ``api_credibanco-main/`` (ver su ``README.md``). En ``resource/tcpIp.ini`` del puente se asocia la IP de
  cada datáfono con el **nombre de terminal** (por ejemplo ``dataf001``) que luego se configura en
  Odoo.
- En Odoo: instalar el módulo desde *Aplicaciones*. Crea el modelo del desglose
  (``pos.payment.credibanco``), el asistente de carga manual, los campos de ``pos.payment`` y
  ``pos.payment.method``, y el menú *Credibanco Settings*.
- Configurar el método de pago (ver *Configuración*) y **volver a entrar al POS** desde el backend
  para que cargue los archivos y los datos nuevos.

Migración desde Odoo 17
-----------------------

- En 17 la terminal se activaba con la casilla ``enable_pos_credibanco`` del método de pago. El script
  ``migrations/19.0.1.0.0/pre-migration.py`` pasa esos métodos a ``use_payment_terminal = 'credibanco'``
  e ``Integración = Terminal``. Solo toca los métodos que tenían la casilla marcada y que no tenían
  otra terminal asignada, así que se puede ejecutar más de una vez. Si la columna vieja no existe
  (instalación nueva), no hace nada.
- Nombre, host y puerto del datáfono conservan el mismo nombre técnico que en 17
  (``pos_payment_terminal_name``, ``pos_ip_host``, ``pos_websocket_port``) y no necesitan script. El script
  **no rellena** los valores que en 17 se asumían cuando estaban vacíos (``dataf001``, ``localhost``,
  ``8080``): un método migrado sin esos datos no se puede guardar hasta completarlos.
- **Número de voucher**: el código de 19 escribe en ``voucher_num`` (en 17 el campo se llamaba
  ``vaucher_num``). El renombre de la columna y de los datos lo hace ``pos_voucher_num`` en su
  migración ``19.0.1.1.0``; este módulo no migra datos de voucher.
- Los ajustes de *Payment Terminals* de 17 (``module_pos_credibanco`` en Ajustes) no se portaron.

Configuration
=============

Ir a *Punto de venta › Configuración › Credibanco Settings* (solo lo ven los responsables del POS).
La lista muestra **todos** los métodos de pago con su terminal, nombre, host y puerto; no permite
crear ni borrar. Abrir el método que va a cobrar con el datáfono.

.. figure:: ../static/description/01_credibanco_settings.png
   :alt: Punto de venta › Configuración › Credibanco Settings: lista de métodos y su terminal

   Punto de venta › Configuración › Credibanco Settings: lista de métodos y su terminal

En el formulario del método de pago (es el mismo de *Configuración › Métodos de pago*):

.. figure:: ../static/description/02_metodo_pago.png
   :alt: Método de pago: integración con Credibanco y bloque Datáfono Credibanco

   Método de pago: integración con Credibanco y bloque Datáfono Credibanco

- **Integración** = *Terminal* y luego **Integrar con** = *Credibanco*. Obligatorios. *Integrar
  con* solo aparece con la integración en *Terminal* y un diario que no sea de efectivo. Al elegir
  Credibanco aparece el bloque **Datáfono Credibanco**.
- **Nombre de la terminal** (``pos_payment_terminal_name``). Obligatorio. Es el prefijo que lleva
  cada trama y debe coincidir con el nombre que el puente asocia a la IP del datáfono en ``tcpIp.ini``
  (por ejemplo ``dataf001``). Sin él el POS no envía nada y avisa «Falta el nombre de la terminal» (17
  usaba ``dataf001`` por defecto; 19 no, porque la higiene de staging y la neutralización lo vacían a
  propósito para que una base de pruebas no llegue a un datáfono real).
- **Host del datáfono** (``pos_ip_host``). Obligatorio al guardar el método. Pese al nombre, es la IP
  o el nombre del **equipo donde corre el puente**, tal como lo ve el navegador de la caja: el
  navegador se conecta directo a ``ws://<host>:<puerto>/ws`` (siempre ``ws://``, como en 17). Vacío en un
  método traído de 17, el POS usa ``localhost``, como 17.
- **Puerto** (``pos_websocket_port``). Obligatorio; ``8080`` por defecto, que es el puerto del puente.
- **Espera de respuesta (s)** (``credibanco_timeout``). Opcional; ``150`` por defecto (la migración a
  19.0.1.0.5 sube a 150 los métodos con 120 o menos). Pasado ese tiempo sin respuesta, la
  venta queda pendiente de recuperar. Debe ser mayor que lo que puede esperar el propio puente
  (``SHORT_TIMEOUT`` 30 s + ``LONG_TIMEOUT`` 90 s en ``tef.ini``, más el arranque de su cliente TEF), para
  que el primero en rendirse sea el datáfono y el cajero vea su error.
- **Diario**: uno de banco. Un método de efectivo no puede ser terminal Credibanco.
- **Punto de venta**: agregar el método a los puntos de venta que lo usan.

Lo que **no** se configura:

- **Número de caja** (posición 42 de la trama). Se compone al cobrar como *id de la sesión* + *id
  del cajero*, sin separador, igual que en la integración certificada de Odoo 17. Si supera los 10
  caracteres del protocolo, el cobro se rechaza con un mensaje; nunca se recorta.
- **Números de transacción** (posición 53). Salen de una secuencia por método de pago
  (``pos_api_credibanco.trx.<id>``) que se crea sola al primer cobro. El POS reserva bloques de 25
  para poder seguir cobrando si pierde el servidor.
- **Impuestos**. El servidor clasifica los impuestos de venta por el nombre de su **grupo**: los que
  empiezan por ``IVA`` van a la posición 41 y los que empiezan por ``INC`` o ``Impoconsumo`` (el "IAC"
  del datáfono) a la 82. En la base de Libertario eso reproduce lo que enviaba Odoo 17: IVA 19 % y
  5 % en la 41 e *Impoconsumo 8%* en la 82. Las retenciones y los impuestos negativos no viajan. Si
  el pedido tiene impuestos pero ninguno es IVA, INC ni Impoconsumo, el cobro se rechaza con el
  nombre de los grupos encontrados.
- **Propina**. Se toma del producto de propina del punto de venta (*Ajustes › Propinas*).

Los cambios se ven en el POS después de volver a entrar a la sesión.

Usage
=====

Cobro con el datáfono
---------------------

En la pantalla de pago, tocar el método Credibanco. Se crea una línea por el saldo pendiente con el
estado *Solicitud de pago pendiente*. **Agregar la línea no envía nada**: el monto se puede ajustar
con el teclado (pago parcial) antes de enviar.

.. figure:: ../static/description/03_pantalla_pago.png
   :alt: Pantalla de pago con la línea Credibanco lista para enviar

   Pantalla de pago con la línea Credibanco lista para enviar

Al pulsar **Enviar a Datafono**:

- El POS calcula los valores y abre **Valores de la transacción** con TOTAL, IVA, IAC y PROPINA.
  *Cancelar* no envía nada; *Continuar* envía la venta al datáfono.
- El cliente pasa la tarjeta y aprueba en el datáfono. Mientras tanto la línea muestra *Solicitud
  enviada*.
- Si el datáfono aprueba, la línea queda pagada con el **monto que cobró el terminal** (posición 40
  de la respuesta, como en Odoo 17), el número de aprobación y el identificador de la
  transacción. En el recibo sale *Aprob.:* seguido del número de aprobación. Si con eso el pedido queda pagado y el punto de
  venta tiene activo *Validar órdenes de forma automática* (opción estándar de *Ajustes*, activa por defecto), el
  pedido se valida solo.
- Si el datáfono rechaza, se muestra el motivo según su código (02 rechazada, 05 problema de
  comunicación, 06 error de trama, 09 a 12 errores de formato, 99 puerto ocupado). La línea queda
  en *Transacción cancelada* y se puede volver a enviar. El código 13 (tiempo agotado en el
  datáfono) no es un rechazo: la venta queda pendiente de recuperar, como se explica abajo.

**Propina**: si el pedido tiene propina (producto de propina del POS), viaja aparte en la posición
81 y el TOTAL (40) es el monto de la línea menos esa propina, así que el datáfono cobra exactamente
el monto de la línea. En un pago parcial la propina se prorratea por la parte del pedido que cubre
el cobro (pedido de 110.000 con 10.000 de propina, dos pagos de 55.000: cada uno envía 50.000 + 5.000).
El pago que cubre el pedido completo lleva la propina completa. Igual que en Odoo 17.

Venta sin respuesta y recuperación
----------------------------------

Si el datáfono no contesta dentro de la espera configurada, se corta la conexión o responde con el
código 03 (sin respuesta final) o 13 (tiempo agotado), la venta **puede haber quedado aprobada** en el terminal. Por eso:

- El POS guarda en la línea la venta enviada. Sin respuesta, avisa *Sin respuesta del datáfono*;
  con el código 03 abre directamente el diálogo **Recuperar** (en el datáfono: TECLA 3 y luego
  TECLA 9). *Más tarde* deja la venta pendiente.
- El botón de la línea cambia a **Recuperar venta**: pulsarlo consulta la venta pendiente, **nunca
  envía una venta nueva**.
- Si la página se recarga, al volver a la pantalla de pago se ofrece recuperar la venta pendiente.
- No se puede **validar** el pedido mientras haya una venta pendiente.
- Borrar esa línea pide confirmar que en el datáfono se verificó que la venta **no** fue aprobada.
- Después de tres intentos sin respuesta final, el POS pide consultar el datáfono y avisar a un
  responsable antes de cobrar de nuevo.

El botón estándar *Forzar terminación* sigue visible en algunos estados, pero con Credibanco no marca el
pago: muestra *No se puede forzar el pago* y pide usar la recuperación.

Cancelar una venta en curso
---------------------------

Quitar la línea (×) mientras la venta está enviada manda al datáfono una **anulación** con los
datos de esa venta. Si el datáfono no la confirma, la línea sigue pendiente y el aviso pide usar
*Recuperar* antes de continuar.

Anular un pago aprobado
-----------------------

Mientras el pedido sigue en la pantalla de pago, una línea Credibanco aprobada muestra el botón
estándar **Revertir**. Con Credibanco no deja la línea en cero: si el datáfono aprueba la anulación,
se agrega una **línea negativa** por el mismo monto (con propina incluida) y la línea original
queda como estaba, ya sin botón de revertir. El pedido vuelve a quedar con saldo pendiente: hay que
cobrarlo de otra forma o cancelarlo.

La línea de anulación **no se puede borrar**: ya existe una devolución en el datáfono y borrarla
dejaría la venta pagada en Odoo.

Información del pago en el backend
----------------------------------

En *Punto de venta › Órdenes › Pagos*, la ficha de un pago Credibanco muestra el **número de
aprobación** y el desglose de la respuesta del datáfono. Un responsable del POS puede agregar un
concepto a mano con **Agregar información**.

.. figure:: ../static/description/04_informacion_pago.png
   :alt: Ficha del pago: número de aprobación y desglose de la respuesta del datáfono

   Ficha del pago: número de aprobación y desglose de la respuesta del datáfono

Solución de problemas
---------------------

- **"Error en la petición al datafono" en todos los cobros.** El navegador no llega al puente, o el
  puente contestó vacío. Revisar que el puente esté corriendo, que *Host del datáfono* y *Puerto*
  apunten a ese equipo y que el *Nombre de la terminal* exista en su ``tcpIp.ini`` (el puente v1
  contesta vacío a una terminal que no conoce). El POS usa siempre ``ws://``: si se abre por
  **https**, el navegador de la caja debe permitir contenido inseguro hacia el puente, como en 17.
  La consola del navegador (F12) dice cuál fue: «respuesta ilegible del puente», «el datáfono no
  respondió a esta transacción» (con los segundos esperados) o «respuesta de otra transacción
  ignorada».
- **"Falta el nombre de la terminal".** El método de pago no tiene *Nombre de la terminal*; el POS
  no envió nada. Llenarlo en *Credibanco Settings* y volver a entrar a la caja. En staging es lo
  esperado: la neutralización lo vacía.
- **"Recuperar venta" después de "Error en la petición al datafono".** La trama salió y el puente no
  dio una respuesta que diga qué pasó (o se recargó la página durante el cobro). Recuperar (en el
  datáfono, TECLA 3 y luego TECLA 9); si nunca confirma, eliminar la línea solo después de verificar
  en el datáfono que la venta no se aprobó.
- **"Error en la trama." o "Campo no corresponde".** La respuesta no se pudo leer o un valor no
  cumple el formato del datáfono. Revisar que el *Nombre de la terminal* coincida con ``tcpIp.ini`` y
  avisar a IT.
- **"El número de caja excede el protocolo".** La sesión y el cajero forman un número de más de 10
  caracteres. No se puede cobrar con el datáfono en esa sesión; avisar a IT.
- **"Impuestos no reconocidos".** Algún producto tiene impuestos de un grupo que no empieza por
  ``IVA``, ``INC`` ni ``Impoconsumo``. Corregir el grupo del impuesto en contabilidad.
- **"Sin números de transacción disponibles".** Se agotó el bloque reservado y no hay conexión con
  el servidor. Esperar a recuperar la conexión; no se repiten números.
- **"Falta el cajero"** o **"Sesión no disponible".** Iniciar sesión con un empleado o recargar el
  POS.
- **El método no aparece en el POS o no abre el datáfono.** Verificar que el método esté asignado
  al punto de venta, con *Integrar con = Credibanco*, y volver a entrar a la sesión.

Known issues / Roadmap
======================

Limitaciones conocidas
----------------------

- **Validación con el datáfono real pendiente.** La base local tiene ventas aprobadas por un
  datáfono (respuestas completas con franquicia, recibo y terminal), pero la anulación, la
  recuperación y el cobro con propina no están validados de punta a punta con el terminal. Hay que
  probarlos en cada tienda antes de habilitar el método.
- **Propina cobrada.** El monto de la línea aprobada es la posición 40, como en Odoo 17 (que sumaba
  la 81, ausente en la respuesta de compra). La 80 es *Compra Neta*, no la propina, y en los pagos
  Credibanco de producción siempre vale 0. Falta confirmar con un voucher real que la 40 de la
  respuesta incluye la propina enviada en la 81.
- **``ws://`` siempre, como en 17.** El puente v1 no tiene TLS. Si el POS se abre por https (Odoo.sh),
  el navegador de la tienda debe permitir ``ws://`` hacia la IP del puente, igual que en 17.
- **Anular solo antes de validar.** La anulación se dispara con la X de la línea aprobada (como en
  17) o con *Reverse*, y solo en la pantalla de pago, antes de pulsar «Validar» (desde 19.0.1.0.4 un
  cobro Credibanco no valida la orden solo, aunque la caja tenga *Validar órdenes de forma
  automática*). Los pedidos de reembolso tampoco pasan por el datáfono ("El monto a pagar no puede ser igual o
  menor a 0.").
- **Clave de supervisor en pantalla.** El aviso de anulación muestra «TECLA 6 -> CLAVE 3141», igual
  que 17 (decisión del usuario, 2026-11-23): la clave queda en el código y a la vista del cajero.
- **Recuperación.** Textos de 17, pero con «Más tarde» y hasta 3 intentos (decisión del usuario,
  2026-11-23); en 17 no se podía posponer. Solo una aprobación (00) o un rechazo (02) cierran la
  venta; cualquier otra respuesta cuenta como intento y la deja recuperable. Si el datáfono nunca
  confirma, el cajero puede eliminar la línea declarando que verificó en el datáfono que no se aprobó.
- **Respuestas compartidas.** El puente reenvía cada respuesta a todas las conexiones abiertas. El
  POS descarta una respuesta de venta si su caja (42) o su número de transacción (53) contradicen lo
  enviado, y una aprobación de venta que no trae ninguna de las dos igual; en la anulación de un
  pago aprobado, si su recibo (43) no coincide. Ceros a la izquierda, espacios y posiciones vacías no
  cuentan (19.0.1.0.5). El cajero (83) no se compara. Las respuestas de recuperación y de anulación
  de una venta en curso no traen esas referencias en el v1 y se aceptan tal cual; un mensaje
  ilegible de otra caja corta la espera, pero la venta queda recuperable. Dos cajas sobre el mismo
  puente pueden obligarse así a recuperar; lo seguro es un puente por datáfono.
- **Formato del puente en cada tienda.** Si un puente v1 corre con un ``functionsFields.ini``
  distinto del suyo, sus claves fijas quedan corridas y la posición «53» trae otro dato: el POS
  descartaría las aprobaciones y la consola diría «respuesta de otra transacción ignorada» con lo
  esperado y lo recibido. En 17 no se notaba porque solo se leían 0, 1 y 40. Las 67 924 respuestas de
  17 tienen la 53 bien; revisar la consola si una tienda deja de aprobar.
- **Dos puentes en producción.** El v1 (``api_credibanco:latest``, el de 17) devuelve en la compra 42,
  53 y 83 y reenvía ``""`` cuando su cliente TEF no imprime ``Response:``; el v2 (``:v2``, julio 2026)
  arma la respuesta con su ``functionsFields.ini``, no devuelve 53 ni 83 y responde ``{"0":"99"}`` cuando
  falla. El POS acepta los dos formatos; conviene saber cuál corre en cada tienda (ver
  ``auditoria/stg19/credibanco_prod19.sh``).
- **Puente sin autenticación** en la red local, y escribe en su salida estándar lo que recibe y lo
  que responde el datáfono (incluidos datos de la tarjeta).
- **Impuestos mixtos.** Si el pedido tiene al menos un impuesto IVA, INC o Impoconsumo, los
  impuestos de otros grupos (p. ej. *Redem*) no se informan y el cobro sigue sin aviso, como en 17.
- **Cajero (83).** Viaja el primer nombre del cajero; si pasa de 12 caracteres el cobro se rechaza
  con el error de dígitos de 17 (p. ej. el usuario «Administrator» de una base nueva).
- Los códigos de error de E/S del puente (``MSG_CODE_1``, ``MSG_CODE_2``) no están mapeados porque no
  se confirmó su código en la respuesta: salen con el mensaje genérico de rechazo.
- **Interfaz.** La lista *Credibanco Settings* muestra todos los métodos de pago sin filtrar, con
  títulos en inglés (*Payment terminal name*, *Ip host POS*) y la acción se llama *Credibanco
  Terminals*. En el formulario, el texto sobre el número de caja ocupa la columna de etiquetas y
  deja *Espera de respuesta (s)* desalineado (ver captura). Los mensajes del POS están en español en
  el código, sin traducción.

Componentes
-----------

- ``models/pos_payment_methods.py``: terminal ``credibanco`` en la selección del núcleo, campos del
  datáfono, validaciones, carga al POS (``_load_pos_data_fields``), mapa de impuestos por grupo
  (``get_credibanco_tax_map``) y reserva de números de transacción
  (``reserve_credibanco_transaction_numbers``).
- ``models/pos_payment.py``: campos ``credibanco_*`` del pago (aprobación, respuesta, venta pendiente,
  valores enviados en 42/53/83, marca de anulación) y el ``create`` que genera el desglose.
- ``models/pos_payment_credibanco.py`` y ``static/data/fields_credibanco.json``: filas del desglose y
  etiquetas de cada posición de la respuesta.
- ``wizard/``: *Agregar información*, solo para responsables del POS.
- ``views/``: menú *Credibanco Settings*, bloque del método de pago y bloque de la ficha del pago.
- ``static/src/app/utils/payment/credibanco_protocol.js``: trama, LRC, límites por campo, lectura de
  respuestas y mensajes por código. Sin dependencias de Odoo.
- ``static/src/app/utils/payment/credibanco_transport.js``: WebSocket con espera, una petición a la
  vez y correlación de respuestas.
- ``static/src/app/utils/payment/credibanco_terminal.js``: la terminal (``PaymentInterface``)
  registrada como ``credibanco``: venta, cancelación, anulación con línea negativa y recuperación.
- ``static/src/app/screens/payment_screen/``: recuperación al abrir la pantalla, bloqueos de borrado
  y de validación, bloqueo de *Forzar terminación* y texto del botón (*Enviar a Datafono* /
  *Recuperar venta*).
- ``static/src/app/components/popups/text_list_popup/``: diálogo *Valores de la transacción*.
- ``migrations/19.0.1.0.0/pre-migration.py``: ``enable_pos_credibanco`` → ``use_payment_terminal``.
- ``migrations/19.0.1.0.5/post-migration.py``: espera de respuesta de 120 s o menos → 150 s.
- ``data/neutralize.sql``: en una base neutralizada (staging de Odoo.sh), métodos sin nombre de
  terminal y con un host que no resuelve.
- ``api_credibanco-main/``: código, recursos (``tcpIp.ini``, ``tef.ini``, ``fields.ini``,
  ``functionsFields.ini``) y guía de instalación del puente. Odoo no lo carga.
- ``tools/credibanco_fake_terminal.py``: simulador de datáfono para desarrollo
  (``--outcome approved|rejected|no-answer|recover-then|bad-lrc``, ``--selftest``). Odoo no lo carga.
- ``doc/historial_17/``: notas de la migración 16 → 17 (se conservan como historial).

Notas para mantenimiento
------------------------

- **La trama es la certificada.** El número de caja (42 = sesión + cajero), el orden de los campos,
  el ``0`` de la posición 84, el LRC y el número de transacción (53 = sesión + número del pedido +
  posición de la línea de pago) reproducen lo que enviaba Odoo 17. En 19 el número del pedido en el
  navegador es el contador del dispositivo de ``pos_reference`` (el ``sequence_number`` del servidor
  llega solo al sincronizar), que nunca se reinicia: se conservan solo los últimos dígitos que caben
  en los 10 caracteres de la 53 (19.0.1.0.5; en 17 el número se reiniciaba con cada sesión). La
  reserva de números por método (``reserve_credibanco_transaction_numbers``) queda en el servidor sin
  uso. No se rellenan ni se recortan los demás valores: el puente rellena cada campo a su longitud
  (``fields.ini``) y un valor que no cabe se rechaza con mensaje.
- **Valores por defecto.** Host y puerto vacíos viajan como ``localhost`` y ``8080``, igual que en 17
  (``DEFAULTS17`` en ``credibanco_terminal.js``). El nombre de la terminal **no** tiene valor por
  defecto (17 usaba ``dataf001``): vacío, el POS no envía nada. No agregárselo: la higiene de staging y
  ``data/neutralize.sql`` lo vacían para que una base de pruebas no cobre en un datáfono real.
- **Marca de venta pendiente.** Se pone antes de enviar la venta y solo se quita con 00, con un
  rechazo (02, 05, 06, 09–12, código sin mapear) o si la trama no salió. Sin respuesta, ilegible,
  99, 03 y 13 la dejan. En la recuperación solo 00 y 02 la quitan. No volver a liberarla con
  respuestas que no dicen nada de la venta: es lo que permitía cobrar dos veces.
- **Correlación de respuestas.** ``answerMatches`` (``credibanco_protocol.js``) es la única regla para
  aceptar o descartar una respuesta. No volver a comparar el 83: en 19.0.1.0.4 eso podía dejar en
  «pendiente» ventas que el datáfono ya había contestado.
- **``sendPaymentReversal`` devuelve ``false`` a propósito** aunque la anulación se apruebe. Con ``true``
  el núcleo dejaría la línea en 0 con estado *reversed*, y al cierre no habría asiento que
  conciliar. Con ``false`` queda el ``+X`` original y la línea ``-X`` de la anulación.
- **Anulación y recuperación repiten lo enviado.** Leen 42/53/83 de los campos guardados en el
  pago, no los recalculan desde la sesión.
- **``canForceDone``** (en ``payment_lines.js``) no lo llama ninguna plantilla del núcleo 19: el
  bloqueo real de *Forzar terminación* es el parche de ``sendForceDone`` en ``payment_screen.js``.
- **``fastPayments`` es ``false``**: el núcleo no envía la venta al agregar la línea, para dejar
  ajustar un pago parcial.
- **Overrides a vigilar** en cada actualización del núcleo: ``PaymentScreen.deletePaymentLine``,
  ``sendForceDone``, ``OrderPaymentValidation.askBeforeValidation`` y la plantilla
  ``point_of_sale.PaymentScreenPaymentLines`` (se reemplazan los botones de los estados ``pending`` y
  ``retry``).
- **Tests.** ``tests/test_pos_payment_method.py`` tiene 41 pruebas de configuración, persistencia,
  secuencias, anulación, desglose por ``write``, migración de la espera, neutralización y mapa de
  impuestos. El JS
  del POS no tiene test automático: se valida a mano en el navegador o con el simulador
  (``tools/credibanco_fake_terminal.py``, que devuelve exactamente lo enviado; los ecos alterados del
  puente real se probaron en la versión 19.0.1.0.5 con un emulador del v1).

Changelog
=========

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

- Libertario Coffee Roasters

Contributors
------------

- Libertario Coffee Roasters
- danilosantoslibertario (desarrollo original en Odoo 16/17)
