/** @odoo-module */

import { _t } from "@web/core/l10n/translation";
import { AlertDialog } from "@web/core/confirmation_dialog/confirmation_dialog";
import { makeAwaitable } from "@point_of_sale/app/utils/make_awaitable_dialog";
import { formatDateTime } from "@web/core/l10n/dates";
import { ConnectionLostError } from "@web/core/network/rpc";
import {
    ANSWER,
    formatMoney as money,
    normalizeAuthorization,
    normalizeReceipt,
    readJson,
    withoutCardData,
} from "@pos_api_credibanco/app/utils/payment/credibanco_protocol";
import { CredibancoReconcilePopup } from "@pos_api_credibanco/app/components/popups/credibanco_reconcile_popup/credibanco_reconcile_popup";

/**
 * MOD-3: conciliación guiada de una venta (o anulación) que el datáfono no
 * respondió en firme. Reemplaza la recuperación con la función 00: el estado
 * real se consulta en el datáfono (F1 Consulta) y lo que el cajero ve decide
 * el resultado, no un paquete del protocolo.
 *
 * Este módulo es el único que aplica los resultados; el diálogo solo recoge
 * la elección. Tres reglas que no se deben "simplificar":
 *
 * 1. «La compra aparece APROBADA» solo registra el pago si el monto digitado
 *    coincide con el de la línea: registrar otro monto sería dinero sin
 *    respaldo en el datáfono.
 * 2. «Aparece una ANULACIÓN u otra operación» no limpia nada: la venta sigue
 *    pendiente y el datáfono sigue bloqueado para cobros nuevos (C-2), hasta
 *    que alguien la concilie de verdad.
 * 3. La anulación solo se registra si la autorización y el recibo coinciden
 *    con el pago original; si no, se vuelve a digitar sin reenviar la trama.
 */
const TEXTS = {
    titleSale: "Transacción sin respuesta final de Datafono.",
    titleAnulation: "Anulación sin respuesta final de Datafono.",
    approved: ["Transacción aprobada.", "Transacción realizada exitosamente."],
    // Las notas son la opción elegida: quedan en
    // credibanco_reconciliation_note para auditar el dinero registrado a mano.
    optionApproved: "La compra aparece APROBADA",
    optionAbsent: "No aparece, o aparece rechazada",
    optionOther: "Aparece una ANULACIÓN u otra operación",
    optionAnulationOk: "Aparece la ANULACIÓN aprobada",
    // No es una opción del cajero: la escribe la recuperación automática.
    optionRecovered: "Recuperada del datáfono (función 00)",
    mismatchAmount: [
        "El monto no coincide",
        "El datáfono muestra %s y el pago era %s. No cobre de nuevo: avise a IT.",
    ],
    mismatchAnulation: [
        "Los datos no coinciden",
        "La autorización o el recibo no coinciden con el pago original. " +
            "Verifique en el datáfono y digite de nuevo.",
    ],
    noOriginal: [
        "Faltan datos del pago original",
        "Este pago no guardó la autorización o el recibo original, así que no " +
            "se puede registrar la anulación. Registre la devolución manual y " +
            "avise a IT.",
    ],
    otherOperation: [
        "No cobre de nuevo",
        "La última operación del datáfono no es este cobro. No cobre de nuevo; " +
            "avise al administrador.",
    ],
};

// R-1: en Odoo 19 luxon es una variable global, no un módulo ES (igual que
// pos_store.js y closing_popup.js del núcleo).
const { DateTime } = luxon;

/**
 * «Hora del envío» para el diálogo: el timestamp que puso el servidor en
 * credibanco_set_pending (UTC), o el de esta pestaña si el servidor no
 * respondió. Cadena vacía o desconocida → «—».
 */
function formatSentAt(at) {
    if (!at) {
        return "—";
    }
    const dt =
        typeof at === "number"
            ? DateTime.fromMillis(at)
            : DateTime.fromISO(String(at).replace(" ", "T"), { zone: "utc" });
    return dt.isValid ? formatDateTime(dt) : "—";
}

