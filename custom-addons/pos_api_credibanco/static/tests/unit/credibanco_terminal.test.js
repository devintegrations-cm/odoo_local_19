import { beforeEach, test, expect } from "@odoo/hoot";
import { patchTranslations } from "@web/../tests/web_test_helpers";
import { PaymentCredibanco } from "@pos_api_credibanco/app/utils/payment/credibanco_terminal";
import { parseAnswer } from "@pos_api_credibanco/app/utils/payment/credibanco_protocol";
import { ConnectionLostError } from "@web/core/network/rpc";

// Los textos pasan por _t(): sin traducciones cargadas, convertirlos a texto
// lanza «translations have not been loaded».
beforeEach(() => patchTranslations());

// Respuesta de la prueba 18 (misma fuente que credibanco_protocol.test.js).
const APPROVED_ANSWER = JSON.stringify({
    "0": "00",
    "1": "572492",
    "40": "000000011000",
    "41": "000000001597",
    "42": "CAJA01",
    "80": "000000000000",
    "43": "000078",
    "44": "000120",
    "45": "000A1XFY",
    "46": "261210",
    "47": "1151",
    "48": "00",
    "49": "VISA",
    "50": "DB",
    "51": "00",
    "53": "TRX011",
    "54": "5904",
    "75": "400558",
    "76": "0000",
    "77": "030000001",
    "78": "Calle 13 50-27",
    "79": "00",
    "83": "PRUEBAS",
    "85": "000000000000",
    "86": "000000000000",
    "87": "",
    "88": "",
});

/**
 * Interfaz de pago en un entorno mínimo: los métodos que tocan el DOM, el
 * transporte o el servidor se sustituyen por espías, y `sendAnulation` se
 * ejercita de verdad (su guardia BRE-B y su confirmación UX-6).
 */
function makeInterface({ steps = [] } = {}) {
    const alerts = [];
    const notifications = [];
    const dialogs = [];
    const sent = [];
    const iface = Object.create(PaymentCredibanco.prototype);
    iface.env = {
        services: {
            notification: {
                add: (message, options) => notifications.push({ message, options }),
            },
        },
    };
    iface.pos = {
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
    };
    iface._alert = (title, body) => alerts.push({ title, body });
    iface._alertAndWait = async (title, body) => alerts.push({ title, body });
    iface._withWaiting = (_message, operation) => operation();
    iface._send = async (type, fields, expectPositions, options) => {
        sent.push({ type, fields, expectPositions, options });
        return { code: "00", values: { "0": "00" } };
    };
    iface._addAnulationLine = () => {
        sent.push({ type: "anulation-line" });
        return null;
    };
    return { iface, alerts, notifications, dialogs, sent };
}

function approvedLine(overrides = {}) {
    return {
        uuid: "line-1",
        credibanco_franchise: "",
        credibanco_response: APPROVED_ANSWER,
        credibanco_pending_sale: JSON.stringify({
            "42": "CAJA01",
            "53": "TRX011",
            "83": "PRUEBAS",
        }),
        credibanco_cash_register: "CAJA01",
        credibanco_number_transaction: "TRX011",
        credibanco_operator: "PRUEBAS",
        pos_order_id: undefined,
        ...overrides,
    };
}

test("_isBreB: franquicia en la línea o en la respuesta cruda", () => {
    const iface = Object.create(PaymentCredibanco.prototype);
    expect(iface._isBreB(null)).toBe(false);
    expect(iface._isBreB(approvedLine())).toBe(false);
    expect(iface._isBreB(approvedLine({ credibanco_franchise: "VISA" }))).toBe(false);
    expect(iface._isBreB(approvedLine({ credibanco_franchise: "BRE-B" }))).toBe(true);
    // Relleno del puente y minúsculas: sin espacios y en mayúsculas.
    expect(iface._isBreB(approvedLine({ credibanco_franchise: "bre-b " }))).toBe(true);
    // Pagos antiguos sin campo: la 49 ya viajaba en la respuesta guardada.
    const legacy = approvedLine({
        credibanco_franchise: "",
        credibanco_response: JSON.stringify({ "49": "BRE-B", "43": "000077" }),
    });
    expect(iface._isBreB(legacy)).toBe(true);
});

