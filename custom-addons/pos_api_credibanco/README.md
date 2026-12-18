# POS API Credibanco

Cobro con el datáfono **Credibanco DX4000** desde el Punto de Venta de Odoo 19, con el protocolo
**TEF 1.26 por TCP/IP** (certificación IMPLEMTEF-39420).

Esta es la ficha técnica para mantener el código. La descripción funcional, la configuración, el
uso con capturas y las limitaciones están en **`README.rst`** (y en la ficha del módulo en
*Aplicaciones*), que se generan desde `readme/` con `.claude/scripts/gen_readme.py` y
`gen_index.py`. Lo funcional se cambia en `readme/`, no aquí.

## Arquitectura

```
Navegador (POS) ──ws://<host>:8080/ws──> Puente (Docker, PC de la caja) <──TCP :8013── Datáfono DX4000
```

- El **puente** vive en el repositorio `api_credibanco` (imagen
  `soportedevlibertario/api_credibanco`, siempre con versión fija, nunca `latest`). Lleva el
  cliente TEF 1.26 de Credibanco, que **escucha** en `:8013`: es el datáfono el que se conecta a la
  caja al iniciar la operación.
- `tcpIp.ini` asocia la IP del datáfono con el nombre de la terminal
  (`IP_DATAF_<IP> = <nombre>`, `PORT_<nombre> = 8013`). Es configuración de cada tienda: va fuera del
  repositorio.
- **Un puente por caja y un datáfono por puente.** El puente reenvía cada respuesta a todas las
  conexiones abiertas; el POS descarta las que no son suyas (`answerMatches`), pero no se debe
  compartir.

## Protocolo TEF 1.26

Cada trama es `<nombre>_<campos>,<LRC>`. El LRC es el XOR de los caracteres de la trama sin el
nombre, en hexadecimal de dos dígitos en mayúscula (`computeLRC`).

| Operación | Trama que envía el POS | Ejemplo real (DX4000, 11-12-2026) |
|---|---|---|
| Venta `01` | `01,40,41,80,42,53,81,82,83,84,` | `01,1190,190,0,16834,1683301,0,0,Juan,0,06` |
| Anulación `02` | `02,42,43,53,83,87,88,` (87 y 88 en `0`) | `02,16831,000085,1683311,Administrato,0,0,08` |
| Recuperación `00` | `00,` (sin campos) | — |

| Posición | Solicitud | Notas |
|---|---|---|
| 40 | Total | Monto de la línea menos la propina. En la respuesta es el monto cobrado |
| 41 | IVA | Impuestos cuyo grupo empieza por `IVA` |
| 80 | Base de devolución de IVA | Siempre `0` (especificación 1.26). Odoo 17 lo rotulaba «Compra Neta» |
| 42 | Caja | `id de sesión` + `id de cajero`. Más de 10 caracteres: se rechaza el cobro |
| 53 | Transacción | `sesión` + `número del pedido` + `posición de la línea`, últimos 10 caracteres |
| 81 | Propina | Producto de propina del POS, prorrateado en pagos parciales |
| 82 | IAC | Impuestos cuyo grupo empieza por `INC` o `Impoconsumo` |
| 83 | Cajero | Primer nombre del cajero, recortado a 12 caracteres |
| 84 | — | Siempre `0` |

La respuesta es un **objeto JSON indexado por posición** (`parseAnswer` también acepta un arreglo).
El POS lee: `0` código, `1` autorización, `40` total, `41` IVA, `42` caja, `43` recibo, `44` RRN,
`45` terminal, `46`/`47` fecha y hora, `49` franquicia, `50` tipo de cuenta, `51` cuotas, `53`
transacción, `54` últimos dígitos, `77`/`78` comercio y dirección, `83` cajero. El recibo se
normaliza a 6 dígitos y la autorización a mayúscula. El BIN (`75`) y la fecha de vencimiento (`76`)
se descartan antes de guardar (`withoutCardData` en el POS, `redact_card_data` en el servidor).

### Códigos

| Resultado | Códigos | Qué hace el POS |
|---|---|---|
| Aprobada | `00` | Línea pagada; limpia la venta pendiente |
| Rechazo definitivo | `02`, `05`, `06`, `09`, `10`, `11`, `12`, `15` | Muestra el motivo; limpia la venta pendiente |
| Incierto | `03`, `13`, `99`, código desconocido, respuesta vacía o ilegible, conexión cortada, tiempo agotado | Deja la venta pendiente y abre la conciliación guiada (o la recuperación automática si está encendida) |

La lista de rechazos definitivos es `DEFINITIVE_REJECTION_CODES` en `credibanco_protocol.js`. Un
código nuevo **no** se agrega ahí sin confirmar con Credibanco que el datáfono no cobró: en la duda,
la venta debe quedar pendiente.

## Venta pendiente y conciliación

1. Antes de enviar la venta, `credibanco_set_pending` registra la pendiente en
   `pos.credibanco.pending` (una por **datáfono**, con bloqueo de fila: crédito y débito que comparten
   equipo comparten la pendiente). Si el servidor la rechaza o no responde, la trama no sale.
2. Una respuesta definitiva la limpia (`credibanco_clear_pending`, acotado al pedido).
3. Una respuesta incierta la deja y abre `reconcileSalePending`. Lo que el cajero elige se sella en
   el pago (`credibanco_stamp_reconciliation`) y **el pedido se sincroniza siempre**, porque al
   recargar Odoo 19 reemplaza los pedidos sincronizados por la copia del servidor.
