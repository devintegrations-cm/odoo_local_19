import { test, expect } from "@odoo/hoot";
import {
    ANSWER,
    TRANSACTION,
    buildPacket,
    cashierCode,
    computeLRC,
    parseAnswer,
    answerMatches,
    isDefinitiveRejection,
    getChargedAmount,
    taxBreakdown,
    TAX_KINDS,
    withoutCardData,
} from "@pos_api_credibanco/app/utils/payment/credibanco_protocol";

// Tramas y respuestas reales del laboratorio de certificación DX4000
// (INFORME_CERTIFICACION_CREDIBANCO_DX4000.md, pruebas 11, 13, 18 y 19; las
// pruebas 4-6 traen datos de tarjeta personal y no se usan aquí).

function saleFields(overrides = {}) {
    return {
        total: { value: "10000" },
        iva: { value: "1597" },
        fieldFiller80: { value: "0" },
        cashRegister: { value: "CAJA01" },
        numberTransaction: { value: "TRX011" },
        tip: { value: "1000" },
        iac: { value: "0" },
        cashier: { value: "PRUEBAS" },
        fieldFiller84: { value: "0" },
        ...overrides,
    };
}

function cancelFields(overrides = {}) {
    return {
        [ANSWER.TERMINAL_ID]: "CAJA01",
        [ANSWER.REFERENCE]: "000078",
        [ANSWER.TRANSACTION_NUMBER]: "TRX012",
        [ANSWER.CASHIER]: "PRUEBAS",
        ...overrides,
    };
}

