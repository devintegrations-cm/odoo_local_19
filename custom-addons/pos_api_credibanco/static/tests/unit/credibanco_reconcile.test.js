import { beforeEach, test, expect } from "@odoo/hoot";
import { patchTranslations, patchWithCleanup } from "@web/../tests/web_test_helpers";
import { localization } from "@web/core/l10n/localization";
import {
    findLocalPendingLine,
    reconcileSalePending,
    recoverSalePending,
    setMethodPending,
    reconcileAnulationPending,
} from "@pos_api_credibanco/app/utils/payment/credibanco_reconcile";
import { ConnectionLostError } from "@web/core/network/rpc";

// Los textos pasan por _t(): sin traducciones cargadas, convertirlos a texto
// lanza «translations have not been loaded».
beforeEach(() => {
    patchTranslations();
    // «Hora del envío» se formatea con la localización de Odoo, que en estas
    // pruebas unitarias no se carga (igual que en formatters.test.js del núcleo).
    patchWithCleanup(localization, {
        dateTimeFormat: "MM/dd/yyyy HH:mm:ss",
        dateFormat: "MM/dd/yyyy",
        timeFormat: "HH:mm:ss",
    });
});

/**
 * Pos mínimo para la conciliación guiada (MOD-3): el diálogo responde con lo
 * que el «cajero» elige en cada paso y los RPC del servidor se registran para
 * poderlos afirmar.
 */
function makePos(steps = [], { config = {}, cashier = { name: "Ana Cajera" } } = {}) {
    const calls = [];
    const dialogs = [];
    const notifications = [];
    return {
        calls,
        dialogs,
        notifications,
        dialog: {
            add: (comp, props, options) => {
                dialogs.push({ comp, props });
                const awaited = props.getPayload || props.confirm;
                if (awaited) {
                    const step = steps.shift();
                    if (props.getPayload) {
                        if (step !== undefined) {
                            props.getPayload(step);
                        }
                        options?.onClose?.();
                    } else if (step) {
                        props.confirm();
                    } else {
                        props.cancel();
                    }
                } else {
                    options?.onClose?.();
                }
            },
        },
        notification: {
            add: (message, options) => notifications.push({ message, options }),
        },
        data: {
            call: async (model, method, args, kwargs) => {
                calls.push({ model, method, args, kwargs });
                if (method === "credibanco_set_pending") {
                    return { pending_at: "2026-12-11 10:00:00" };
                }
                if (method === "credibanco_clear_pending" || method === "credibanco_stamp_reconciliation") {
                    return true;
                }
                if (method === "credibanco_get_pending") {
                    return false;
                }
                return null;
            },
        },
        syncAllOrders: async () => calls.push({ model: "pos.order", method: "syncAllOrders" }),
        config,
        user: { name: "Usuario Caja" },
        getCashier: () => cashier,
    };
}

function makeLine({ amount = 11000, status = "waiting", pending = "", approval = "", response = "", ...overrides } = {}) {
    return {
        id: 42,
        uuid: "line-1",
        credibanco_pending_sale: pending,
        credibanco_approval_number: approval,
        credibanco_response: response,
        credibanco_reconciliation_note: "",
        payment_method_id: { id: 105 },
        pos_order_id: { uuid: "order-1" },
        _status: status,
        handled: null,
        getAmount() {
            return amount;
        },
        getPaymentStatus() {
            return this._status;
        },
        setPaymentStatus(value) {
            this._status = value;
        },
        handlePaymentResponse(value) {
            this.handled = value;
        },
        ...overrides,
    };
}

function rpcCalls(pos, method) {
    return pos.calls.filter((call) => call.method === method);
}

// RPC que cambian algo (la consulta de la pendiente es solo lectura).
function writeCalls(pos) {
    return pos.calls.filter((call) => call.method !== "credibanco_get_pending");
}


