## Limitaciones conocidas

- **Recuperación automática (función 00) sin habilitar.** El DX4000 respondió `03` sin datos a la
  recuperación por TCP/IP. El check queda apagado hasta que Credibanco confirme si el DX4000 la
  responde y con qué campos. El puente ya arma la respuesta con `OUTPUT_FIELDS_00` de
  `functionsFields.ini` (imagen `dic_2026`); con una versión anterior del puente, la respuesta de la
  función 00 llega con las posiciones corridas.
- **Anular solo antes de validar.** La anulación se hace desde la pantalla de pago, antes de pulsar
  *Validar*. Los reembolsos no pasan por el datáfono (el monto a pagar sería ≤ 0). Mejora futura:
  anular desde *Reembolso* enviando la anulación del pago original, el mismo día y antes del cierre
  del datáfono.
- **BRE-B no se anula.** El adquirente rechaza la anulación de un pago BRE-B (`02` / `XX`), así que
  el POS no la envía.
- **BRE-B en el ambiente de pruebas.** El 11-12-2026 todas las compras BRE-B del ambiente de pruebas
  fueron rechazadas por el autorizador, con el campo 80 en 0, en el total o en la compra neta. Está
  consultado con Credibanco; el módulo sigue enviando el 80 en 0 como pide la especificación.
- **Recarga con un pedido abierto.** Una conciliación ya se reenvía al servidor con el pedido, así
  que no reaparece al recargar. Quedan sin reproducir dos casos vistos con el servidor de Odoo
  detenido: un pedido de mesa creado sin conexión que no apareció tras recargar, y una línea
  Credibanco que desapareció después de conciliar «No aparece». En ninguno se cobró en el datáfono.
- **`sendPaymentCancel`** armaría una anulación sin referencia del datáfono. Solo la llama el núcleo
  y con la pantalla bloqueada durante la espera no hay forma de llegar a ella; queda por decidir si
  se bloquea.
- **`ws://` siempre, como en 17.** El puente no tiene TLS. Si el POS se abre por https, el navegador
  de la tienda debe permitir `ws://` hacia el PC de la caja.
- **Puente sin autenticación.** Desde la imagen `dic_2026` el `8080` se publica solo en
  `127.0.0.1`; si el POS se abre desde otro equipo (`PUENTE_WS_IP=0.0.0.0`) queda abierto en la red
  local sin autenticación.
- **Un puente por caja.** El puente reenvía cada respuesta a todas las conexiones abiertas; el POS
  descarta las que no coinciden en caja (42) y transacción (53), pero dos cajas sobre el mismo
  puente pueden obligarse a conciliar.
- **Impuestos mixtos.** Si el pedido tiene al menos un impuesto IVA, INC o Impoconsumo, los de otros
  grupos no se informan y el cobro sigue, como en 17.
- **Interfaz.** Algunos títulos del método de pago siguen en inglés. Los mensajes del POS están en
  español en el código, sin traducción.
- **Columnas viejas del método.** Tras la migración a 19.0.1.2.0, `pos_payment_terminal_name`,
  `pos_ip_host`, `pos_websocket_port` y `credibanco_timeout` quedan en la tabla
  `pos_payment_method` sin uso, como respaldo. Borrarlas en una versión posterior.
- **Nombre de terminal repetido.** No hay restricción de unicidad por compañía: en staging hay dos
  datáfonos `datafzg` (crédito en 8081, débito en 8080) que la migración deja separados. Unirlos a
  mano y, con los datos limpios, evaluar la restricción.

## Componentes

- `models/pos_credibanco_terminal.py`: el datáfono (`pos.credibanco.terminal`): nombre de la
  terminal, host, puerto, espera, recuperación automática, validaciones e historial. Editable con
  la caja abierta.
- `models/pos_payment_methods.py`: terminal `credibanco` en la selección del núcleo, datáfono del
  método y sus campos `related`, carga al POS, mapa de impuestos por grupo y RPC de la venta
  pendiente (`credibanco_set_pending`, `credibanco_clear_pending`, `credibanco_get_pending`, que
  también devuelve la configuración vigente del datáfono).
- `models/pos_credibanco_pending.py`: venta pendiente (`pos.credibanco.pending`, una por
  datáfono). La escriben los RPC con `sudo` y bloqueo de fila; el POS solo la lee.
- `models/pos_payment.py`: campos `credibanco_*` del pago (aprobación, franquicia, respuesta, venta
  pendiente, 42/53/83 enviados, anulación, conciliación) y el sello
  `credibanco_stamp_reconciliation`.
