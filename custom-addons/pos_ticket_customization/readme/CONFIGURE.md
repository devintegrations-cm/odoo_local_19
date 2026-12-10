Todo se configura por punto de venta en *Punto de venta › Configuración › Ajustes*, sección
**Facturas y recibos**, con la tienda elegida arriba en **Punto de venta**.

## Tamaño del encabezado y del pie de página

El ticket se dibuja para la impresora a 512 px de ancho con letra de 30 px, así que un encabezado o
un pie largo (aviso de propina, datos de contacto…) ocupa mucho papel. El ajuste **Tamaño del
encabezado y pie** aparece al marcar **Encabezado y pie de página personalizados** y afecta solo a
esos dos textos:

- **Encabezado (%)** y **Pie de página (%)** (por defecto 100, de 50 a 150): tamaño de la letra en
  % de la letra normal del ticket. El largo baja más que el tamaño, porque entran más palabras por
  línea y cada línea es más baja: al 70 % el pie ocupa cerca de la mitad.
- **Interlineado compacto** (por defecto desmarcado): menos espacio entre líneas en los dos textos.

![Ajustes › Punto de venta › Facturas y recibos: Tamaño del encabezado y pie](../static/description/01_configuracion.png)

## Bloques

Hay dos accesos a los bloques:

- En la misma sección, opción **Información adicional en el ticket**: muestra cuántos bloques
  activos tiene la tienda elegida arriba y el botón **Configurar bloques**, que abre la lista de esa
  tienda. Cada fila es un bloque; se reordenan arrastrando el ícono de la izquierda y se apagan con
  el interruptor **Activo**.
- *Punto de venta › Configuración › Ticket – Información adicional*: lista de todas las tiendas,
  con filtros para agrupar por punto de venta, tipo o posición y para ver los archivados.

Desde la versión 19.0.1.2.0 la lista ya no aparece en el formulario de la tienda (ni en el popup de
configuración rápida del tablero del POS): se quitó por espacio.

![Ajustes › Punto de venta › Recibos y facturas: opción Información adicional en el ticket](../static/description/02_ajustes.png)

Todas las opciones requieren el grupo **Administrador del POS**. Si no hay ningún bloque, el ticket
se imprime igual que el estándar de Odoo.

## Campos de un bloque

Al abrir un bloque desde la lista global o desde *Configurar bloques* se ve el formulario completo.
Los grupos de campos cambian según el tipo elegido.

![Formulario de un bloque de tipo QR de WiFi (captura de 19.0.1.1: en 19.0.1.2 el tamaño del QR se pide en %, no en px)](../static/description/03_bloque.png)

- **Punto de venta** (obligatorio): la tienda dueña del bloque. Si se elimina la tienda, se
  eliminan sus bloques.
- **Tipo** (obligatorio, por defecto *Texto libre*): define qué se imprime y qué campos se piden.
- **Posición** (obligatoria, por defecto *Antes del pie*): *Cabecera*, *Antes del pie* o *Final del
  ticket*.
- **Alineación** (obligatoria, por defecto *Centro*): izquierda, centro o derecha.
- **Secuencia** (por defecto 10): orden de impresión dentro de la misma posición.
- **Leyenda** (opcional): texto que se imprime encima del bloque. Admite marcadores.
- **Contenido**: obligatorio para texto libre, texto legal, QR de URL, QR de texto, código de
  barras, QR de reseña y QR de pago. Es el texto, la URL o el valor del código. Admite marcadores.
- **Imagen** (obligatoria para el tipo *Imagen*): se reduce a 512 px como máximo al guardar.
- **WhatsApp**: *Número* (obligatorio, formato internacional sin "+" ni espacios, por ejemplo
  573001234567) y *Mensaje* prellenado (opcional, admite marcadores).
- **WiFi**: *SSID* (obligatorio), *Seguridad* (por defecto WPA/WPA2), *Contraseña* y *Red oculta*.
- **Contacto (vCard)**: *Nombre* (obligatorio), organización, teléfono, correo, sitio web y
  dirección.
- **Simbología** (solo código de barras, por defecto Code 128) y **Mostrar valor** (imprime el
  valor legible bajo las barras).
- **Tamaño del QR (% del ancho)** (solo los tipos QR, por defecto 30, de 15 a 100): ancho del código
  en % del ancho del ticket, igual en papel de 58 y de 80 mm. El código se genera ya a ese tamaño,
  así que sale nítido. Para que un celular lo lea bien en 80 mm se recomienda 45–60 %; si el
  contenido es largo (una URL de más de 100 caracteres), mejor el valor alto o acortar la URL.
- **Ancho / Alto (px)** (solo código de barras e imagen; por defecto 150 × 150, y 300 × 60 al elegir
  *Código de barras*): entre 1 y 1000 px.
- **Tamaño del texto (%)** (por defecto 100, de 50 a 150): tamaño de la leyenda y del texto del
  bloque. En un *Texto legal* se suma a su reducción propia (al 80 %, el texto legal sale al 60 %).
- **Vigente desde / hasta** (opcionales): vacío significa sin límite.
- **Importe mínimo** (por defecto 0): el bloque solo sale si el total con impuestos del pedido es
  igual o mayor. 0 significa sin mínimo.
- **Cada N pedidos** (obligatorio, por defecto 1) y **Desplazamiento** (por defecto 0): con 1 sale en
  todos los pedidos; con 10, en los pedidos 10, 20, 30… de la secuencia del punto de venta (no se
  reinicia al abrir caja). El desplazamiento
  corre el ciclo (con 10 y desplazamiento 5, sale en 5, 15, 25…) y debe estar entre 0 y N − 1.

Para el QR de reseña, el *Contenido* puede ser el Place ID de Google o una URL completa: si empieza
por `http` se usa tal cual; si no, se arma el enlace de reseña de Google con ese Place ID.

## Validaciones al guardar

- Cada tipo exige sus campos obligatorios (contenido, imagen, número, SSID o nombre de contacto).
- EAN-8 y EAN-13 deben tener la longitud y el dígito de control correctos, salvo que el valor lleve
  marcadores.
- *Vigente desde* no puede ser posterior a *Vigente hasta*.
- Ancho y alto de código de barras e imagen deben ser mayores que 0 y no pasar de 1000 px.
- El tamaño del QR va de 15 a 100 %; el del texto del bloque, el del encabezado y el del pie, de 50
  a 150 %.

## Marcadores

Disponibles en *Contenido*, *Leyenda* y *Mensaje de WhatsApp*: `{order_name}`, `{total}`, `{date}`,
`{cashier}`, `{table}`, `{partner_name}`, `{tracking_number}` y `{store_name}`. Un marcador que no
existe se imprime tal cual, para que el error se vea en el ticket.

A tener en cuenta:

- Los cambios se ven en el POS después de volver a entrar a la sesión desde el backend (*Continuar
  vendiendo* / *Abrir caja*): los bloques y los ajustes de la tienda se cargan al abrir el POS.
- Los bloques archivados no se cargan en el POS.
