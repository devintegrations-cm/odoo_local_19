import { beforeEach, test, expect } from "@odoo/hoot";
import { patchTranslations } from "@web/../tests/web_test_helpers";
import { credibancoVoucher } from "@pos_api_credibanco/app/screens/receipt_screen/order_receipt_credibanco";

// Los textos pasan por _t(): sin traducciones cargadas, convertirlos a texto
// lanza «translations have not been loaded».
beforeEach(() => patchTranslations());

// Respuesta de la prueba 18 del laboratorio (sin BIN ni vencimiento).
const ANSWER = {
    0: "00", 1: "572492", 40: "000000011000", 41: "000000001597", 43: "000078",
    44: "000120", 45: "000A1XFY", 46: "261210", 47: "1151", 49: "VISA", 50: "DB",
    51: "00", 54: "5904", 77: "030000001", 78: "Calle 13 50-27",
};
const line = (answer = {}, overrides = {}) => ({
    payment_method_id: { use_payment_terminal: "credibanco" },
    credibanco_response: JSON.stringify({ ...ANSWER, ...answer }),
    credibanco_anulation_of: false,
    ...overrides,
});

test("recibo: título por tipo de tarjeta y solo los datos del reclamo", () => {
    const voucher = credibancoVoucher(line());
    expect(voucher.title).toBe("Tarjeta débito");
    expect(voucher.details.franchise).toBe("VISA");
    expect(voucher.details.last4).toBe("**** 5904");
    // Débito: sin cuotas. Nunca comercio, dirección, terminal ni IVA.
    expect(voucher.details.pairs).toEqual([
        ["Aprob.", "572492"],
        ["Recibo", "000078"],
        ["RRN", "000120"],
        ["Fecha", "10/12/26 11:51"],
    ]);
    expect(JSON.stringify(voucher)).not.toInclude("030000001");
    expect(JSON.stringify(voucher)).not.toInclude("Calle 13");
    expect(JSON.stringify(voucher)).not.toInclude("000A1XFY");
});

test("recibo: crédito con cuotas, BRE-B, anulación y sin tipo de cuenta", () => {
    const credit = credibancoVoucher(line({ 50: "CR", 51: "03" }));
    expect(credit.title).toBe("Tarjeta crédito");
    expect(credit.details.pairs.at(-1)).toEqual(["Cuotas", "03"]);
    expect(credibancoVoucher(line({ 49: "BRE-B" })).title).toBe("Transferencia BRE-B");
    expect(credibancoVoucher(line({ 50: "" })).title).toBe("Pago con tarjeta");
    expect(
        credibancoVoucher(line({}, { credibanco_anulation_of: "uuid-1" })).title
    ).toBe("Anulación tarjeta débito");
});

test("recibo: ajuste apagado deja solo el título; sin bloque fuera de Credibanco", () => {
    expect(credibancoVoucher(line(), { showDetails: false })).toEqual({
        title: "Tarjeta débito",
        details: null,
    });
    // Conciliación guiada: autorización y recibo sin código de respuesta.
    const manual = credibancoVoucher({
        ...line(),
        credibanco_response: JSON.stringify({ 1: "A12345", 43: "000079", 40: "5000" }),
    });
    expect(manual.title).toBe("Pago con tarjeta");
    expect(manual.details.pairs).toEqual([["Aprob.", "A12345"], ["Recibo", "000079"]]);
    // Rechazo, sin respuesta u otro medio de pago: la línea queda como en el núcleo.
    expect(credibancoVoucher(line({ 0: "05" }))).toBe(null);
    expect(credibancoVoucher({ ...line(), credibanco_response: "" })).toBe(null);
    expect(
        credibancoVoucher({ ...line(), payment_method_id: { use_payment_terminal: false } })
    ).toBe(null);
});