test("conciliación de venta: «aprobada» con el monto correcto registra el pago", async () => {
    const pos = makePos([
        { option: "approved", amount: "11000", authorization: "572492", receipt: "78" },
    ]);
    const line = makeLine({ pending: JSON.stringify({ "42": "CAJA01", "53": "TRX011" }) });
    const terminal = null;

    const result = await reconcileSalePending(pos, line, terminal);

    expect(result).toBe(true);
    expect(line.credibanco_pending_sale).toBe("");
    expect(line.credibanco_approval_number).toBe("572492");
    expect(JSON.parse(line.credibanco_response)["40"]).toBe("11000");
    // R-4: F1 muestra «78»; se guarda en la forma del protocolo.
    expect(JSON.parse(line.credibanco_response)["43"]).toBe("000078");
    // R-10: el origen manual queda en la línea aunque el sello falle.
    expect(line.credibanco_reconciliation).toBe("manual");
    expect(line.handled).toBe(true);
    // La pendiente del servidor se limpia y la conciliación queda marcada
    // como manual con la nota de la opción elegida.
    expect(rpcCalls(pos, "credibanco_clear_pending")).toHaveLength(1);
    const stamp = rpcCalls(pos, "credibanco_stamp_reconciliation");
    expect(stamp).toHaveLength(1);
    expect(stamp[0].kwargs.manual).toBe(true);
    expect(stamp[0].kwargs.note).toInclude("APROBADA");
    // R-9: el cajero conectado queda como responsable, sin pedirle nada.
    expect(stamp[0].kwargs.cashier).toBe("Ana Cajera");
    // MOD-8/UX-3: aprobación como notificación de éxito, sin diálogo.
    expect(pos.notifications).toHaveLength(1);
    expect(pos.notifications[0].options.type).toBe("success");
});

test("conciliación de venta: «aprobada» con otro monto no registra nada", async () => {
    const pos = makePos([
        { option: "approved", amount: "9999", authorization: "572492", receipt: "000078" },
    ]);
    const line = makeLine({ pending: JSON.stringify({ "42": "CAJA01" }) });

    const result = await reconcileSalePending(pos, line, null);

    expect(result).toBe(false);
    // Sin limpiar la pendiente: el datáfono sigue bloqueado para cobros (C-2).
    expect(line.credibanco_pending_sale).not.toBe("");
    expect(rpcCalls(pos, "credibanco_clear_pending")).toHaveLength(0);
    expect(rpcCalls(pos, "credibanco_stamp_reconciliation")).toHaveLength(0);
    expect(line.handled).toBe(null);
    expect(line.getPaymentStatus()).toBe("retry");
    const alert = pos.dialogs.find((dialog) => !dialog.props.getPayload);
    expect(alert.props.title).toInclude("El monto no coincide");
});

test("M-1: «aprobada» compara contra el monto enviado, no contra la línea editada", async () => {
    const pos = makePos([
        { option: "approved", amount: "11000", authorization: "572492", receipt: "78" },
    ]);
    let lineAmount = 5000;
    const line = makeLine({
        pending: JSON.stringify({ "42": "CAJA01", "53": "TRX011", amount: 11000 }),
        getAmount: () => lineAmount,
        setAmount: (value) => (lineAmount = value),
    });

    expect(await reconcileSalePending(pos, line, null)).toBe(true);
    // El pago registrado es el que cobró el datáfono.
    expect(lineAmount).toBe(11000);
    expect(JSON.parse(line.credibanco_response)["40"]).toBe("11000");
});

test("M-2: la línea queda aprobada antes de sincronizar el pedido", async () => {
    const pos = makePos([
        { option: "approved", amount: "11000", authorization: "572492", receipt: "78" },
    ]);
    // Sin id del servidor: la conciliación sincroniza el pedido para sellarla.
    const line = makeLine({ id: "local-1", pending: JSON.stringify({ "42": "CAJA01" }) });
    let handledAtSync = "not synced";
    pos.syncAllOrders = async () => {
        handledAtSync = line.handled;
    };

    expect(await reconcileSalePending(pos, line, null)).toBe(true);
    expect(handledAtSync).toBe(true);
});