test("sendAnulation: BRE-B no se anula ni se pregunta (MOD-4 / A-8)", async () => {
    const { iface, alerts, dialogs, sent } = makeInterface();
    const line = approvedLine({ credibanco_franchise: "BRE-B" });
    const result = await iface.sendAnulation(line);
    expect(result).toBe(false);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].title).toInclude("BRE-B");
    expect(alerts[0].body).toInclude("no se pueden anular");
    // Ni diálogo de confirmación ni trama: la anulación no consume recibo.
    expect(dialogs).toHaveLength(0);
    expect(sent).toHaveLength(0);
});

test("sendAnulation: UX-6 confirma antes de enviar; cancelar no envía nada", async () => {
    const cancelled = makeInterface({ steps: [false] });
    const line = approvedLine();
    expect(await cancelled.iface.sendAnulation(line)).toBe(false);
    expect(cancelled.sent).toHaveLength(0);
    expect(cancelled.alerts).toHaveLength(0);

    const confirmed = makeInterface({ steps: [true] });
    expect(await confirmed.iface.sendAnulation(approvedLine())).toBe(true);
    expect(confirmed.sent).toHaveLength(2);
    expect(confirmed.sent[0].type).toBe(2); // TRANSACTION.CANCEL
    expect(confirmed.sent[1].type).toBe("anulation-line");
    // MOD-8/UX-3: la aprobación es notificación, no un diálogo con OK.
    expect(confirmed.notifications).toHaveLength(1);
    expect(confirmed.notifications[0].options.type).toBe("success");
    // El único diálogo es la confirmación UX-6; ningún aviso con «OK».
    expect(confirmed.dialogs).toHaveLength(1);
});

test("sendAnulation: sin referencias enviadas no se construye la trama", async () => {
    const { iface, alerts, sent } = makeInterface({ steps: [true] });
    const line = approvedLine({
        credibanco_cash_register: "",
        credibanco_number_transaction: "",
        credibanco_pending_sale: "",
        credibanco_response: "",
    });
    expect(await iface.sendAnulation(line)).toBe(false);
    expect(alerts[0].title).toInclude("No se puede anular");
    expect(sent).toHaveLength(0);
});

test("_voucherText: bloque del voucher de la prueba 18 en el recibo (A-6)", () => {
    const iface = Object.create(PaymentCredibanco.prototype);
    const values = parseAnswer(APPROVED_ANSWER).values;
    const receipt = iface._voucherText(values);
    expect(receipt).toInclude("Aprob.: 572492");
    expect(receipt).toInclude("Recibo: 000078");
    expect(receipt).toInclude("RRN: 000120");
    expect(receipt).toInclude("Terminal: 000A1XFY");
    expect(receipt).toInclude("Comercio: 030000001");
    expect(receipt).toInclude("Dirección: Calle 13 50-27");
    expect(receipt).toInclude("Franquicia: VISA");
    expect(receipt).toInclude("Tipo de cuenta: Débito (DB)");
    expect(receipt).toInclude("Últimos 4: 5904");
    expect(receipt).toInclude("Fecha: 261210");
    expect(receipt).toInclude("Hora: 1151");
    // Los montos van como pesos (Intl pone un espacio sin cortar entre el
    // signo y la cifra), no con los 12 dígitos de la trama.
    expect(receipt).toInclude("TOTAL: $\u00a011.000");
    expect(receipt).toInclude("IVA: $\u00a01.597");
    expect(receipt).not.toInclude("000000011000");
    expect(receipt).not.toInclude("000000001597");
});

test("_voucherText: tipo de cuenta (50) junto a la franquicia (checklist módulo 3)", () => {
    const iface = Object.create(PaymentCredibanco.prototype);
    expect(iface._voucherText({ "49": "VISA", "50": "CR" })).toBe(
        "Franquicia: VISA\nTipo de cuenta: Crédito (CR)"
    );
    expect(iface._voucherText({ "49": "BRE-B", "50": "db" })).toInclude(
        "Tipo de cuenta: Débito (DB)"
    );
    expect(iface._voucherText({ "50": "AH" })).toBe("Tipo de cuenta: AH");
    expect(iface._voucherText({ "50": "  " })).toBe("");
});