function buildInfoLines({ amount, positions, sentAt }) {
    return [
        `${_t("Monto")}: ${money(amount)}`,
        `${_t("Caja (42)")}: ${positions[ANSWER.TERMINAL_ID] || "—"}`,
        `${_t("Transacción (53)")}: ${positions[ANSWER.TRANSACTION_NUMBER] || "—"}`,
        `${_t("Hora del envío")}: ${formatSentAt(sentAt)}`,
    ];
}

/**
 * La hora del envío de ESTA línea cuando la pestaña no la tiene (recarga):
 * la del servidor, si la pendiente registrada es de este mismo pedido.
 */
async function serverSentAt(pos, line) {
    const { pending } = await readMethodPending(pos, line.payment_method_id);
    const order = line.pos_order_id;
    if (pending && order && pending.order_uuid === order.uuid) {
        return pending.at || null;
    }
    return null;
}

/**
 * R-9: responsable de la conciliación, sin pedirle nada al cajero.
 *
 * Con pos_hr es el empleado conectado en la caja: los empleados comparten el
 * usuario de la sesión, así que `env.user` en el servidor no dice quién fue.
 * Sin pos_hr es el usuario de la caja. La clave de administrador la pide el
 * datáfono en la anulación; el POS no agrega otra.
 */
export function currentCashierName(pos) {
    return pos.getCashier?.()?.name || pos.user?.name || "";
}

function alertAndWait(pos, title, body) {
    return new Promise((resolve) => {
        pos.dialog.add(AlertDialog, { title, body }, { onClose: () => resolve() });
    });
}

/**
 * MOD-8/UX-3: la aprobación es una notificación, sin un diálogo que exija el
 * OK del cajero. Las respuestas de revisión siguen en diálogo.
 */
function notifyApproved(pos) {
    pos.notification?.add(_t(TEXTS.approved[1]), {
        type: "success",
        title: _t(TEXTS.approved[0]),
    });
}

/** `waiting` solo es el estado de «en vuelo»: sin vuelo, el botón es reintento. */
function normalizeRetry(line) {
    if (line.getPaymentStatus() === "waiting") {
        line.setPaymentStatus("retry");
    }
}

// ------------------------------------------------------------------
// Estado de la pendiente en el servidor (C-2)
// ------------------------------------------------------------------

/**
 * Registrar la venta antes de que el paquete salga.
 *
 * @returns {Promise<{pendingAt: String|null, blocked: Object|null,
 *   failed: Boolean}>}
 *   `blocked` es la pendiente de OTRO pedido que ocupa el datáfono, o `{}` si
 *   otra pestaña la estaba registrando en ese instante (R-13): el cobro no se
 *   debe enviar. `failed` indica que el servidor respondió con un error: sin
 *   saber si el datáfono está libre, el cobro tampoco se envía (A1). Sin
 *   conexión no se frena: quien llama ya revisó las pendientes de la pestaña
 *   (`findLocalPendingLine`) y la línea local marca la pendiente.
 */
export async function setMethodPending(pos, method, positions, amount, orderUuid) {
    try {
        const result = await pos.data.call(
            "pos.payment.method",
            "credibanco_set_pending",
            [[method.id]],
            {
                positions: JSON.stringify(positions),
                amount: amount || 0,
                order_uuid: orderUuid || "",
            }
        );
        if (result && result.ok === false) {
            return { pendingAt: null, blocked: result.pending || {}, failed: false };
        }
        return { pendingAt: result?.pending_at || null, blocked: null, failed: false };
    } catch (error) {
        console.warn(
            "Credibanco: no se pudo registrar la venta pendiente en el servidor",
            error
        );
        return {
            pendingAt: null,
            blocked: null,
            failed: !(error instanceof ConnectionLostError),
        };
    }
}

/**
 * Devolver true si el servidor confirmó; false si sigue pendiente allá. Con
 * `orderUuid` solo se libera la pendiente de ese pedido: una pestaña que
 * termina tarde no libera la venta que otra registró después.
 */
