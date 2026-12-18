## Dependencias

- `point_of_sale` (Odoo Community). No hay dependencias de Python adicionales.
- `pos_voucher_num` es **opcional**: si está instalado, el número de aprobación se copia también a
  su campo `voucher_num`.
- **Puente WebSocket** `websocket-api-credibanco` (repositorio `api_credibanco`, imagen
  `soportedevlibertario/api_credibanco` con una versión fija, p. ej. `dic_2026`, nunca `latest`),
  con el cliente TEF 1.26 de Credibanco. Uno por caja, en el PC de la caja. Publica el WebSocket en
  el puerto `8080` (ruta `/ws`) y el cliente TEF escucha al datáfono en el puerto TCP `8013`. Odoo no
  lo instala ni lo arranca.
- **Datáfono Credibanco DX4000** en la red local de la tienda, con conexión a internet.

## Pasos de instalación

- **Guía paso a paso**: `INSTALACION.md` del repositorio `api_credibanco` (red, Docker,
  `tcpIp.ini`, datáfono, Odoo, prueba de aceptación y problemas frecuentes). Lo que sigue es el
  resumen.
- **PC de la caja**: IP fija o reserva DHCP. Instalar Docker y levantar el puente con su
  `stack.yml`: el `8013` queda abierto en la red local para el datáfono y el `8080` solo en
  `127.0.0.1` (con `PUENTE_WS_IP=0.0.0.0` si el POS se abre desde otro equipo).
- **`tcpIp.ini` del puente** (de cada tienda, en la carpeta del PC junto a `stack.yml`, que lo monta
  en el contenedor; no va en la imagen): `IP_DATAF_<IP del datáfono> = <nombre>` y
  `PORT_<nombre> = 8013`. El cliente TEF reconoce cada datáfono por su IP de origen: si cambia, se
  corrige el archivo y se reinicia el puente.
- **Datáfono**: IP fija o reserva DHCP. En el menú técnico, opción 3: *IP host caja* = IP del PC de
  la caja y puerto `8013`.
- **Regla**: un puente por caja y un datáfono por puente.
- **Odoo**: instalar o actualizar el módulo, configurar el método de pago y el punto de venta (ver
  *Configuración*) y **volver a entrar al POS** para que cargue los archivos y datos nuevos.

## Migración

- **Desde Odoo 17** (`migrations/19.0.1.0.0/pre-migration.py`): los métodos con la casilla
  `enable_pos_credibanco` pasan a `use_payment_terminal = 'credibanco'` e *Integración = Terminal*.
  Solo toca los que no tenían otra terminal; se puede ejecutar más de una vez. Nombre, host y puerto
  conservan su nombre técnico; un método migrado sin esos datos no se puede guardar hasta
  completarlos. El renombre `vaucher_num` → `voucher_num` lo hace `pos_voucher_num`.
- **19.0.1.0.5** (`post-migration.py`): espera de respuesta de 120 s o menos → 150 s.
- **19.0.1.1.0** (`post-migration.py`): espera de respuesta por debajo de 160 s → 160 s; un valor
  mayor elegido a mano se respeta. El modelo `pos.credibanco.pending` y los campos de conciliación
  y franquicia se crean vacíos.
- **19.0.1.2.0** (`post-migration.py`): crea los **datáfonos** (`pos.credibanco.terminal`) con la
  configuración de los métodos Credibanco y enlaza cada método con el suyo. El datáfono es el
  equipo de **una caja**: los métodos de la misma caja con el mismo nombre de terminal (crédito y
  débito) quedan en un solo datáfono; cajas distintas nunca se fusionan, aunque repitan el nombre.
  Si los métodos de un grupo difieren en host o puerto, el datáfono toma la configuración del que
  está en `8080` (si ninguno o varios, la del de menor id) y el log avisa lo descartado. Un método
  sin nombre de terminal (neutralizado) o sin caja tiene su propio datáfono. La espera queda en
  160 s como mínimo y la recuperación automática encendida solo si todos los métodos del grupo la
  tenían. La venta pendiente pasa a ser una por datáfono: las que sobran o son de métodos que ya no
  son Credibanco se borran con un aviso en el log por cada una (revisar F1 Consulta). Se puede
  ejecutar más de una vez. Las columnas viejas del método quedan en la base sin uso, como
  respaldo.
