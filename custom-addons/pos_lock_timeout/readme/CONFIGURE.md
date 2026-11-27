## Tiempo de bloqueo por caja

En *Punto de Venta › Configuración › Ajustes*, elegir la caja arriba y, en el bloque
**Interfaz del PdV**, poner los minutos en **Tiempo de bloqueo** (15 por defecto, de 1 a 120).
Guardar.

El cambio aplica la próxima vez que se carga el POS en esa caja (recargar la página); se puede
hacer con la sesión abierta.

## Parámetro técnico: tiempo de bloqueo de Odoo

**Solo para quien mantiene el módulo. No es el tiempo de bloqueo de las cajas.**

Odoo trae en su código varios temporizadores de inactividad del POS (bloqueo a los 5 minutos,
protector en la pantalla de inicio de sesión a los 2, plano de mesas a los 3) y no les pone
nombre: cada uno es solo un tiempo y una acción. Para cambiar únicamente el de bloqueo, el módulo
lo reconoce por su tiempo. Ese tiempo está en un parámetro del sistema, para no depender del
código si Odoo lo cambia:

- **Dónde:** modo desarrollador, *Ajustes › Técnico › Parámetros del sistema*.
- **Clave:** `pos_lock_timeout.core_lock_minutes`
- **Valor:** `5` (los minutos que trae Odoo 19). Se crea al instalar el módulo y no se pisa al
  actualizarlo.

**Cuándo cambiarlo:** solo si una actualización de Odoo cambia sus 5 minutos. La señal es que las
cajas vuelven a bloquearse con el tiempo de Odoo en lugar del configurado, y la consola del
navegador (F12) del POS muestra:

`pos_lock_timeout: no se encontró el temporizador de bloqueo de Odoo (5 min); se usa el tiempo del core.`

**Cómo:** buscar el nuevo tiempo en el código de Odoo (`get idleTimeout()` en
`point_of_sale/static/src/app/services/pos_store.js`, el paso que va a `SaverScreen`), poner ese
número de minutos en el parámetro, guardar y recargar el POS en las cajas.

**Si el valor es inválido** (vacío, texto, 0 o negativo) el POS no falla: usa 5 minutos y deja un
aviso en el log del servidor.

**Lo que no cubre:** si Odoo cambia la forma de bloquear (otro nombre, otra estructura), el
parámetro no basta y hay que ajustar el módulo.