test("conciliación de venta: «no aparece» limpia la pendiente y permite reintentar", async () => {
    const pos = makePos([{ option: "absent" }]);
    const line = makeLine({ pending: JSON.stringify({ "42": "CAJA01" }) });

    const result = await reconcileSalePending(pos, line, null);

    expect(result).toBe(false);
    expect(line.credibanco_pending_sale).toBe("");
    expect(rpcCalls(pos, "credibanco_clear_pending")).toHaveLength(1);
    const stamp = rpcCalls(pos, "credibanco_stamp_reconciliation");
    expect(stamp).toHaveLength(1);
    expect(stamp[0].kwargs.manual).toBe(false);
    expect(stamp[0].kwargs.note).toInclude("No aparece");
    expect(line.getPaymentStatus()).toBe("retry");
});

test("recarga: un pedido ya sincronizado se reenvía con la línea conciliada", async () => {
    // Al recargar, Odoo 19 reemplaza los pedidos sincronizados por su copia del
    // servidor: la conciliación tiene que llegar allá o la línea reaparece
    // en espera y con la venta pendiente.
    const pos = makePos([{ option: "absent" }]);
    const order = { uuid: "order-1", id: 3134 };
    const line = makeLine({ id: 2591, pos_order_id: order, pending: JSON.stringify({ "42": "CAJA01" }) });
    let synced = null;
    pos.syncAllOrders = async (options) => {
        synced = {
            orders: options?.orders,
            status: line.getPaymentStatus(),
            pending: line.credibanco_pending_sale,
        };
    };

    expect(await reconcileSalePending(pos, line, null)).toBe(false);
    expect(synced.orders).toEqual([order]);
    expect(synced.status).toBe("retry");
    expect(synced.pending).toBe("");
});

test("conciliación de venta: «otra operación» no limpia ni registra el cobro", async () => {
    const pos = makePos([{ option: "other" }]);
    const line = makeLine({ pending: JSON.stringify({ "42": "CAJA01" }) });

    const result = await reconcileSalePending(pos, line, null);

    expect(result).toBe(false);
    // Regla 2: nada se limpia; la venta sigue pendiente y el datáfono, ocupado.
    expect(line.credibanco_pending_sale).not.toBe("");
    expect(rpcCalls(pos, "credibanco_clear_pending")).toHaveLength(0);
    const stamp = rpcCalls(pos, "credibanco_stamp_reconciliation");
    expect(stamp).toHaveLength(1);
    expect(stamp[0].kwargs.note).toInclude("otra operación");
    const alert = pos.dialogs.find((dialog) => !dialog.props.getPayload);
    expect(alert.props.title).toInclude("No cobre de nuevo");
});

test("conciliación de venta: cerrar el diálogo no toca nada", async () => {
    const pos = makePos([]); // sin respuesta: el cajero cierra
    const line = makeLine({
        status: "waiting",
        pending: JSON.stringify({ "42": "CAJA01" }),
    });

    const result = await reconcileSalePending(pos, line, null);

    expect(result).toBe(false);
    expect(writeCalls(pos)).toHaveLength(0);
    expect(line.credibanco_pending_sale).not.toBe("");
    expect(line.getPaymentStatus()).toBe("retry");
});

test("conciliación de anulación: «no aparece» no registra nada", async () => {
    const pos = makePos([{ option: "absent" }]);
    const line = makeLine({
        amount: -11000,
        approval: "572492",
        credibanco_response: JSON.stringify({ "43": "000078", "1": "572492" }),
        credibanco_pending_sale: JSON.stringify({ "42": "CAJA01", "53": "TRX011" }),
    });

    const result = await reconcileAnulationPending(pos, line, null);

    expect(result).toBe(false);
    expect(pos.calls).toHaveLength(0);
    expect(line.credibanco_reconciliation_note).toBe("");
});

test("conciliación de anulación: autorización y recibo correctos registran la anulación", async () => {
    const pos = makePos([
        { option: "anulation_ok", authorization: "572492", receipt: "78" },
    ]);
    const line = makeLine({
        amount: -11000,
        approval: "572492",
        credibanco_response: JSON.stringify({ "43": "000078", "1": "572492" }),
        credibanco_pending_sale: JSON.stringify({ "42": "CAJA01", "53": "TRX011" }),
    });

    const result = await reconcileAnulationPending(pos, line, null);

    // R-4: «78» (F1 Consulta) coincide con «000078» (respuesta guardada).
    // La anulación no registra cobros ni toca la pendiente de venta: solo
    // avisa (UX-3) y quien audita es la línea negativa que crea el terminal.
    expect(result).toBe(true);
    expect(pos.calls).toHaveLength(0);
    expect(pos.notifications).toHaveLength(1);
    expect(pos.notifications[0].options.type).toBe("success");
});

