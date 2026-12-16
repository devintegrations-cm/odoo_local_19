## Método de pago

Ir a *Punto de venta › Configuración › Métodos de pago* (o *Credibanco Settings*, que lista los
métodos con su terminal) y abrir el método que cobra con el datáfono. El método no se puede editar
con una sesión de caja abierta: cerrar las sesiones antes.

![Método de pago: integración con Credibanco y bloque Datáfono Credibanco](../static/description/01_metodo_pago.png)

1. **Integración** = *Terminal* e **Integrar con** = *Credibanco*. *Integrar con* solo aparece con
   un diario de banco. Al elegir Credibanco aparece el bloque **Datáfono Credibanco**.
2. **Nombre de la terminal**: el nombre que el puente asocia a la IP del datáfono en `tcpIp.ini`
   (`IP_DATAF_<IP del datáfono> = <nombre>`). Máximo 12 caracteres y sin «_». No tiene valor por
   defecto: vacío, el POS no envía nada (la neutralización de staging lo vacía a propósito para que
   una base de pruebas no llegue a un datáfono real).
   **Host del puente**: IP o nombre del PC donde corre el puente, tal como lo ve el navegador de la
   caja (`localhost` si el POS se abre en el mismo PC). Esa IP debe ser fija o tener una reserva DHCP.
   **Puerto**: el del WebSocket del puente, `8080`.
3. **Espera de respuesta (s)**: `160` por defecto, mínimo `100`. Debe cubrir lo que el cliente TEF
   puede esperar al datáfono (`SHORT_TIMEOUT` + `LONG_TIMEOUT` de `tef.ini`) para que el primero en
   rendirse sea el datáfono y el cajero vea su respuesta.
   **Recuperación automática (función 00)**: dejarla **apagada** hasta que Credibanco confirme que
   el DX4000 responde la recuperación por TCP/IP. En las pruebas respondió `03` sin datos.

Además: el **Diario** debe ser de banco y el método debe estar en los **Puntos de venta** que lo usan.

## Punto de venta

En *Punto de venta › Configuración › Ajustes*, elegir el punto de venta y **apagar «Validar órdenes
de forma automática»**. Así el pedido no se valida solo después del cobro y el cajero puede anular
un pago aprobado desde la línea y cobrar por otro medio antes de pulsar *Validar*.

![Ajustes del punto de venta: validación automática apagada](../static/description/02_validar_automatica.png)

## Voucher en el recibo

En *Punto de venta › Configuración › Ajustes*, sección **Facturas y recibos**, la casilla **Voucher
Credibanco en el recibo** (activada por defecto) imprime debajo de cada pago con tarjeta los datos
del voucher: franquicia, últimos 4, aprobación, recibo, RRN, fecha y, en crédito, las cuotas.
Apagarla en las tiendas que entregan el voucher que imprime el datáfono o lo envían por SMS: el
recibo conserva el tipo de pago (*Tarjeta crédito*, *Tarjeta débito*) y el monto. Como todos los
ajustes del POS, se aplica al abrir la siguiente sesión de caja.

![Ajustes del punto de venta: voucher Credibanco en el recibo](../static/description/09_voucher_recibo.png)

## Lo que no se configura

- **Número de caja** (posición 42): se compone al cobrar como *id de la sesión* + *id del cajero*,
  igual que en la integración certificada de Odoo 17. Si pasa de 10 caracteres el cobro se rechaza
  con un mensaje; nunca se recorta.
- **Número de transacción** (posición 53): *sesión* + *número del pedido* + *posición de la línea
  de pago*, acotado a los últimos 10 caracteres.
- **Cajero** (posición 83): el primer nombre del cajero conectado, recortado a 12 caracteres.
- **Impuestos**: se clasifican por el nombre de su **grupo**. Los que empiezan por `IVA` van a la
  posición 41 y los que empiezan por `INC` o `Impoconsumo` (el IAC) a la 82. Si el pedido tiene
  impuestos pero ninguno es de esos grupos, el cobro se rechaza con el nombre de los grupos.
- **Propina**: se toma del producto de propina del punto de venta y viaja en la posición 81.
- **Campo 80** (base de devolución de IVA): va siempre en `0`, como pide la especificación 1.26.

Los cambios se ven en el POS después de volver a entrar a la sesión.
