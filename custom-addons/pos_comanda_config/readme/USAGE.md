No hay nada que hacer en la caja: al enviar el pedido a cocina (*Enviar* en restaurante, o al
validar el pago en una caja sin mesas), la comanda sale con la configuración de esa caja. Con los
valores por defecto sale sin blanco arriba ni abajo y con las etiquetas en español, también en
la reimpresión (ícono de cubiertos) y en la comanda de notas:

![Comanda real con los valores por defecto: pedido, reimpresión y notas](../static/description/02_comanda_por_defecto.png)

En restaurante, la referencia de la mesa sale **«Terraza - 5»** en lugar de «Terraza - T 5»:
se quita la «T» y el número se sigue imprimiendo grande. Las mesas combinadas salen «1 & 2»,
y los pedidos sin mesa (venta directa, autoservicio) no cambian.

Al ocultar el empleado o el número de pedido, el piso y la mesa siguen impresos:

![Comanda real con «Mostrar número de pedido» y «Mostrar empleado» desmarcados](../static/description/03_comanda_opciones.png)

Con **Etiquetas en español** desmarcado vuelve el texto de Odoo en el idioma del usuario:

![Comanda real con «Etiquetas en español» desmarcado](../static/description/04_comanda_etiquetas_core.png)

El espacio superior e inferior se suma al papel impreso, sin cambiar el contenido:

![Mismo pedido con espacio 0/0 y con 30/30 px](../static/description/05_comanda_espaciado.png)