test("conciliación de anulación: datos distintos vuelven a preguntar sin reenviar", async () => {
    const pos = makePos([
        { option: "anulation_ok", authorization: "OTRA", receipt: "000078" },
        { option: "anulation_ok", authorization: "572492", receipt: "000078" },
    ]);
    const line = makeLine({
        amount: -11000,
        approval: "572492",
        response: JSON.stringify({ "43": "000078", "1": "572492" }),
        pending: JSON.stringify({ "42": "CAJA01" }),
    });

    const result = await reconcileAnulationPending(pos, line, null);

    // Regla 3: el primer intento con datos distintos regresa al formulario y
    // el segundo, correcto, cierra la conciliación.
    expect(result).toBe(true);
    const alerts = pos.dialogs.filter(
        (dialog) => !dialog.props.getPayload && dialog.props.title
    );
    expect(alerts.some((dialog) => dialog.props.title.includes("Los datos no coinciden"))).toBe(true);
    expect(pos.notifications).toHaveLength(1);
    expect(pos.calls).toHaveLength(0);
});

test("conciliación de anulación: sin datos originales no se registra", async () => {
    const pos = makePos([{ option: "anulation_ok", authorization: "572492", receipt: "000078" }]);
    const line = makeLine({
        amount: -11000,
        approval: "",
        credibanco_response: "",
        credibanco_pending_sale: JSON.stringify({ "42": "CAJA01" }),
    });

    const result = await reconcileAnulationPending(pos, line, null);

    expect(result).toBe(false);
    expect(pos.calls).toHaveLength(0);
    const alerts = pos.dialogs.filter(
        (dialog) => !dialog.props.getPayload && dialog.props.title
    );
    expect(
        alerts.some((dialog) => dialog.props.title.includes("Faltan datos del pago original"))
    ).toBe(true);
});

test("conciliación de venta: autorización alfanumérica se guarda en mayúscula", async () => {
    const pos = makePos([
        { option: "approved", amount: "11000", authorization: "a1b2c3", receipt: "78" },
    ]);
    const line = makeLine({ pending: JSON.stringify({ "42": "CAJA01" }) });

    const result = await reconcileSalePending(pos, line, null);

    expect(result).toBe(true);
    // R-5: la autorización es alfanumérica de 6 (especificación 1.15).
    expect(line.credibanco_approval_number).toBe("A1B2C3");
    expect(pos.dialogs.filter((dialog) => !dialog.props.getPayload)).toHaveLength(0);
});

test("A1 por datáfono: crédito y débito del mismo equipo comparten la pendiente local", () => {
    // 19.0.1.2.0 (D4): una venta por débito sin respuesta bloquea el crédito
    // de la misma caja, porque es el mismo datáfono; otro datáfono no.
    const debit = { id: 4, credibanco_terminal_key: 7 };
    const credit = { id: 2, credibanco_terminal_key: 7 };
    const otherTerminal = { id: 9, credibanco_terminal_key: 8 };
    const pendingDebit = { payment_method_id: debit, credibanco_pending_sale: "{}" };
    const idleCredit = { payment_method_id: credit, credibanco_pending_sale: "" };
    const pos = { models: { "pos.payment": [pendingDebit, idleCredit] } };

    expect(findLocalPendingLine(pos, credit)).toBe(pendingDebit);
    expect(findLocalPendingLine(pos, debit, pendingDebit)).toBe(null);
    expect(findLocalPendingLine(pos, otherTerminal)).toBe(null);
    // M-4: sin la clave solo cuenta el mismo método; un método cuyo id
    // coincide con el del datáfono 7 no se confunde con él.
    expect(findLocalPendingLine(pos, { id: 4 })).toBe(pendingDebit);
    expect(findLocalPendingLine(pos, { id: 7 })).toBe(null);
    expect(findLocalPendingLine(pos, { id: 2 })).toBe(null);
});