export async function clearMethodPending(pos, method, orderUuid = null, cashier = null) {
    try {
        const kwargs = {};
        if (orderUuid) {
            kwargs.order_uuid = orderUuid;
        }
        if (cashier) {
            kwargs.cashier = cashier;
        }
        await pos.data.call(
            "pos.payment.method",
            "credibanco_clear_pending",
            [[method.id]],
            kwargs
        );
        return true;
    } catch (error) {
        console.warn(
            "Credibanco: no se pudo limpiar la venta pendiente en el servidor",
            error
        );
        return false;
    }
}

/**
 * Pendiente fresca del datáfono, leída antes de cada cobro nuevo: otra
 * pestaña puede haber conciliado (o iniciado) una venta sobre el mismo
 * terminal desde que esta pestaña cargó.
 *
 * @returns {Promise<{pending: Object|null, failed: Boolean}>}
 *   `failed` es un error del servidor (A1): no se sabe si el datáfono está
 *   libre y no se cobra. Sin conexión, `pending` es null y `failed` false: se
 *   deja cobrar solo si la pestaña no tiene pendientes (`findLocalPendingLine`).
 */
export async function readMethodPending(pos, method) {
    try {
        const pending = await pos.data.call(
            "pos.payment.method",
            "credibanco_get_pending",
            [[method.id]]
        );
        return { pending: pending && pending.sale ? pending : null, failed: false };
    } catch (error) {
        console.warn("Credibanco: no se pudo consultar la venta pendiente", error);
        return { pending: null, failed: !(error instanceof ConnectionLostError) };
    }
}

/**
 * A1: otra línea de esta pestaña con una venta sin respuesta final en el
 * mismo datáfono. Es la protección que queda cuando el servidor no responde:
 * sin ella, una segunda venta saldría con la primera sin conciliar.
 */
export function findLocalPendingLine(pos, method, exceptLine = null) {
    return (
        pos.models["pos.payment"].find(
            (candidate) =>
                candidate !== exceptLine &&
                candidate.payment_method_id?.id === method.id &&
                candidate.credibanco_pending_sale
        ) || null
    );
}

/**
 * Auditoría de la conciliación (MOD-3): quién y cuándo, en el servidor.
 *
 * Antes del sello se sincroniza el pedido de las líneas, aunque ya exista en
 * el servidor: al recargar, Odoo 19 vuelve a leer del servidor los pedidos ya
 * sincronizados (`checkAndDeleteMissingOrders`) y esa copia reemplaza la del
 * navegador. Sin esta sincronización, una línea conciliada en el navegador
 * volvía a aparecer en espera y con la venta pendiente, y un cobro aprobado
 * en la conciliación quedaba sin aprobar en el servidor. Sin servidor queda
 * al menos la nota en la línea, que viaja con el pedido cuando vuelva.
 */
async function stampReconciliation(pos, lines, note, manual, cashier = null) {
    // R-10: el origen manual queda en la línea aunque el sello del servidor
    // falle: viaja con el pedido y el filtro «Conciliados manualmente» lo ve.
    for (const line of lines) {
        line.credibanco_reconciliation_note = note;
        if (manual) {
            line.credibanco_reconciliation = "manual";
        }
    }
    try {
        // Un registro local todavía no sincronizado tiene un id que no es un
        // número (el núcleo filtra igual: `typeof id === "number"`).
        const isServerId = (id) => typeof id === "number";
        const orders = [...new Set(lines.map((line) => line.pos_order_id).filter(Boolean))];
        if (orders.length) {
            try {
                await pos.syncAllOrders({ orders, throw: true });
            } catch (error) {
                console.warn(
                    "Credibanco: no se pudo sincronizar el pedido antes de conciliar",
                    error
                );
            }
        }
        const ids = lines.map((line) => line.id).filter(isServerId);
        if (ids.length) {
            await pos.data.call(
                "pos.payment",
                "credibanco_stamp_reconciliation",
                [ids],
                { note, manual: Boolean(manual), cashier: cashier || null }
            );
            return;
        }
    } catch (error) {
        console.warn(
            "Credibanco: no se pudo registrar la conciliación en el servidor",
            error
        );
    }
}