// Respuesta de la prueba 18 (venta aprobada) tal como la arma el puente
// (WebSocketServer.parseResponse + trim): objeto con las claves de
// OUTPUT_FIELDS_01, valores recortados.
const BRIDGE_ANSWER_18 = JSON.stringify({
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

// Respuesta de la prueba 19 (anulación aprobada): el puente mapea la CSV con
// OUTPUT_FIELDS_02, que es la lista del «00» (sin 42, 53 ni 83).
const BRIDGE_ANSWER_19 = JSON.stringify({
    "0": "00",
    "1": "572492",
    "40": "000000011000",
    "41": "000000001597",
    "80": "000000000000",
    "43": "000078",
    "44": "000120",
    "45": "000A1XFY",
    "46": "261210",
    "47": "1152",
    "48": "00",
    "49": "VISA",
    "50": "DB",
    "51": "00",
    "54": "5904",
    "75": "400558",
    "76": "0000",
    "77": "030000001",
    "78": "Calle 13 50-27",
    "79": "00",
    "89": "",
    "90": "",
});

// Respuesta de la prueba 15: anulación de un pago BRE-B, rechazada («XX»),
// todo en cero.
const BRIDGE_ANSWER_15 = JSON.stringify({
    "0": "02",
    "1": "000000",
    "40": "000000000000",
    "41": "000000000000",
    "80": "000000000000",
    "43": "000000",
    "44": "000000",
    "45": "00000000",
    "46": "",
    "47": "",
    "48": "XX",
    "49": "",
    "50": "",
    "51": "00",
    "54": "0000",
    "75": "000000",
    "76": "0000",
    "77": "030000001",
    "78": "Calle 13 50-27",
    "79": "00",
    "89": "",
    "90": "",
});

test("buildPacket: compra byte a byte (pruebas 11, 18 y BRE-B)", () => {
    expect(
        buildPacket(TRANSACTION.SALE, saleFields(), "datafdev")
    ).toBe("datafdev_01,10000,1597,0,CAJA01,TRX011,1000,0,PRUEBAS,0,2F");
    expect(
        buildPacket(
            TRANSACTION.SALE,
            saleFields({
                total: { value: "1200" },
                iva: { value: "0" },
                tip: { value: "0" },
                numberTransaction: { value: "TRX005" },
            }),
            "datafdev"
        )
    ).toBe("datafdev_01,1200,0,0,CAJA01,TRX005,0,0,PRUEBAS,0,13");
    // Prueba BRE-B del informe: total 1400 sin IVA ni propina.
    expect(
        buildPacket(
            TRANSACTION.SALE,
            saleFields({
                total: { value: "1400" },
                iva: { value: "0" },
                tip: { value: "0" },
                numberTransaction: { value: "TRX009" },
            }),
            "datafdev"
        )
    ).toBe("datafdev_01,1400,0,0,CAJA01,TRX009,0,0,PRUEBAS,0,19");
});

test("buildPacket: anulación byte a byte (pruebas 13, 19 y BRE-B)", () => {
    expect(
        buildPacket(TRANSACTION.CANCEL, cancelFields(), "datafdev")
    ).toBe("datafdev_02,CAJA01,000078,TRX012,PRUEBAS,0,0,06");
    expect(
        buildPacket(
            TRANSACTION.CANCEL,
            cancelFields({ [ANSWER.REFERENCE]: "000074", [ANSWER.TRANSACTION_NUMBER]: "TRX006" }),
            "datafdev"
        )
    ).toBe("datafdev_02,CAJA01,000074,TRX006,PRUEBAS,0,0,0F");
    // Prueba 15: la anulación de un pago BRE-B llegó al datáfono y salió
    // rechazada; la trama que salió fue esta.
    expect(
        buildPacket(
            TRANSACTION.CANCEL,
            cancelFields({ [ANSWER.REFERENCE]: "000075", [ANSWER.TRANSACTION_NUMBER]: "TRX008" }),
            "datafdev"
        )
    ).toBe("datafdev_02,CAJA01,000075,TRX008,PRUEBAS,0,0,00");
});

test("buildPacket: recuperación «00,» y tipos desconocidos", () => {
    expect(buildPacket(TRANSACTION.RECOVER, {}, "datafdev")).toBe("datafdev_00,2C");
    expect(buildPacket(99, saleFields(), "datafdev")).toBe("");
});

test("computeLRC: vacío y los LRC de las tramas reales", () => {
    expect(computeLRC("")).toBe("");
    expect(computeLRC("00,")).toBe("2C");
    expect(computeLRC("01,10000,1597,0,CAJA01,TRX011,1000,0,PRUEBAS,0,")).toBe("2F");
    expect(computeLRC("02,CAJA01,000078,TRX012,PRUEBAS,0,0,")).toBe("06");
});

test("parseAnswer: objeto del puente (pruebas 18 y 19)", () => {
    const sale = parseAnswer(BRIDGE_ANSWER_18);
    expect(sale).not.toBe(null);
    expect(sale.code).toBe("00");
    expect(sale.values[ANSWER.TOTAL]).toBe("000000011000");
    expect(sale.values[ANSWER.TERMINAL_ID]).toBe("CAJA01");
    expect(sale.values[ANSWER.REFERENCE]).toBe("000078");
    expect(sale.values[ANSWER.RRN]).toBe("000120");
    expect(sale.values[ANSWER.FRANCHISE]).toBe("VISA");
    expect(sale.values[ANSWER.MERCHANT]).toBe("030000001");
    expect(sale.values[ANSWER.ADDRESS]).toBe("Calle 13 50-27");
    expect(sale.values[ANSWER.CASHIER]).toBe("PRUEBAS");

    const anulation = parseAnswer(BRIDGE_ANSWER_19);
    expect(anulation).not.toBe(null);
    expect(anulation.code).toBe("00");
    // OUTPUT_FIELDS_02 no trae caja ni transacción: la anulación se identifica
    // por el 43.
    expect(anulation.values[ANSWER.TERMINAL_ID]).toBe(undefined);
    expect(anulation.values[ANSWER.TRANSACTION_NUMBER]).toBe(undefined);
    expect(anulation.values[ANSWER.REFERENCE]).toBe("000078");
    expect(getChargedAmount(anulation.values)).toBe(11000);
});

test("parseAnswer: rechazo «XX» de la prueba 15", () => {
    const rejected = parseAnswer(BRIDGE_ANSWER_15);
    expect(rejected).not.toBe(null);
    expect(rejected.code).toBe("02");
    expect(isDefinitiveRejection(rejected.code)).toBe(true);
    expect(rejected.values[ANSWER.VAT_REFUND_BASE]).toBe("000000000000");
});

test("parseAnswer: arreglo posicional, JSON inválido y ausencias", () => {
    const positional = parseAnswer(JSON.stringify(["00", "572492", "000000011000"]));
    expect(positional).not.toBe(null);
    expect(positional.code).toBe("00");
    // En un arreglo la clave es el índice (el puente responde con objeto).
    expect(positional.values["2"]).toBe("000000011000");

    expect(parseAnswer("no es json")).toBe(null);
    expect(parseAnswer(JSON.stringify({}))).toBe(null);
    expect(parseAnswer(JSON.stringify("00"))).toBe(null);
    expect(parseAnswer("")).toBe(null);
});

test("getChargedAmount: posición 40 con ceros y basura", () => {
    expect(getChargedAmount({ [ANSWER.TOTAL]: "000000011000" })).toBe(11000);
    expect(getChargedAmount({ [ANSWER.TOTAL]: "1400" })).toBe(1400);
    expect(getChargedAmount({ [ANSWER.TOTAL]: " 1400 " })).toBe(1400);
    expect(getChargedAmount({ [ANSWER.TOTAL]: "" })).toBe(null);
    expect(getChargedAmount({ [ANSWER.TOTAL]: "   " })).toBe(null);
    expect(getChargedAmount({ [ANSWER.TOTAL]: "abc" })).toBe(null);
    expect(getChargedAmount({})).toBe(null);
    expect(getChargedAmount({ [ANSWER.TOTAL]: null })).toBe(null);
});

test("isDefinitiveRejection: solo la lista blanca (A-1)", () => {
    for (const code of ["02", "05", "06", "09", "10", "11", "12", "15"]) {
        expect(isDefinitiveRejection(code)).toBe(true);
    }
    for (const code of ["00", "03", "13", "99", "77", "XX", "", null, undefined, 42]) {
        expect(isDefinitiveRejection(code)).toBe(false);
    }
});

test("answerMatches: coincidencia, relleno y ceros a la izquierda", () => {
    const values = { "42": "CAJA01", "53": "TRX011", "43": "000078", "49": "VISA " };
    expect(answerMatches({ "42": "CAJA01", "53": "TRX011" }, values)).toBe(true);
    // El puente rellena con espacios: «VISA » y «VISA» son el mismo valor.
    expect(answerMatches({ "49": "VISA" }, values)).toBe(true);
    // Un campo numérico se compara sin los ceros iniciales.
    expect(answerMatches({ "43": "78" }, values)).toBe(true);
    expect(answerMatches({ "42": "CAJA02" }, values)).toBe(false);
    // Ausente o vacío no prueba nada: no rechaza.
    expect(answerMatches({ "83": "OTRO" }, values)).toBe(true);
    // requireMatch exige al menos una posición presente e igual.
    expect(answerMatches({ "83": "OTRO" }, values, { requireMatch: true })).toBe(false);
    expect(answerMatches({ "42": "CAJA01" }, values, { requireMatch: true })).toBe(true);
    // Sin expect no hay nada que comparar.
    expect(answerMatches({}, values)).toBe(true);
    expect(answerMatches({}, values, { requireMatch: true })).toBe(false);
    // El cajero (83) no viaja en el expect: su acento o mayúscula no pueden
    // descartar la respuesta de esta caja.
    expect(answerMatches({ "42": "CAJA01" }, { "42": "CAJA01", "83": "JUAN" })).toBe(true);
});

test("taxBreakdown: clasifica por mapa y omite no positivos", () => {
    const taxMap = { 10: TAX_KINDS.VAT, 20: TAX_KINDS.IAC };
    const result = taxBreakdown(taxMap, [
        [
            { taxId: 10, amount: 1900 },
            { taxId: 20, amount: 500 },
        ],
        [{ taxId: 99, amount: 100 }],
        [{ taxId: 10, amount: -50 }],
        null,
    ]);
    expect(result).toEqual({ vat: 1900, iac: 500, classified: 2400, other: 100 });
    expect(taxBreakdown(taxMap, [])).toEqual({ vat: 0, iac: 0, classified: 0, other: 0 });
    expect(taxBreakdown(null, [[{ taxId: 10, amount: 10 }]])).toEqual({
        vat: 0,
        iac: 0,
        classified: 0,
        other: 10,
    });
});

test("cashierCode: primer nombre, recortado a 12 y sin bloquear el cobro (83)", () => {
    expect(cashierCode("Juan Perez")).toBe("Juan");
    // 13 letras: Odoo 17 rechazaba el cobro; ahora viaja recortado.
    expect(cashierCode("Administrator")).toBe("Administrato");
    expect(cashierCode("  Maximilianoooo  Rojas ")).toBe("Maximilianoo");
    expect(cashierCode("")).toBe("");
    expect(cashierCode(null)).toBe("");
});

test("withoutCardData: la línea no guarda BIN (75) ni vencimiento (76)", () => {
    const answer = { 0: "00", 1: "A12345", 54: "4242", 75: "411111", 76: "2912", 77: "X" };
    const kept = withoutCardData(answer);
    expect(Object.keys(kept).sort()).toEqual(["0", "1", "54", "77"]);
    expect(kept["54"]).toBe("4242");
    // No cambia el objeto original: el voucher del recibo se arma con él.
    expect(answer["75"]).toBe("411111");
    expect(withoutCardData(null)).toBe(null);
});
