## Cobro con el datáfono

En la pantalla de pago, tocar el método Credibanco y elegir el **tipo de pago**:

- **Pago total**: cobra el saldo del pedido.
- **Pago parcial**: pide el monto. No acepta 0 ni más que el saldo; un parcial igual al saldo es
  un pago total.

![Tipo de pago: total por el saldo o parcial](../static/description/03_tipo_de_pago.png)

Antes de enviar, el POS muestra **Valores de la transacción** (TOTAL, IVA, IAC, PROPINA y A COBRAR
EN EL DATÁFONO), como exige la certificación. **Enviar al datáfono** manda la trama; **Cancelar** no
envía nada y deja la línea con el botón **Enviar a Datafono** para reintentar o eliminarla.

![Resumen de valores antes de enviar al datáfono](../static/description/04_valores_transaccion.png)

Mientras el cliente paga, la pantalla queda bloqueada y el aviso muestra los valores enviados y la
**cuenta regresiva** hasta la espera configurada. En el datáfono: botón verde, y el cliente paga con
tarjeta o escaneando el QR.

![Aviso de espera con la cuenta regresiva](../static/description/05_espera.png)

Según la respuesta:

- **Aprobada (00)**: la línea queda pagada con el monto que cobró el datáfono (posición 40), el
  número de aprobación y la franquicia. Una notificación confirma la aprobación. El pedido se valida
  con *Validar* (la validación automática está apagada, ver *Configuración*).
- **Rechazo definitivo** (02, 05, 06, 09 a 12, 15): se muestra el motivo, la línea queda en
  *Transacción cancelada* y se puede reenviar o eliminar. No queda venta pendiente.
- **Sin respuesta final** (03, 13, 99, código desconocido, respuesta ilegible, conexión cortada o
  tiempo agotado): la venta **puede estar aprobada** en el datáfono. Se abre la conciliación guiada.

**Propina**: si el pedido tiene propina, viaja aparte en la posición 81 y el TOTAL (40) es el monto
de la línea menos esa propina, así que el datáfono cobra exactamente el monto de la línea. En un
pago parcial la propina se prorratea por la parte del pedido que cubre el cobro.

## Conciliación guiada

Cuando una venta queda sin respuesta final, el diálogo muestra el monto, la caja (42), la
transacción (53) y la hora del envío. En el datáfono, pulsar **F1 Consulta** y elegir lo que
muestra:

![Conciliación guiada: lo que muestra F1 Consulta](../static/description/06_conciliacion.png)

- **La compra aparece APROBADA**: digitar la **autorización** (6 letras o números), el **recibo**
  (hasta 6 dígitos) y el **monto** tal como los muestra el datáfono. El monto debe coincidir con el
  enviado. La línea queda pagada con conciliación *Manual*.
- **No aparece, o aparece rechazada**: pide confirmar y deja la línea para reintentar el cobro.
- **Aparece una ANULACIÓN u otra operación**: no cambia nada; la venta sigue pendiente y hay que
  avisar a IT.
- **Cerrar**: deja la venta pendiente. La línea muestra **Conciliar venta** para retomarla.

![Conciliación de una compra aprobada](../static/description/07_conciliacion_aprobada.png)

Mientras la venta esté pendiente:

- Ese datáfono no acepta otro cobro, tampoco desde otra pestaña ni otro pedido («Venta pendiente en
  el datáfono»). Si el pedido de la pendiente ya no está en esa caja y pasó la espera, el aviso
  ofrece **Verifiqué F1: liberar**; cada liberación queda en el log del servidor.
- No se puede validar el pedido, borrarlo ni cerrar la caja.
- Eliminar la línea pide **Verifiqué que no fue aprobada: eliminar**, y libera la pendiente.
- Si el POS se recarga, la conciliación se vuelve a abrir sola al arrancar.

Con la **Recuperación automática (función 00)** encendida en el método, el POS intenta primero un
solo pedido de la última transacción. La registra con conciliación *Terminal* y la nota «Recuperada
del datáfono (función 00)» solo si responde 00 con el mismo monto y, si vienen, la misma caja y
transacción. Con cualquier otra respuesta abre la conciliación guiada.

## Anular un pago aprobado