// ------------------------------------------------------------------
// Venta
// ------------------------------------------------------------------

/**
 * Abrir la conciliación guiada de `line` y aplicar lo que el cajero elige.
 *
 * @returns {Promise<Boolean>} true solo cuando la compra quedó registrada
 *   como aprobada (el llamador puede tratarla como un cobro exitoso).
 */
/**
 * Recuperación automática (función 00) aprobada: el datáfono devolvió la venta
 * y coincide con lo enviado (lo verifica `terminal._autoRecoverSale`). Se
 * registra como un cobro del terminal, sin intervención del cajero; la nota
 * deja constancia de que llegó por la recuperación.
 */
export async function applyRecoveredSale(pos, line, terminal, values) {
    const method = line.payment_method_id;
    const orderUuid = line.pos_order_id?.uuid || null;
    terminal._applyApprovedSale(line, values);
    line.credibanco_pending_sale = "";
    // Igual que M-2: aprobada antes de sincronizar el pedido.
    line.handlePaymentResponse(true);
    await clearMethodPending(pos, method, orderUuid);
    terminal._pendingSentAt = null;
    await stampReconciliation(
        pos,
        [line],
        TEXTS.optionRecovered,
        false,
        currentCashierName(pos)
    );
    notifyApproved(pos);
    return true;
}

export async function reconcileSalePending(pos, line, terminal) {
    const method = line.payment_method_id;
    const positions = readJson(line.credibanco_pending_sale) || {};
    // M-1: el monto que se envió al datáfono. Las pendientes anteriores a
    // 19.0.1.1.0 no lo traen y usan el de la línea.
    const sentAmount = Number(positions.amount);
    const amount = Number.isFinite(sentAmount) && positions.amount !== undefined
        ? sentAmount
        : line.getAmount();
    const orderUuid = line.pos_order_id?.uuid || null;
    const sentAt = (terminal && terminal._pendingSentAt) || (await serverSentAt(pos, line));

    const payload = await makeAwaitable(pos.dialog, CredibancoReconcilePopup, {
        title: _t(TEXTS.titleSale),
        mode: "sale",
        info: buildInfoLines({ amount, positions, sentAt }),
    });

    if (!payload) {
        normalizeRetry(line);
        return false;
    }

    if (payload.option === "approved") {
        const typed = parseInt(payload.amount, 10);
        if (!(Number.isFinite(typed) && Math.round(typed) === Math.round(amount))) {
            // El monto del datáfono no es el del pago: se bloquea y se avisa a IT.
            pos.dialog.add(AlertDialog, {
                title: _t(TEXTS.mismatchAmount[0]),
                body: _t(TEXTS.mismatchAmount[1], money(typed), money(amount)),
            });
            normalizeRetry(line);
            return false;
        }
        // R-9: quien concilia queda registrado como responsable.
        const cashier = currentCashierName(pos);
        const values = {
            [ANSWER.AUTHORIZATION_CODE]: normalizeAuthorization(payload.authorization),
            [ANSWER.REFERENCE]: normalizeReceipt(payload.receipt),
            [ANSWER.TOTAL]: String(Math.round(typed)),
        };
        if (line.getAmount() !== amount) {
            line.setAmount(amount);
        }
        if (terminal) {
            terminal._applyApprovedSale(line, values);
        } else {
            line.credibanco_approval_number = values[ANSWER.AUTHORIZATION_CODE];
            line.credibanco_response = JSON.stringify(withoutCardData(values));
        }
        line.credibanco_pending_sale = "";
        // M-2: la línea queda aprobada antes de sincronizar el pedido: si la
        // pestaña muere justo después, el servidor ya tiene un pago aprobado y
        // no una línea en reintento que ofrecería volver a cobrar.
        line.handlePaymentResponse(true);
        await clearMethodPending(pos, method, orderUuid);
        if (terminal) {
            terminal._pendingSentAt = null;
        }
        await stampReconciliation(pos, [line], TEXTS.optionApproved, true, cashier);
        notifyApproved(pos);
        return true;
    }

    if (payload.option === "absent") {
        line.credibanco_pending_sale = "";
        // Antes del sello: la sincronización del pedido lleva este estado.
        line.setPaymentStatus("retry");
        await clearMethodPending(pos, method, orderUuid);
        if (terminal) {
            terminal._pendingSentAt = null;
        }
        await stampReconciliation(pos, [line], TEXTS.optionAbsent, false);
        return false;
    }

    // «Aparece una ANULACIÓN u otra operación»: queda registrado y NADA se
    // limpia. La pendiente local y la del servidor siguen ahí, así que ni esta
    // línea ni ningún otro pedido puede volver a cobrar a ese datáfono.
    await stampReconciliation(pos, [line], TEXTS.optionOther, false);
    pos.dialog.add(AlertDialog, {
        title: _t(TEXTS.otherOperation[0]),
        body: _t(TEXTS.otherOperation[1]),
    });
    normalizeRetry(line);
    return false;
}

