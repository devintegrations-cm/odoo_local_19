- «Guest: N» (comensales, de `pos_restaurant`) es texto fijo en inglés del core y no se traduce;
  el módulo no lo toca.
- La comanda solo de notas no lleva la marca de duplicado al reimprimirse: así lo hace el core.
- El nombre del pedido (campo *Nombre* de *Órdenes*, búsqueda del selector) y el marcador
  `{order_name}` de `pos_ticket_customization` siguen saliendo «T 5»: vienen de `getName()` y el
  módulo no lo cambia.
