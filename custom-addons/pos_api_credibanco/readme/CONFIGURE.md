## Datáfono

Cada datáfono físico es un registro en *Punto de venta › Configuración › Datáfonos Credibanco*. Se
puede editar **con la caja abierta**: el cambio se aplica en el siguiente cobro, sin cerrar la
sesión ni recargar el POS. Cada cambio queda en el historial del datáfono, con quién y cuándo.

![Datáfono Credibanco: conexión editable con la caja abierta e historial de cambios](../static/description/10_datafono.png)

1. **Nombre**: descriptivo, para reconocer el equipo (p. ej. «Zona G · Caja 1»).
2. **Nombre de la terminal**: el nombre que el puente asocia a la IP del datáfono en `tcpIp.ini`
   (`IP_DATAF_<IP del datáfono> = <nombre>`). Máximo 12 caracteres y sin «_». Vacío, el POS no envía
   nada: la neutralización de staging lo vacía a propósito para que una base de pruebas no llegue a
   un datáfono real.
3. **Host del puente**: IP o nombre del PC donde corre el puente, tal como lo ve el navegador de la
   caja (`localhost` si el POS se abre en el mismo PC). Esa IP debe ser fija o tener una reserva DHCP.
   **Puerto**: el del WebSocket del puente, `8080`.
4. **Espera de respuesta (s)**: `160` por defecto, mínimo `160`. Debe cubrir lo que el cliente TEF
   puede esperar al datáfono (`SHORT_TIMEOUT` + `LONG_TIMEOUT` de `tef.ini`) para que el primero en
   rendirse sea el datáfono y el cajero vea su respuesta.
   **Recuperación automática (función 00)**: dejarla **apagada** hasta que Credibanco confirme que
   el DX4000 responde la recuperación por TCP/IP. En las pruebas respondió `03` sin datos.
5. **Activo**: archivar un datáfono que se retira. Un datáfono archivado no recibe **ventas
   nuevas** (lo rechaza el servidor, aunque la caja tenga la configuración vieja en memoria) y el
   POS lo dice. La anulación, la cancelación y la recuperación de cobros ya hechos en ese datáfono
   siguen permitidas, para que archivarlo no deje un cobro sin salida.

Solo los responsables del POS editan datáfonos; los cajeros no.

## Método de pago

Ir a *Punto de venta › Configuración › Métodos de pago* y abrir el método que cobra con el datáfono.
El método no se puede editar con una sesión de caja abierta (regla del núcleo de Odoo): elegir el
datáfono con las sesiones cerradas. Lo demás se corrige después en el datáfono, con la caja abierta.

![Método de pago: el datáfono que usa y sus datos en solo lectura](../static/description/01_metodo_pago.png)

1. **Integración** = *Terminal* e **Integrar con** = *Credibanco*. *Integrar con* solo aparece con
   un diario de banco. Al elegir Credibanco aparece el bloque **Datáfono Credibanco**.
2. **Datáfono**: el equipo con el que cobra el método. Crédito y débito de una caja pueden usar el
   **mismo** datáfono; en ese caso comparten la venta pendiente: mientras una venta espera respuesta,
   el equipo no acepta otra de ninguno de los dos métodos.
3. Debajo se ven, en solo lectura, el nombre de la terminal, el host, el puerto, la espera y la
   recuperación del datáfono elegido.

Además: el **Diario** debe ser de banco y el método debe estar en los **Puntos de venta** que lo usan.

## Punto de venta

En *Punto de venta › Configuración › Ajustes*, elegir el punto de venta y **apagar «Validar órdenes
de forma automática»**. Así el pedido no se valida solo después del cobro y el cajero puede anular
un pago aprobado desde la línea y cobrar por otro medio antes de pulsar *Validar*.

![Ajustes del punto de venta: validación automática apagada](../static/description/02_validar_automatica.png)

## Voucher en el recibo

En *Punto de venta › Configuración › Ajustes*, sección **Facturas y recibos**, la casilla **Voucher
Credibanco en el recibo** (apagada por defecto) imprime debajo de cada pago con tarjeta los datos
del voucher: franquicia, últimos 4, aprobación, recibo, RRN, fecha y, en crédito, las cuotas.
Apagada, el recibo conserva el tipo de pago (*Tarjeta crédito*, *Tarjeta débito*) y el monto, y el
voucher se entrega impreso por el datáfono o por SMS; activarla en las tiendas que lo quieran en
el recibo. Como todos los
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

Los cambios del **datáfono** se aplican en el siguiente cobro. Los del **método de pago** y los
**ajustes del punto de venta** se ven después de volver a entrar a la sesión.