// ------------------------------------------------------------------
// Anulación
// ------------------------------------------------------------------

/**
 * Conciliación guiada de una anulación sin respuesta final. A diferencia de
 * la venta, un dato que no coincide con el pago original vuelve al formulario
 * para digitar de nuevo: reenviar la trama en este caso podría anular otra
 * cosa.
 *
 * @returns {Promise<Boolean>} true si la anulación quedó registrada.
 */
export async function reconcileAnulationPending(pos, line, terminal) {
    const answer =
        (terminal && terminal._readAnswer(line)) ||
        readJson(line.credibanco_response) ||
        {};
    const positions =
        (terminal && terminal._sentPositions(line)) ||
        readJson(line.credibanco_pending_sale) ||
        {};
    const sentAt = terminal ? terminal._pendingAnulationAt : null;
    const info = buildInfoLines({
        amount: Math.abs(line.getAmount()),
        positions,
        sentAt,
    });

    for (;;) {
        const payload = await makeAwaitable(pos.dialog, CredibancoReconcilePopup, {
            title: _t(TEXTS.titleAnulation),
            mode: "anulation",
            info,
        });
        if (!payload || payload.option === "absent") {
            // «No aparece»: no se registra nada; el pago sigue aprobado y la X
            // puede volver a intentar la anulación.
            return false;
        }
        if (payload.option !== "anulation_ok") {
            continue;
        }

        const originalApproval = normalizeAuthorization(line.credibanco_approval_number);
        const originalReceipt = normalizeReceipt(answer[ANSWER.REFERENCE]);
        if (!originalApproval || !originalReceipt) {
            await alertAndWait(pos, _t(TEXTS.noOriginal[0]), _t(TEXTS.noOriginal[1]));
            return false;
        }
        const typedApproval = normalizeAuthorization(payload.authorization);
        const typedReceipt = normalizeReceipt(payload.receipt);
        if (typedApproval !== originalApproval || typedReceipt !== originalReceipt) {
            await alertAndWait(
                pos,
                _t(TEXTS.mismatchAnulation[0]),
                _t(TEXTS.mismatchAnulation[1])
            );
            continue;
        }

        const cashier = currentCashierName(pos);
        const review = terminal
            ? terminal._addAnulationLine(line, {
                  [ANSWER.AUTHORIZATION_CODE]: typedApproval,
                  [ANSWER.REFERENCE]: typedReceipt,
              })
            : null;
        const anulation = line.pos_order_id?.payment_ids?.find(
            (payment) => payment.credibanco_anulation_of === line.uuid
        );
        if (anulation) {
            await stampReconciliation(
                pos,
                [anulation],
                TEXTS.optionAnulationOk,
                true,
                cashier
            );
        }
        notifyApproved(pos);
        if (review) {
            await alertAndWait(pos, review.title, review.body);
        }
        return true;
    }
}