test("_voucherText: sin montos ni campos vacíos no inventa filas", () => {
    const iface = Object.create(PaymentCredibanco.prototype);
    expect(iface._voucherText({})).toBe("");
    expect(
        iface._voucherText({ "1": "572492", "43": "  000078  ", "40": "", "41": "" })
    ).toBe("Aprob.: 572492\nRecibo: 000078");
});

const SUMMARY_FIELDS = {
    total: { value: "10000" },
    iva: { value: "1597" },
    iac: { value: "0" },
    tip: { value: "1000" },
};

test("_confirmSummary: resumen de certificación, uno por renglón; enviar confirma", async () => {
    const { iface, dialogs } = makeInterface({ steps: [{ confirmed: true }] });
    iface._money = (value) => `$ ${Number(value)}`;

    expect(await iface._confirmSummary(SUMMARY_FIELDS)).toBe(true);
    const summary = dialogs[0].props;
    expect(summary.title).toBe("Valores de la transacción");
    expect(summary.confirmText).toBe("Enviar al datáfono");
    expect(summary.list).toEqual([
        "TOTAL: $ 10000",
        "IVA: $ 1597",
        "IAC: $ 0",
        "PROPINA: $ 1000",
        "A COBRAR EN EL DATÁFONO: $ 11000",
    ]);
});

test("_confirmSummary: cancelar o cerrar el resumen no envía nada", async () => {
    const cancelled = makeInterface({ steps: [{ confirmed: false }] });
    cancelled.iface._money = (value) => String(value);
    expect(await cancelled.iface._confirmSummary(SUMMARY_FIELDS)).toBe(false);

    const dismissed = makeInterface({ steps: [] });
    dismissed.iface._money = (value) => String(value);
    expect(await dismissed.iface._confirmSummary(SUMMARY_FIELDS)).toBe(false);
});

// ------------------------------------------------------------------
// A1 / A2: bloqueo del datáfono por una venta pendiente
// ------------------------------------------------------------------

/**
 * Interfaz con caja, pedidos y servidor simulados para el camino de
 * `sendPaymentRequest` previo al envío. `rpc(method)` decide qué responde el
 * servidor; `_configProblem` corta el flujo justo después de las revisiones
 * de pendiente, así que su alerta «CONFIG» prueba que el cobro las pasó.
 */
function makeChargeInterface({ payments = [], orders = [], rpc = () => false, steps = [] } = {}) {
    const env = makeInterface({ steps });
    const calls = [];
    env.calls = calls;
    env.iface.payment_method_id = { id: 105, credibanco_timeout: 160 };
    env.iface._money = (value) => `$ ${Number(value)}`;
    env.iface._configProblem = () => ({ title: "CONFIG", body: "" });
    env.iface.pos.models = { "pos.payment": payments, "pos.order": orders };
    env.iface.pos.data = {
        call: async (model, method, args, kwargs) => {
            calls.push({ method, kwargs });
            return rpc(method);
        },
    };
    env.iface._getLine = () => payments.find((line) => line.uuid === "line-new");
    return env;
}

function paymentLine(uuid, order, { pending = "", amount = 5000 } = {}) {
    const line = {
        uuid,
        payment_method_id: { id: 105 },
        pos_order_id: order,
        credibanco_pending_sale: pending,
        getAmount: () => amount,
    };
    order.payment_ids.push(line);
    return line;
}

// Hora del servidor (UTC, "YYYY-MM-DD HH:MM:SS") de hace `minutes` minutos,
// según el reloj del test (Hoot lo simula).
function serverTimeAgo(minutes) {
    return new Date(Date.now() - minutes * 60000).toISOString().slice(0, 19).replace("T", " ");
}

function makeOrder(uuid, name, { finalized = false } = {}) {
    return { uuid, name, finalized, payment_ids: [] };
}

test("A1: una venta pendiente en otra línea de la pestaña bloquea sin consultar el servidor", async () => {
    const orderA = makeOrder("order-a", "Pedido A");
    const orderB = makeOrder("order-b", "Pedido B");
    const pendingLine = paymentLine("line-old", orderA, { pending: "{}", amount: 7000 });
    const newLine = paymentLine("line-new", orderB);
    const { iface, alerts, sent, calls } = makeChargeInterface({
        payments: [pendingLine, newLine],
        orders: [orderA, orderB],
        rpc: () => {
            throw new ConnectionLostError();
        },
    });

    expect(await iface.sendPaymentRequest("line-new")).toBe(false);
    expect(sent).toEqual([]);
    expect(calls).toEqual([]);
    expect(alerts[0].title).toBe("Venta pendiente en el datáfono");
    expect(alerts[0].body).toInclude("Pedido A");
    expect(alerts[0].body).toInclude("Recuperar venta");
    expect(alerts[0].body).not.toInclude("Conciliar");
});