Antes de validar el pedido, la **X** de una línea Credibanco aprobada (o *Revertir*) pide
confirmación y envía la anulación con los datos guardados de esa venta. En el datáfono: **F6
Anulación**, clave del datáfono y la tarjeta del cliente o el QR con la misma app con la que pagó.
Si el datáfono aprueba, se agrega una **línea negativa** por el mismo monto y el pedido vuelve a
tener saldo pendiente: se cobra por otro medio o se cancela. La línea de anulación no se puede
borrar.

Los pagos **BRE-B** no se pueden anular desde el POS: el adquirente rechaza la anulación. Si la
anulación queda sin respuesta final, se concilia igual que una venta, comparando autorización y
recibo con los del pago original.

## Información del pago en el backend

En *Punto de venta › Órdenes › Pagos*, la ficha de un pago Credibanco muestra el número de
aprobación, la franquicia y el desglose de la respuesta del datáfono, y el grupo **Conciliación**:
*Terminal* (respuesta del datáfono) o *Manual* (conciliación guiada), quién concilió, el cajero
responsable, cuándo y la nota. El filtro **Conciliados manualmente** de la lista de pagos sirve para
revisarlos. Un responsable del POS puede agregar un concepto al desglose con **Agregar
información**.

Del número de la tarjeta solo se guardan los **últimos 4 dígitos**. El BIN y la fecha de vencimiento
que trae la respuesta no se guardan en el pago ni en el desglose (checklist de Credibanco).

## Recibo del pedido

Un pago Credibanco aparece en el recibo con el tipo de pago que entiende el cliente, según el tipo de
cuenta que devuelve el datáfono: **Tarjeta crédito**, **Tarjeta débito**, **Transferencia BRE-B** o,
sin ese dato, **Pago con tarjeta**; no con el nombre interno del método. Una anulación dice, por
ejemplo, «Anulación tarjeta débito».

Si el punto de venta lo tiene activado (ver *Configuración*), debajo del pago y antes del pie va el
voucher en letra pequeña y en dos columnas, solo con lo que sirve para un reclamo: franquicia,
últimos 4, aprobación, recibo, RRN, fecha y hora y, en crédito, las cuotas. No se imprimen el código
ni la dirección del comercio, la terminal ni el IVA del pago (ya está en la factura). Un pago
conciliado a mano muestra la aprobación y el recibo digitados.

![Ficha del pago: respuesta del datáfono y conciliación](../static/description/08_pago_conciliado.png)

## Solución de problemas

- **«Error en la petición al datafono» en todos los cobros.** El navegador no llega al puente.
  Revisar que el puente esté corriendo, que *Host del puente* y *Puerto* apunten a ese PC y que el
  *Nombre de la terminal* exista en su `tcpIp.ini`. El POS usa siempre `ws://`: si se abre por
  https, el navegador de la caja debe permitir contenido inseguro hacia el puente.
- **El datáfono nunca toma la venta y responde 05.** El datáfono no llega al puente: revisar en su
  menú técnico (opción 3) la *IP host caja* (la del PC) y el puerto `8013`, y que la IP del datáfono
  coincida con la de `tcpIp.ini`.
- **«Falta el nombre de la terminal».** El método no tiene *Nombre de la terminal*; el POS no envió
  nada. En staging es lo esperado: la neutralización lo vacía.
- **«Venta pendiente en el datáfono».** Hay una venta sin conciliar en ese datáfono. Conciliarla
  desde su pedido con *Conciliar venta*.
- **«El número de caja excede el protocolo».** La sesión y el cajero forman un número de más de 10
  caracteres. No se puede cobrar con el datáfono en esa sesión; avisar a IT.
- **«Impuestos no reconocidos».** Algún producto tiene impuestos de un grupo que no empieza por
  `IVA`, `INC` ni `Impoconsumo`. Corregir el grupo del impuesto en contabilidad.
- **«Falta el cajero» o «Sesión no disponible».** Iniciar sesión con un empleado o recargar el POS.
- **«No se puede cerrar la caja».** Hay pedidos sin validar con pagos de datáfono: validarlos o
  anular los pagos.
- La consola del navegador (F12) indica las respuestas descartadas («respuesta de otra transacción
  ignorada», con lo esperado y lo recibido en 42/53) sin datos de la tarjeta.