test("I-2: el servidor rechaza la venta en un datáfono archivado", async () => {
    const archivedTerminal = { id: 7, active: false, name: "datafzg" };
    const pos = {
        data: {
            call: async () => ({ ok: false, archived: true, terminal: archivedTerminal }),
        },
    };
    const result = await setMethodPending(pos, { id: 2 }, {}, 1000, "uuid-a");
    expect(result).toEqual({
        pendingAt: null,
        blocked: null,
        archived: archivedTerminal,
        failed: false,
    });

    // Ocupado por otra venta: sigue siendo «blocked», no «archived».
    pos.data.call = async () => ({ ok: false, pending: { order_uuid: "uuid-b" } });
    const busy = await setMethodPending(pos, { id: 2 }, {}, 1000, "uuid-a");
    expect(busy.archived).toBe(null);
    expect(busy.blocked).toEqual({ order_uuid: "uuid-b" });
});

// ------------------------------------------------------------------
// 19.0.1.2.1: «Recuperar venta» desde «Tipo de pago» y protección contra
// registrar dos veces la misma venta
// ------------------------------------------------------------------

// Hora del servidor (UTC, "YYYY-MM-DD HH:MM:SS") de hace `minutes` minutos.
function serverTimeAgo(minutes) {
    return new Date(Date.now() - minutes * 60000).toISOString().slice(0, 19).replace("T", " ");
}

const CREDIT = { id: 105, name: "T. Credito Credibanco" };
const DEBIT = { id: 106, name: "T. Debito Credibanco" };

function lostPending(overrides = {}) {
    return {
        sale: JSON.stringify({ "42": "CAJA01", "53": "TRX011", amount: 11000 }),
        amount: 11000,
        order_uuid: "order-lost",
        at: serverTimeAgo(10),
        payment_method_id: DEBIT.id,
        payment_method_name: DEBIT.name,
        ...overrides,
    };
}

/**
 * Caja para `recoverSalePending`: `pendings` es la secuencia de respuestas de
 * credibanco_get_pending (una por lectura; la última se repite). Un valor
 * Error se lanza, para simular el servidor caído o sin conexión.
 */
function makeRecoverPos({ steps = [], pendings = [lostPending()], orders = [], methods = [CREDIT, DEBIT] } = {}) {
    const pos = makePos(steps);
    let reads = 0;
    const baseCall = pos.data.call;
    pos.data.call = async (model, method, args, kwargs) => {
        if (method === "credibanco_get_pending") {
            pos.calls.push({ model, method, args, kwargs });
            const answer = pendings[Math.min(reads++, pendings.length - 1)];
            if (answer instanceof Error) {
                throw answer;
            }
            return answer;
        }
        return baseCall(model, method, args, kwargs);
    };
    pos.models = {
        "pos.order": orders,
        "pos.payment.method": { get: (id) => methods.find((method) => method.id === id) },
        "pos.payment": [],
    };
    return pos;
}

function currentOrder(due = 20000) {
    return {
        uuid: "order-new",
        name: "Mesa 6",
        payment_ids: [],
        remainingDue: due,
        currency: { round: (value) => Math.round(value * 100) / 100 },
    };
}

/** `createLine` de la pantalla de pago: registra lo pedido y devuelve la línea. */
function lineFactory() {
    const created = [];
    const createLine = async (method, amount) => {
        const line = makeLine({ amount, status: "pending", payment_method_id: method });
        line.pos_order_id = { uuid: "order-new" };
        created.push({ method, amount, line });
        return line;
    };
    return { created, createLine };
}

function alertTitles(pos) {
    return pos.dialogs
        .filter((dialog) => !dialog.props.getPayload && !dialog.props.confirm)
        .map((dialog) => dialog.props.title);
}

const APPROVED_F1 = { option: "approved", amount: "11000", authorization: "572492", receipt: "78" };

test("recuperar: sin venta pendiente en el datáfono no hay nada que registrar", async () => {
    const pos = makeRecoverPos({ pendings: [false] });
    const { created, createLine } = lineFactory();

    expect(await recoverSalePending(pos, currentOrder(), CREDIT, createLine)).toBe(false);
    expect(alertTitles(pos)).toEqual(["No hay ventas por recuperar"]);
    expect(created).toEqual([]);
    expect(writeCalls(pos)).toEqual([]);
});

