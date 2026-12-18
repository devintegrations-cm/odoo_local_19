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
 *
 * 19.0.1.2.1: «Recuperar venta» desde «Tipo de pago» (`recoverSalePending`) lleva a un
 * pedido cualquiera la venta pendiente cuyo pedido ya no está en la caja, y
 * la conciliación de un pedido no acepta «APROBADA» si el servidor confirma
 * que su venta ya se liberó o se recuperó en otro pedido.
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
    // 19.0.1.2.1: recuperar en este pedido una venta cuyo pedido se perdió.
    titleRecover: "Recuperar venta",
    optionRecoveredHere: "Recuperada en otro pedido (F1 Consulta)",
    optionReleasedAbsent: "Recuperación: no aparece en el datáfono",
    recoverHint: "En el datáfono pulse F1 Consulta y elija lo que ve.",
    noPendingToRecover: [
        "No hay ventas por recuperar",
        "Este datáfono no tiene ninguna venta enviada sin respuesta. Cobre " +
            "normalmente.",
    ],
    recoverUnknown: [
        "No se pudo consultar el datáfono",
        "No se pudo leer la venta pendiente en el servidor. Revise la conexión " +
            "e intente de nuevo.",
    ],
    recoverTooSoon: [
        "La venta puede seguir en curso",
        "La venta se envió hace poco y el datáfono todavía puede estar " +
            "procesándola. Espere unos %s minuto(s) e intente de nuevo.",
    ],
    recoverOwnLine: [
        "La venta está en este pedido",
        "Esta venta pendiente es de este pedido: recupérela con «Recuperar " +
            "venta» en su línea de pago.",
    ],
    recoverOtherOrder: [
        "La venta está en otro pedido de la caja",
        "Esta venta pendiente pertenece al pedido %s, que sigue en la caja. " +
            "Recupérela allí con «Recuperar venta» en su línea de pago.",
    ],
    recoverMethodMissing: [
        "Método de pago no disponible",
        "La venta se envió con el método %s, que no está en esta caja. " +
            "Recupérela desde una caja que lo tenga o avise al administrador.",
    ],
    recoverExceedsDue: [
        "El monto supera el saldo",
        "La venta del datáfono es de %s y el saldo de este pedido es %s. " +
            "Recupérela en un pedido con ese saldo.",
    ],
    recoverChanged: [
        "La venta ya no está pendiente",
        "Otra caja concilió o liberó esta venta mientras tanto. No se " +
            "registró nada.",
    ],
    recoverReleased: [
        "Datáfono liberado",
        "La venta no aparece en el datáfono y quedó liberada. Cobre " +
            "normalmente.",
    ],
    alreadyReleased: [
        "Esta venta ya no está pendiente",
        "La venta de este pago ya se liberó o se recuperó en otro pedido, así " +
            "que no se puede registrar aquí como aprobada. Si F1 Consulta la " +
            "muestra aprobada, avise al administrador.",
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

function buildInfoLines({ amount, positions, sentAt, method = null }) {
    const lines = [`${_t("Monto")}: ${money(amount)}`];
    if (method) {
        lines.push(`${_t("Método")}: ${method.name}`);
    }
    lines.push(
        `${_t("Caja (42)")}: ${positions[ANSWER.TERMINAL_ID] || "—"}`,
        `${_t("Transacción (53)")}: ${positions[ANSWER.TRANSACTION_NUMBER] || "—"}`,
        `${_t("Hora del envío")}: ${formatSentAt(sentAt)}`
    );
    return lines;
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
        if (result && result.ok === false && result.archived) {
            // I-2: el servidor no registra ventas en un datáfono archivado.
            return {
                pendingAt: null,
                blocked: null,
                archived: result.terminal || { active: false },
                failed: false,
            };
        }
        if (result && result.ok === false) {
            return {
                pendingAt: null,
                blocked: result.pending || {},
                archived: null,
                failed: false,
            };
        }
        return {
            pendingAt: result?.pending_at || null,
            blocked: null,
            archived: null,
            failed: false,
        };
    } catch (error) {
        console.warn(
            "Credibanco: no se pudo registrar la venta pendiente en el servidor",
            error
        );
        return {
            pendingAt: null,
            blocked: null,
            archived: null,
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
 * Pendiente fresca del datáfono y su configuración, leídas antes de cada
 * cobro nuevo: otra pestaña puede haber conciliado (o iniciado) una venta
 * sobre el mismo terminal desde que esta pestaña cargó, y el datáfono puede
 * haberse reconfigurado con la caja abierta (19.0.1.2.0, C-2).
 *
 * @returns {Promise<{pending: Object|null, terminal: Object|null,
 *   failed: Boolean}>}
 *   `failed` es un error del servidor (A1): no se sabe si el datáfono está
 *   libre y no se cobra. Sin conexión, `pending` es null y `failed` false: se
 *   deja cobrar solo si la pestaña no tiene pendientes (`findLocalPendingLine`).
 *   `terminal` es la configuración vigente del datáfono (nombre, host, puerto,
 *   espera, recuperación, archivado) o null si el servidor no la trajo.
 *   `offline` distingue «sin conexión» de «el servidor dice que no hay
 *   pendiente»: solo la segunda es una respuesta.
 */
export async function readMethodPending(pos, method) {
    try {
        const result = await pos.data.call(
            "pos.payment.method",
            "credibanco_get_pending",
            [[method.id]]
        );
        return {
            pending: result && result.sale ? result : null,
            terminal:
                result && typeof result.terminal === "object" && result.terminal
                    ? result.terminal
                    : null,
            failed: false,
            offline: false,
        };
    } catch (error) {
        console.warn("Credibanco: no se pudo consultar la venta pendiente", error);
        const offline = error instanceof ConnectionLostError;
        return { pending: null, terminal: null, failed: !offline, offline };
    }
}

/**
 * 19.0.1.2.1: ¿la venta pendiente de esta línea sigue viva en el servidor?
 *
 * Solo se puede afirmar que no cuando la línea quedó registrada en el
 * servidor al enviarse (`registered`, lo escribe `_runSale`) y el servidor
 * responde que el datáfono no tiene esa venta: se liberó o se recuperó en
 * otro pedido. Sin respuesta, o con una línea enviada sin conexión o anterior
 * a esta versión, no se sabe y se deja conciliar como siempre.
 *
 * @returns {Promise<Boolean>} false solo cuando el servidor confirma que ya
 *   no está pendiente.
 */
async function salePendingStillOpen(pos, line, positions) {
    if (!positions.registered) {
        return true;
    }
    const { pending, failed, offline } = await readMethodPending(
        pos,
        line.payment_method_id
    );
    if (failed || offline) {
        return true;
    }
    const orderUuid = line.pos_order_id?.uuid || null;
    return Boolean(pending && orderUuid && pending.order_uuid === orderUuid);
}

/**
 * A1: otra línea de esta pestaña con una venta sin respuesta final en el
 * mismo datáfono. Es la protección que queda cuando el servidor no responde:
 * sin ella, una segunda venta saldría con la primera sin conciliar.
 *
 * 19.0.1.2.0: se compara por datáfono (``credibanco_terminal_key``), no por
 * método: crédito y débito comparten equipo y la pendiente es una sola. Sin
 * clave (método sin datáfono o datos de sesión sin el campo) solo cuenta el
 * mismo método: mezclar ids de método con ids de datáfono podría bloquear un
 * equipo ajeno cuyo id coincide con el de un método.
 */
export function findLocalPendingLine(pos, method, exceptLine = null) {
    if (!method?.id) {
        return null;
    }
    const key = method.credibanco_terminal_key || null;
    const sameTerminal = (candidate) => {
        const other = candidate.payment_method_id;
        if (!other) {
            return false;
        }
        return key ? other.credibanco_terminal_key === key : other.id === method.id;
    };
    return (
        pos.models["pos.payment"].find(
            (candidate) =>
                candidate !== exceptLine &&
                candidate.credibanco_pending_sale &&
                sameTerminal(candidate)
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

/**
 * Abrir la conciliación guiada de `line` y aplicar lo que el cajero elige.
 *
 * @returns {Promise<Boolean>} true solo cuando la compra quedó registrada
 *   como aprobada (el llamador puede tratarla como un cobro exitoso).
 */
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
        // 19.0.1.2.1: si la venta ya se liberó o se recuperó en otro pedido,
        // registrarla aquí la contaría dos veces. Solo queda «No aparece».
        if (!(await salePendingStillOpen(pos, line, positions))) {
            pos.dialog.add(AlertDialog, {
                title: _t(TEXTS.alreadyReleased[0]),
                body: _t(TEXTS.alreadyReleased[1]),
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
// Recuperar una venta cuyo pedido se perdió (19.0.1.2.1)
// ------------------------------------------------------------------

/**
 * «Recuperar venta» desde «Tipo de pago» de `order`.
 *
 * Caso: el POS murió con una venta en el aire y su pedido no volvió (otro
 * equipo, navegador limpio, pedido eliminado). La venta pendiente del
 * servidor dice qué se envió (monto, método, hora, 42 y 53); F1 Consulta en
 * el datáfono dice qué pasó. El cajero une las dos cosas, igual que en la
 * conciliación guiada, pero sobre el pedido que tiene abierto.
 *
 * Reglas:
 * - Sin venta pendiente en el servidor no hay nada que recuperar: no se
 *   registra un pago con tarjeta sin prueba de que salió al datáfono.
 * - Si el pedido de la venta sigue en esta caja, se concilia allí (el pago
 *   debe quedar en su pedido, no duplicarse en otro).
 * - El pago se registra con el método con que se envió (crédito o débito,
 *   lo que va a la DIAN), aunque el cajero haya tocado el otro.
 * - El monto es el de la pendiente, no mayor que el saldo del pedido, y el
 *   que digita el cajero desde F1 debe ser el mismo.
 *
 * @param {Object} pos
 * @param {Object} order pedido donde se registra el pago
 * @param {Object} method método Credibanco que tocó el cajero (da el datáfono)
 * @param {Function} createLine `async (method, amount) => line|null`: crea la
 *   línea de pago en `order` (la pantalla de pago sabe hacerlo)
 * @returns {Promise<Boolean>} true si la venta quedó registrada aprobada
 */
export async function recoverSalePending(pos, order, method, createLine) {
    const { pending, failed, offline } = await readMethodPending(pos, method);
    if (failed || offline) {
        await alertAndWait(pos, _t(TEXTS.recoverUnknown[0]), _t(TEXTS.recoverUnknown[1]));
        return false;
    }
    if (!pending) {
        await alertAndWait(
            pos,
            _t(TEXTS.noPendingToRecover[0]),
            _t(TEXTS.noPendingToRecover[1])
        );
        return false;
    }

    // Una venta enviada hace menos que la espera del datáfono puede seguir en
    // curso (otra pestaña esperando la respuesta): F1 todavía no la muestra
    // y «No aparece» la liberaría en pleno cobro.
    const timeout = (Number(method.payment_terminal?._terminalConfig?.().timeout) || 160) + 30;
    const sentMs = pending.at ? Date.parse(`${String(pending.at).replace(" ", "T")}Z`) : NaN;
    const ageSeconds = Number.isFinite(sentMs) ? (Date.now() - sentMs) / 1000 : 0;
    if (ageSeconds <= timeout) {
        await alertAndWait(
            pos,
            _t(TEXTS.recoverTooSoon[0]),
            _t(TEXTS.recoverTooSoon[1], Math.ceil((timeout - ageSeconds) / 60))
        );
        return false;
    }

    // El pedido de la venta sigue en esta caja con su pago pendiente: se
    // recupera en esa línea. Si el pedido está pero sin la línea (se eliminó),
    // no hay dónde recuperarla allá y se sigue aquí.
    const original = pending.order_uuid
        ? pos.models["pos.order"].find((candidate) => candidate.uuid === pending.order_uuid)
        : null;
    const originalHasLine = Boolean(
        original?.payment_ids?.some((candidate) => candidate.credibanco_pending_sale)
    );
    if (original && !original.finalized && originalHasLine) {
        // El pedido de la venta está en esta caja: se concilia en su línea.
        const own = original === order;
        await alertAndWait(
            pos,
            _t(own ? TEXTS.recoverOwnLine[0] : TEXTS.recoverOtherOrder[0]),
            own
                ? _t(TEXTS.recoverOwnLine[1])
                : _t(
                      TEXTS.recoverOtherOrder[1],
                      original.getName?.() || original.name || original.uuid
                  )
        );
        return false;
    }

    const sentMethodId = pending.payment_method_id || method.id;
    const sentMethod = pos.models["pos.payment.method"].get(sentMethodId);
    if (!sentMethod) {
        await alertAndWait(
            pos,
            _t(TEXTS.recoverMethodMissing[0]),
            _t(TEXTS.recoverMethodMissing[1], pending.payment_method_name || sentMethodId)
        );
        return false;
    }

    const positions = readJson(pending.sale) || {};
    const amount = Number(pending.amount) || 0;
    const due = order.currency.round(order.remainingDue);
    if (!(amount > 0) || Math.round(amount) > Math.round(due)) {
        await alertAndWait(
            pos,
            _t(TEXTS.recoverExceedsDue[0]),
            _t(TEXTS.recoverExceedsDue[1], money(amount), money(due))
        );
        return false;
    }

    const payload = await makeAwaitable(pos.dialog, CredibancoReconcilePopup, {
        title: _t(TEXTS.titleRecover),
        mode: "sale",
        info: [
            ...buildInfoLines({ amount, positions, sentAt: pending.at, method: sentMethod }),
            _t(TEXTS.recoverHint),
        ],
    });
    if (!payload) {
        return false;
    }
    const cashier = currentCashierName(pos);

    if (payload.option === "absent") {
        // Con el pedido de la venta: libera solo esa pendiente, nunca una
        // venta que otra caja haya registrado después.
        await clearMethodPending(pos, sentMethod, pending.order_uuid || null, cashier);
        await alertAndWait(pos, _t(TEXTS.recoverReleased[0]), _t(TEXTS.recoverReleased[1]));
        return false;
    }
    if (payload.option !== "approved") {
        // «Otra operación»: no se toca nada, igual que en la conciliación.
        await alertAndWait(pos, _t(TEXTS.otherOperation[0]), _t(TEXTS.otherOperation[1]));
        return false;
    }

    const typed = parseInt(payload.amount, 10);
    if (!(Number.isFinite(typed) && Math.round(typed) === Math.round(amount))) {
        await alertAndWait(
            pos,
            _t(TEXTS.mismatchAmount[0]),
            _t(TEXTS.mismatchAmount[1], money(typed), money(amount))
        );
        return false;
    }
    // Mientras el cajero miraba F1, otra caja pudo conciliar o liberar la
    // venta: se vuelve a leer y debe ser exactamente la misma.
    const again = await readMethodPending(pos, method);
    if (
        !again.pending ||
        again.pending.sale !== pending.sale ||
        again.pending.order_uuid !== pending.order_uuid
    ) {
        await alertAndWait(pos, _t(TEXTS.recoverChanged[0]), _t(TEXTS.recoverChanged[1]));
        return false;
    }

    const line = await createLine(sentMethod, amount);
    if (!line) {
        return false;
    }
    const values = {
        [ANSWER.AUTHORIZATION_CODE]: normalizeAuthorization(payload.authorization),
        [ANSWER.REFERENCE]: normalizeReceipt(payload.receipt),
        [ANSWER.TOTAL]: String(Math.round(typed)),
    };
    // 42 y 53 de la venta original: identifican la operación en el datáfono
    // y la anulación los necesita.
    line.credibanco_cash_register = positions[ANSWER.TERMINAL_ID] || "";
    line.credibanco_number_transaction = positions[ANSWER.TRANSACTION_NUMBER] || "";
    const terminal = sentMethod.payment_terminal;
    if (terminal?._applyApprovedSale) {
        terminal._applyApprovedSale(line, values);
    } else {
        line.credibanco_approval_number = values[ANSWER.AUTHORIZATION_CODE];
        line.credibanco_response = JSON.stringify(withoutCardData(values));
    }
    line.credibanco_pending_sale = "";
    // Igual que M-2: aprobada antes de sincronizar el pedido.
    line.handlePaymentResponse(true);
    await clearMethodPending(pos, sentMethod, pending.order_uuid || null, cashier);
    await stampReconciliation(pos, [line], TEXTS.optionRecoveredHere, true, cashier);
    notifyApproved(pos);
    return true;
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
