/** @odoo-module **/

import { PosStore } from "@point_of_sale/app/services/pos_store";
import { patch } from "@web/core/utils/patch";

// Paso del core que bloquea el POS: a los 5 minutos sin actividad va a
// SaverScreen (salvo en PaymentScreen); al tocar la pantalla,
// `navigateToFirstPage()` → `firstPage` llama a `resetCashier()` y aparece
// LoginScreen, que pide el PIN. Odoo no le pone nombre al paso, así que se
// reconoce por su tiempo. Ese tiempo llega del parámetro del sistema
// `pos_lock_timeout.core_lock_minutes` (`_pos_lock_core_timeout`); este
// valor es solo el respaldo si no llega.
const CORE_LOCK_TIMEOUT_DEFAULT = 300000;

patch(PosStore.prototype, {
    /**
     * Cambia solo el tiempo del paso de bloqueo por el de la caja
     * (`pos_lock_timeout`, en minutos). Los demás pasos quedan igual:
     * el de LoginScreen a los 2 minutos (core) y el de volver al plano de
     * mesas a los 3 minutos (pos_restaurant), que no pide PIN.
     *
     * Funciona en cualquier orden de carga respecto a pos_restaurant:
     * ambos patches encadenan `super`. El temporizador (`useIdleTimer`) lee
     * esta lista una sola vez al montar el POS, así que un cambio en Ajustes
     * aplica al recargar el POS.
     */
    get idleTimeout() {
        const steps = super.idleTimeout;
        const minutes = parseInt(this.config.pos_lock_timeout, 10);
        if (!minutes || minutes < 1) {
            return steps;
        }
        const coreTimeout = this.config._pos_lock_core_timeout || CORE_LOCK_TIMEOUT_DEFAULT;
        // Si una actualización de Odoo cambia el tiempo del paso de bloqueo, el
        // módulo dejaría de aplicar sin error: se avisa en la consola. Se
        // corrige con el parámetro del sistema, sin tocar código.
        if (!steps.some((step) => step.timeout === coreTimeout)) {
            console.warn(
                `pos_lock_timeout: no se encontró el temporizador de bloqueo de Odoo (${coreTimeout / 60000} min); se usa el tiempo del core. Revisar el parámetro del sistema pos_lock_timeout.core_lock_minutes.`
            );
            return steps;
        }
        const timeout = minutes * 60000;
        return steps.map((step) =>
            step.timeout === coreTimeout ? { ...step, timeout } : step
        );
    },
});
