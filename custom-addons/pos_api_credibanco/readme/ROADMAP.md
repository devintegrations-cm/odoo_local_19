## Limitaciones conocidas

- **Validación con el datáfono real pendiente.** La base local tiene ventas aprobadas por un
  datáfono (respuestas completas con franquicia, recibo y terminal), pero la anulación, la
  recuperación y el cobro con propina no están validados de punta a punta con el terminal. Hay que
  probarlos en cada tienda antes de habilitar el método.
- **Propina cobrada.** El monto de la línea aprobada es la posición 40, como en Odoo 17 (que sumaba
  la 81, ausente en la respuesta de compra). La 80 es *Compra Neta*, no la propina, y en los pagos
  Credibanco de producción siempre vale 0. Falta confirmar con un voucher real que la 40 de la
  respuesta incluye la propina enviada en la 81.
- **`ws://` siempre, como en 17.** El puente v1 no tiene TLS. Si el POS se abre por https (Odoo.sh),
  el navegador de la tienda debe permitir `ws://` hacia la IP del puente, igual que en 17.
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
- **Formato del puente en cada tienda.** Si un puente v1 corre con un `functionsFields.ini`
  distinto del suyo, sus claves fijas quedan corridas y la posición «53» trae otro dato: el POS
  descartaría las aprobaciones y la consola diría «respuesta de otra transacción ignorada» con lo
  esperado y lo recibido. En 17 no se notaba porque solo se leían 0, 1 y 40. Las 67 924 respuestas de
  17 tienen la 53 bien; revisar la consola si una tienda deja de aprobar.
- **Dos puentes en producción.** El v1 (`api_credibanco:latest`, el de 17) devuelve en la compra 42,
  53 y 83 y reenvía `""` cuando su cliente TEF no imprime `Response:`; el v2 (`:v2`, julio 2026)
  arma la respuesta con su `functionsFields.ini`, no devuelve 53 ni 83 y responde `{"0":"99"}` cuando
  falla. El POS acepta los dos formatos; conviene saber cuál corre en cada tienda (ver
  `auditoria/stg19/credibanco_prod19.sh`).
- **Puente sin autenticación** en la red local, y escribe en su salida estándar lo que recibe y lo
  que responde el datáfono (incluidos datos de la tarjeta).
- **Impuestos mixtos.** Si el pedido tiene al menos un impuesto IVA, INC o Impoconsumo, los
  impuestos de otros grupos (p. ej. *Redem*) no se informan y el cobro sigue sin aviso, como en 17.
- **Cajero (83).** Viaja el primer nombre del cajero; si pasa de 12 caracteres el cobro se rechaza
  con el error de dígitos de 17 (p. ej. el usuario «Administrator» de una base nueva).
- Los códigos de error de E/S del puente (`MSG_CODE_1`, `MSG_CODE_2`) no están mapeados porque no
  se confirmó su código en la respuesta: salen con el mensaje genérico de rechazo.
- **Interfaz.** La lista *Credibanco Settings* muestra todos los métodos de pago sin filtrar, con
  títulos en inglés (*Payment terminal name*, *Ip host POS*) y la acción se llama *Credibanco
  Terminals*. En el formulario, el texto sobre el número de caja ocupa la columna de etiquetas y
  deja *Espera de respuesta (s)* desalineado (ver captura). Los mensajes del POS están en español en
  el código, sin traducción.

## Componentes

- `models/pos_payment_methods.py`: terminal `credibanco` en la selección del núcleo, campos del
  datáfono, validaciones, carga al POS (`_load_pos_data_fields`), mapa de impuestos por grupo
  (`get_credibanco_tax_map`) y reserva de números de transacción
  (`reserve_credibanco_transaction_numbers`).
- `models/pos_payment.py`: campos `credibanco_*` del pago (aprobación, respuesta, venta pendiente,
  valores enviados en 42/53/83, marca de anulación) y el `create` que genera el desglose.
- `models/pos_payment_credibanco.py` y `static/data/fields_credibanco.json`: filas del desglose y
  etiquetas de cada posición de la respuesta.
- `wizard/`: *Agregar información*, solo para responsables del POS.
- `views/`: menú *Credibanco Settings*, bloque del método de pago y bloque de la ficha del pago.
- `static/src/app/utils/payment/credibanco_protocol.js`: trama, LRC, límites por campo, lectura de
  respuestas y mensajes por código. Sin dependencias de Odoo.
- `static/src/app/utils/payment/credibanco_transport.js`: WebSocket con espera, una petición a la
  vez y correlación de respuestas.
- `static/src/app/utils/payment/credibanco_terminal.js`: la terminal (`PaymentInterface`)
  registrada como `credibanco`: venta, cancelación, anulación con línea negativa y recuperación.
