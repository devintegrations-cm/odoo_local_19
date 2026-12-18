Cobra con el **datáfono Credibanco DX4000** desde la pantalla de pago del Punto de Venta, con el
protocolo **TEF 1.26 por TCP/IP** certificado por Credibanco (IMPLEMTEF-39420). El cajero toca el
método Credibanco, elige pago total o parcial, confirma el resumen de valores y el cliente paga en
el datáfono con tarjeta, QR o BRE-B. Si el datáfono aprueba, la línea queda pagada con el monto que
cobró, el número de aprobación, la franquicia y el desglose de la respuesta.

El navegador de la caja no habla con el datáfono directamente: lo hace a través de un **puente
WebSocket** (contenedor `websocket-api-credibanco`) que corre en el PC de la caja. El puente lleva
el cliente TEF de Credibanco, que escucha en el puerto `8013`; el datáfono se conecta a ese puerto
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

Se integra con el marco de terminales de pago de Odoo 19 (`use_payment_terminal = 'credibanco'`),
que es el que evita dos pagos electrónicos a la vez y maneja los estados de la línea.
