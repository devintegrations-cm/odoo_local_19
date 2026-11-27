Permite decidir, **por punto de venta**, cuántos minutos sin actividad espera el POS antes de
bloquearse y pedir de nuevo el PIN del cajero.

En Odoo 19 ese tiempo está fijo en el código en **5 minutos** (`PosStore.idleTimeout`) y no se
puede cambiar desde la configuración. Pasado ese tiempo el POS muestra el protector de pantalla y,
al tocarlo, vuelve a la pantalla de inicio de sesión. El módulo:

- Agrega **Tiempo de bloqueo (minutos)** en *Punto de Venta › Configuración › Ajustes*, bloque
  **Interfaz del PdV**.
- Al instalarlo, **todas las cajas quedan en 15 minutos**. Después cada caja se puede ajustar por
  separado (de 1 a 120 minutos).

No cambia el regreso al plano de mesas de `pos_restaurant` a los 3 minutos (no pide PIN), ni el
paso de la pantalla de inicio de sesión al protector a los 2 minutos. En la pantalla de pago el
POS nunca se bloquea, igual que en el core.