test("A1: si el servidor responde con error no se cobra", async () => {
    const order = makeOrder("order-b", "Pedido B");
    const newLine = paymentLine("line-new", order);
    const { iface, alerts, sent } = makeChargeInterface({
        payments: [newLine],
        orders: [order],
        rpc: () => {
            throw new Error("server error");
        },
    });

    expect(await iface.sendPaymentRequest("line-new")).toBe(false);
    expect(sent).toEqual([]);
    expect(alerts.map((alert) => alert.title)).toEqual(["No se pudo verificar el datáfono"]);
});

test("A1: sin conexión y sin pendientes en la pestaña, el cobro sigue", async () => {
    const order = makeOrder("order-b", "Pedido B");
    const newLine = paymentLine("line-new", order);
    const { iface, alerts } = makeChargeInterface({
        payments: [newLine],
        orders: [order],
        rpc: () => {
            throw new ConnectionLostError();
        },
    });

    expect(await iface.sendPaymentRequest("line-new")).toBe(false);
    expect(alerts.map((alert) => alert.title)).toEqual(["CONFIG"]);
});

test("A2: la pendiente de un pedido ya validado se libera sola y el cobro sigue", async () => {
    const done = makeOrder("order-a", "Pedido A", { finalized: true });
    const { iface, alerts, calls } = makeChargeInterface({ orders: [done], rpc: () => true });

    const freed = await iface._resolveRemotePending({
        amount: 7000,
        order_uuid: "order-a",
        at: serverTimeAgo(10),
    });
    expect(freed).toBe(true);
    expect(alerts).toEqual([]);
    expect(calls).toEqual([
        { method: "credibanco_clear_pending", kwargs: { order_uuid: "order-a" } },
    ]);
});

test("A2: pedido en la caja sin línea pendiente: tras el timeout se ofrece liberar", async () => {
    const order = makeOrder("order-a", "Pedido A");
    paymentLine("line-paid", order);
    const { iface, dialogs, calls } = makeChargeInterface({
        orders: [order],
        rpc: () => true,
        steps: [true],
    });

    const freed = await iface._resolveRemotePending({
        amount: 7000,
        order_uuid: "order-a",
        at: serverTimeAgo(10),
    });
    expect(freed).toBe(true);
    expect(dialogs[0].props.body).toInclude("ya no tiene el pago pendiente");
    // 19.0.1.2.1: no manda a una línea que no existe; si F1 la muestra
    // aprobada, se recupera en este pedido desde «Tipo de pago».
    expect(dialogs[0].props.body).not.toInclude("Vaya a ese pedido");
    expect(dialogs[0].props.body).toInclude("«Recuperar venta» en «Tipo de pago»");
    expect(calls.map((call) => call.method)).toEqual(["credibanco_clear_pending"]);
    expect(calls[0].kwargs.order_uuid).toBe(undefined);
});

test("A2: pedido en la caja con la línea pendiente: se concilia allí, no se libera", async () => {
    const order = makeOrder("order-a", "Pedido A");
    paymentLine("line-old", order, { pending: "{}" });
    const { iface, alerts, dialogs, calls } = makeChargeInterface({ orders: [order] });

    const freed = await iface._resolveRemotePending({
        amount: 7000,
        order_uuid: "order-a",
        at: serverTimeAgo(10),
    });
    expect(freed).toBe(false);
    expect(dialogs).toEqual([]);
    expect(calls).toEqual([]);
    expect(alerts[0].body).toInclude("Vaya a ese pedido y pulse «Recuperar venta»");
});

