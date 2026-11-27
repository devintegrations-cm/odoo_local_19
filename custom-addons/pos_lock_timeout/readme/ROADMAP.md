- El tiempo se lee al cargar el POS: un cambio en Ajustes no aplica a una pestaña ya abierta
  hasta recargarla.
- Si el POS se abrió desde el backend (botón *Abrir sesión*), el core no borra el cajero al
  despertar y por eso no pide PIN; el módulo no cambia ese comportamiento.
- El módulo reconoce el bloqueo del core por su tiempo, porque Odoo no le pone nombre. Si una
  actualización cambia los 5 minutos, se corrige con el parámetro
  `pos_lock_timeout.core_lock_minutes` (ver *Configuración › Parámetro técnico*). Revisarlo al
  migrar de versión.