- `models/pos_payment_credibanco.py` y `static/data/fields_credibanco.json`: desglose de la
  respuesta y etiquetas de cada posición.
- `wizard/`: *Agregar información*, solo para responsables del POS.
- `views/`: datáfono (lista, formulario e historial), bloque del método de pago, menú *Datáfonos
  Credibanco*, grupos «Información del
  datáfono» y «Recuperación de venta» del pago, columna de franquicia y filtro «Recuperadas manualmente».
- `static/src/app/utils/payment/credibanco_protocol.js`: tramas 01/02/00, LRC, lectura de
  respuestas, lista de rechazos definitivos, `answerMatches` y mensajes por código. Sin
  dependencias de Odoo.
- `static/src/app/utils/payment/credibanco_transport.js`: WebSocket con espera, una petición a la
  vez y correlación de respuestas.
- `static/src/app/utils/payment/credibanco_terminal.js`: la terminal (`PaymentInterface`): venta,
  resumen, aviso de espera, anulación con línea negativa, bloqueo por venta pendiente y recuperación
  automática.
- `static/src/app/utils/payment/credibanco_reconcile.js` y
  `components/popups/credibanco_reconcile_popup/`: conciliación guiada de ventas y anulaciones.
- `static/src/app/utils/payment/credibanco_integrity.js`: qué pedido tiene un pago Credibanco sin
  resolver.
- `static/src/app/services/pos_store_credibanco.js`: impide borrar esos pedidos y abre la
  conciliación al arrancar el POS.
- `static/src/app/components/popups/closing_popup/`: impide cerrar la caja con esos pedidos.
- `static/src/app/screens/payment_screen/`: tipo de pago, bloqueos de borrado y de *Forzar
  terminación*, y botones *Enviar a Datafono* / *Recuperar venta*.
- `migrations/`: 19.0.1.0.0 (desde 17), 19.0.1.0.5 y 19.0.1.1.0 (espera de respuesta) y
  19.0.1.2.0 (datáfonos).
- `data/neutralize.sql`: en una base neutralizada, datáfonos sin nombre de terminal y con un host que
  no resuelve (también las columnas viejas si la base aún no migró).
- `tools/credibanco_fake_terminal.py`: simulador de datáfono para desarrollo (`--outcome approved |
  rejected | no-answer | pending | recover | bre-b | unknown-code | empty-answer | bad-lrc`,
  `--selftest`). Odoo no lo carga.
- `doc/historial_17/`: notas de la migración 16 → 17.

## Notas para mantenimiento

- **La trama es la certificada.** Venta `01,40,41,80,42,53,81,82,83,84`, anulación
  `02,42,43,53,83,0,0` y recuperación `00,`, con LRC en hexadecimal en mayúscula. No reordenar ni
  rellenar campos: el puente los ajusta a su longitud (`fields.ini`) y un valor que no cabe se
  rechaza con mensaje.
- **La venta pendiente solo se libera con una respuesta definitiva** (00 o la lista blanca 02, 05,
  06, 09–12, 15). Toda otra respuesta va a la conciliación. No liberar con respuestas que no dicen
  nada de la venta: es lo que permitía cobrar dos veces.
- **La conciliación siempre sincroniza el pedido** (`stampReconciliation` → `syncAllOrders`): al
  recargar, Odoo 19 reemplaza los pedidos ya sincronizados por la copia del servidor, y un cambio
  que solo vive en el navegador se pierde.
- **`answerMatches`** es la única regla para aceptar o descartar una respuesta. No comparar el
  cajero (83).
- **`sendPaymentReversal` devuelve `false` a propósito**: con `true` el núcleo dejaría la línea en 0
  con estado *reversed*; con `false` queda el `+X` original y la línea `-X` de la anulación.
- **Overrides a vigilar** en cada actualización del núcleo: `PaymentScreen.addNewPaymentLine`,
  `deletePaymentLine`, `sendForceDone`, `PosStore._onBeforeDeleteOrder`,
  `afterProcessServerData`, `ClosePosPopup.closeSession` y la plantilla
  `point_of_sale.PaymentScreenPaymentLines`.
- **Tests.** `tests/test_pos_payment_method.py` (configuración, venta pendiente con sesión abierta,
  sello de conciliación, migración, neutralización, impuestos),
  `tests/test_credibanco_terminal.py` (datáfono, edición con la caja abierta, venta pendiente por
  datáfono, migración 19.0.1.2.0) —78 pruebas en total— y 86 pruebas Hoot en
  `static/tests/unit/` (tramas reales byte a byte, conciliación, terminal, recarga):
  `/web/tests?filter=pos_api_credibanco`.