test("19.0.1.2.1: pedido fuera de la caja, pasada la espera: recuperar aquí, no avisar al administrador", async () => {
    const { iface, dialogs } = makeChargeInterface({ rpc: () => true, steps: [false] });

    const freed = await iface._resolveRemotePending({
        amount: 7000,
        order_uuid: "order-perdido",
        at: serverTimeAgo(13),
    });
    expect(freed).toBe(false);
    const body = dialogs[0].props.body;
    expect(body).toInclude("no está en esta caja");
    expect(body).toInclude("«Recuperar venta» en «Tipo de pago»");
    expect(body).not.toInclude("avise al administrador");
    // Con 13 minutos no se dice «espere unos minutos».
    expect(body).not.toInclude("Puede seguir en curso");
});

test("19.0.1.2.1: venta reciente de un pedido fuera de la caja: puede seguir en curso", async () => {
    const { iface, alerts, dialogs } = makeChargeInterface({ rpc: () => true });

    const freed = await iface._resolveRemotePending({
        amount: 7000,
        order_uuid: "order-perdido",
        at: serverTimeAgo(1),
    });
    expect(freed).toBe(false);
    expect(dialogs).toEqual([]);
    expect(alerts[0].body).toInclude("Puede seguir en curso");
});

// _runSale: la línea sabe si su venta quedó registrada en el servidor.
const SALE_REFERENCES = {
    cashRegister: { value: "CAJA01" },
    numberTransaction: { value: "TRX011" },
    operator: { value: "PRUEBAS" },
};

async function runSaleCapturingMark(rpc) {
    const order = makeOrder("order-b", "Pedido B");
    const line = paymentLine("line-new", order, { amount: 11000 });
    const env = makeChargeInterface({ payments: [line], orders: [order], rpc });
    const marks = [];
    env.iface._waitSaleMessage = () => "";
    env.iface._clearMethodPending = async () => true;
    // Nada llega al datáfono: basta para ver la marca que quedó al enviar.
    env.iface._send = async () => {
        marks.push(JSON.parse(line.credibanco_pending_sale));
        return { notSent: true, title: "NO ENVIADO", body: "" };
    };
    await env.iface._runSale(line, {}, SALE_REFERENCES);
    return marks[0];
}

test("19.0.1.2.1: venta registrada en el servidor: la línea queda marcada «registered»", async () => {
    const mark = await runSaleCapturingMark((method) =>
        method === "credibanco_set_pending" ? { pending_at: "2026-12-17 10:00:00" } : true
    );
    expect(mark.registered).toBe(true);
    expect(mark["42"]).toBe("CAJA01");
    expect(mark.amount).toBe(11000);
});

test("19.0.1.2.1: venta enviada sin conexión: la línea no se marca «registered»", async () => {
    const mark = await runSaleCapturingMark(() => {
        throw new ConnectionLostError();
    });
    expect(mark.registered).toBe(undefined);
    expect(mark["53"]).toBe("TRX011");
});

// ------------------------------------------------------------------
// Recuperación automática (función 00), opcional por método
// ------------------------------------------------------------------

const RECOVERED = {
    "0": "00",
    "1": "763302",
    "40": "000000001000",
    "41": "000000000160",
    "42": "16831",
    "43": "000111",
    "49": "VISA",
};

