Ir a *Punto de venta › Configuración › Credibanco Settings* (solo lo ven los responsables del POS).
La lista muestra **todos** los métodos de pago con su terminal, nombre, host y puerto; no permite
crear ni borrar. Abrir el método que va a cobrar con el datáfono.

![Punto de venta › Configuración › Credibanco Settings: lista de métodos y su terminal](../static/description/01_credibanco_settings.png)

En el formulario del método de pago (es el mismo de *Configuración › Métodos de pago*):

![Método de pago: integración con Credibanco y bloque Datáfono Credibanco](../static/description/02_metodo_pago.png)

- **Integración** = *Terminal* y luego **Integrar con** = *Credibanco*. Obligatorios. *Integrar
  con* solo aparece con la integración en *Terminal* y un diario que no sea de efectivo. Al elegir
  Credibanco aparece el bloque **Datáfono Credibanco**.
- **Nombre de la terminal** (`pos_payment_terminal_name`). Obligatorio. Es el prefijo que lleva
  cada trama y debe coincidir con el nombre que el puente asocia a la IP del datáfono en `tcpIp.ini`
  (por ejemplo `dataf001`). Sin él el POS no envía nada y avisa «Falta el nombre de la terminal» (17
  usaba `dataf001` por defecto; 19 no, porque la higiene de staging y la neutralización lo vacían a
  propósito para que una base de pruebas no llegue a un datáfono real).
- **Host del datáfono** (`pos_ip_host`). Obligatorio al guardar el método. Pese al nombre, es la IP
  o el nombre del **equipo donde corre el puente**, tal como lo ve el navegador de la caja: el
  navegador se conecta directo a `ws://<host>:<puerto>/ws` (siempre `ws://`, como en 17). Vacío en un
  método traído de 17, el POS usa `localhost`, como 17.
- **Puerto** (`pos_websocket_port`). Obligatorio; `8080` por defecto, que es el puerto del puente.
- **Espera de respuesta (s)** (`credibanco_timeout`). Opcional; `150` por defecto (la migración a
  19.0.1.0.5 sube a 150 los métodos con 120 o menos). Pasado ese tiempo sin respuesta, la
  venta queda pendiente de recuperar. Debe ser mayor que lo que puede esperar el propio puente
  (`SHORT_TIMEOUT` 30 s + `LONG_TIMEOUT` 90 s en `tef.ini`, más el arranque de su cliente TEF), para
  que el primero en rendirse sea el datáfono y el cajero vea su error.
- **Diario**: uno de banco. Un método de efectivo no puede ser terminal Credibanco.
- **Punto de venta**: agregar el método a los puntos de venta que lo usan.

Lo que **no** se configura:

- **Número de caja** (posición 42 de la trama). Se compone al cobrar como *id de la sesión* + *id
  del cajero*, sin separador, igual que en la integración certificada de Odoo 17. Si supera los 10
  caracteres del protocolo, el cobro se rechaza con un mensaje; nunca se recorta.
- **Números de transacción** (posición 53). Salen de una secuencia por método de pago
  (`pos_api_credibanco.trx.<id>`) que se crea sola al primer cobro. El POS reserva bloques de 25
  para poder seguir cobrando si pierde el servidor.
- **Impuestos**. El servidor clasifica los impuestos de venta por el nombre de su **grupo**: los que
  empiezan por `IVA` van a la posición 41 y los que empiezan por `INC` o `Impoconsumo` (el "IAC"
  del datáfono) a la 82. En la base de Libertario eso reproduce lo que enviaba Odoo 17: IVA 19 % y
  5 % en la 41 e *Impoconsumo 8%* en la 82. Las retenciones y los impuestos negativos no viajan. Si
  el pedido tiene impuestos pero ninguno es IVA, INC ni Impoconsumo, el cobro se rechaza con el
  nombre de los grupos encontrados.
- **Propina**. Se toma del producto de propina del punto de venta (*Ajustes › Propinas*).

Los cambios se ven en el POS después de volver a entrar a la sesión.