test("recuperar: error del servidor o sin conexión avisa y no registra", async () => {
    for (const error of [new Error("server"), new ConnectionLostError()]) {
        const pos = makeRecoverPos({ pendings: [error] });
        const { created, createLine } = lineFactory();
        expect(await recoverSalePending(pos, currentOrder(), CREDIT, createLine)).toBe(false);
        expect(alertTitles(pos)).toEqual(["No se pudo consultar el datáfono"]);
        expect(created).toEqual([]);
    }
});

test("recuperar: una venta reciente puede seguir en curso y no se ofrece", async () => {
    // 2 minutos < espera (160 s) + 30 s.
    const pos = makeRecoverPos({ pendings: [lostPending({ at: serverTimeAgo(2) })] });
    const { created, createLine } = lineFactory();

    expect(await recoverSalePending(pos, currentOrder(), CREDIT, createLine)).toBe(false);
    expect(alertTitles(pos)).toEqual(["La venta puede seguir en curso"]);
    expect(pos.dialogs.some((dialog) => dialog.props.getPayload)).toBe(false);
    expect(created).toEqual([]);
});

test("recuperar: si el pedido de la venta está en la caja con su pago pendiente, se recupera allá", async () => {
    const original = {
        uuid: "order-lost",
        name: "Mesa 7",
        finalized: false,
        payment_ids: [{ credibanco_pending_sale: "{}" }],
        getName: () => "Mesa 7",
    };
    const pos = makeRecoverPos({ orders: [original] });
    const { created, createLine } = lineFactory();

    expect(await recoverSalePending(pos, currentOrder(), CREDIT, createLine)).toBe(false);
    expect(alertTitles(pos)).toEqual(["La venta está en otro pedido de la caja"]);
    expect(pos.dialogs[0].props.body).toInclude("Mesa 7");
    expect(pos.dialogs[0].props.body).toInclude("Recuperar venta");
    expect(created).toEqual([]);

    // El mismo pedido abierto: se usa el botón de su línea.
    const own = makeRecoverPos({ orders: [original] });
    expect(await recoverSalePending(own, original, CREDIT, createLine)).toBe(false);
    expect(alertTitles(own)).toEqual(["La venta está en este pedido"]);
});

test("recuperar: el pedido de la venta está en la caja sin su pago pendiente: se recupera aquí", async () => {
    const original = { uuid: "order-lost", name: "Mesa 7", finalized: false, payment_ids: [] };
    const pos = makeRecoverPos({ steps: [APPROVED_F1], orders: [original] });
    const { created, createLine } = lineFactory();

    expect(await recoverSalePending(pos, currentOrder(), CREDIT, createLine)).toBe(true);
    expect(created).toHaveLength(1);
});

test("recuperar: el pago se registra con el método con que se envió la venta", async () => {
    // El cajero tocó crédito; la venta salió por débito (lo que va a la DIAN).
    const pos = makeRecoverPos({ steps: [APPROVED_F1] });
    const { created, createLine } = lineFactory();

    expect(await recoverSalePending(pos, currentOrder(), CREDIT, createLine)).toBe(true);
    expect(created[0].method).toBe(DEBIT);
    const popup = pos.dialogs.find((dialog) => dialog.props.getPayload);
    expect(popup.props.title).toBe("Recuperar venta");
    expect(popup.props.info.join("\n")).toInclude("T. Debito Credibanco");
    expect(popup.props.info.join("\n")).toInclude("F1 Consulta");
});

test("recuperar: método original que no está en la caja", async () => {
    const pos = makeRecoverPos({ methods: [CREDIT] });
    const { created, createLine } = lineFactory();

    expect(await recoverSalePending(pos, currentOrder(), CREDIT, createLine)).toBe(false);
    expect(alertTitles(pos)).toEqual(["Método de pago no disponible"]);
    expect(pos.dialogs[0].props.body).toInclude("T. Debito Credibanco");
    expect(created).toEqual([]);
});