/** Línea con venta pendiente de $1.000 enviada como caja 16831 / trx 1683391. */
function recoveryLine(overrides = {}) {
    let amount = 1000;
    return {
        id: 7,
        uuid: "line-r",
        payment_method_id: { id: 105 },
        pos_order_id: { uuid: "order-r" },
        credibanco_pending_sale: JSON.stringify({
            "42": "16831",
            "53": "1683391",
            "83": "Administrato",
            amount: 1000,
        }),
        credibanco_reconciliation_note: "",
        _status: "waiting",
        handled: null,
        getAmount: () => amount,
        setAmount: (value) => (amount = value),
        setReceiptInfo() {},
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

function recoveryInterface(answer, { autoRecovery = true } = {}) {
    const env = makeChargeInterface({ rpc: () => true });
    env.iface.payment_method_id.credibanco_auto_recovery = autoRecovery;
    env.iface.pos.getCashier = () => ({ name: "Ana Cajera" });
    env.iface.pos.syncAllOrders = async () => {};
    env.iface.pos.notification = { add: (message, options) => env.notifications.push({ message, options }) };
    env.iface._send = async (type, fields, expect) => {
        env.sent.push({ type, fields, expect });
        return answer;
    };
    env.iface._voucherText = () => "";
    return env;
}

test("recuperación: una aprobación de esta venta devuelve sus valores", async () => {
    const { iface, sent } = recoveryInterface({ code: "00", values: RECOVERED });

    expect(await iface._autoRecoverSale(recoveryLine())).toEqual(RECOVERED);
    expect(sent[0].type).toBe(3);
    expect(sent[0].expect).toEqual({ "42": "16831", "53": "1683391" });
});

test("recuperación: otro monto, otra caja o un código distinto de 00 no se aceptan", async () => {
    const otherAmount = recoveryInterface({ code: "00", values: { ...RECOVERED, "40": "000000002000" } });
    expect(await otherAmount.iface._autoRecoverSale(recoveryLine())).toBe(null);

    const otherRegister = recoveryInterface({ code: "00", values: { ...RECOVERED, "42": "99999" } });
    expect(await otherRegister.iface._autoRecoverSale(recoveryLine())).toBe(null);

    const stillPending = recoveryInterface({ code: "03", values: { "0": "03" } });
    expect(await stillPending.iface._autoRecoverSale(recoveryLine())).toBe(null);

    const noAnswer = recoveryInterface(null);
    expect(await noAnswer.iface._autoRecoverSale(recoveryLine())).toBe(null);
});

test("recuperación encendida y aprobada: el pago queda aprobado sin el cajero", async () => {
    const { iface, calls, dialogs, notifications } = recoveryInterface({ code: "00", values: RECOVERED });
    const line = recoveryLine();

    expect(await iface._resolveUncertainSale(line)).toBe(true);
    expect(dialogs).toEqual([]);
    expect(line.handled).toBe(true);
    expect(line.credibanco_pending_sale).toBe("");
    expect(line.credibanco_approval_number).toBe("763302");
    expect(line.credibanco_reconciliation_note).toInclude("función 00");
    const stamp = calls.find((call) => call.method === "credibanco_stamp_reconciliation");
    expect(stamp.kwargs.manual).toBe(false);
    expect(calls.some((call) => call.method === "credibanco_clear_pending")).toBe(true);
    expect(notifications[0].options.type).toBe("success");
});

test("recuperación encendida sin aprobación: abre la conciliación guiada", async () => {
    const { iface, dialogs } = recoveryInterface({ code: "03", values: { "0": "03" } });
    const line = recoveryLine();

    expect(await iface._resolveUncertainSale(line)).toBe(false);
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0].props.mode).toBe("sale");
    // La venta sigue pendiente: el datáfono sigue bloqueado para cobros nuevos.
    expect(line.credibanco_pending_sale).not.toBe("");
});

test("recuperación apagada: no se envía la función 00", async () => {
    const { iface, sent, dialogs } = recoveryInterface(
        { code: "00", values: RECOVERED },
        { autoRecovery: false }
    );

    expect(await iface._resolveUncertainSale(recoveryLine())).toBe(false);
    expect(sent).toEqual([]);
    expect(dialogs[0].props.mode).toBe("sale");
});

// ------------------------------------------------------------------
// 19.0.1.2.0 (C-2): configuración del datáfono editable con la caja abierta
// ------------------------------------------------------------------

const SESSION_METHOD = {
    id: 105,
    name: "Tarjeta Débito Zona G",
    pos_payment_terminal_name: "datafzg",
    pos_ip_host: "localhost",
    pos_websocket_port: "8081",
    credibanco_timeout: 160,
    credibanco_auto_recovery: false,
};

const FRESH_TERMINAL = {
    id: 7,
    active: true,
    name: "datafzg",
    host: "192.168.1.50",
    port: "8080",
    timeout: 200,
    auto_recovery: true,
};

test("C-2: sin configuración fresca manda la del método cargado con la sesión", () => {
    const iface = Object.create(PaymentCredibanco.prototype);
    iface.payment_method_id = { ...SESSION_METHOD };
    expect(iface._terminalConfig()).toEqual({
        name: "datafzg",
        host: "localhost",
        port: "8081",
        timeout: 160,
        autoRecovery: false,
        active: true,
    });
});

