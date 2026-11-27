=======================
POS - Tiempo de bloqueo
=======================

..
   !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!
   !! Generado a partir de los fragmentos de readme/      !!
   !! Los cambios se sobrescriben: editar readme/*.md     !!
   !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!

.. |badge1| image:: https://img.shields.io/badge/maturity-Beta-yellow.png
    :target: https://odoo-community.org/page/development-status
    :alt: Beta
.. |badge2| image:: https://img.shields.io/badge/licence-LGPL--3-blue.png
    :target: http://www.gnu.org/licenses/lgpl-3.0-standalone.html
    :alt: License: LGPL-3

|badge1| |badge2|

Permite decidir, **por punto de venta**, cuántos minutos sin actividad espera el POS antes de
bloquearse y pedir de nuevo el PIN del cajero.

En Odoo 19 ese tiempo está fijo en el código en **5 minutos** (``PosStore.idleTimeout``) y no se
puede cambiar desde la configuración. Pasado ese tiempo el POS muestra el protector de pantalla y,
al tocarlo, vuelve a la pantalla de inicio de sesión. El módulo:

- Agrega **Tiempo de bloqueo (minutos)** en *Punto de Venta › Configuración › Ajustes*, bloque
  **Interfaz del PdV**.
- Al instalarlo, **todas las cajas quedan en 15 minutos**. Después cada caja se puede ajustar por
  separado (de 1 a 120 minutos).

No cambia el regreso al plano de mesas de ``pos_restaurant`` a los 3 minutos (no pide PIN), ni el
paso de la pantalla de inicio de sesión al protector a los 2 minutos. En la pantalla de pago el
POS nunca se bloquea, igual que en el core.

**Table of contents**

.. contents::
   :local:

Configuration
=============

Tiempo de bloqueo por caja
--------------------------

En *Punto de Venta › Configuración › Ajustes*, elegir la caja arriba y, en el bloque
**Interfaz del PdV**, poner los minutos en **Tiempo de bloqueo** (15 por defecto, de 1 a 120).
Guardar.

El cambio aplica la próxima vez que se carga el POS en esa caja (recargar la página); se puede
hacer con la sesión abierta.

Parámetro técnico: tiempo de bloqueo de Odoo
--------------------------------------------

**Solo para quien mantiene el módulo. No es el tiempo de bloqueo de las cajas.**

Odoo trae en su código varios temporizadores de inactividad del POS (bloqueo a los 5 minutos,
protector en la pantalla de inicio de sesión a los 2, plano de mesas a los 3) y no les pone
nombre: cada uno es solo un tiempo y una acción. Para cambiar únicamente el de bloqueo, el módulo
lo reconoce por su tiempo. Ese tiempo está en un parámetro del sistema, para no depender del
código si Odoo lo cambia:

- **Dónde:** modo desarrollador, *Ajustes › Técnico › Parámetros del sistema*.
- **Clave:** ``pos_lock_timeout.core_lock_minutes``
- **Valor:** ``5`` (los minutos que trae Odoo 19). Se crea al instalar el módulo y no se pisa al
  actualizarlo.

**Cuándo cambiarlo:** solo si una actualización de Odoo cambia sus 5 minutos. La señal es que las
cajas vuelven a bloquearse con el tiempo de Odoo en lugar del configurado, y la consola del
navegador (F12) del POS muestra:

``pos_lock_timeout: no se encontró el temporizador de bloqueo de Odoo (5 min); se usa el tiempo del core.``

**Cómo:** buscar el nuevo tiempo en el código de Odoo (``get idleTimeout()`` en
``point_of_sale/static/src/app/services/pos_store.js``, el paso que va a ``SaverScreen``), poner ese
número de minutos en el parámetro, guardar y recargar el POS en las cajas.

**Si el valor es inválido** (vacío, texto, 0 o negativo) el POS no falla: usa 5 minutos y deja un
aviso en el log del servidor.

**Lo que no cubre:** si Odoo cambia la forma de bloquear (otro nombre, otra estructura), el
parámetro no basta y hay que ajustar el módulo.

Usage
=====

No hay nada que hacer en la caja. Si nadie toca la pantalla durante el tiempo configurado, el POS
muestra el protector de pantalla; al tocarlo pide el PIN del cajero, igual que antes pero con el
tiempo de la caja en lugar de los 5 minutos de Odoo.

Known issues / Roadmap
======================

- El tiempo se lee al cargar el POS: un cambio en Ajustes no aplica a una pestaña ya abierta
  hasta recargarla.
- Si el POS se abrió desde el backend (botón *Abrir sesión*), el core no borra el cajero al
  despertar y por eso no pide PIN; el módulo no cambia ese comportamiento.
- El módulo reconoce el bloqueo del core por su tiempo, porque Odoo no le pone nombre. Si una
  actualización cambia los 5 minutos, se corrige con el parámetro
  ``pos_lock_timeout.core_lock_minutes`` (ver *Configuración › Parámetro técnico*). Revisarlo al
  migrar de versión.

Credits
=======

Authors
-------

- Miguel Bolivar
- Libertario Coffee

Contributors
------------

- Miguel Bolivar
- Desarrollo Libertario \<<regionalit@libertariocoffee.com>\>