test("recuperar: una venta mayor que el saldo del pedido no se registra", async () => {
    const pos = makeRecoverPos();
    const { created, createLine } = lineFactory();

    expect(await recoverSalePending(pos, currentOrder(5000), CREDIT, createLine)).toBe(false);
    expect(alertTitles(pos)).toEqual(["El monto supera el saldo"]);
    expect(created).toEqual([]);
});

test("recuperar: «aprobada» con otro monto no registra nada", async () => {
    const pos = makeRecoverPos({ steps: [{ ...APPROVED_F1, amount: "12000" }] });
    const { created, createLine } = lineFactory();

    expect(await recoverSalePending(pos, currentOrder(), CREDIT, createLine)).toBe(false);
    expect(alertTitles(pos)).toEqual(["El monto no coincide"]);
    expect(created).toEqual([]);
    expect(writeCalls(pos)).toEqual([]);
});

test("recuperar: si otra caja liberó la venta mientras se miraba F1, no se registra", async () => {
    const pos = makeRecoverPos({ steps: [APPROVED_F1], pendings: [lostPending(), false] });
    const { created, createLine } = lineFactory();

    expect(await recoverSalePending(pos, currentOrder(), CREDIT, createLine)).toBe(false);
    expect(alertTitles(pos)).toEqual(["La venta ya no está pendiente"]);
    expect(created).toEqual([]);
    expect(writeCalls(pos)).toEqual([]);

    // Otra venta distinta ocupa el datáfono en la relectura: tampoco.
    const other = makeRecoverPos({
        steps: [APPROVED_F1],
        pendings: [lostPending(), lostPending({ order_uuid: "order-otra" })],
    });
    const second = lineFactory();
    expect(await recoverSalePending(other, currentOrder(), CREDIT, second.createLine)).toBe(false);
    expect(second.created).toEqual([]);
});

test("recuperar: «aprobada» registra el pago en este pedido y libera el datáfono", async () => {
    const pos = makeRecoverPos({ steps: [APPROVED_F1] });
    const { created, createLine } = lineFactory();

    expect(await recoverSalePending(pos, currentOrder(), CREDIT, createLine)).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0].amount).toBe(11000);
    const line = created[0].line;
    expect(line.handled).toBe(true);
    expect(line.credibanco_pending_sale).toBe("");
    expect(line.credibanco_approval_number).toBe("572492");
    expect(JSON.parse(line.credibanco_response)["43"]).toBe("000078");
    // 42 y 53 de la venta original: la anulación los necesita.
    expect(line.credibanco_cash_register).toBe("CAJA01");
    expect(line.credibanco_number_transaction).toBe("TRX011");
    expect(line.credibanco_reconciliation).toBe("manual");
    expect(line.credibanco_reconciliation_note).toBe("Recuperada en otro pedido (F1 Consulta)");

    const cleared = rpcCalls(pos, "credibanco_clear_pending");
    expect(cleared).toHaveLength(1);
    expect(cleared[0].args).toEqual([[DEBIT.id]]);
    expect(cleared[0].kwargs).toEqual({ order_uuid: "order-lost", cashier: "Ana Cajera" });
    const stamp = rpcCalls(pos, "credibanco_stamp_reconciliation");
    expect(stamp).toHaveLength(1);
    expect(stamp[0].kwargs.manual).toBe(true);
    expect(stamp[0].kwargs.cashier).toBe("Ana Cajera");
    expect(pos.notifications).toHaveLength(1);
});

test("recuperar: con la interfaz del datáfono, el voucher sale de _applyApprovedSale", async () => {
    const applied = [];
    const debit = {
        ...DEBIT,
        payment_terminal: {
            _terminalConfig: () => ({ timeout: 160 }),
            _applyApprovedSale: (line, values) => {
                applied.push(values);
                line.credibanco_approval_number = values["1"];
            },
        },
    };
    const pos = makeRecoverPos({ steps: [APPROVED_F1], methods: [CREDIT, debit] });
    const { created, createLine } = lineFactory();

    expect(await recoverSalePending(pos, currentOrder(), CREDIT, createLine)).toBe(true);
    expect(applied).toHaveLength(1);
    expect(applied[0]["40"]).toBe("11000");
    expect(created[0].line.credibanco_approval_number).toBe("572492");
});