test("C-2: la configuración fresca del servidor manda sobre la de la sesión", () => {
    const iface = Object.create(PaymentCredibanco.prototype);
    iface.payment_method_id = { ...SESSION_METHOD };
    iface._applyTerminalConfig(FRESH_TERMINAL);
    expect(iface._terminalConfig()).toEqual({
        name: "datafzg",
        host: "192.168.1.50",
        port: "8080",
        timeout: 200,
        autoRecovery: true,
        active: true,
    });
    // El registro del store no se toca: el cambio vive en la interfaz.
    expect(iface.payment_method_id.pos_websocket_port).toBe("8081");
    // Un nombre borrado en el servidor se ve vacío, no vuelve el de la sesión.
    iface._applyTerminalConfig({ ...FRESH_TERMINAL, name: "" });
    expect(iface._terminalConfig().name).toBe("");
});

test("C-2: datáfono archivado: _configProblem lo dice y el cobro no sale", async () => {
    const order = makeOrder("order-b", "Pedido B");
    const newLine = paymentLine("line-new", order);
    const { iface, alerts, sent } = makeChargeInterface({
        payments: [newLine],
        orders: [order],
        rpc: () => ({ terminal: { ...FRESH_TERMINAL, active: false } }),
    });
    iface.payment_method_id = { ...SESSION_METHOD };
    // El cobro real: sin el atajo de makeChargeInterface.
    iface._configProblem = PaymentCredibanco.prototype._configProblem;

    expect(await iface.sendPaymentRequest("line-new")).toBe(false);
    expect(sent).toEqual([]);
    expect(alerts.map((alert) => alert.title)).toEqual(["Datáfono archivado"]);
    expect(alerts[0].body).toInclude("Datáfonos Credibanco");
});

test("C-2: el cobro aplica la configuración que trae credibanco_get_pending", async () => {
    const order = makeOrder("order-b", "Pedido B");
    const newLine = paymentLine("line-new", order);
    const { iface, calls } = makeChargeInterface({
        payments: [newLine],
        orders: [order],
        rpc: () => ({ terminal: FRESH_TERMINAL }),
    });
    iface.payment_method_id = { ...SESSION_METHOD };

    // makeChargeInterface corta en _configProblem («CONFIG»): la configuración
    // ya se aplicó antes de esa validación.
    expect(await iface.sendPaymentRequest("line-new")).toBe(false);
    expect(calls[0].method).toBe("credibanco_get_pending");
    expect(iface._terminalConfig().port).toBe("8080");
    expect(iface._terminalConfig().host).toBe("192.168.1.50");
});

test("C-2: sin conexión se sigue con la configuración de la sesión", async () => {
    const order = makeOrder("order-b", "Pedido B");
    const newLine = paymentLine("line-new", order);
    const { iface, alerts } = makeChargeInterface({
        payments: [newLine],
        orders: [order],
        rpc: () => {
            throw new ConnectionLostError();
        },
    });
    iface.payment_method_id = { ...SESSION_METHOD };

    expect(await iface.sendPaymentRequest("line-new")).toBe(false);
    expect(alerts.map((alert) => alert.title)).toEqual(["CONFIG"]);
    expect(iface._terminalConfig().port).toBe("8081");
});

test("C-2: espera y recuperación automática salen del datáfono, no del método", async () => {
    const { iface, sent } = recoveryInterface(
        { code: "00", values: RECOVERED },
        { autoRecovery: false }
    );
    // El método se cargó con la recuperación apagada; el datáfono la encendió
    // con la caja abierta.
    iface._applyTerminalConfig({ ...FRESH_TERMINAL, auto_recovery: true });

    expect(await iface._resolveUncertainSale(recoveryLine())).toBe(true);
    expect(sent[0].type).toBe(3); // función 00
    expect(iface._terminalConfig().timeout).toBe(200);
});

test("C-2: la anulación relee la configuración del datáfono antes de enviar", async () => {
    const env = makeInterface({ steps: [true] });
    const { iface, sent } = env;
    iface.payment_method_id = { ...SESSION_METHOD };
    iface.pos.data = {
        call: async (model, method) => {
            sent.push({ type: `rpc:${method}` });
            return { terminal: FRESH_TERMINAL };
        },
    };
    const sendSpy = iface._send;
    iface._send = async (...args) => {
        sent.push({ type: "port", port: iface._terminalConfig().port });
        return sendSpy(...args);
    };

    expect(await iface.sendAnulation(approvedLine())).toBe(true);
    expect(sent.map((step) => step.type).slice(0, 3)).toEqual([
        "rpc:credibanco_get_pending",
        "port",
        2, // TRANSACTION.CANCEL
    ]);
    expect(sent[1].port).toBe("8080");
});

