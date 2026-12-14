import { beforeEach, test, expect } from "@odoo/hoot";
import { patchTranslations } from "@web/../tests/web_test_helpers";
import {
    reconcileSalePending,
    reconcileAnulationPending,
} from "@pos_api_credibanco/app/utils/payment/credibanco_reconcile";

// Los textos pasan por _t(): sin traducciones cargadas, convertirlos a texto
// lanza «translations have not been loaded».
beforeEach(() => patchTranslations());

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
