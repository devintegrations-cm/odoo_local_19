## 19.0.1.0.5

Specialized no registra aprobaciones del datáfono desde el pase a 19 (25-11-2026) mientras Zona G sí.
La causa exacta en la tienda está por confirmar (`auditoria/stg19/credibanco_prod19.sh`), pero la
revisión 17 → 19 encontró que 19 agregó pasos que podían descartar en silencio una respuesta real del
datáfono, dejar una venta en un estado que permitía cobrar dos veces o romper el cobro con el tiempo.
17 tomaba el primer mensaje del puente como respuesta y no tenía estos pasos.

- **Correlación de respuestas.** Se descarta una respuesta cuya caja (**42**) o transacción (**53**)
  (en la anulación, el recibo **43**) contradice la solicitud, y una **aprobación** de venta que no
  trae ninguna de las dos igual (la recuperación o anulación aprobada de otra caja en un puente
  compartido ya no se toma como propia). Espacios, ceros a la izquierda y posiciones vacías no son
  diferencia. Ya no se compara el **cajero (83)**: es un nombre y el datáfono puede devolverlo con las
  tildes cambiadas o en mayúsculas (o con ceros, si el `fields.ini` del puente lo declara numérico).
- **La venta queda pendiente desde antes de enviarla** y solo se libera con una respuesta
  definitiva: aprobada, rechazada por el datáfono o su puente (02, 05, 06, 09–12), o si la trama no
  salió. Una recarga de la página a mitad del cobro, la falta de respuesta, una respuesta ilegible
  (el v1 manda `""` cuando su cliente TEF no imprime `Response:`) o el código 99 (lo mismo en el v2)
  dejan la venta en «Recuperar venta», con el aviso de 17 al instante («Error en la petición al
  datafono.») en vez de esperar al vencimiento.
- **La recuperación solo cierra la venta con 00 (aprobada) o 02 (rechazada).** Cualquier otra
  respuesta cuenta como intento y la deja recuperable; antes un error del puente la liberaba y el
  siguiente clic cobraba de nuevo. Como en 17, que solo salía de la recuperación con una aprobación.
- **Recuperación al abrir la pantalla de pago:** la venta recuperada queda `done`. Antes quedaba en
  `retry`: el núcleo la quitaba al validar y el botón volvía a cobrar.
- **Anulación sin respuesta definitiva** (sin respuesta, ilegible, 99): se ofrece recuperarla en vez
  de olvidarla.
- **Host y puerto por defecto de 17** (`localhost`, `8080`) si el método los tiene vacíos. El
  **nombre de la terminal no tiene valor por defecto** (17 usaba `dataf001`): vacío, el POS avisa
  «Falta el nombre de la terminal» y no envía nada, porque la higiene de staging y la neutralización
  lo vacían para que una base de pruebas no llegue a un datáfono real. Nuevo `data/neutralize.sql`
  (Odoo.sh lo aplica a staging): sin nombre y con un host que no resuelve.
- **Espera de respuesta 150 s** (antes 100 s): el puente puede tardar `SHORT_TIMEOUT` (30 s) +
  `LONG_TIMEOUT` (90 s) + el arranque de su cliente TEF. La migración sube a 150 s los métodos con
  120 s o menos; un valor mayor elegido a mano se respeta.
- **Número de transacción (53) acotado a 10 caracteres.** El contador de pedidos del navegador en
  19 no se reinicia por sesión (en 17 sí): con más de 9.999 pedidos en un equipo, `sesión + pedido +
  línea` pasaba de 10 caracteres y todo cobro se rechazaba por dígitos. Se conservan los últimos
  dígitos del contador; por debajo de ese tamaño el valor es el mismo de antes.
- **Desglose y voucher también cuando la respuesta llega por `write`** (pedido de restaurante o
  línea reintentada ya sincronizada). No duplica filas ni pisa las agregadas a mano.
- Diagnóstico en la consola del navegador (sin datos de tarjeta): respuestas de otra transacción
  ignoradas (esperado y recibido en 42/53), respuestas ilegibles y segundos esperados cuando el
  datáfono no contesta.

## 19.0.1.0.4

- Un cobro Credibanco aprobado ya no valida la orden solo aunque la caja tenga *Validar órdenes de
  forma automática*: el cajero pulsa «Validar», como en 17 (visto con datáfono real en staging, Zona G).
  Deja además la oportunidad de anular desde la pantalla de pago.

## 19.0.1.0.3

Paridad con los flujos y avisos de 17 (producción, `origin/main`), pedidos por Credibanco:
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
- **Número de autorización** (posición 1) en la línea de pago (`voucher_num`), como en 17.
- **`ws://` siempre**, como en 17 (antes `wss://` con el POS en https).
- Sin conexión con el puente no queda venta pendiente; si la trama salió y no hubo respuesta, sí.

## 19.0.1.0.2

- Corregido: **Agregar información** en la ficha del pago no abría y mostraba «¡Vaya! Ocurrió un
  error» (`TypeError: _field_options() takes 0 positional arguments but 1 was given`). En la
  migración, la lista de conceptos del asistente pasó de calcularse una vez al cargar el módulo
  (`selection=cargar_opciones()`) a una función (`selection=_field_options`). Odoo 19 llama a esa
  función pasándole el modelo como argumento, y la función no lo aceptaba. Ahora recibe el modelo y
  lo ignora. Sin este arreglo no hay forma de completar a mano el desglose de un voucher, cosa que
  en 17 sí se podía (evidencia CRE4 de QA en staging). No cambia el cobro con el datáfono.
- Tests de regresión: el asistente ofrece los conceptos del datáfono y agrega la fila al pago.

## 19.0.1.0.1

- Propina prorrateada en pagos parciales: posición 40 + 81 = monto de la línea, como en 17.
- La posición 84 vuelve a `0` (trama certificada de 17).
- Monto aprobado = posición 40; la 80 es *Compra Neta*, no propina.
- Código 13 (tiempo agotado del datáfono) deja la venta pendiente de recuperar en vez de permitir
  otro cobro.
- El grupo *Impoconsumo* (impuesto 61, el IAC de 17) se clasifica como IAC.

## 19.0.1.0.0

- Migración a Odoo 19.