test("recuperar: «no aparece» libera solo esa venta y no registra pago", async () => {
    const pos = makeRecoverPos({ steps: [{ option: "absent" }] });
    const { created, createLine } = lineFactory();

    expect(await recoverSalePending(pos, currentOrder(), CREDIT, createLine)).toBe(false);
    expect(created).toEqual([]);
    const cleared = rpcCalls(pos, "credibanco_clear_pending");
    expect(cleared).toHaveLength(1);
    expect(cleared[0].kwargs.order_uuid).toBe("order-lost");
    expect(alertTitles(pos)).toEqual(["Datáfono liberado"]);
    expect(rpcCalls(pos, "credibanco_stamp_reconciliation")).toEqual([]);
});

test("recuperar: «otra operación» no libera ni registra", async () => {
    const pos = makeRecoverPos({ steps: [{ option: "other" }] });
    const { created, createLine } = lineFactory();

    expect(await recoverSalePending(pos, currentOrder(), CREDIT, createLine)).toBe(false);
    expect(created).toEqual([]);
    expect(writeCalls(pos)).toEqual([]);
    expect(alertTitles(pos)).toEqual(["No cobre de nuevo"]);
});

test("recuperar: cerrar el formulario no toca nada", async () => {
    const pos = makeRecoverPos({ steps: [undefined] });
    const { created, createLine } = lineFactory();

    expect(await recoverSalePending(pos, currentOrder(), CREDIT, createLine)).toBe(false);
    expect(created).toEqual([]);
    expect(writeCalls(pos)).toEqual([]);
});

// Protección en la recuperación de una línea (`reconcileSalePending`)

function registeredLine() {
    return makeLine({
        pending: JSON.stringify({ "42": "CAJA01", "53": "TRX011", amount: 11000, registered: true }),
    });
}

function guardPos(getPending) {
    const pos = makePos([APPROVED_F1]);
    const baseCall = pos.data.call;
    pos.data.call = async (model, method, args, kwargs) => {
        if (method === "credibanco_get_pending") {
            pos.calls.push({ model, method, args, kwargs });
            return getPending();
        }
        return baseCall(model, method, args, kwargs);
    };
    return pos;
}

test("doble registro: venta registrada que el servidor ya no tiene no se aprueba", async () => {
    const pos = guardPos(() => false);
    const line = registeredLine();

    expect(await reconcileSalePending(pos, line, null)).toBe(false);
    expect(alertTitles(pos)).toEqual(["Esta venta ya no está pendiente"]);
    expect(line.handled).toBe(null);
    expect(line.credibanco_pending_sale).not.toBe("");
    expect(writeCalls(pos)).toEqual([]);
});

test("doble registro: el datáfono tiene la venta de otro pedido: no se aprueba", async () => {
    const pos = guardPos(() => lostPending({ order_uuid: "order-otro" }));
    const line = registeredLine();

    expect(await reconcileSalePending(pos, line, null)).toBe(false);
    expect(alertTitles(pos)).toEqual(["Esta venta ya no está pendiente"]);
    expect(line.handled).toBe(null);
});

test("doble registro: la venta sigue pendiente para este pedido: se aprueba", async () => {
    const pos = guardPos(() => lostPending({ order_uuid: "order-1" }));
    const line = registeredLine();

    expect(await reconcileSalePending(pos, line, null)).toBe(true);
    expect(line.handled).toBe(true);
});

test("doble registro: una línea sin la marca «registered» se aprueba como antes", async () => {
    const pos = guardPos(() => false);
    const line = makeLine({ pending: JSON.stringify({ "42": "CAJA01", "53": "TRX011" }) });

    expect(await reconcileSalePending(pos, line, null)).toBe(true);
    expect(line.handled).toBe(true);
});

test("doble registro: sin conexión no se puede afirmar nada y se aprueba", async () => {
    const pos = guardPos(() => {
        throw new ConnectionLostError();
    });
    const line = registeredLine();

    expect(await reconcileSalePending(pos, line, null)).toBe(true);
    expect(line.handled).toBe(true);
});