test("C-2: la cancelación relee la configuración del datáfono antes de enviar", async () => {
    const env = makeInterface();
    const { iface, sent } = env;
    iface.payment_method_id = { ...SESSION_METHOD };
    iface.api = { abort: () => sent.push({ type: "abort" }) };
    iface.pos.data = {
        call: async (model, method) => {
            sent.push({ type: `rpc:${method}` });
            return { terminal: FRESH_TERMINAL };
        },
    };
    const line = approvedLine({ credibanco_response: "", credibanco_approval_number: "" });
    iface._getLine = () => line;
    const sendSpy = iface._send;
    iface._send = async (...args) => {
        sent.push({ type: "port", port: iface._terminalConfig().port });
        return sendSpy(...args);
    };

    expect(await iface.sendPaymentCancel(null, "line-1")).toBe(true);
    expect(sent.map((step) => step.type).slice(0, 4)).toEqual([
        "abort",
        "rpc:credibanco_get_pending",
        "port",
        2, // TRANSACTION.CANCEL
    ]);
    expect(sent[2].port).toBe("8080");
});

test("C-2: la recuperación automática relee la configuración antes de la función 00", async () => {
    const { iface, sent, calls } = recoveryInterface({ code: "00", values: RECOVERED });
    iface.payment_method_id = { ...SESSION_METHOD, credibanco_auto_recovery: true };
    iface.pos.data.call = async (model, method, args, kwargs) => {
        calls.push({ method, kwargs });
        return method === "credibanco_get_pending" ? { terminal: FRESH_TERMINAL } : true;
    };
    const sendSpy = iface._send;
    iface._send = async (...args) => {
        sent.push({ type: "port", port: iface._terminalConfig().port });
        return sendSpy(...args);
    };

    expect(await iface._autoRecoverSale(recoveryLine())).toEqual(RECOVERED);
    expect(calls[0].method).toBe("credibanco_get_pending");
    expect(sent[0]).toEqual({ type: "port", port: "8080" });
    expect(sent[1].type).toBe(3); // TRANSACTION.RECOVER
});

test("M-3: datáfono archivado rechaza ventas nuevas pero deja anular y recuperar", async () => {
    const iface = Object.create(PaymentCredibanco.prototype);
    iface.payment_method_id = { ...SESSION_METHOD };
    iface._applyTerminalConfig({ ...FRESH_TERMINAL, active: false });
    const packets = [];
    iface.api = {
        send: async (packet, options) => {
            packets.push(options.port);
            throw new Error("sin puente en el test");
        },
    };

    expect(iface._configProblem().title).toBe("Datáfono archivado");
    expect(iface._configProblem({ newSale: false })).toBe(null);

    const sale = await iface._send(1, {});
    expect(sale.notSent).toBe(true);
    expect(sale.title).toBe("Datáfono archivado");
    expect(packets).toEqual([]);

    // La anulación sale hacia el puente (aquí falla el transporte, no la regla).
    expect(await iface._send(2, { "42": "CAJA01" })).toBe(null);
    expect(packets).toEqual(["8080"]);
});

test("M-8: método sin datáfono: lo dice y no consulta al servidor", async () => {
    const order = makeOrder("order-b", "Pedido B");
    const newLine = paymentLine("line-new", order);
    const { iface, alerts, calls, sent } = makeChargeInterface({
        payments: [newLine],
        orders: [order],
        rpc: () => {
            throw new Error("This method has no Credibanco terminal");
        },
    });
    iface.payment_method_id = { ...SESSION_METHOD, credibanco_terminal_key: 0 };

    expect(await iface.sendPaymentRequest("line-new")).toBe(false);
    expect(calls).toEqual([]);
    expect(sent).toEqual([]);
    expect(alerts.map((alert) => alert.title)).toEqual([
        "Falta configurar el datáfono del método",
    ]);
    expect(alerts[0].body).toInclude("Tarjeta Débito Zona G");
});
