## Empleado autorizado

Con un empleado de la lista en la caja, la pantalla **Órdenes** muestra el ícono de borrar en las
órdenes en curso. Al pulsarlo, Odoo pide la confirmación habitual ("... ¿Está seguro de que desea
eliminar esta orden?") y, si se acepta, la orden desaparece del POS. Si la orden ya estaba
sincronizada, en el backend queda en estado **Cancelado**.

![Pantalla Órdenes con un empleado autorizado: aparece el ícono de borrar](../static/description/02_ordenes_autorizado.png)

## Empleado no autorizado

Con un empleado que no está en la lista, la misma orden aparece **sin el ícono de borrar**.

![Pantalla Órdenes con un empleado no autorizado: la orden no tiene ícono de borrar](../static/description/03_ordenes_no_autorizado.png)

Si ese empleado intenta eliminar la orden desde la pantalla de productos (**⋮ › Cancelar orden**),
el POS muestra el aviso *Advertencia* y la orden no se toca.

![Aviso al pulsar Cancelar orden sin permiso](../static/description/04_cancelar_denegado.png)

## Casos especiales

- **Lista vacía**: todos los empleados pueden eliminar órdenes.
- **Cambio de empleado**: la regla se evalúa con el empleado que tiene la caja en ese momento. Al
  bloquear la caja y entrar con otro PIN, el ícono aparece o desaparece según el nuevo empleado.
- **Orden vacía**: el empleado no autorizado tampoco puede eliminarla con *Cancelar orden*; el aviso
  sale igual.
- **Liberar la mesa**: el empleado no autorizado no puede liberar una mesa cuya orden (vacía) ya
  está guardada en el servidor; sale el mismo aviso. Una mesa abierta por error y nunca guardada se
  libera normalmente.
- **Cierre de caja con órdenes abiertas**: Odoo avisa "No puede cerrar el PdV si aún hay órdenes del
  día en estado de borrador". Con el módulo, el aviso solo ofrece **Revisar órdenes**, que lleva a
  la pantalla *Órdenes*. El botón **Cancelar órdenes** de Odoo, que cancelaba de una vez todas las
  órdenes abiertas, ya no aparece **para ningún empleado**, autorizado o no. Las órdenes que sobran
  las elimina uno por uno un empleado autorizado desde *Órdenes*, y después se cierra la caja.
- **Transferir o fusionar mesas**: Odoo elimina la orden de origen sin pasar por la regla del
  módulo (ver *Limitaciones conocidas*).

## Solución de problemas

- **No aparece el campo Borrar pedidos POS en Ajustes.** Marcar *Iniciar sesión como empleado*,
  guardar y volver a la página: el campo está dentro de ese bloque.
- **Un empleado no autorizado sigue viendo el ícono.** Verificar que la lista esté guardada en el
  punto de venta correcto y volver a entrar al POS desde el backend. Revisar también qué empleado
  tiene la caja (avatar arriba a la derecha).
- **Nadie ve el ícono de borrar.** Odoo lo oculta además en órdenes pagadas, con un pago
  electrónico ya aprobado, en la orden vacía por defecto y para empleados con permisos mínimos.
  Esas condiciones aplican también con la lista vacía.
- **La regla no restringe a nadie, incluso con la lista cargada.** Comprobar que *Iniciar sesión como
  empleado* esté activo: sin él, el POS usa el usuario y no el empleado, y el módulo no aplica la
  restricción (ver *Limitaciones conocidas*).