4. Con la pendiente abierta: el datáfono no acepta otro cobro, el pedido no se borra
   (`_onBeforeDeleteOrder`) y la caja no se cierra (`ClosePosPopup.closeSession`).

La recuperación automática (función 00, check del método, apagado por defecto) hace un solo
intento antes del paso 3 y solo registra la venta si responde `00` con el mismo monto y, si vienen,
la misma caja y transacción. No se puede encender hasta que el DX4000 responda la función 00 por
TCP/IP (respondió `03` sin datos). El puente debe ser la imagen `dic_2026` o posterior, que arma la
respuesta con `OUTPUT_FIELDS_00` de `functionsFields.ini`; las anteriores tenían el mapa corrido.

## Probar sin datáfono

`tools/credibanco_fake_terminal.py` es un puente falso con solo la librería estándar: hace el
handshake WebSocket, valida el LRC y responde según el escenario.

```bash
python3 tools/credibanco_fake_terminal.py --selftest
python3 tools/credibanco_fake_terminal.py --port 8090 --name <nombre de la terminal> --outcome pending
```

Escenarios (`--outcome`): `approved`, `rejected`, `no-answer`, `pending` (03, abre la conciliación),
`recover` (03 y la función 00 la entrega aprobada), `bre-b`, `unknown-code`, `empty-answer`,
`bad-lrc`.

Para que el POS hable con el simulador, el **datáfono** del método debe apuntar a su host y puerto.
Desde 19.0.1.2.0 se hace con la caja abierta: en *Punto de venta › Configuración › Datáfonos
Credibanco* se cambia el **Puerto** del datáfono (p. ej. `8090`) y se guarda; el siguiente cobro va al
simulador, sin recargar. Para volver al puente real se deja otra vez `8080`. La configuración que
devuelve el servidor antes de cada cobro manda sobre la que el navegador guardó al abrir la sesión.

`--name` debe ser igual al **Nombre de la terminal** del datáfono. El simulador valida el prefijo de
la trama como el equipo real: con otro nombre no responde (imprime «sin respuesta, a proposito») y el
POS, al agotar la espera, deja la venta pendiente y abre la conciliación guiada.

Hasta 19.0.1.1.x el método no se podía editar con la caja abierta y el puerto se cambiaba solo en la
pestaña, desde la consola
(`odoo.__WOWL_DEBUG__.root.env.services.pos.models["pos.payment.method"].get(<id>).pos_websocket_port = 8090`).
Ese cambio quedaba en los datos locales del navegador y recargar no lo deshacía: había que volver a
`"8080"` con la misma línea.

## Pruebas

```bash
.claude/scripts/odoo19.sh test pos_api_credibanco   # Python, en odoo_col_19_test
```

Pruebas del POS (Hoot, `static/tests/unit/`): abrir `/web/tests?filter=pos_api_credibanco`. Cubren
las tramas reales byte a byte, la lectura de respuestas, la conciliación, la terminal y la recarga.

## Estructura

| Archivo | Rol |
|---|---|
| `static/src/app/utils/payment/credibanco_protocol.js` | Tramas, LRC, lectura de respuestas, códigos y mensajes. Sin dependencias de Odoo |
| `static/src/app/utils/payment/credibanco_transport.js` | WebSocket con espera, una petición a la vez |
| `static/src/app/utils/payment/credibanco_terminal.js` | `PaymentInterface` registrada como `credibanco`: venta, anulación, bloqueo por pendiente, recuperación automática |
| `static/src/app/utils/payment/credibanco_reconcile.js` | Recuperación guiada (también *Recuperar venta* desde «Tipo de pago»), RPC de la pendiente y el sello |
| `static/src/app/utils/payment/credibanco_integrity.js` | Qué pedido tiene un pago Credibanco sin resolver |
| `static/src/app/components/popups/` | Diálogo de conciliación, resumen de valores, bloqueo del cierre |
| `static/src/app/services/pos_store_credibanco.js` | Bloqueo de borrado y conciliación al arrancar |
| `static/src/app/screens/payment_screen/` | Tipo de pago, botones y bloqueos de la línea |
| `static/src/app/screens/receipt_screen/` | Título del pago por tipo de tarjeta y voucher en el recibo (ajuste `credibanco_receipt_voucher` de `pos.config`) |
| `models/pos_credibanco_terminal.py` | Datáfono (`pos.credibanco.terminal`): configuración editable con la caja abierta, validaciones, historial |
| `models/pos_payment_methods.py` | Datáfono del método y campos `related`, impuestos, RPC de la pendiente y de la configuración vigente |
| `models/pos_credibanco_pending.py` | Venta pendiente, una por datáfono |
| `models/pos_payment.py`, `models/pos_payment_credibanco.py` | Respuesta, franquicia, conciliación y desglose del pago |
| `migrations/` | Desde 17 (`19.0.1.0.0`), espera de respuesta (`19.0.1.0.5`, `19.0.1.1.0`) y datáfonos (`19.0.1.2.0`) |
| `data/neutralize.sql` | Base neutralizada: datáfonos sin nombre de terminal y host que no resuelve, antes o después de migrar |
| `tools/credibanco_fake_terminal.py` | Simulador de datáfono (Odoo no lo carga) |

## Licencia

LGPL-3