- `static/src/app/screens/payment_screen/`: recuperación al abrir la pantalla, bloqueos de borrado
  y de validación, bloqueo de *Forzar terminación* y texto del botón (*Enviar a Datafono* /
  *Recuperar venta*).
- `static/src/app/components/popups/text_list_popup/`: diálogo *Valores de la transacción*.
- `migrations/19.0.1.0.0/pre-migration.py`: `enable_pos_credibanco` → `use_payment_terminal`.
- `migrations/19.0.1.0.5/post-migration.py`: espera de respuesta de 120 s o menos → 150 s.
- `data/neutralize.sql`: en una base neutralizada (staging de Odoo.sh), métodos sin nombre de
  terminal y con un host que no resuelve.
- `api_credibanco-main/`: código, recursos (`tcpIp.ini`, `tef.ini`, `fields.ini`,
  `functionsFields.ini`) y guía de instalación del puente. Odoo no lo carga.
- `tools/credibanco_fake_terminal.py`: simulador de datáfono para desarrollo
  (`--outcome approved|rejected|no-answer|recover-then|bad-lrc`, `--selftest`). Odoo no lo carga.
- `doc/historial_17/`: notas de la migración 16 → 17 (se conservan como historial).

## Notas para mantenimiento

- **La trama es la certificada.** El número de caja (42 = sesión + cajero), el orden de los campos,
  el `0` de la posición 84, el LRC y el número de transacción (53 = sesión + número del pedido +
  posición de la línea de pago) reproducen lo que enviaba Odoo 17. En 19 el número del pedido en el
  navegador es el contador del dispositivo de `pos_reference` (el `sequence_number` del servidor
  llega solo al sincronizar), que nunca se reinicia: se conservan solo los últimos dígitos que caben
  en los 10 caracteres de la 53 (19.0.1.0.5; en 17 el número se reiniciaba con cada sesión). La
  reserva de números por método (`reserve_credibanco_transaction_numbers`) queda en el servidor sin
  uso. No se rellenan ni se recortan los demás valores: el puente rellena cada campo a su longitud
  (`fields.ini`) y un valor que no cabe se rechaza con mensaje.
- **Valores por defecto.** Host y puerto vacíos viajan como `localhost` y `8080`, igual que en 17
  (`DEFAULTS17` en `credibanco_terminal.js`). El nombre de la terminal **no** tiene valor por
  defecto (17 usaba `dataf001`): vacío, el POS no envía nada. No agregárselo: la higiene de staging y
  `data/neutralize.sql` lo vacían para que una base de pruebas no cobre en un datáfono real.
- **Marca de venta pendiente.** Se pone antes de enviar la venta y solo se quita con 00, con un
  rechazo (02, 05, 06, 09–12, código sin mapear) o si la trama no salió. Sin respuesta, ilegible,
  99, 03 y 13 la dejan. En la recuperación solo 00 y 02 la quitan. No volver a liberarla con
  respuestas que no dicen nada de la venta: es lo que permitía cobrar dos veces.
- **Correlación de respuestas.** `answerMatches` (`credibanco_protocol.js`) es la única regla para
  aceptar o descartar una respuesta. No volver a comparar el 83: en 19.0.1.0.4 eso podía dejar en
  «pendiente» ventas que el datáfono ya había contestado.
- **`sendPaymentReversal` devuelve `false` a propósito** aunque la anulación se apruebe. Con `true`
  el núcleo dejaría la línea en 0 con estado *reversed*, y al cierre no habría asiento que
  conciliar. Con `false` queda el `+X` original y la línea `-X` de la anulación.
- **Anulación y recuperación repiten lo enviado.** Leen 42/53/83 de los campos guardados en el
  pago, no los recalculan desde la sesión.
- **`canForceDone`** (en `payment_lines.js`) no lo llama ninguna plantilla del núcleo 19: el
  bloqueo real de *Forzar terminación* es el parche de `sendForceDone` en `payment_screen.js`.
- **`fastPayments` es `false`**: el núcleo no envía la venta al agregar la línea, para dejar
  ajustar un pago parcial.
- **Overrides a vigilar** en cada actualización del núcleo: `PaymentScreen.deletePaymentLine`,
  `sendForceDone`, `OrderPaymentValidation.askBeforeValidation` y la plantilla
  `point_of_sale.PaymentScreenPaymentLines` (se reemplazan los botones de los estados `pending` y
  `retry`).
- **Tests.** `tests/test_pos_payment_method.py` tiene 41 pruebas de configuración, persistencia,
  secuencias, anulación, desglose por `write`, migración de la espera, neutralización y mapa de
  impuestos. El JS
  del POS no tiene test automático: se valida a mano en el navegador o con el simulador
  (`tools/credibanco_fake_terminal.py`, que devuelve exactamente lo enviado; los ecos alterados del
  puente real se probaron en la versión 19.0.1.0.5 con un emulador del v1).
